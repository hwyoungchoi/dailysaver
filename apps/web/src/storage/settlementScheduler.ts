import {
  createUuid,
  kstDateKeyFromInstant,
  nextDateKey,
  settleDay,
  type FinanceState,
} from '../domain/finance'
import type { AppSettings, DateKey, ErrorLogRecord, StorageOperation } from '../domain/models'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationsForFinanceChange,
} from '../domain/notifications'
import {
  commitFinanceSnapshot,
  MAX_FINANCE_ATTEMPTS,
  readFinanceSnapshot,
} from './financeRepository'
import { RevisionConflictError, type SavingsRepository } from './repository'
import { beginFinanceOperation, completeFinanceOperation, operationFromSnapshot, systemFinanceOperationId } from './financeOperations'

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
  const today = kstDateKeyFromInstant(now)
  for (;;) {
    const initial = await readFinanceSnapshot(repository)
    const date = firstTrackedDate(initial.state, today)
    if (!date) return initial.state
    const id = await systemFinanceOperationId('daily-settlement', date)
    const operation = await beginFinanceOperation(repository, id, { kind: 'daily-settlement', date }, now)
    let committed = false
    for (let attempt = 0; attempt < MAX_FINANCE_ATTEMPTS; attempt += 1) {
      const snapshot = await readFinanceSnapshot(repository)
      const current = operationFromSnapshot(snapshot, operation)
      if (current.status === 'completed') {
        if (current.resultNeedsReview || !snapshot.state.settlements.some((settlement) => settlement.date === date)) {
          throw new Error(`${date} 정산 작업 ${id}의 완료 이력과 장부를 확인해 주세요. 재정산하지 않았습니다.`)
        }
        committed = true
        break
      }
      const firstDate = firstTrackedDate(snapshot.state, today)
      if (firstDate && firstDate < date) break
      const previous = snapshot.state
      const next = settleDay(previous, date, now, createUuid)
      const settlement = next.settlements.find((item) => item.date === date)
      if (!settlement) throw new Error(`${date} 정산 결과를 찾지 못했습니다.`)
      const completed = completeFinanceOperation(snapshot, next, operation)
      if (!completed.result) throw new Error(`${date} 정산 작업 결과를 생성하지 못했습니다.`)
      if (!completed.result.records.some((record) => record.store === 'settlements' && record.id === settlement.id)) {
        completed.result.records.push({ store: 'settlements', id: settlement.id })
      }
      const notifications = next === previous ? [] : notificationsForFinanceChange(
        previous, next, today, now, createUuid, normalizeSettings(snapshot.settings),
      )
      const operations: StorageOperation[] = [
        { type: 'put', store: 'financeOperations', value: completed },
        ...notifications.map((value) => ({ type: 'put' as const, store: 'notifications' as const, value })),
      ]
      try {
        await commitFinanceSnapshot(repository, snapshot, next, operations)
        committed = true
        break
      } catch (error) {
        if (error instanceof RevisionConflictError) {
          if (attempt < MAX_FINANCE_ATTEMPTS - 1) continue
          throw new Error('다른 저장 작업과 충돌하여 누락 정산을 세 번 시도했지만 완료하지 못했습니다.')
        }
        let verified: Awaited<ReturnType<typeof readFinanceSnapshot>>
        try {
          verified = await readFinanceSnapshot(repository)
        } catch (verificationError) {
          throw new Error(
            `${date} 정산 작업 ${id}의 저장 결과를 확인하지 못했습니다. 같은 작업 ID로 다시 확인해 주세요.`,
            { cause: new AggregateError([error, verificationError], '정산 저장 및 결과 확인 실패') },
          )
        }
        const result = operationFromSnapshot(verified, operation)
        if (result.status !== 'completed') throw error
        if (result.resultNeedsReview || !verified.state.settlements.some((item) => item.date === date)) {
          throw new Error(`${date} 정산 작업 ${id}의 완료 이력과 장부를 확인해 주세요. 재정산하지 않았습니다.`)
        }
        committed = true
        break
      }
    }
    if (!committed) continue
  }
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
