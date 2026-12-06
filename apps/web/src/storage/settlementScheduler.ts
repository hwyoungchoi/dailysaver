import {
  catchUpSettlements,
  createUuid,
  kstDateKeyFromInstant,
  nextDateKey,
  type FinanceState,
} from '../domain/finance'
import type { AppSettings, DateKey, ErrorLogRecord, StorageOperation } from '../domain/models'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationsForFinanceChange,
} from '../domain/notifications'
import { commitFinanceState, loadFinanceState } from './financeRepository'
import type { SavingsRepository } from './repository'

const SETTINGS_ID = 'app-settings'
const DEFAULT_BACKUP_PREFERENCES = {
  automaticEnabled: true,
  retentionCount: 30 as const,
  retentionDays: 30,
  retryIntervalMinutes: 60,
  automaticBackupFailures: 0,
  preferredCompressed: true,
  preferredEncrypted: true,
}

export interface DailySettlementScheduler {
  catchUp(now: string): Promise<FinanceState>
}

export class RepositorySettlementScheduler implements DailySettlementScheduler {
  private readonly repository: SavingsRepository

  constructor(repository: SavingsRepository) {
    this.repository = repository
  }

  catchUp(now: string): Promise<FinanceState> {
    return runSettlementCatchUp(this.repository, now)
  }
}

export async function runSettlementCatchUp(
  repository: SavingsRepository,
  now: string,
): Promise<FinanceState> {
  const [previous, storedSettings] = await Promise.all([
    loadFinanceState(repository),
    repository.get('settings', SETTINGS_ID),
  ])
  const settings = normalizeSettings(storedSettings)
  const today = kstDateKeyFromInstant(now)
  const firstDate = firstTrackedDate(previous, today)
  if (!firstDate || firstDate >= today) return previous

  const next = catchUpSettlements(previous, firstDate, now, createUuid)
  if (next === previous) return previous
  const newNotifications = notificationsForFinanceChange(
    previous,
    next,
    today,
    now,
    createUuid,
    settings,
  )
  const operations: StorageOperation[] = newNotifications.map((value) => ({
    type: 'put',
    store: 'notifications',
    value,
  }))
  await commitFinanceState(repository, previous, next, operations)
  return next
}

export async function logApplicationError(
  repository: SavingsRepository,
  operation: string,
  error: unknown,
  occurredAt: string,
): Promise<void> {
  const record: ErrorLogRecord = {
    id: createUuid(),
    operation,
    occurredAt,
    message: error instanceof Error ? error.message : '알 수 없는 오류',
  }
  await repository.commit([{ type: 'put', store: 'errorLogs', value: record }])
}

function firstTrackedDate(state: FinanceState, today: DateKey): DateKey | undefined {
  const candidates = [
    ...state.budgetRules.filter((rule) => !rule.deletedAt).map((rule) =>
      rule.kind === 'date' ? rule.date : rule.effectiveFrom,
    ),
    ...state.expenses
      .filter((expense) => !expense.deletedAt)
      .map((expense) => kstDateKeyFromInstant(expense.occurredAt)),
    ...state.settlements.map(({ date }) => date),
  ].filter((date) => date < today)
  if (candidates.length === 0) return undefined

  const start = candidates.sort()[0]
  let date = start
  while (date < today) {
    if (!state.settlements.some((settlement) => settlement.date === date)) return date
    date = nextDateKey(date)
  }
  return undefined
}

function normalizeSettings(settings: AppSettings | undefined): AppSettings {
  return {
    id: SETTINGS_ID,
    theme: settings?.theme ?? 'system',
    fontSize: settings?.fontSize ?? 'medium',
    ...settings,
    notifications: {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      ...settings?.notifications,
    },
    backupPreferences: {
      ...DEFAULT_BACKUP_PREFERENCES,
      ...settings?.backupPreferences,
    },
  }
}
