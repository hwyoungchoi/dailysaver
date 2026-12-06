import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { runSettlementCatchUp } from './settlementScheduler'
import { beginFinanceOperation, systemFinanceOperationId } from './financeOperations'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

async function seedDailyBudget(repository: IndexedDbSavingsRepository) {
  await repository.commitIfRevision([{
    type: 'add', store: 'budgetRules', value: {
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'base', amountWon: 1000, effectiveFrom: '2026-12-05', sequence: 0,
    },
  }], (await repository.readSnapshot([])).revision)
}

describe('runSettlementCatchUp', () => {
  it('settles missed KST dates in order and does not duplicate them on resume', async () => {
    const repository = new IndexedDbSavingsRepository(`catchup-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await repository.commitIfRevision([
      {
        type: 'put',
        store: 'settings',
        value: { id: 'app-settings', theme: 'system', fontSize: 'medium' },
      },
      {
        type: 'put',
        store: 'budgetRules',
        value: {
          id: '00000000-0000-4000-8000-000000000001',
          kind: 'base',
          amountWon: 1000,
          effectiveFrom: '2026-12-03',
          sequence: 0,
        },
      },
    ], (await repository.readSnapshot([])).revision)

    await runSettlementCatchUp(repository, '2026-12-06T00:01:00+09:00')
    await runSettlementCatchUp(repository, '2026-12-06T00:02:00+09:00')

    const settlements = (await repository.list('settlements'))
      .sort((left, right) => left.date.localeCompare(right.date))
    expect(settlements.map(({ date, creditedSurplusWon }) => [date, creditedSurplusWon]))
      .toEqual([
        ['2026-12-03', 1000],
        ['2026-12-04', 1000],
        ['2026-12-05', 1000],
      ])
    expect(await repository.list('savingsLedger')).toHaveLength(3)
    expect(await repository.list('notifications')).toHaveLength(3)
    const operations = await repository.list('financeOperations')
    expect(operations).toHaveLength(3)
    for (const date of ['2026-12-03', '2026-12-04', '2026-12-05']) {
      expect(operations).toContainEqual(expect.objectContaining({
        id: await systemFinanceOperationId('daily-settlement', date), status: 'completed',
      }))
    }
  })

  it('does not settle dates without any tracked finance start date', async () => {
    const repository = new IndexedDbSavingsRepository(`empty-catchup-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()

    await runSettlementCatchUp(repository, '2026-12-06T00:01:00+09:00')

    await expect(repository.list('settlements')).resolves.toEqual([])
  })

  it('commits one date and one operation when two connections race the same ID', async () => {
    const name = `settlement-operation-race-${crypto.randomUUID()}`
    const left = new IndexedDbSavingsRepository(name)
    const right = new IndexedDbSavingsRepository(name)
    repositories.push(left, right)
    await Promise.all([left.initialize(), right.initialize()])
    await seedDailyBudget(left)
    const now = '2026-12-06T00:01:00+09:00'
    const id = await systemFinanceOperationId('daily-settlement', '2026-12-05')
    await beginFinanceOperation(left, id, { kind: 'daily-settlement', date: '2026-12-05' }, now)
    let arrivals = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    for (const repo of [left, right]) {
      const commit = repo.commitIfRevision.bind(repo)
      let held = false
      vi.spyOn(repo, 'commitIfRevision').mockImplementation(async (operations, revision) => {
        if (!held && operations.some((item) => item.store === 'financeOperations' &&
          item.type === 'put' && item.value.status === 'completed')) {
          held = true
          if (++arrivals === 2) release()
          await barrier
        }
        await commit(operations, revision)
      })
    }
    await Promise.all([runSettlementCatchUp(left, now), runSettlementCatchUp(right, now)])
    expect(arrivals).toBe(2)
    expect(await left.list('settlements')).toHaveLength(1)
    expect(await left.list('savingsLedger')).toHaveLength(1)
    expect(await left.list('financeOperations')).toMatchObject([{ id, status: 'completed' }])
  })

  it('keeps a pending ID after an aborted commit and safely retries it', async () => {
    const repository = new IndexedDbSavingsRepository(`settlement-abort-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await seedDailyBudget(repository)
    const commit = repository.commitIfRevision.bind(repository)
    const spy = vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (operations.some((item) => item.store === 'financeOperations' &&
        item.type === 'put' && item.value.status === 'completed')) {
        await commit([...operations, { type: 'put', store: 'expenses', value: new Proxy({
          id: crypto.randomUUID(), name: 'invalid', amountWon: 1,
          occurredAt: '2026-12-05T00:00:00+09:00',
          createdAt: '2026-12-05T00:00:00+09:00', updatedAt: '2026-12-05T00:00:00+09:00',
        }, {}) }], revision)
      } else {
        await commit(operations, revision)
      }
    })
    const now = '2026-12-06T00:01:00+09:00'
    await expect(runSettlementCatchUp(repository, now)).rejects.toThrow()
    expect(await repository.list('settlements')).toEqual([])
    expect(await repository.list('savingsLedger')).toEqual([])
    expect(await repository.list('financeOperations')).toMatchObject([{ status: 'pending' }])
    spy.mockRestore()
    await runSettlementCatchUp(repository, now)
    expect(await repository.list('settlements')).toHaveLength(1)
    expect(await repository.list('savingsLedger')).toHaveLength(1)
    expect(await repository.list('financeOperations')).toMatchObject([{ status: 'completed' }])
  })

  it('does not recreate a completed settlement whose records disappeared', async () => {
    const repository = new IndexedDbSavingsRepository(`settlement-missing-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await seedDailyBudget(repository)
    const now = '2026-12-06T00:01:00+09:00'
    await runSettlementCatchUp(repository, now)
    const [settlement] = await repository.list('settlements')
    const [entry] = await repository.list('savingsLedger')
    await repository.commitIfRevision([
      { type: 'delete', store: 'settlements', id: settlement.id },
      { type: 'delete', store: 'savingsLedger', id: entry.id },
    ], (await repository.readSnapshot([])).revision)
    await expect(runSettlementCatchUp(repository, now)).rejects.toThrow(/완료 이력과 장부/)
    expect(await repository.list('settlements')).toEqual([])
    expect(await repository.list('savingsLedger')).toEqual([])
  })

  it('reports an uncertain outcome when both commit and verification fail', async () => {
    const repository = new IndexedDbSavingsRepository(`settlement-uncertain-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await seedDailyBudget(repository)
    const commit = repository.commitIfRevision.bind(repository)
    const read = repository.readSnapshot.bind(repository)
    let failed = false
    vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (operations.some((item) => item.store === 'financeOperations' &&
        item.type === 'put' && item.value.status === 'completed')) {
        failed = true
        throw new Error('commit failed')
      }
      await commit(operations, revision)
    })
    vi.spyOn(repository, 'readSnapshot').mockImplementation(async (stores) => {
      if (failed) throw new Error('verification failed')
      return read(stores)
    })
    try {
      await runSettlementCatchUp(repository, '2026-12-06T00:01:00+09:00')
      throw new Error('expected failure')
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('저장 결과를 확인하지 못했습니다')
      expect((error as Error).cause).toBeInstanceOf(AggregateError)
      expect(((error as Error).cause as AggregateError).errors.map((item: Error) => item.message))
        .toEqual(['commit failed', 'verification failed'])
    }
  })
})
