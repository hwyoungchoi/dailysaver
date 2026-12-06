import { describe, expect, it } from 'vitest'
import type {
  AppSettings,
  BudgetRule,
  ExpenseRecord,
  SavingsLedgerEntry,
} from './models'
import { createEmptyFinanceState } from './finance/state'
import {
  backupRecommendation,
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationsForFinanceChange,
} from './notifications'

const now = '2026-12-06T12:00:00+09:00'
const today = '2026-12-06'

function uuid(number: number): string {
  return `00000000-0000-4000-8000-${number.toString().padStart(12, '0')}`
}

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    id: 'app-settings',
    theme: 'system',
    fontSize: 'medium',
    notifications: DEFAULT_NOTIFICATION_PREFERENCES,
    ...overrides,
  }
}

function baseBudget(): BudgetRule {
  return {
    id: uuid(1),
    kind: 'base',
    amountWon: 100,
    effectiveFrom: today,
    sequence: 0,
  }
}

function expense(id: number, amountWon: number): ExpenseRecord {
  return {
    id: uuid(id),
    name: '테스트 지출',
    amountWon,
    occurredAt: now,
    createdAt: now,
    updatedAt: now,
  }
}

function ledger(
  id: number,
  kind: SavingsLedgerEntry['kind'],
  amountWon: number,
  sequence: number,
): SavingsLedgerEntry {
  return {
    id: uuid(id),
    kind,
    amountWon,
    occurredAt: now,
    recordedAt: now,
    sequence,
  }
}

describe('notification event generation', () => {
  it('creates a settlement notification with the settlement summary', () => {
    const previous = createEmptyFinanceState()
    const next = {
      ...previous,
      settlements: [{
        id: uuid(10),
        date: today,
        status: 'completed' as const,
        budgetAmountWon: 100,
        budgetType: 'base' as const,
        budgetConfigured: true,
        totalExpensesWon: 70,
        remainingBudgetWon: 30,
        overrunAmountWon: 0,
        settledAt: now,
        creditedSurplusWon: 30,
      }],
    }

    const generated = notificationsForFinanceChange(
      previous,
      next,
      today,
      now,
      () => uuid(20),
      settings(),
    )

    expect(generated).toHaveLength(1)
    expect(generated[0]).toMatchObject({
      type: 'settlement-complete',
      details: { date: today, depositWon: 30, expensesWon: 70, overrunWon: 0 },
    })
  })

  it('alerts only when the current day first becomes over budget', () => {
    const previous = { ...createEmptyFinanceState(), budgetRules: [baseBudget()] }
    const overBudget = { ...previous, expenses: [expense(2, 101)] }
    const stillOver = { ...overBudget, expenses: [...overBudget.expenses, expense(3, 10)] }

    expect(
      notificationsForFinanceChange(previous, overBudget, today, now, () => uuid(4), settings())
        .map(({ type }) => type),
    ).toEqual(['budget-overrun'])
    expect(
      notificationsForFinanceChange(overBudget, stillOver, today, now, () => uuid(5), settings()),
    ).toEqual([])
  })

  it('allows a new over-budget alert after the previous state was resolved', () => {
    const withinBudget = { ...createEmptyFinanceState(), budgetRules: [baseBudget()], expenses: [expense(2, 50)] }
    const overBudget = { ...withinBudget, expenses: [expense(3, 101)] }

    expect(
      notificationsForFinanceChange(withinBudget, overBudget, today, now, () => uuid(4), settings()),
    ).toHaveLength(1)
  })

  it('records negative entry and recovery transitions only once, respecting individual toggles', () => {
    const previous = createEmptyFinanceState()
    const entry = ledger(30, 'manual-withdrawal', -100, 0)
    const negative = { ...previous, savingsLedger: [entry] }
    const recovered = {
      ...negative,
      savingsLedger: [...negative.savingsLedger, ledger(31, 'manual-deposit', 120, 1)],
    }
    const generated = notificationsForFinanceChange(
      previous,
      recovered,
      today,
      now,
      (() => {
        let next = 40
        return () => uuid(next++)
      })(),
      settings(),
    )

    expect(generated.map(({ type }) => type)).toEqual([
      'negative-balance',
      'negative-recovery',
    ])
    expect(generated[0].details).toMatchObject({ balanceWon: -100, shortageWon: 100 })
    expect(generated[1].details).toMatchObject({ balanceWon: 20, recoveryDepositsWon: 100 })
    expect(
      notificationsForFinanceChange(
        negative,
        recovered,
        today,
        now,
        () => uuid(42),
        settings(),
      ).map(({ type }) => type),
    ).toEqual(['negative-recovery'])

    const disabled = settings({
      notifications: { ...DEFAULT_NOTIFICATION_PREFERENCES, 'negative-balance': false },
    })
    expect(
      notificationsForFinanceChange(previous, negative, today, now, () => uuid(50), disabled),
    ).toEqual([])
  })

  it('recommends a portable manual backup at fourteen days and deduplicates the reminder', () => {
    const nowDate = new Date('2026-12-06T03:00:00Z')
    const dueSettings = settings({
      backupPreferences: {
        automaticEnabled: true,
        retentionCount: 30,
        retentionDays: 30,
        retryIntervalMinutes: 60,
        lastManualBackupAt: '2026-11-22T03:00:00Z',
        automaticBackupFailures: 0,
        preferredCompressed: true,
        preferredEncrypted: true,
      },
    })
    const reminder = backupRecommendation(dueSettings, [], nowDate, () => uuid(60))

    expect(reminder).toMatchObject({
      type: 'backup-recommended',
      route: 'settings',
      message: '마지막 수동 JSON 백업: 2026-11-22',
    })
    expect(
      backupRecommendation(dueSettings, reminder ? [reminder] : [], nowDate, () => uuid(61)),
    ).toBeUndefined()
    expect(
      backupRecommendation(
        settings({
          backupPreferences: {
            automaticEnabled: true,
            retentionCount: 30,
            retentionDays: 30,
            retryIntervalMinutes: 60,
            lastManualBackupAt: '2026-11-23T03:00:00Z',
            automaticBackupFailures: 0,
            preferredCompressed: true,
            preferredEncrypted: true,
          },
        }),
        [],
        nowDate,
        () => uuid(62),
      ),
    ).toBeUndefined()
  })
})
