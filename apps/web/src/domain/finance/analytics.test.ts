import { describe, expect, it } from 'vitest'
import type { BudgetRule, ExpenseRecord, SavingsLedgerEntry } from '../models'
import { createEmptyFinanceState } from './state'
import {
  analyzeNegativeBalances,
  buildDailySavingsFlows,
  buildMonthlySavingsFlows,
  buildSavingsTrend,
  calculatePeriodStatistics,
  comparePeriodStatistics,
  createDateRange,
  dateRangeDayCount,
  dateRangeForPreset,
  detectSavingsBalanceTransitions,
  previousDateRange,
  previousPeriodRange,
  publishUnseenSavingsBalanceTransitions,
} from './analytics'
import { createNegativeAnalysisCsv } from './negativeCsv'

const timestamp = '2026-01-01T10:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function ledger(
  index: number,
  kind: SavingsLedgerEntry['kind'],
  amountWon: number,
  occurredAt: string,
  sequence = index,
  links: Partial<SavingsLedgerEntry> = {},
): SavingsLedgerEntry {
  return {
    id: uuid(index),
    kind,
    amountWon,
    occurredAt,
    recordedAt: timestamp,
    sequence,
    ...links,
  }
}

function expense(index: number, amountWon: number, date: string): ExpenseRecord {
  const occurredAt = `${date}T12:00:00+09:00`
  return {
    id: uuid(index),
    name: `지출 ${index}`,
    amountWon,
    occurredAt,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  }
}

function baseBudget(amountWon: number): BudgetRule {
  return {
    id: uuid(900),
    kind: 'base',
    amountWon,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

describe('period statistics and comparisons', () => {
  it('creates daily, Monday-to-Sunday weekly, monthly, yearly, and custom periods', () => {
    expect(dateRangeForPreset('day', '2026-03-04')).toEqual({
      startDate: '2026-03-04',
      endDate: '2026-03-04',
    })
    expect(dateRangeForPreset('week', '2026-03-04')).toEqual({
      startDate: '2026-03-02',
      endDate: '2026-03-08',
    })
    expect(dateRangeForPreset('month', '2026-02-15')).toEqual({
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    })
    expect(dateRangeForPreset('year', '2026-02-15')).toEqual({
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    })
    expect(dateRangeForPreset('custom', '2026-03-04', createDateRange('2026-02-02', '2026-02-03')).startDate).toBe('2026-02-02')
  })

  it('uses the immediately preceding equal-length range for automatic comparison', () => {
    expect(previousDateRange(createDateRange('2026-03-02', '2026-03-08'))).toEqual({
      startDate: '2026-02-23',
      endDate: '2026-03-01',
    })
    expect(dateRangeDayCount(createDateRange('2026-02-27', '2026-03-02'))).toBe(4)
  })

  it('uses the prior calendar month and prior calendar year for preset comparisons', () => {
    expect(previousPeriodRange('month', createDateRange('2024-02-01', '2024-02-29'))).toEqual({
      startDate: '2024-01-01',
      endDate: '2024-01-31',
    })
    expect(previousPeriodRange('year', createDateRange('2024-01-01', '2024-12-31'))).toEqual({
      startDate: '2023-01-01',
      endDate: '2023-12-31',
    })
    expect(previousPeriodRange('week', createDateRange('2026-03-02', '2026-03-08'))).toEqual({
      startDate: '2026-02-23',
      endDate: '2026-03-01',
    })
    expect(previousPeriodRange('custom', createDateRange('2026-03-02', '2026-03-08'))).toEqual({
      startDate: '2026-02-23',
      endDate: '2026-03-01',
    })
  })

  it('calculates spending, eligible savings credits, average, budget days, and closing balance', () => {
    const state = createEmptyFinanceState()
    state.budgetRules = [baseBudget(1000)]
    state.expenses = [
      expense(1, 1200, '2026-01-01'),
      expense(2, 500, '2026-01-02'),
      expense(3, 300, '2026-01-03'),
    ]
    state.savingsLedger = [
      ledger(10, 'manual-deposit', 2000, '2025-12-31T23:59:00+09:00'),
      ledger(11, 'daily-surplus', 500, '2026-01-01T23:59:00+09:00'),
      ledger(12, 'direct-purchase', -700, '2026-01-02T12:00:00+09:00'),
      ledger(13, 'manual-deposit', 300, '2026-01-03T12:00:00+09:00'),
      ledger(14, 'cancellation', 700, '2026-01-02T12:00:00+09:00', 14, { reversesEntryId: uuid(12) }),
    ]
    const stats = calculatePeriodStatistics(state, createDateRange('2026-01-01', '2026-01-04'))
    expect(stats).toMatchObject({
      dayCount: 4,
      totalExpensesWon: 2000,
      totalSavingsWon: 800,
      averageExpensesWon: 500,
      withinBudgetDays: 3,
      overBudgetDays: 1,
      unconfiguredDays: 0,
      closingBalanceWon: 2800,
    })
  })

  it('counts unconfigured days separately and excludes them from budget day totals', () => {
    const state = createEmptyFinanceState()
    state.budgetRules = [baseBudget(500)]
    state.expenses = [expense(1, 600, '2026-01-01')]
    const stats = calculatePeriodStatistics(state, createDateRange('2025-12-31', '2026-01-02'))
    expect(stats).toMatchObject({
      totalExpensesWon: 600,
      withinBudgetDays: 1,
      overBudgetDays: 1,
      unconfiguredDays: 1,
      averageExpensesWon: 200,
    })
  })

  it('respects KST dates at the period boundary and ignores deleted expenses', () => {
    const state = createEmptyFinanceState()
    state.expenses = [
      expense(1, 100, '2026-01-01'),
      {
        ...expense(2, 900, '2026-01-01'),
        occurredAt: '2025-12-31T15:00:00Z',
      },
      { ...expense(3, 500, '2026-01-01'), deletedAt: timestamp },
    ]
    expect(calculatePeriodStatistics(state, createDateRange('2026-01-01', '2026-01-01')).totalExpensesWon).toBe(1000)
  })

  it('compares periods and reports an undefined rate when the previous metric is zero', () => {
    const state = createEmptyFinanceState()
    state.expenses = [expense(1, 1000, '2026-01-02')]
    const current = calculatePeriodStatistics(state, createDateRange('2026-01-01', '2026-01-02'))
    const previous = calculatePeriodStatistics(state, createDateRange('2025-12-30', '2025-12-31'))
    const comparison = comparePeriodStatistics(current, previous)
    expect(comparison.totalExpensesWon).toMatchObject({
      difference: 1000,
      changeRatePercent: null,
    })
    expect(comparison.withinBudgetDays.changeRatePercent).toBeNull()
  })

  it('allows direct comparison between ranges with different lengths', () => {
    const state = createEmptyFinanceState()
    state.expenses = [
      expense(1, 100, '2026-01-01'),
      expense(2, 300, '2026-01-03'),
    ]
    const oneDay = calculatePeriodStatistics(state, createDateRange('2026-01-01', '2026-01-01'))
    const threeDays = calculatePeriodStatistics(state, createDateRange('2026-01-01', '2026-01-03'))
    expect(oneDay.totalExpensesWon).toBe(100)
    expect(threeDays.totalExpensesWon).toBe(400)
    expect(threeDays.averageExpensesWon).toBe(133)
  })
})

describe('savings trends and negative-balance analysis', () => {
  const recoveryEntries = [
    ledger(1, 'direct-purchase', -1000, '2026-01-01T10:00:00+09:00'),
    ledger(2, 'manual-deposit', 400, '2026-01-02T10:00:00+09:00'),
    ledger(3, 'manual-withdrawal', -100, '2026-01-02T12:00:00+09:00'),
    ledger(4, 'manual-deposit', 800, '2026-01-03T08:00:00+09:00'),
    ledger(5, 'wishlist-purchase', -500, '2026-01-05T10:00:00+09:00'),
    ledger(6, 'overdraft-settlement', -200, '2026-01-05T12:00:00+09:00'),
    ledger(7, 'manual-deposit', 1000, '2026-01-06T10:00:00+09:00'),
  ]

  it('plots opening balances, all transaction points, carried daily balances, and recovery transitions', () => {
    const entries = [
      ledger(1, 'manual-deposit', 1000, '2025-12-30T10:00:00+09:00'),
      ledger(2, 'direct-purchase', -1500, '2026-01-01T09:00:00+09:00'),
      ledger(3, 'manual-deposit', 1000, '2026-01-01T12:00:00+09:00'),
    ]
    const points = buildSavingsTrend(entries, createDateRange('2026-01-01', '2026-01-02'))
    expect(points[0].balanceWon).toBe(1000)
    expect(points.filter((point) => point.transaction)).toHaveLength(2)
    expect(points.some((point) => point.transition === 'negative-start')).toBe(true)
    expect(points.some((point) => point.transition === 'negative-recovery')).toBe(true)
    expect(points.at(-1)).toMatchObject({ date: '2026-01-02', balanceWon: 500 })
  })

  it('builds daily and monthly savings flows from actual ledger entries only', () => {
    const daily = buildDailySavingsFlows(recoveryEntries, createDateRange('2026-01-01', '2026-01-03'))
    expect(daily).toEqual([
      { date: '2026-01-01', dailySurplusWon: 0, otherDepositsWon: 0, withdrawalsWon: 1000 },
      { date: '2026-01-02', dailySurplusWon: 0, otherDepositsWon: 400, withdrawalsWon: 100 },
      { date: '2026-01-03', dailySurplusWon: 0, otherDepositsWon: 800, withdrawalsWon: 0 },
    ])
    expect(buildMonthlySavingsFlows(recoveryEntries, createDateRange('2026-01-01', '2026-02-01'))).toEqual([
      { month: '2026-01', depositsWon: 2200 },
      { month: '2026-02', depositsWon: 0 },
    ])
  })

  it('detects a same-day negative interval and its recovery in transaction order', () => {
    const entries = [
      ledger(1, 'manual-deposit', 500, '2026-01-01T08:00:00+09:00'),
      ledger(2, 'direct-purchase', -700, '2026-01-01T09:00:00+09:00'),
      ledger(3, 'manual-deposit', 300, '2026-01-01T10:00:00+09:00'),
    ]
    const analysis = analyzeNegativeBalances(entries, createDateRange('2026-01-01', '2026-01-01'), '2026-01-01')
    expect(analysis.allTimeOccurrenceCount).toBe(1)
    expect(analysis.allTimeNegativeDays).toBe(1)
    expect(analysis.recoveries[0]).toMatchObject({
      durationDays: 1,
      recoveryDepositsWon: 200,
      recoveryBalanceWon: 100,
    })
    expect(detectSavingsBalanceTransitions(entries).map((event) => event.kind)).toEqual([
      'negative-start',
      'negative-recovery',
    ])
  })

  it('publishes stable transition events once and leaves persistence to the future consumer', async () => {
    const entries = [
      ledger(1, 'direct-purchase', -100, '2026-01-01T10:00:00+09:00'),
      ledger(2, 'manual-deposit', 200, '2026-01-02T10:00:00+09:00'),
    ]
    const events: string[] = []
    const sink = { publish: (event: { eventId: string }) => { events.push(event.eventId) } }
    const first = await publishUnseenSavingsBalanceTransitions(entries, new Set(), sink)
    const second = await publishUnseenSavingsBalanceTransitions(entries, new Set(first), sink)
    expect(first).toHaveLength(2)
    expect(second).toEqual([])
    expect(events).toHaveLength(2)
  })

  it('measures consecutive negative days and the lowest balances across separate episodes', () => {
    const entries = [
      ledger(1, 'direct-purchase', -100, '2026-01-01T10:00:00+09:00'),
      ledger(2, 'manual-deposit', 100, '2026-01-03T10:00:00+09:00'),
      ledger(3, 'wishlist-purchase', -300, '2026-01-04T10:00:00+09:00'),
      ledger(4, 'manual-deposit', 300, '2026-01-07T10:00:00+09:00'),
    ]
    const analysis = analyzeNegativeBalances(entries, createDateRange('2026-01-01', '2026-01-07'), '2026-01-07')
    expect(analysis.allTimeOccurrenceCount).toBe(2)
    expect(analysis.allTimeNegativeDays).toBe(7)
    expect(analysis.longestNegativeStreakDays).toBe(7)
    expect(analysis.periodLowestBalanceWon).toBe(-300)
    expect(analysis.allTimeLowestBalanceWon).toBe(-300)
  })

  it('aggregates causes and preserves recovery after multiple deposits', () => {
    const analysis = analyzeNegativeBalances(recoveryEntries, createDateRange('2026-01-01', '2026-01-06'), '2026-01-06')
    expect(analysis.causes).toEqual(expect.arrayContaining([
      expect.objectContaining({ cause: 'direct-purchase', occurrenceCount: 1, debitAmountWon: 1000 }),
      expect.objectContaining({ cause: 'wishlist-purchase', occurrenceCount: 1, debitAmountWon: 500 }),
      expect.objectContaining({ cause: 'manual-withdrawal', occurrenceCount: 1, debitAmountWon: 100 }),
      expect.objectContaining({ cause: 'overdraft-settlement', occurrenceCount: 1, debitAmountWon: 200 }),
    ]))
    expect(analysis.recoveries[0]).toMatchObject({
      startDate: '2026-01-01',
      recoveryDate: '2026-01-03',
      durationDays: 3,
      recoveryDepositsWon: 1100,
      recoveryBalanceWon: 100,
    })
    expect(analysis.recoveries[1]).toMatchObject({
      recoveryDate: '2026-01-06',
      recoveryDepositsWon: 600,
      recoveryBalanceWon: 400,
    })
  })

  it('recomputes after append-only cancellation and correction records', () => {
    const original = ledger(1, 'direct-purchase', -1000, '2026-01-01T10:00:00+09:00')
    const cancel = ledger(2, 'cancellation', 1000, original.occurredAt, 2, { reversesEntryId: original.id })
    const correction = ledger(3, 'correction', -200, '2026-01-02T10:00:00+09:00', 3, { correctsEntryId: original.id })
    const before = analyzeNegativeBalances([original], createDateRange('2026-01-01', '2026-01-03'), '2026-01-03')
    const after = analyzeNegativeBalances([original, cancel, correction], createDateRange('2026-01-01', '2026-01-03'), '2026-01-03')
    expect(before.allTimeOccurrenceCount).toBe(1)
    expect(after.currentBalanceWon).toBe(-200)
    expect(after.allTimeOccurrenceCount).toBe(1)
    expect(after.occurrences[0].cause).toBe('direct-purchase')
  })

  it('does not count a cancelled historical debit as a real negative event', () => {
    const deposit = ledger(1, 'manual-deposit', 500, '2026-01-01T08:00:00+09:00')
    const purchase = ledger(2, 'direct-purchase', -1000, '2026-01-01T09:00:00+09:00')
    const cancellation = ledger(3, 'cancellation', 1000, purchase.occurredAt, 3, {
      reversesEntryId: purchase.id,
    })
    const analysis = analyzeNegativeBalances(
      [deposit, purchase, cancellation],
      createDateRange('2026-01-01', '2026-01-01'),
      '2026-01-01',
    )
    expect(analysis.currentBalanceWon).toBe(500)
    expect(analysis.allTimeOccurrenceCount).toBe(0)
    expect(analysis.causes).toEqual([])
  })

  it('does not count the recovery date if recovery occurs exactly at KST midnight', () => {
    const entries = [
      ledger(1, 'direct-purchase', -100, '2026-01-01T23:00:00+09:00'),
      ledger(2, 'manual-deposit', 100, '2026-01-02T00:00:00+09:00'),
    ]
    const analysis = analyzeNegativeBalances(entries, createDateRange('2026-01-01', '2026-01-02'), '2026-01-02')
    expect(analysis.allTimeNegativeDays).toBe(1)
    expect(analysis.recoveries[0].durationDays).toBe(1)
  })

  it('detects KST transaction boundaries and leaves active negative periods open through the selected day', () => {
    const entries = [
      ledger(1, 'direct-purchase', -100, '2026-01-01T14:59:59Z'),
    ]
    const analysis = analyzeNegativeBalances(entries, createDateRange('2026-01-01', '2026-01-02'), '2026-01-02')
    expect(analysis.occurrences[0]).toMatchObject({
      startDate: '2026-01-01',
      durationDays: 2,
      isRecovered: false,
    })
    expect(analysis.negativeDays).toEqual(['2026-01-01', '2026-01-02'])
  })

  it('rejects duplicate transaction IDs rather than double counting them', () => {
    const duplicate = ledger(1, 'manual-deposit', 100, timestamp)
    expect(() => buildSavingsTrend([duplicate, duplicate], createDateRange('2026-01-01', '2026-01-01'))).toThrow(/Duplicate ledger entry ID/)
  })

  it('exports selected negative-analysis data as UTF-8 BOM CSV with numeric amounts', () => {
    const analysis = analyzeNegativeBalances(recoveryEntries, createDateRange('2026-01-01', '2026-01-06'), '2026-01-06')
    const csv = createNegativeAnalysisCsv(analysis, [
      'period',
      'occurrence-count',
      'negative-days',
      'longest-streak',
      'lowest-balance',
      'occurrence-date',
      'cause',
      'debit-amount',
      'recovery-date',
      'recovery-duration',
      'recovery-deposits',
      'recovery-balance',
    ])
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('전체 분석 요약')
    expect(csv).toContain('마이너스 발생 원인별 기록')
    expect(csv).toContain('마이너스 회복 기록')
    expect(csv).toContain('2026-01-01')
    expect(csv).toContain('직접 구매')
    expect(csv).toContain(',1000')
    expect(csv).not.toContain('1,000원')
  })
})
