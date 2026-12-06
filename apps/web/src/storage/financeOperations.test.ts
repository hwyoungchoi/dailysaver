import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSavingsEntry, createUuid, getSavingsBalance, type FinanceState } from '../domain/finance'
import { executeFinanceOperation, beginFinanceOperation } from './financeOperations'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { loadFinanceState } from './financeRepository'

const now = '2026-12-06T12:00:00+09:00'
const repositories: IndexedDbSavingsRepository[] = []
async function open(name: string) {
  const repository = new IndexedDbSavingsRepository(name)
  repositories.push(repository)
  await repository.initialize()
  return repository
}
function deposit(amountWon: number) {
  return (state: FinanceState) => createSavingsEntry(state, {
    kind: 'manual-deposit', amountWon, occurredAt: now, recordedAt: now,
  }, createUuid)
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('durable finance operation primitive', () => {
  it('replays a completed result without recording the request or another deposit', async () => {
    const repository = await open(`operation-${crypto.randomUUID()}`)
    const id = createUuid()
    const request = { kind: 'deposit', amount: 1000, description: 'private description' }
    const first = await executeFinanceOperation(repository, id, request, now, deposit(1000))
    const repeated = await executeFinanceOperation(repository, id, request, now, deposit(1000))
    expect(repeated).toEqual(first)
    expect(JSON.stringify(await repository.list('financeOperations'))).not.toContain('private description')
    expect(getSavingsBalance((await loadFinanceState(repository)).savingsLedger)).toBe(1000)
    await expect(executeFinanceOperation(repository, id, { ...request, amount: 2000 }, now, deposit(2000)))
      .rejects.toThrow(/다른 요청/)
  })

  it('retries a pending operation with the same ID after reopening', async () => {
    const name = `operation-retry-${crypto.randomUUID()}`
    const repository = await open(name)
    const id = createUuid()
    const request = { kind: 'deposit', amount: 500 }
    await expect(executeFinanceOperation(repository, id, request, now, () => {
      throw new Error('injected failure')
    })).rejects.toThrow('injected failure')
    expect((await repository.get('financeOperations', id))?.status).toBe('pending')
    await repository.close()
    const reopened = await open(name)
    await executeFinanceOperation(reopened, id, request, now, deposit(500))
    expect(getSavingsBalance((await loadFinanceState(reopened)).savingsLedger)).toBe(500)
  })

  it('returns the saved result when the commit succeeds but its response is lost', async () => {
    const repository = await open(`operation-response-${crypto.randomUUID()}`)
    const id = createUuid()
    const request = { kind: 'deposit', amount: 600 }
    const commit = repository.commitIfRevision.bind(repository)
    vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      await commit(operations, revision)
      if (operations.some((operation) => operation.store === 'financeOperations' &&
          operation.type === 'put' && operation.value.status === 'completed')) {
        throw new Error('lost response')
      }
    })
    const result = await executeFinanceOperation(repository, id, request, now, deposit(600))
    expect(result.status).toBe('completed')
    expect(getSavingsBalance((await loadFinanceState(repository)).savingsLedger)).toBe(600)
  })

  it('rolls back both the ledger and completion record when the transaction aborts', async () => {
    const repository = await open(`operation-abort-${crypto.randomUUID()}`)
    const id = createUuid()
    const request = { kind: 'deposit', amount: 700 }
    const commit = repository.commitIfRevision.bind(repository)
    const spy = vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (operations.some((operation) => operation.store === 'financeOperations' &&
          operation.type === 'put' && operation.value.status === 'completed')) {
        await commit([...operations, {
          type: 'put', store: 'expenses', value: new Proxy({
            id: createUuid(), name: 'invalid', amountWon: 1,
            occurredAt: now, createdAt: now, updatedAt: now,
          }, {}),
        }], revision)
        return
      }
      await commit(operations, revision)
    })
    await expect(executeFinanceOperation(repository, id, request, now, deposit(700))).rejects.toThrow()
    expect(await repository.list('savingsLedger')).toEqual([])
    expect((await repository.get('financeOperations', id))?.status).toBe('pending')
    spy.mockRestore()
    await executeFinanceOperation(repository, id, request, now, deposit(700))
    expect(getSavingsBalance((await loadFinanceState(repository)).savingsLedger)).toBe(700)
  })

  it('serializes the same ID across two repository connections, but not distinct IDs', async () => {
    const name = `operation-tabs-${crypto.randomUUID()}`
    const left = await open(name)
    const right = await open(name)
    const id = createUuid()
    const request = { kind: 'deposit', amount: 1000 }
    await beginFinanceOperation(left, id, request, now)
    let arrivals = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    for (const repo of [left, right]) {
      const commit = repo.commitIfRevision.bind(repo)
      let first = true
      vi.spyOn(repo, 'commitIfRevision').mockImplementation(async (operations, revision) => {
        if (first) {
          first = false
          if (++arrivals === 2) release()
          await barrier
        }
        await commit(operations, revision)
      })
    }
    const [a, b] = await Promise.all([left, right].map((repo) =>
      executeFinanceOperation(repo, id, request, now, deposit(1000))))
    expect(a).toEqual(b)
    await executeFinanceOperation(left, createUuid(), request, now, deposit(1000))
    expect(getSavingsBalance((await loadFinanceState(right)).savingsLedger)).toBe(2000)
    expect(await right.list('financeOperations')).toHaveLength(2)
  })
})
