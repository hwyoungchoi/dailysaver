import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExpenseRecord, StorageOperation } from '../domain/models'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../domain/notifications'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  cancelScheduledExpenseDeletion,
  cancelScheduledExpenseDeletions,
  runDeletionMaintenance,
} from './deletionLifecycle'
import { systemFinanceOperationId } from './financeOperations'

const repositories: IndexedDbSavingsRepository[] = []

function expense(
  id: string,
  deletedAt: string,
  dueAt: string,
): ExpenseRecord {
  return {
    id,
    name: `테스트 지출 ${id}`,
    amountWon: 1500,
    occurredAt: '2025-12-01T10:00:00+09:00',
    createdAt: '2025-12-01T10:00:00+09:00',
    updatedAt: deletedAt,
    deletedAt,
    permanentDeletionDueAt: dueAt,
    deletionCycleId: `${id}:${deletedAt}`,
    deletionReason: 'test',
  }
}

async function createRepository(): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`deletion-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  await repository.commit([{
    type: 'put',
    store: 'settings',
    value: {
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      notifications: { ...DEFAULT_NOTIFICATION_PREFERENCES, 'permanent-deletion': true },
    },
  }])
  return repository
}

async function seed(repository: IndexedDbSavingsRepository, operations: StorageOperation[]) {
  const { revision } = await repository.readSnapshot([])
  await repository.commitIfRevision(operations, revision)
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('deleted expense maintenance', () => {
  it('recomputes purge audits when expense and ledger data change before commit', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000011',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    const commit = repository.commitIfRevision.bind(repository)
    let injected = false
    repository.commitIfRevision = async (operations, revision) => {
      if (!injected && operations.some((op) => op.type === 'delete' && op.store === 'expenses')) {
        injected = true
        await commit([
          { type: 'put', store: 'expenses', value: { ...deleted, amountWon: 2300 } },
          { type: 'put', store: 'settlements', value: {
            id: 'settlement', date: '2025-12-01', status: 'completed',
            budgetAmountWon: 3000, budgetType: 'base', budgetConfigured: true,
            totalExpensesWon: 2300, remainingBudgetWon: 700, overrunAmountWon: 0,
            settledAt: deleted.deletedAt!, creditedSurplusWon: 700, surplusEntryId: 'ledger',
          } },
          { type: 'put', store: 'savingsLedger', value: {
            id: 'ledger', kind: 'daily-surplus', amountWon: 700,
            occurredAt: deleted.deletedAt!, recordedAt: deleted.deletedAt!, sequence: 1,
            settlementId: 'settlement',
          } },
        ], (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision)
    }
    await runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00')
    expect(await repository.list('financialDeletionAudits')).toMatchObject([{
      amountWon: 2300, settlementIds: ['settlement'], linkedLedgerEntryIds: ['ledger'],
    }])
    expect(await repository.get('expenses', deleted.id)).toBeUndefined()
  })

  it('recomputes cancellation without overwriting an intervening expense edit', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000012',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    const commit = repository.commitIfRevision.bind(repository)
    let injected = false
    repository.commitIfRevision = async (operations, revision) => {
      if (!injected) {
        injected = true
        await commit([{ type: 'put', store: 'expenses', value: { ...deleted, name: 'edited' } }],
          (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision)
    }
    await cancelScheduledExpenseDeletion(repository, deleted.id, '2026-11-20T10:00:00+09:00')
    expect(await repository.get('expenses', deleted.id)).toMatchObject({
      name: 'edited', permanentDeletionCancelledAt: '2026-11-20T10:00:00+09:00',
    })
  })

  it('creates each due reminder once and does not create reminders when disabled', async () => {
    const repository = await createRepository()
    const thirtyDay = expense(
      '00000000-0000-4000-8000-000000000001',
      '2025-12-01T10:00:00+09:00',
      '2026-12-01T10:00:00+09:00',
    )
    const sevenDay = expense(
      '00000000-0000-4000-8000-000000000002',
      '2025-12-08T10:00:00+09:00',
      '2026-12-08T10:00:00+09:00',
    )
    await seed(repository, [
      { type: 'put', store: 'expenses', value: thirtyDay },
      { type: 'put', store: 'expenses', value: sevenDay },
    ])

    await expect(
      runDeletionMaintenance(repository, '2026-11-01T10:00:00+09:00'),
    ).resolves.toMatchObject({ remindersCreated: 1, expensesPurged: 0 })
    await expect(
      runDeletionMaintenance(repository, '2026-11-08T10:00:00+09:00'),
    ).resolves.toMatchObject({ remindersCreated: 1, expensesPurged: 0 })
    await expect(
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
    ).resolves.toMatchObject({ remindersCreated: 1, expensesPurged: 1 })
    await expect(
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
    ).resolves.toMatchObject({ remindersCreated: 0, expensesPurged: 0 })

    const events = await repository.list('expenseDeletionEvents')
    expect(events.filter(({ type }) => type === 'reminder-30-day')).toHaveLength(2)
    expect(events.filter(({ type }) => type === 'reminder-7-day')).toHaveLength(1)
    expect(await repository.get('expenses', thirtyDay.id)).toBeUndefined()
    expect(await repository.get('expenses', sevenDay.id)).toBeDefined()

    const disabled = await createRepository()
    await seed(disabled, [
      {
        type: 'put',
        store: 'settings',
        value: {
          id: 'app-settings',
          theme: 'system',
          fontSize: 'medium',
          notifications: {
            ...DEFAULT_NOTIFICATION_PREFERENCES,
            'permanent-deletion': false,
          },
        },
      },
      {
        type: 'put',
        store: 'expenses',
        value: expense(
          '00000000-0000-4000-8000-000000000003',
          '2025-12-01T10:00:00+09:00',
          '2026-12-01T10:00:00+09:00',
        ),
      },
    ])
    await expect(
      runDeletionMaintenance(disabled, '2026-11-01T10:00:00+09:00'),
    ).resolves.toMatchObject({ remindersCreated: 0 })
    await expect(disabled.list('notifications')).resolves.toEqual([])
  })

  it('keeps the original expense when the atomic permanent-delete commit fails', async () => {
    const repository = await createRepository()
    const dueExpense = expense(
      '00000000-0000-4000-8000-000000000004',
      '2025-12-01T10:00:00+09:00',
      '2026-12-01T10:00:00+09:00',
    )
    await seed(repository, [{ type: 'put', store: 'expenses', value: dueExpense }])
    const commit = repository.commitIfRevision.bind(repository)
    repository.commitIfRevision = async (operations, revision) => {
      if (operations.some((operation) =>
        operation.type === 'delete' &&
        operation.store === 'expenses' &&
        operation.id === dueExpense.id,
      )) {
        throw new Error('injected purge failure')
      }
      await commit(operations, revision)
    }

    await expect(
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
    ).rejects.toThrow('injected purge failure')
    await expect(repository.get('expenses', dueExpense.id)).resolves.toMatchObject({
      name: dueExpense.name,
    })
    await expect(repository.list('permanentDeletionIds')).resolves.toEqual([])
    await expect(repository.list('financialDeletionAudits')).resolves.toEqual([])
    await expect(repository.list('financeOperations')).resolves.toEqual([])
  })

  it('atomically records a deterministic purge ID without storing the expense name', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000022',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    await runDeletionMaintenance(repository, '2026-11-25T10:00:00+09:00')
    expect(JSON.stringify(await repository.list('notifications'))).toContain(deleted.name)
    const now = '2026-12-01T10:00:00+09:00'
    await runDeletionMaintenance(repository, now)
    await runDeletionMaintenance(repository, now)
    const records = await repository.list('financeOperations')
    const id = await systemFinanceOperationId('permanent-expense-deletion', deleted.deletionCycleId!)
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ id, status: 'completed' })]))
    expect(JSON.stringify(records)).not.toContain(deleted.name)
    expect(JSON.stringify(await repository.list('notifications'))).not.toContain(deleted.name)
    expect(await repository.get('expenses', deleted.id)).toBeUndefined()
    expect(await repository.list('permanentDeletionIds')).toHaveLength(1)
    expect(await repository.list('financialDeletionAudits')).toHaveLength(1)
  })

  it('serializes competing purge transactions and records one completed operation', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000023',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    let arrivals = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const commit = repository.commitIfRevision.bind(repository)
    vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (operations.some((item) => item.type === 'delete' && item.store === 'expenses')) {
        if (++arrivals === 2) release()
        await barrier
      }
      await commit(operations, revision)
    })
    const now = '2026-12-01T10:00:00+09:00'
    const results = await Promise.all([
      runDeletionMaintenance(repository, now), runDeletionMaintenance(repository, now),
    ])
    expect(arrivals).toBe(2)
    expect(results.reduce((sum, result) => sum + result.expensesPurged, 0)).toBe(1)
    expect(await repository.list('financeOperations')).toHaveLength(1)
    expect(await repository.list('financialDeletionAudits')).toHaveLength(1)
    expect(await repository.list('permanentDeletionIds')).toHaveLength(1)
    expect(await repository.get('expenses', deleted.id)).toBeUndefined()
  })

  it('rolls back the purge and operation together on transaction abort', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000024',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    const commit = repository.commitIfRevision.bind(repository)
    const spy = vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (operations.some((item) => item.type === 'delete' && item.store === 'expenses')) {
        await commit([...operations, { type: 'put', store: 'expenses', value: new Proxy(deleted, {}) }], revision)
      } else {
        await commit(operations, revision)
      }
    })
    const now = '2026-12-01T10:00:00+09:00'
    await expect(runDeletionMaintenance(repository, now)).rejects.toThrow()
    expect(await repository.get('expenses', deleted.id)).toEqual(deleted)
    expect(await repository.list('financeOperations')).toEqual([])
    expect(await repository.list('permanentDeletionIds')).toEqual([])
    expect(await repository.list('financialDeletionAudits')).toEqual([])
    spy.mockRestore()
    await runDeletionMaintenance(repository, now)
    expect(await repository.get('expenses', deleted.id)).toBeUndefined()
    expect(await repository.list('financeOperations')).toHaveLength(1)
  })

  it('replays scheduled deletion cancellation with the same ID and rejects different inputs', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000025',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    const id = crypto.randomUUID()
    const now = '2026-11-20T10:00:00+09:00'
    await cancelScheduledExpenseDeletions(repository, [deleted.id], now, id)
    await cancelScheduledExpenseDeletions(repository, [deleted.id], now, id)
    await expect(cancelScheduledExpenseDeletions(repository, [crypto.randomUUID()], now, id))
      .rejects.toThrow(/다른 요청/)
    expect(await repository.list('financeOperations')).toMatchObject([{ id, status: 'completed' }])
    expect((await repository.list('expenseDeletionEvents')).filter((event) =>
      event.type === 'permanent-deletion-cancelled')).toHaveLength(1)
  })

  it('stops rather than recreating missing audit data for a completed purge', async () => {
    const repository = await createRepository()
    const deleted = expense('00000000-0000-4000-8000-000000000026',
      '2025-12-01T10:00:00+09:00', '2026-12-01T10:00:00+09:00')
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])
    const now = '2026-12-01T10:00:00+09:00'
    await runDeletionMaintenance(repository, now)
    const [audit] = await repository.list('financialDeletionAudits')
    await seed(repository, [{ type: 'delete', store: 'financialDeletionAudits', id: audit.id }])
    await expect(runDeletionMaintenance(repository, now)).rejects.toThrow(/감사 기록이 일치하지 않습니다/)
    expect(await repository.list('financialDeletionAudits')).toEqual([])
    expect(await repository.list('permanentDeletionIds')).toHaveLength(1)
  })

  it('cancels the purge without restoring the soft-deleted transaction', async () => {
    const repository = await createRepository()
    const deleted = expense(
      '00000000-0000-4000-8000-000000000006',
      '2025-12-01T10:00:00+09:00',
      '2026-12-01T10:00:00+09:00',
    )
    await seed(repository, [{ type: 'put', store: 'expenses', value: deleted }])

    await cancelScheduledExpenseDeletion(
      repository,
      deleted.id,
      '2026-11-20T10:00:00+09:00',
    )
    await expect(
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
    ).resolves.toMatchObject({ expensesPurged: 0 })
    await expect(repository.get('expenses', deleted.id)).resolves.toMatchObject({
      deletedAt: deleted.deletedAt,
      permanentDeletionCancelledAt: '2026-11-20T10:00:00+09:00',
    })
    await expect(repository.list('permanentDeletionIds')).resolves.toEqual([])
    await expect(repository.list('expenseDeletionEvents')).resolves.toContainEqual(
      expect.objectContaining({ type: 'permanent-deletion-cancelled', targetId: deleted.id }),
    )
  })

  it('does not resurrect or purge a transaction when cancellation races with maintenance', async () => {
    const repository = await createRepository()
    const dueExpense = expense(
      '00000000-0000-4000-8000-000000000005',
      '2025-12-01T10:00:00+09:00',
      '2026-12-01T10:00:00+09:00',
    )
    await seed(repository, [{ type: 'put', store: 'expenses', value: dueExpense }])

    await Promise.allSettled([
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
      cancelScheduledExpenseDeletion(
        repository,
        dueExpense.id,
        '2026-12-01T10:00:00+09:00',
      ),
    ])

    const remaining = await repository.get('expenses', dueExpense.id)
    const tombstones = await repository.list('permanentDeletionIds')
    const audits = await repository.list('financialDeletionAudits')
    if (remaining) {
      expect(remaining.permanentDeletionCancelledAt).toBeDefined()
      expect(tombstones).toEqual([])
      expect(audits).toEqual([])
    } else {
      expect(tombstones).toContainEqual(
        expect.objectContaining({ store: 'expenses', targetId: dueExpense.id }),
      )
      expect(audits).toContainEqual(
        expect.objectContaining({ targetId: dueExpense.id }),
      )
    }
  })
})
