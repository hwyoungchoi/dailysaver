import type {
  DateKey,
  ExpenseRecord,
  SavingsLedgerEntry,
  SavingsTransactionKind,
} from '../models'
import {
  assertDateKey,
  kstDateKeyFromInstant,
  nextDateKey,
  previousDateKey,
  weekdayForDate,
} from './dates'
import { calculateDailyBudgetSummary } from './budgets'
import { calculateLedgerBalances } from './ledger'
import type { FinanceState } from './state'
import { addWon, assertWonAmount } from './money'

export type PeriodPreset = 'day' | 'week' | 'month' | 'year' | 'custom'
export type NegativePeriodPreset = 'all' | PeriodPreset
export type MinusCause =
  | 'direct-purchase'
  | 'wishlist-purchase'
  | 'overdraft-settlement'
  | 'manual-withdrawal'
  | 'other-adjustment'

export interface DateRange {
  startDate: DateKey
  endDate: DateKey
}

export interface PeriodStatistics {
  range: DateRange
  dayCount: number
  totalExpensesWon: number
  totalSavingsWon: number
  averageExpensesWon: number
  withinBudgetDays: number
  overBudgetDays: number
  unconfiguredDays: number
  closingBalanceWon: number
}

export interface ComparedValue {
  current: number
  previous: number
  difference: number
  changeRatePercent: number | null
}

export type StatisticsMetric =
  | 'totalExpensesWon'
  | 'totalSavingsWon'
  | 'averageExpensesWon'
  | 'withinBudgetDays'
  | 'overBudgetDays'
  | 'closingBalanceWon'

export type PeriodComparison = Record<StatisticsMetric, ComparedValue>

export interface SavingsTrendPoint {
  date: DateKey
  instant: string
  balanceWon: number
  transaction?: SavingsLedgerEntry
  transition?: 'negative-start' | 'negative-recovery'
}

export interface DailySavingsFlow {
  date: DateKey
  dailySurplusWon: number
  otherDepositsWon: number
  withdrawalsWon: number
}

export interface MonthlySavingsFlow {
  month: string
  depositsWon: number
}

export interface NegativeEpisode {
  startDate: DateKey
  startAt: string
  cause: MinusCause
  debitAmountWon: number
  recoveryDate?: DateKey
  recoveryAt?: string
  durationDays: number
  recoveryDepositsWon?: number
  recoveryBalanceWon?: number
  isRecovered: boolean
}

export interface NegativeCauseSummary {
  cause: MinusCause
  occurrenceCount: number
  debitAmountWon: number
  sharePercent: number
}

export interface NegativeCauseEvent {
  date: DateKey
  occurredAt: string
  cause: MinusCause
  debitAmountWon: number
}

export interface NegativeBalanceAnalysis {
  range: DateRange
  currentBalanceWon: number
  currentShortageWon: number
  allTimeOccurrenceCount: number
  allTimeNegativeDays: number
  longestNegativeStreakDays: number
  periodOccurrenceCount: number
  periodNegativeDays: number
  periodLongestNegativeStreakDays: number
  periodLowestBalanceWon: number
  allTimeLowestBalanceWon: number
  occurrences: NegativeEpisode[]
  recoveries: NegativeEpisode[]
  causeEvents: NegativeCauseEvent[]
  causes: NegativeCauseSummary[]
  negativeDays: DateKey[]
}

export interface SavingsBalanceTransitionEvent {
  eventId: string
  kind: 'negative-start' | 'negative-recovery'
  occurredAt: string
  balanceWon: number
  shortageWon?: number
  cause?: MinusCause
  debitAmountWon?: number
  recoveryDepositsWon?: number
}

export interface SavingsBalanceTransitionSink {
  publish(event: SavingsBalanceTransitionEvent): void | Promise<void>
}

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const CAUSE_KINDS: Partial<Record<SavingsTransactionKind, MinusCause>> = {
  'direct-purchase': 'direct-purchase',
  'wishlist-purchase': 'wishlist-purchase',
  'overdraft-settlement': 'overdraft-settlement',
  'manual-withdrawal': 'manual-withdrawal',
}
const CREDIT_KINDS = new Set<SavingsTransactionKind>([
  'daily-surplus',
  'manual-deposit',
  'purchase-refund',
])

export function createDateRange(
  startDate: DateKey,
  endDate: DateKey,
): DateRange {
  assertDateKey(startDate)
  assertDateKey(endDate)
  if (startDate > endDate) {
    throw new RangeError('The start date must not be after the end date.')
  }
  return { startDate, endDate }
}

export function dateRangeForPreset(
  preset: PeriodPreset,
  anchorDate: DateKey,
  customRange?: DateRange,
): DateRange {
  assertDateKey(anchorDate)
  if (preset === 'custom') {
    if (!customRange) throw new TypeError('A custom date range is required.')
    return createDateRange(customRange.startDate, customRange.endDate)
  }
  if (preset === 'day') return createDateRange(anchorDate, anchorDate)
  if (preset === 'week') {
    const monday = shiftDate(anchorDate, 1 - weekdayForDate(anchorDate))
    return createDateRange(monday, shiftDate(monday, 6))
  }
  if (preset === 'month') {
    const first = `${anchorDate.slice(0, 7)}-01`
    const nextMonth = shiftMonth(first, 1)
    return createDateRange(first, previousDateKey(nextMonth))
  }
  const year = anchorDate.slice(0, 4)
  return createDateRange(`${year}-01-01`, `${year}-12-31`)
}

export function previousDateRange(range: DateRange): DateRange {
  const days = dateRangeDayCount(range)
  const endDate = previousDateKey(range.startDate)
  return createDateRange(shiftDate(endDate, 1 - days), endDate)
}

export function previousPeriodRange(
  preset: PeriodPreset,
  range: DateRange,
): DateRange {
  const validRange = createDateRange(range.startDate, range.endDate)
  if (preset === 'month') {
    const startDate = shiftMonth(validRange.startDate, -1)
    return createDateRange(startDate, previousDateKey(validRange.startDate))
  }
  if (preset === 'year') {
    const year = Number(validRange.startDate.slice(0, 4)) - 1
    const previousYear = year.toString().padStart(4, '0')
    return createDateRange(`${previousYear}-01-01`, `${previousYear}-12-31`)
  }
  if (preset === 'week') {
    return createDateRange(shiftDate(validRange.startDate, -7), shiftDate(validRange.endDate, -7))
  }
  return previousDateRange(validRange)
}

export function dateRangeDayCount(range: DateRange): number {
  const valid = createDateRange(range.startDate, range.endDate)
  return (
    (Date.parse(`${valid.endDate}T00:00:00Z`) -
      Date.parse(`${valid.startDate}T00:00:00Z`)) /
      DAY_MILLISECONDS +
    1
  )
}

export function calculatePeriodStatistics(
  state: FinanceState,
  range: DateRange,
): PeriodStatistics {
  const validRange = createDateRange(range.startDate, range.endDate)
  assertUniqueIds(state.expenses, 'expense')
  const activeExpenses = state.expenses.filter(
    (expense) =>
      !expense.deletedAt &&
      isDateInRange(kstDateKeyFromInstant(expense.occurredAt), validRange),
  )
  let totalExpensesWon = 0
  const expensesByDate = new Map<DateKey, ExpenseRecord[]>()
  for (const expense of activeExpenses) {
    assertWonAmount(expense.amountWon, `expense ${expense.id}`)
    totalExpensesWon = addWon(totalExpensesWon, expense.amountWon)
    const date = kstDateKeyFromInstant(expense.occurredAt)
    expensesByDate.set(date, [...(expensesByDate.get(date) ?? []), expense])
  }

  const dayCount = dateRangeDayCount(validRange)
  let withinBudgetDays = 0
  let overBudgetDays = 0
  let unconfiguredDays = 0
  for (let date = validRange.startDate; date <= validRange.endDate; date = nextDateKey(date)) {
    const summary = calculateDailyBudgetSummary(
      date,
      state.budgetRules,
      expensesByDate.get(date) ?? [],
    )
    if (!summary.configured) {
      unconfiguredDays += 1
    } else if (summary.overrunAmountWon > 0) {
      overBudgetDays += 1
    } else {
      withinBudgetDays += 1
    }
  }

  const ledgerLines = validatedLedgerLines(state.savingsLedger)
  let totalSavingsWon = 0
  let closingBalanceWon = 0
  for (const { entry, balanceAfterWon } of ledgerLines) {
    const date = kstDateKeyFromInstant(entry.occurredAt)
    if (date <= validRange.endDate) closingBalanceWon = balanceAfterWon
    if (
      isDateInRange(date, validRange) &&
      entry.amountWon > 0 &&
      isSavingsCredit(entry, state.savingsLedger)
    ) {
      totalSavingsWon = addWon(totalSavingsWon, entry.amountWon)
    }
  }

  return {
    range: validRange,
    dayCount,
    totalExpensesWon,
    totalSavingsWon,
    averageExpensesWon: Math.round(totalExpensesWon / dayCount),
    withinBudgetDays,
    overBudgetDays,
    unconfiguredDays,
    closingBalanceWon,
  }
}

export function comparePeriodStatistics(
  current: PeriodStatistics,
  previous: PeriodStatistics,
): PeriodComparison {
  const metrics: StatisticsMetric[] = [
    'totalExpensesWon',
    'totalSavingsWon',
    'averageExpensesWon',
    'withinBudgetDays',
    'overBudgetDays',
    'closingBalanceWon',
  ]
  return Object.fromEntries(
    metrics.map((metric) => {
      const currentValue = current[metric]
      const previousValue = previous[metric]
      const difference = currentValue - previousValue
      return [
        metric,
        {
          current: currentValue,
          previous: previousValue,
          difference,
          changeRatePercent:
            previousValue === 0
              ? null
              : (difference / Math.abs(previousValue)) * 100,
        },
      ]
    }),
  ) as PeriodComparison
}

export function buildSavingsTrend(
  entries: readonly SavingsLedgerEntry[],
  range: DateRange,
): SavingsTrendPoint[] {
  const validRange = createDateRange(range.startDate, range.endDate)
  const lines = validatedLedgerLines(entries)
  let openingBalanceWon = 0
  for (const line of lines) {
    if (kstDateKeyFromInstant(line.entry.occurredAt) < validRange.startDate) {
      openingBalanceWon = line.balanceAfterWon
    }
  }

  const relevantLines = lines.filter(({ entry }) =>
    isDateInRange(kstDateKeyFromInstant(entry.occurredAt), validRange),
  )
  const points: SavingsTrendPoint[] = [{
    date: validRange.startDate,
    instant: `${validRange.startDate}T00:00:00+09:00`,
    balanceWon: openingBalanceWon,
  }]
  let previousBalanceWon = openingBalanceWon
  let lineIndex = 0
  for (let date = validRange.startDate; date <= validRange.endDate; date = nextDateKey(date)) {
    while (
      lineIndex < relevantLines.length &&
      kstDateKeyFromInstant(relevantLines[lineIndex].entry.occurredAt) === date
    ) {
      const line = relevantLines[lineIndex]
      const transition =
        line.balanceBeforeWon >= 0 && line.balanceAfterWon < 0
          ? 'negative-start'
          : line.balanceBeforeWon < 0 && line.balanceAfterWon >= 0
            ? 'negative-recovery'
            : undefined
      points.push({
        date,
        instant: line.entry.occurredAt,
        balanceWon: line.balanceAfterWon,
        transaction: line.entry,
        transition,
      })
      previousBalanceWon = line.balanceAfterWon
      lineIndex += 1
    }
    points.push({
      date,
      instant: `${nextDateKey(date)}T00:00:00+09:00`,
      balanceWon: previousBalanceWon,
    })
  }
  return points
}

export function buildDailySavingsFlows(
  entries: readonly SavingsLedgerEntry[],
  range: DateRange,
): DailySavingsFlow[] {
  const validRange = createDateRange(range.startDate, range.endDate)
  const lines = validatedLedgerLines(entries)
  const byDate = new Map<DateKey, DailySavingsFlow>()
  for (let date = validRange.startDate; date <= validRange.endDate; date = nextDateKey(date)) {
    byDate.set(date, {
      date,
      dailySurplusWon: 0,
      otherDepositsWon: 0,
      withdrawalsWon: 0,
    })
  }
  for (const { entry } of lines) {
    const date = kstDateKeyFromInstant(entry.occurredAt)
    const flow = byDate.get(date)
    if (!flow || entry.kind === 'cancellation') continue
    if (entry.amountWon > 0 && isSavingsCredit(entry, entries)) {
      if (resolveEffectiveKind(entry, entries) === 'daily-surplus') {
        flow.dailySurplusWon = addWon(flow.dailySurplusWon, entry.amountWon)
      } else {
        flow.otherDepositsWon = addWon(flow.otherDepositsWon, entry.amountWon)
      }
    } else if (entry.amountWon < 0) {
      flow.withdrawalsWon = addWon(flow.withdrawalsWon, Math.abs(entry.amountWon))
    }
  }
  return [...byDate.values()]
}

export function buildMonthlySavingsFlows(
  entries: readonly SavingsLedgerEntry[],
  range: DateRange,
): MonthlySavingsFlow[] {
  const validRange = createDateRange(range.startDate, range.endDate)
  const monthly = new Map<string, number>()
  for (const { entry } of validatedLedgerLines(entries)) {
    const date = kstDateKeyFromInstant(entry.occurredAt)
    if (
      date < validRange.startDate ||
      date > validRange.endDate ||
      entry.amountWon <= 0 ||
      !isSavingsCredit(entry, entries)
    ) continue
    const month = date.slice(0, 7)
    monthly.set(month, addWon(monthly.get(month) ?? 0, entry.amountWon))
  }
  const startMonth = validRange.startDate.slice(0, 7)
  const endMonth = validRange.endDate.slice(0, 7)
  const result: MonthlySavingsFlow[] = []
  for (let month = startMonth; month <= endMonth; month = shiftMonth(month + '-01', 1).slice(0, 7)) {
    result.push({ month, depositsWon: monthly.get(month) ?? 0 })
  }
  return result
}

export function analyzeNegativeBalances(
  entries: readonly SavingsLedgerEntry[],
  range: DateRange,
  asOfDate: DateKey,
): NegativeBalanceAnalysis {
  const validRange = createDateRange(range.startDate, range.endDate)
  assertDateKey(asOfDate)
  const lines = validatedLedgerLines(entries)
  const allEpisodes: NegativeEpisode[] = []
  const causeEvents: NegativeCauseEvent[] = []
  let openEpisode: {
    startDate: DateKey
    startAt: string
    cause: MinusCause
    debitAmountWon: number
    recoveryDepositsWon: number
  } | undefined
  let currentBalanceWon = 0
  let allTimeLowestBalanceWon = 0

  for (const { entry, balanceBeforeWon, balanceAfterWon } of lines) {
    currentBalanceWon = balanceAfterWon
    allTimeLowestBalanceWon = Math.min(allTimeLowestBalanceWon, balanceAfterWon)
    if (balanceBeforeWon >= 0 && balanceAfterWon < 0) {
      if (entry.amountWon < 0) {
        causeEvents.push({
          date: kstDateKeyFromInstant(entry.occurredAt),
          occurredAt: entry.occurredAt,
          cause: resolveCause(entry, entries) ?? 'other-adjustment',
          debitAmountWon: Math.abs(entry.amountWon),
        })
      }
      openEpisode = {
        startDate: kstDateKeyFromInstant(entry.occurredAt),
        startAt: entry.occurredAt,
        cause: resolveCause(entry, entries) ?? 'other-adjustment',
        debitAmountWon: entry.amountWon < 0 ? Math.abs(entry.amountWon) : 0,
        recoveryDepositsWon: 0,
      }
      continue
    }
    if (!openEpisode) continue
    if (balanceBeforeWon < 0 && balanceAfterWon < balanceBeforeWon && entry.amountWon < 0) {
      causeEvents.push({
        date: kstDateKeyFromInstant(entry.occurredAt),
        occurredAt: entry.occurredAt,
        cause: resolveCause(entry, entries) ?? 'other-adjustment',
        debitAmountWon: Math.abs(entry.amountWon),
      })
    }
    if (entry.amountWon > 0 && isSavingsCredit(entry, entries)) {
      openEpisode.recoveryDepositsWon = addWon(
        openEpisode.recoveryDepositsWon,
        Math.min(entry.amountWon, Math.max(-balanceBeforeWon, 0)),
      )
    }
    if (balanceBeforeWon < 0 && balanceAfterWon >= 0) {
      const recoveryDate = kstDateKeyFromInstant(entry.occurredAt)
      allEpisodes.push({
        ...openEpisode,
        recoveryDate,
        recoveryAt: entry.occurredAt,
        durationDays: negativeIntervalDates(
          openEpisode.startAt,
          entry.occurredAt,
          asOfDate,
        ).length,
        recoveryDepositsWon: openEpisode.recoveryDepositsWon,
        recoveryBalanceWon: balanceAfterWon,
        isRecovered: true,
      })
      openEpisode = undefined
    }
  }

  if (openEpisode) {
    const activeDays = negativeIntervalDates(openEpisode.startAt, undefined, asOfDate)
    allEpisodes.push({
      ...openEpisode,
      durationDays: activeDays.length,
      isRecovered: false,
    })
  }

  const negativeDays = new Set<DateKey>()
  for (const episode of allEpisodes) {
    for (const date of negativeIntervalDates(
      episode.startAt,
      episode.recoveryAt,
      asOfDate,
    )) negativeDays.add(date)
  }
  const sortedNegativeDays = [...negativeDays].sort()
  const longestNegativeStreakDays = longestConsecutiveDays(sortedNegativeDays)
  const occurrences = allEpisodes.filter((episode) =>
    isDateInRange(episode.startDate, validRange),
  )
  const recoveries = allEpisodes.filter(
    (episode) =>
      episode.isRecovered &&
      episode.recoveryDate !== undefined &&
      isDateInRange(episode.recoveryDate, validRange),
  )
  const selectedLines = lines.filter(({ entry }) =>
    isDateInRange(kstDateKeyFromInstant(entry.occurredAt), validRange),
  )
  const openingBalance = lines
    .filter(({ entry }) => kstDateKeyFromInstant(entry.occurredAt) < validRange.startDate)
    .at(-1)?.balanceAfterWon ?? 0
  const periodLowestBalanceWon = Math.min(
    openingBalance,
    ...selectedLines.map((line) => line.balanceAfterWon),
  )
  const selectedCauseEvents = causeEvents.filter((event) =>
    isDateInRange(event.date, validRange),
  )
  const causeTotals = new Map<MinusCause, { count: number; amount: number }>()
  for (const event of selectedCauseEvents) {
    const current = causeTotals.get(event.cause) ?? { count: 0, amount: 0 }
    causeTotals.set(event.cause, {
      count: current.count + 1,
      amount: addWon(current.amount, event.debitAmountWon),
    })
  }
  const totalCauseAmount = [...causeTotals.values()].reduce(
    (total, value) => addWon(total, value.amount),
    0,
  )

  return {
    range: validRange,
    currentBalanceWon,
    currentShortageWon: Math.max(-currentBalanceWon, 0),
    allTimeOccurrenceCount: allEpisodes.length,
    allTimeNegativeDays: sortedNegativeDays.length,
    longestNegativeStreakDays,
    periodOccurrenceCount: occurrences.length,
    periodNegativeDays: sortedNegativeDays.filter((date) =>
      isDateInRange(date, validRange),
    ).length,
    periodLongestNegativeStreakDays: longestConsecutiveDays(
      sortedNegativeDays.filter((date) => isDateInRange(date, validRange)),
    ),
    periodLowestBalanceWon,
    allTimeLowestBalanceWon,
    occurrences,
    recoveries,
    causeEvents: selectedCauseEvents,
    causes: [...causeTotals.entries()]
      .map(([cause, value]) => ({
        cause,
        occurrenceCount: value.count,
        debitAmountWon: value.amount,
        sharePercent: totalCauseAmount === 0 ? 0 : (value.amount / totalCauseAmount) * 100,
      }))
      .sort((left, right) => right.debitAmountWon - left.debitAmountWon),
    negativeDays: sortedNegativeDays.filter((date) =>
      isDateInRange(date, validRange),
    ),
  }
}

export function detectSavingsBalanceTransitions(
  entries: readonly SavingsLedgerEntry[],
): SavingsBalanceTransitionEvent[] {
  const lines = validatedLedgerLines(entries)
  const events: SavingsBalanceTransitionEvent[] = []
  let recoveryDepositsWon = 0
  for (const { entry, balanceBeforeWon, balanceAfterWon } of lines) {
    if (balanceBeforeWon >= 0 && balanceAfterWon < 0) {
      events.push({
        eventId: `savings-negative:${entry.id}`,
        kind: 'negative-start',
        occurredAt: entry.occurredAt,
        balanceWon: balanceAfterWon,
        shortageWon: Math.abs(balanceAfterWon),
        cause: resolveCause(entry, entries),
        debitAmountWon: entry.amountWon < 0 ? Math.abs(entry.amountWon) : 0,
      })
      recoveryDepositsWon = 0
      continue
    }
    if (balanceBeforeWon < 0 && entry.amountWon > 0 && isSavingsCredit(entry, entries)) {
      recoveryDepositsWon = addWon(
        recoveryDepositsWon,
        Math.min(entry.amountWon, Math.max(-balanceBeforeWon, 0)),
      )
    }
    if (balanceBeforeWon < 0 && balanceAfterWon >= 0) {
      events.push({
        eventId: `savings-recovered:${entry.id}`,
        kind: 'negative-recovery',
        occurredAt: entry.occurredAt,
        balanceWon: balanceAfterWon,
        recoveryDepositsWon,
      })
      recoveryDepositsWon = 0
    }
  }
  return events
}

export async function publishUnseenSavingsBalanceTransitions(
  entries: readonly SavingsLedgerEntry[],
  alreadyPublishedEventIds: ReadonlySet<string>,
  sink: SavingsBalanceTransitionSink,
): Promise<string[]> {
  const publishedIds: string[] = []
  for (const event of detectSavingsBalanceTransitions(entries)) {
    if (alreadyPublishedEventIds.has(event.eventId)) continue
    await sink.publish(event)
    publishedIds.push(event.eventId)
  }
  return publishedIds
}

export function isDateInRange(date: DateKey, range: DateRange): boolean {
  return date >= range.startDate && date <= range.endDate
}

export function minusCauseLabel(cause: MinusCause): string {
  const labels: Record<MinusCause, string> = {
    'direct-purchase': '직접 구매',
    'wishlist-purchase': '위시리스트 구매',
    'overdraft-settlement': '예산 초과 정산',
    'manual-withdrawal': '수동 저축 차감',
    'other-adjustment': '거래 정정',
  }
  return labels[cause]
}

export function shiftDate(date: DateKey, days: number): DateKey {
  assertDateKey(date)
  if (!Number.isSafeInteger(days)) throw new RangeError('Date shift must be an integer.')
  let shifted = date
  if (days > 0) {
    for (let index = 0; index < days; index += 1) shifted = nextDateKey(shifted)
  } else {
    for (let index = 0; index > days; index -= 1) shifted = previousDateKey(shifted)
  }
  return shifted
}

function shiftMonth(date: DateKey, offset: number): DateKey {
  const [year, month] = date.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1 + offset, 1))
  return `${shifted.getUTCFullYear().toString().padStart(4, '0')}-${(shifted.getUTCMonth() + 1).toString().padStart(2, '0')}-01`
}

function validatedLedgerLines(entries: readonly SavingsLedgerEntry[]) {
  assertUniqueIds(entries, 'ledger entry')
  return calculateLedgerBalances(getEffectiveLedgerEntries(entries))
}

function getEffectiveLedgerEntries(
  entries: readonly SavingsLedgerEntry[],
): SavingsLedgerEntry[] {
  const cancellationEntries = entries.filter((entry) => entry.kind === 'cancellation')
  const cancellationsByOriginal = new Map<string, SavingsLedgerEntry[]>()
  for (const cancellation of cancellationEntries) {
    if (!cancellation.reversesEntryId) continue
    const current = cancellationsByOriginal.get(cancellation.reversesEntryId) ?? []
    current.push(cancellation)
    cancellationsByOriginal.set(cancellation.reversesEntryId, current)
  }
  const restoredCancellationIds = new Set(
    entries
      .filter((entry) => entry.kind === 'correction' && entry.correctsEntryId)
      .map((entry) => entry.correctsEntryId),
  )
  const activeCancelledOriginalIds = new Set<string>()
  for (const [originalId, cancellations] of cancellationsByOriginal) {
    if (cancellations.some((entry) => !restoredCancellationIds.has(entry.id))) {
      activeCancelledOriginalIds.add(originalId)
    }
  }
  const excludedIds = new Set<string>([
    ...cancellationEntries.map((entry) => entry.id),
    ...activeCancelledOriginalIds,
    ...entries
      .filter(
        (entry) =>
          entry.kind === 'correction' &&
          entry.correctsEntryId &&
          cancellationEntries.some((cancellation) => cancellation.id === entry.correctsEntryId),
      )
      .map((entry) => entry.id),
  ])
  return entries.filter((entry) => !excludedIds.has(entry.id))
}

function assertUniqueIds(
  records: readonly { id: string }[],
  label: string,
): void {
  const seen = new Set<string>()
  for (const record of records) {
    if (seen.has(record.id)) throw new Error(`Duplicate ${label} ID: ${record.id}`)
    seen.add(record.id)
  }
}

function isSavingsCredit(
  entry: SavingsLedgerEntry,
  entries: readonly SavingsLedgerEntry[],
): boolean {
  const kind = resolveEffectiveKind(entry, entries)
  return CREDIT_KINDS.has(kind)
}

function resolveEffectiveKind(
  entry: SavingsLedgerEntry,
  entries: readonly SavingsLedgerEntry[],
  seen = new Set<string>(),
): SavingsTransactionKind {
  if (entry.kind !== 'correction' && entry.kind !== 'cancellation') return entry.kind
  if (seen.has(entry.id)) return entry.kind
  seen.add(entry.id)
  const referencedId = entry.correctsEntryId ?? entry.reversesEntryId
  const referenced = entries.find((candidate) => candidate.id === referencedId)
  return referenced
    ? resolveEffectiveKind(referenced, entries, seen)
    : entry.kind
}

function resolveCause(
  entry: SavingsLedgerEntry,
  entries: readonly SavingsLedgerEntry[],
): MinusCause | undefined {
  const direct = CAUSE_KINDS[entry.kind]
  if (direct) return direct
  if (entry.overdraftId) {
    if (entry.kind === 'correction') return 'overdraft-settlement'
  }
  const effectiveKind = resolveEffectiveKind(entry, entries)
  return CAUSE_KINDS[effectiveKind]
}

function inclusiveDays(startDate: DateKey, endDate: DateKey): number {
  return Math.max(
    Math.floor(
      (Date.parse(`${endDate}T00:00:00Z`) -
        Date.parse(`${startDate}T00:00:00Z`)) /
        DAY_MILLISECONDS,
    ) + 1,
    1,
  )
}

function negativeIntervalDates(
  startAt: string,
  endAt: string | undefined,
  asOfDate: DateKey,
): DateKey[] {
  const startDate = kstDateKeyFromInstant(startAt)
  const endDate = endAt ? kstDateKeyFromInstant(endAt) : asOfDate
  if (endDate < startDate) return []
  if (endAt && Date.parse(endAt) === Date.parse(startAt)) return [startDate]
  const endExclusive = endAt
    ? Date.parse(endAt)
    : Date.parse(`${nextDateKey(asOfDate)}T00:00:00+09:00`)
  const result: DateKey[] = []
  for (let date = startDate; date <= endDate; date = nextDateKey(date)) {
    const dayStart = Date.parse(`${date}T00:00:00+09:00`)
    const dayEnd = Date.parse(`${nextDateKey(date)}T00:00:00+09:00`)
    if (Date.parse(startAt) < dayEnd && endExclusive > dayStart) result.push(date)
  }
  return result.length > 0 ? result : [startDate]
}

function longestConsecutiveDays(dates: readonly DateKey[]): number {
  let longest = 0
  let current = 0
  let previous: DateKey | undefined
  for (const date of dates) {
    if (previous && inclusiveDays(previous, date) === 2) current += 1
    else current = 1
    longest = Math.max(longest, current)
    previous = date
  }
  return longest
}
