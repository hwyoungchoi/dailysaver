import type {
  AppSettings,
  DateKey,
  NotificationPreferences,
  NotificationRecord,
  NotificationType,
} from './models'
import {
  calculateDailyBudgetSummary,
  detectSavingsBalanceTransitions,
  minusCauseLabel,
  type FinanceState,
  getSavingsBalance,
  type IdFactory,
} from './finance'

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  'settlement-complete': true,
  'budget-overrun': true,
  'negative-balance': true,
  'negative-recovery': true,
  'backup-recommended': true,
  'permanent-deletion': true,
}

export const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  'settlement-complete': '자정 정산 완료',
  'budget-overrun': '예산 초과',
  'negative-balance': '마이너스 잔액 발생',
  'negative-recovery': '마이너스 잔액 회복',
  'backup-recommended': '백업 권장',
  'permanent-deletion': '거래 영구 삭제 예정',
}

export function notificationPreferences(
  settings: AppSettings,
): NotificationPreferences {
  return { ...DEFAULT_NOTIFICATION_PREFERENCES, ...settings.notifications }
}

export function notificationsForFinanceChange(
  previous: FinanceState,
  next: FinanceState,
  today: DateKey,
  occurredAt: string,
  idFactory: IdFactory,
  settings: AppSettings,
): NotificationRecord[] {
  const preferences = notificationPreferences(settings)
  const notifications: NotificationRecord[] = []
  const add = (
    type: NotificationType,
    sourceId: string,
    title: string,
    message: string,
    route: NotificationRecord['route'],
    details: NotificationRecord['details'],
  ) => {
    if (!preferences[type]) return
    notifications.push({
      id: idFactory(),
      type,
      sourceId,
      title,
      message,
      route,
      details,
      createdAt: occurredAt,
    })
  }

  const previousSettlements = new Set(previous.settlements.map(({ id }) => id))
  for (const settlement of next.settlements) {
    if (previousSettlements.has(settlement.id)) continue
    add(
      'settlement-complete',
      `settlement:${settlement.id}`,
      '하루 정산이 완료됐어요',
      `${settlement.date} · 저축 입금 ${settlement.creditedSurplusWon}원 · 지출 ${settlement.totalExpensesWon}원 · 초과 ${settlement.overrunAmountWon}원`,
      'home',
      {
        date: settlement.date,
        depositWon: settlement.creditedSurplusWon,
        expensesWon: settlement.totalExpensesWon,
        overrunWon: settlement.overrunAmountWon,
      },
    )
  }

  const previousSummary = calculateDailyBudgetSummary(today, previous.budgetRules, previous.expenses)
  const nextSummary = calculateDailyBudgetSummary(today, next.budgetRules, next.expenses)
  if (previousSummary.overrunAmountWon === 0 && nextSummary.overrunAmountWon > 0) {
    add(
      'budget-overrun',
      `budget-overrun:${today}`,
      '오늘 예산을 초과했어요',
      `초과 ${nextSummary.overrunAmountWon}원 · 현재 저축 잔액 ${getSavingsBalance(next.savingsLedger)}원`,
      'home',
      {
        date: today,
        overrunWon: nextSummary.overrunAmountWon,
        balanceWon: getSavingsBalance(next.savingsLedger),
      },
    )
  }

  const previousEvents = new Set(
    detectSavingsBalanceTransitions(previous.savingsLedger).map(({ eventId }) => eventId),
  )
  for (const event of detectSavingsBalanceTransitions(next.savingsLedger)) {
    if (previousEvents.has(event.eventId)) continue
    if (event.kind === 'negative-start') {
      const cause = event.cause ? minusCauseLabel(event.cause) : '거래 정정'
      add(
        'negative-balance',
        event.eventId,
        '저축 잔액이 마이너스가 됐어요',
        `현재 잔액 ${event.balanceWon}원 · 부족 ${event.shortageWon ?? Math.abs(event.balanceWon)}원 · 원인 ${cause}`,
        'savings',
        {
          balanceWon: event.balanceWon,
          shortageWon: event.shortageWon ?? Math.abs(event.balanceWon),
          cause,
        },
      )
    } else {
      add(
        'negative-recovery',
        event.eventId,
        '저축 잔액이 회복됐어요',
        `회복 잔액 ${event.balanceWon}원 · 회복 입금 ${event.recoveryDepositsWon ?? 0}원 · ${event.occurredAt.slice(0, 10)}`,
        'savings',
        {
          balanceWon: event.balanceWon,
          recoveryDepositsWon: event.recoveryDepositsWon ?? 0,
          date: event.occurredAt.slice(0, 10),
        },
      )
    }
  }

  return notifications
}

export function backupRecommendation(
  settings: AppSettings,
  existing: readonly NotificationRecord[],
  now: Date,
  idFactory: IdFactory,
): NotificationRecord | undefined {
  if (!notificationPreferences(settings)['backup-recommended']) return undefined
  const lastBackup = settings.backupPreferences?.lastManualBackupAt
  const lastBackupMs = lastBackup ? Date.parse(lastBackup) : Number.NaN
  const elapsedDays = Number.isNaN(lastBackupMs)
    ? Number.POSITIVE_INFINITY
    : (now.getTime() - lastBackupMs) / 86_400_000
  if (elapsedDays < 14) return undefined

  const sourceId = `backup-recommended:${lastBackup ?? 'never'}`
  if (existing.some((notification) => notification.sourceId === sourceId)) return undefined
  const date = lastBackup ? lastBackup.slice(0, 10) : undefined
  return {
    id: idFactory(),
    type: 'backup-recommended',
    title: '백업을 권장해요',
    message: date ? `마지막 수동 JSON 백업: ${date}` : '아직 수동 JSON 백업을 만들지 않았어요.',
    createdAt: now.toISOString(),
    route: 'settings',
    sourceId,
    details: { lastBackupDate: date ?? '없음' },
  }
}
