import {
  assertZonedDateTime,
  calculateLedgerBalances,
  createUuid,
  getSavingsBalance,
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
  FinanceOperationRecord,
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
import { RevisionConflictError, type SavingsRepository } from './repository'
import { BACKUP_SCHEMA_STORES } from './backupMigrations'
import { assertSystemFinanceOperation, beginFinanceOperation, completeFinanceOperation, completedSystemFinanceOperation, operationFromSnapshot, systemFinanceOperationId } from './financeOperations'
import { readFinanceSnapshot } from './financeRepository'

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
  for (let attempt = 0; ; attempt++) {
    try {
      return await deletionMaintenanceAttempt(repository, now)
    } catch (error) {
      if (!(error instanceof RevisionConflictError) || attempt === 2) throw error
    }
  }
}

async function deletionMaintenanceAttempt(
  repository: SavingsRepository,
  now: string,
): Promise<DeletionMaintenanceResult> {
  const { records, revision } = await repository.readSnapshot(BACKUP_SCHEMA_STORES)
  const { expenses, notifications, savingsLedger, settlements, overdrafts } = records
  const events = records.expenseDeletionEvents
  const settings = records.settings.find(({ id }) => id === SETTINGS_ID)
  const operations: StorageOperation[] = []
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
  const operationsById = new Map(records.financeOperations.map((item) => [item.id, item]))
  const tombstonesByTarget = new Map(records.permanentDeletionIds
    .filter((item) => item.store === 'expenses').map((item) => [item.targetId, item]))
  const auditsById = new Map(records.financialDeletionAudits.map((item) => [item.id, item]))
  const expensesById = new Map(expenses.map((item) => [item.id, item]))
  for (const event of events.filter((item) => item.type === 'permanently-deleted')) {
    const kind = 'permanent-expense-deletion'
    const id = await systemFinanceOperationId(kind, event.deletionCycleId)
    const operation = operationsById.get(id)
    if (!operation) continue
    await assertSystemFinanceOperation(operation, { kind, cycleId: event.deletionCycleId })
    const tombstone = tombstonesByTarget.get(event.targetId)
    const audit = auditsById.get(`financial-deletion-audit:${event.deletionCycleId}`)
    const expense = expensesById.get(event.targetId)
    if (!tombstone || !audit || audit.targetId !== event.targetId ||
        (expense && (!tombstone.restorationExceptionAt || expense.deletionCycleId === event.deletionCycleId))) {
      throw new Error(`영구 삭제 작업 ${id}의 삭제 이력과 감사 기록이 일치하지 않습니다.`)
    }
  }
  const systemIds = new Set<string>()
  async function recordSystemOperation(kind: string, cycleId: string): Promise<void> {
    const id = await systemFinanceOperationId(kind, cycleId)
    if (systemIds.has(id) || BACKUP_SCHEMA_STORES.some((store) => records[store].some((item) => item.id === id))) {
      throw new Error(`삭제 유지보수 작업 ${id}의 이력이 이미 존재하거나 다른 데이터와 충돌합니다. 결과를 확인해 주세요.`)
    }
    systemIds.add(id)
    operations.push({
      type: 'add', store: 'financeOperations',
      value: await completedSystemFinanceOperation(id, { kind, cycleId }, now, getSavingsBalance(savingsLedger)),
    })
  }

  for (const original of expenses) {
    const deletedAt = original.deletedAt
    if (!deletedAt) continue
    const expense = withRetentionMetadata(original)
    const dueAt = expense.permanentDeletionDueAt
    if (!dueAt || !expense.deletionCycleId) {
      throw new Error(`지출 ${expense.id}의 영구 삭제 예정일을 계산하지 못했습니다.`)
    }
    if (
      expense.permanentDeletionDueAt !== original.permanentDeletionDueAt ||
      expense.deletionCycleId !== original.deletionCycleId ||
      expense.deletionReason !== original.deletionReason
    ) {
      operations.push({ type: 'put', store: 'expenses', value: expense })
    }

    const deletedEvent = createExpenseDeletionEvent(expense, 'deleted', deletedAt)
    if (!existingEventIds.has(deletedEvent.id)) {
      operations.push({ type: 'put', store: 'expenseDeletionEvents', value: deletedEvent })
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
        await recordSystemOperation(reminder.type, expense.deletionCycleId)
        operations.push(
          { type: 'put', store: 'expenseDeletionEvents', value: event },
          { type: 'put', store: 'notifications', value: notification },
        )
        existingEventIds.add(event.id)
        existingNotificationIds.add(notificationId)
        remindersCreated += 1
      }
    }

    if (dueMs <= nowMs) {
      await recordSystemOperation('permanent-expense-deletion', expense.deletionCycleId)
      for (const notification of notifications) {
        if (notification.type === 'permanent-deletion' &&
            (notification.details?.expenseId === expense.id ||
             notification.id === `deletion-notice:${expense.deletionCycleId}:30` ||
             notification.id === `deletion-notice:${expense.deletionCycleId}:7`)) {
          operations.push({
            type: 'put', store: 'notifications', value: {
              ...notification,
              message: `영구 삭제된 지출 · 예정일 ${kstDateKeyFromInstant(dueAt)}`,
            },
          })
        }
      }
      operations.push(...permanentlyDeleteExpense(
        expense, now, savingsLedger, settlements, overdrafts,
        records.permanentDeletionIds, records.financialDeletionAudits,
      ))
      expensesPurged += 1
    }
  }
  if (operations.length) await repository.commitIfRevision(operations, revision)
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
  operationId = createUuid(),
): Promise<void> {
  assertZonedDateTime(now)
  const operation = await beginFinanceOperation(repository, operationId, {
    kind: 'cancel-scheduled-expense-deletions', expenseIds: [...expenseIds],
  }, now)
  for (let attempt = 0; ; attempt++) {
    try {
      await cancelDeletionAttempt(repository, expenseIds, now, operation)
      return
    } catch (error) {
      if (!(error instanceof RevisionConflictError) || attempt === 2) throw error
    }
  }
}

async function cancelDeletionAttempt(
  repository: SavingsRepository,
  expenseIds: readonly string[],
  now: string,
  operation: FinanceOperationRecord,
): Promise<void> {
  const snapshot = await readFinanceSnapshot(repository)
  const existing = operationFromSnapshot(snapshot, operation)
  if (existing.status === 'completed') {
    if (existing.resultNeedsReview) throw new Error('영구 삭제 취소 결과의 장부 확인이 필요합니다.')
    return
  }
  const expenses = expenseIds.map((id) => snapshot.state.expenses.find((expense) => expense.id === id))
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
  if (!operations.length) throw new Error('영구 삭제 취소 대상이 없습니다.')
  const updatedById = new Map(updatedExpenses.map((expense) => [expense.id, expense]))
  const next = {
    ...snapshot.state,
    expenses: snapshot.state.expenses.map((expense) => updatedById.get(expense.id) ?? expense),
  }
  operations.push({ type: 'put', store: 'financeOperations', value: completeFinanceOperation(snapshot, next, operation) })
  await repository.commitIfRevision(operations, snapshot.revision)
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

function permanentlyDeleteExpense(
  expense: ExpenseRecord,
  now: string,
  ledgerEntries: SavingsLedgerEntry[],
  settlements: DailySettlement[],
  overdrafts: OverdraftRecord[],
  tombstones: PermanentDeletionRecord[],
  audits: FinancialDeletionAuditRecord[],
): StorageOperation[] {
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

  const currentTombstone = tombstones.find(
    (record) => record.store === 'expenses' && record.targetId === expense.id,
  )
  const cycleId = expense.deletionCycleId
  if (!cycleId || !expense.permanentDeletionDueAt || !expense.deletedAt) {
    throw new Error(`지출 ${expense.id}의 삭제 예정 정보가 유효하지 않습니다.`)
  }
  const auditId = `financial-deletion-audit:${cycleId}`
  if (audits.some(({ id }) => id === auditId)) {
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
  return operations
}

