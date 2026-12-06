import {
  assertZonedDateTime,
  calculateLedgerBalances,
  kstDateKeyFromInstant,
  oneKstCalendarYearAfter,
  restoreExpense,
  type FinanceState,
  type IdFactory,
} from '../domain/finance'
import type {
  AppSettings,
  DailySettlement,
  ExpenseDeletionEvent,
  ExpenseDeletionEventType,
  ExpenseRecord,
  FinancialDeletionAuditRecord,
  NotificationRecord,
  OverdraftRecord,
  PermanentDeletionRecord,
  SavingsLedgerEntry,
  StorageOperation,
} from '../domain/models'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationPreferences,
} from '../domain/notifications'
import type { SavingsRepository } from './repository'

const DAY_MS = 24 * 60 * 60 * 1000
const SETTINGS_ID = 'app-settings'

export interface DeletionMaintenanceResult {
  remindersCreated: number
  expensesPurged: number
}

export function deletionEventId(
  cycleId: string,
  type: ExpenseDeletionEventType,
): string {
  return `expense-deletion:${cycleId}:${type}`
}

export function createExpenseDeletionEvent(
  expense: ExpenseRecord,
  type: ExpenseDeletionEventType,
  occurredAt: string,
): ExpenseDeletionEvent {
  if (!expense.deletedAt || !expense.permanentDeletionDueAt || !expense.deletionCycleId) {
    throw new Error(`삭제 수명주기 정보가 없는 지출 ${expense.id}입니다.`)
  }
  return {
    id: deletionEventId(expense.deletionCycleId, type),
    targetId: expense.id,
    deletionCycleId: expense.deletionCycleId,
    type,
    occurredAt,
    dueAt: expense.permanentDeletionDueAt,
    reason: expense.deletionReason,
  }
}

export async function runDeletionMaintenance(
  repository: SavingsRepository,
  now: string,
): Promise<DeletionMaintenanceResult> {
  assertZonedDateTime(now)
  const [expenses, events, notifications, settings, savingsLedger, settlements, overdrafts] =
    await Promise.all([
      repository.list('expenses'),
      repository.list('expenseDeletionEvents'),
      repository.list('notifications'),
      repository.get('settings', SETTINGS_ID),
      repository.list('savingsLedger'),
      repository.list('settlements'),
      repository.list('overdrafts'),
    ])
  const settingsWithDefaults: AppSettings = {
    id: SETTINGS_ID,
    theme: 'system',
    fontSize: 'medium',
    ...settings,
    notifications: {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      ...settings?.notifications,
    },
  }
  const notificationsEnabled = notificationPreferences(settingsWithDefaults)['permanent-deletion']
  const existingEventIds = new Set(events.map(({ id }) => id))
  const existingNotificationIds = new Set(notifications.map(({ id }) => id))
  const nowMs = Date.parse(now)
  let remindersCreated = 0
  let expensesPurged = 0

  for (const original of expenses) {
    const deletedAt = original.deletedAt
    if (!deletedAt) continue
    const expense = withRetentionMetadata(original)
    const dueAt = expense.permanentDeletionDueAt
    if (!dueAt) {
      throw new Error(`지출 ${expense.id}의 영구 삭제 예정일을 계산하지 못했습니다.`)
    }
    if (
      expense.permanentDeletionDueAt !== original.permanentDeletionDueAt ||
      expense.deletionCycleId !== original.deletionCycleId ||
      expense.deletionReason !== original.deletionReason
    ) {
      await repository.commit([{ type: 'put', store: 'expenses', value: expense }])
    }

    const deletedEvent = createExpenseDeletionEvent(expense, 'deleted', deletedAt)
    if (!existingEventIds.has(deletedEvent.id)) {
      await repository.commit([{ type: 'put', store: 'expenseDeletionEvents', value: deletedEvent }])
      existingEventIds.add(deletedEvent.id)
    }
    if (expense.permanentDeletionCancelledAt) continue

    const dueMs = Date.parse(dueAt)
    if (dueMs > nowMs && notificationsEnabled) {
      for (const reminder of [
        { days: 30, type: 'reminder-30-day' as const },
        { days: 7, type: 'reminder-7-day' as const },
      ]) {
        if (nowMs < dueMs - reminder.days * DAY_MS) continue
        const event = createExpenseDeletionEvent(expense, reminder.type, now)
        const notificationId = `deletion-notice:${expense.deletionCycleId}:${reminder.days}`
        if (existingEventIds.has(event.id) || existingNotificationIds.has(notificationId)) continue
        const daysRemaining = Math.ceil((dueMs - nowMs) / DAY_MS)
        const notification: NotificationRecord = {
          id: notificationId,
          type: 'permanent-deletion',
          title: `삭제된 지출이 ${reminder.days}일 후 영구 삭제돼요`,
          message: `${expense.name} · 예정일 ${kstDateKeyFromInstant(dueAt)} · 영구 삭제를 취소하려면 설정의 삭제 관리에서 취소할 수 있어요.`,
          createdAt: now,
          route: 'settings',
          sourceId: event.id,
          details: {
            expenseId: expense.id,
            dueAt: kstDateKeyFromInstant(dueAt),
            daysRemaining,
            action: '삭제 관리에서 영구 삭제 취소',
          },
        }
        await repository.commit([
          { type: 'put', store: 'expenseDeletionEvents', value: event },
          { type: 'put', store: 'notifications', value: notification },
        ])
        existingEventIds.add(event.id)
        existingNotificationIds.add(notificationId)
        remindersCreated += 1
      }
    }

    if (dueMs <= nowMs) {
      const current = await repository.get('expenses', expense.id)
      if (!current?.deletedAt || current.permanentDeletionCancelledAt) continue
      const currentWithMetadata = withRetentionMetadata(current)
      const currentDueAt = currentWithMetadata.permanentDeletionDueAt
      if (!currentDueAt || Date.parse(currentDueAt) > nowMs) continue
      try {
        await permanentlyDeleteExpense(
          repository,
          currentWithMetadata,
          now,
          savingsLedger,
          settlements,
          overdrafts,
        )
        expensesPurged += 1
      } catch (error) {
        const [remaining, audit] = await Promise.all([
          repository.get('expenses', expense.id),
          repository.get(
            'financialDeletionAudits',
            `financial-deletion-audit:${currentWithMetadata.deletionCycleId}`,
          ),
        ])
        if (!remaining && audit) continue
        if (remaining?.permanentDeletionCancelledAt) continue
        throw error
      }
    }
  }
  return { remindersCreated, expensesPurged }
}

export async function cancelScheduledExpenseDeletion(
  repository: SavingsRepository,
  expenseId: string,
  now: string,
): Promise<void> {
  await cancelScheduledExpenseDeletions(repository, [expenseId], now)
}

export async function cancelScheduledExpenseDeletions(
  repository: SavingsRepository,
  expenseIds: readonly string[],
  now: string,
): Promise<void> {
  assertZonedDateTime(now)
  const expenses = await Promise.all(expenseIds.map((id) => repository.get('expenses', id)))
  const updatedExpenses: ExpenseRecord[] = []
  for (const expense of expenses) {
    if (!expense?.deletedAt) throw new Error('삭제된 지출을 찾지 못했습니다.')
    const normalized = withRetentionMetadata(expense)
    if (normalized.permanentDeletionCancelledAt) {
      throw new Error(`${expense.name}의 영구 삭제 예정은 이미 취소됐습니다.`)
    }
    updatedExpenses.push({
      ...normalized,
      permanentDeletionCancelledAt: now,
      updatedAt: now,
    })
  }
  const operations: StorageOperation[] = updatedExpenses.flatMap((expense) => {
    const cancellationEvent = createExpenseDeletionEvent(
      expense,
      'permanent-deletion-cancelled',
      now,
    )
    return [
      {
        type: 'assert-matches' as const,
        store: 'expenses' as const,
        id: expense.id,
        expected: {
          deletedAt: expense.deletedAt,
          permanentDeletionDueAt: expense.permanentDeletionDueAt,
          deletionCycleId: expense.deletionCycleId,
          permanentDeletionCancelledAt: undefined,
        },
      },
      {
        type: 'assert-absent' as const,
        store: 'expenseDeletionEvents' as const,
        id: cancellationEvent.id,
      },
      { type: 'put' as const, store: 'expenses' as const, value: expense },
      {
        type: 'add' as const,
        store: 'expenseDeletionEvents' as const,
        value: cancellationEvent,
      },
    ]
  })
  if (operations.length) await repository.commit(operations)
}

export function restoreExpenseState(
  state: FinanceState,
  expenseId: string,
  now: string,
  idFactory: IdFactory,
): FinanceState {
  return restoreExpense(state, expenseId, now, idFactory)
}

function withRetentionMetadata(expense: ExpenseRecord): ExpenseRecord {
  if (!expense.deletedAt) return expense
  return {
    ...expense,
    permanentDeletionDueAt:
      expense.permanentDeletionDueAt ?? oneKstCalendarYearAfter(expense.deletedAt),
    deletionCycleId: expense.deletionCycleId ?? `${expense.id}:${expense.deletedAt}`,
    deletionReason: expense.deletionReason ?? 'legacy-soft-delete',
  }
}

async function permanentlyDeleteExpense(
  repository: SavingsRepository,
  expense: ExpenseRecord,
  now: string,
  ledgerEntries: SavingsLedgerEntry[],
  settlements: DailySettlement[],
  overdrafts: OverdraftRecord[],
): Promise<void> {
  const expenseDate = kstDateKeyFromInstant(expense.occurredAt)
  const settlementIds = settlements
    .filter((settlement) => settlement.date === expenseDate)
    .map(({ id }) => id)
  const settlementIdSet = new Set(settlementIds)
  calculateLedgerBalances(ledgerEntries)
  const linkedLedgerEntryIds = ledgerEntries
    .filter((entry) => entry.settlementId && settlementIdSet.has(entry.settlementId))
    .map(({ id }) => id)
  const settlementEntryIds = new Set(
    settlements
      .map(({ surplusEntryId }) => surplusEntryId)
      .filter((id): id is string => Boolean(id)),
  )
  for (const overdraft of overdrafts) {
    if (settlementIdSet.has(overdraft.settlementId) && overdraft.settlementEntryId) {
      settlementEntryIds.add(overdraft.settlementEntryId)
    }
  }
  const ledgerIds = new Set(ledgerEntries.map(({ id }) => id))
  if ([...settlementEntryIds].some((id) => !ledgerIds.has(id))) {
    throw new Error(`지출 ${expense.id}과 연결된 저축 장부가 누락되어 영구 삭제를 중단했습니다.`)
  }

  const tombstones = await repository.list('permanentDeletionIds')
  const currentTombstone = tombstones.find(
    (record) => record.store === 'expenses' && record.targetId === expense.id,
  )
  const cycleId = expense.deletionCycleId
  if (!cycleId || !expense.permanentDeletionDueAt || !expense.deletedAt) {
    throw new Error(`지출 ${expense.id}의 삭제 예정 정보가 유효하지 않습니다.`)
  }
  const auditId = `financial-deletion-audit:${cycleId}`
  if (await repository.get('financialDeletionAudits', auditId)) {
    throw new Error(`지출 ${expense.id}의 감사 기록이 이미 있어 중복 영구 삭제를 막았습니다.`)
  }
  const tombstone: PermanentDeletionRecord = {
    id: currentTombstone?.id ?? `permanent-deletion:expenses:${expense.id}`,
    store: 'expenses',
    targetId: expense.id,
    deletedAt: now,
    restorationExceptionAt: currentTombstone?.restorationExceptionAt,
  }
  const audit: FinancialDeletionAuditRecord = {
    id: auditId,
    targetId: expense.id,
    amountWon: expense.amountWon,
    occurredAt: expense.occurredAt,
    deletedAt: expense.deletedAt,
    dueAt: expense.permanentDeletionDueAt,
    reason: expense.deletionReason ?? 'user-requested',
    settlementIds,
    linkedLedgerEntryIds,
  }
  const event = createExpenseDeletionEvent(expense, 'permanently-deleted', now)
  const operations: StorageOperation[] = [
    {
      type: 'assert-matches',
      store: 'expenses',
      id: expense.id,
      expected: {
        deletedAt: expense.deletedAt,
        permanentDeletionDueAt: expense.permanentDeletionDueAt,
        deletionCycleId: expense.deletionCycleId,
        permanentDeletionCancelledAt: undefined,
      },
    },
    {
      type: 'assert-absent',
      store: 'expenseDeletionEvents',
      id: deletionEventId(cycleId, 'permanent-deletion-cancelled'),
    },
    { type: 'put', store: 'permanentDeletionIds', value: tombstone },
    { type: 'add', store: 'financialDeletionAudits', value: audit },
    { type: 'put', store: 'expenseDeletionEvents', value: event },
    { type: 'delete', store: 'expenses', id: expense.id },
  ]
  await repository.commit(operations)
}

