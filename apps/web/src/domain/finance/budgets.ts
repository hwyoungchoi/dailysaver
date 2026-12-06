import type {
  BudgetRule,
  DateKey,
  ExpenseRecord,
  Weekday,
} from '../models'
import { assertDateKey, kstDateKeyFromInstant, nextDateKey, weekdayForDate } from './dates'
import { assertUuid } from './ids'
import { addWon, assertWonAmount } from './money'

export type BudgetType = BudgetRule['kind'] | 'unconfigured'

export interface ResolvedBudget {
  amountWon: number
  type: BudgetType
  configured: boolean
  ruleId?: string
}

export interface DailyBudgetSummary extends ResolvedBudget {
  date: DateKey
  totalExpensesWon: number
  remainingBudgetWon: number
  overrunAmountWon: number
}

export type BudgetRuleDraft =
  | { kind: 'base'; amountWon: number }
  | { kind: 'weekday'; weekday: Weekday; amountWon: number }
  | { kind: 'date'; amountWon: number }

export function resolveBudgetForDate(
  rules: readonly BudgetRule[],
  date: DateKey,
): ResolvedBudget {
  assertDateKey(date)

  const dateRules: BudgetRule[] = []
  const weekdayRules: BudgetRule[] = []
  const baseRules: BudgetRule[] = []
  const weekday = weekdayForDate(date)

  for (const rule of rules) {
    if (rule.deletedAt) {
      continue
    }
    assertWonAmount(rule.amountWon, `budget rule ${rule.id}`)
    if (!Number.isSafeInteger(rule.sequence) || rule.sequence < 0) {
      throw new RangeError(`Budget rule ${rule.id} has an invalid sequence.`)
    }

    if (rule.kind === 'date') {
      assertDateKey(rule.date)
      if (rule.date === date) {
        dateRules.push(rule)
      }
    } else {
      assertDateKey(rule.effectiveFrom)
      if (rule.kind === 'weekday' && (rule.weekday < 1 || rule.weekday > 7)) {
        throw new RangeError(`Budget rule ${rule.id} has an invalid weekday.`)
      }
      if (rule.effectiveFrom > date) {
        continue
      }
      if (rule.kind === 'weekday' && rule.weekday === weekday) {
        weekdayRules.push(rule)
      } else if (rule.kind === 'base') {
        baseRules.push(rule)
      }
    }
  }

  const selected =
    latestRule(dateRules) ?? latestRule(weekdayRules) ?? latestRule(baseRules)

  if (!selected) {
    return { amountWon: 0, type: 'unconfigured', configured: false }
  }

  return {
    amountWon: selected.amountWon,
    type: selected.kind,
    configured: true,
    ruleId: selected.id,
  }
}

export function calculateDailyBudgetSummary(
  date: DateKey,
  rules: readonly BudgetRule[],
  expenses: readonly ExpenseRecord[],
): DailyBudgetSummary {
  const budget = resolveBudgetForDate(rules, date)
  let totalExpensesWon = 0

  for (const expense of expenses) {
    if (expense.deletedAt || kstDateKeyFromInstant(expense.occurredAt) !== date) {
      continue
    }

    assertWonAmount(expense.amountWon, `expense ${expense.id}`)
    totalExpensesWon = addWon(totalExpensesWon, expense.amountWon)
  }

  const remainingBudgetWon = budget.configured
    ? Math.max(budget.amountWon - totalExpensesWon, 0)
    : 0
  const overrunAmountWon = budget.configured
    ? Math.max(totalExpensesWon - budget.amountWon, 0)
    : 0

  return {
    date,
    ...budget,
    totalExpensesWon,
    remainingBudgetWon,
    overrunAmountWon,
  }
}

export function scheduleBudgetChange(
  draft: BudgetRuleDraft,
  selectedDate: DateKey,
  currentDate: DateKey,
  id: string,
  sequence: number,
): BudgetRule {
  assertDateKey(selectedDate)
  assertDateKey(currentDate)
  assertWonAmount(draft.amountWon, 'budget')
  assertUuid(id)
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new RangeError('Budget rule sequence must be a non-negative safe integer.')
  }
  if (draft.kind === 'weekday' && (draft.weekday < 1 || draft.weekday > 7)) {
    throw new RangeError('Weekday must use ISO numbering from 1 through 7.')
  }

  const effectiveDate =
    selectedDate === currentDate ? nextDateKey(currentDate) : selectedDate

  if (draft.kind === 'date') {
    return {
      id,
      kind: 'date',
      date: effectiveDate,
      amountWon: draft.amountWon,
      sequence,
    }
  }

  if (draft.kind === 'weekday') {
    return {
      id,
      kind: 'weekday',
      weekday: draft.weekday,
      effectiveFrom: effectiveDate,
      amountWon: draft.amountWon,
      sequence,
    }
  }

  return {
    id,
    kind: 'base',
    effectiveFrom: effectiveDate,
    amountWon: draft.amountWon,
    sequence,
  }
}

function latestRule(rules: readonly BudgetRule[]): BudgetRule | undefined {
  return [...rules].sort((left, right) => {
    const leftDate = left.kind === 'date' ? left.date : left.effectiveFrom
    const rightDate = right.kind === 'date' ? right.date : right.effectiveFrom
    return (
      rightDate.localeCompare(leftDate) ||
      right.sequence - left.sequence ||
      right.id.localeCompare(left.id)
    )
  })[0]
}
