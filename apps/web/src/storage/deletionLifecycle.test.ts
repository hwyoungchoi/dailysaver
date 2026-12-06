import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExpenseRecord } from '../domain/models'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../domain/notifications'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  cancelScheduledExpenseDeletion,
  runDeletionMaintenance,
} from './deletionLifecycle'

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

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('deleted expense maintenance', () => {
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
    await repository.commit([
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
    await disabled.commit([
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
    await repository.commit([{ type: 'put', store: 'expenses', value: dueExpense }])
    const commit = repository.commit.bind(repository)
    repository.commit = async (operations) => {
      if (operations.some((operation) =>
        operation.type === 'delete' &&
        operation.store === 'expenses' &&
        operation.id === dueExpense.id,
      )) {
        throw new Error('injected purge failure')
      }
      await commit(operations)
    }

    await expect(
      runDeletionMaintenance(repository, '2026-12-01T10:00:00+09:00'),
    ).rejects.toThrow('injected purge failure')
    await expect(repository.get('expenses', dueExpense.id)).resolves.toMatchObject({
      name: dueExpense.name,
    })
    await expect(repository.list('permanentDeletionIds')).resolves.toEqual([])
    await expect(repository.list('financialDeletionAudits')).resolves.toEqual([])
  })

  it('cancels the purge without restoring the soft-deleted transaction', async () => {
    const repository = await createRepository()
    const deleted = expense(
      '00000000-0000-4000-8000-000000000006',
      '2025-12-01T10:00:00+09:00',
      '2026-12-01T10:00:00+09:00',
    )
    await repository.commit([{ type: 'put', store: 'expenses', value: deleted }])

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
    await repository.commit([{ type: 'put', store: 'expenses', value: dueExpense }])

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
