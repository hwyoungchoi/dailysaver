import type {
  BudgetRule,
  DateKey,
  ExpenseRecord,
  IsoDateTime,
  SavingsLedgerEntry,
} from '../models'
import {
  calculateDailyBudgetSummary,
  scheduleBudgetChange,
  type BudgetRuleDraft,
  type DailyBudgetSummary,
} from './budgets'
import {
  assertDateKey,
  assertZonedDateTime,
  kstDateKeyFromInstant,
  oneKstCalendarYearAfter,
} from './dates'
import { assertUuid } from './ids'
import {
  cancelLedgerEntry,
  replaceUserLedgerEntry,
  restoreLedgerEntry,
  type IdFactory,
} from './ledger'
import { assertWonAmount } from './money'
import { reconcileSettledDays } from './settlements'
import type { FinanceState } from './state'

export interface ExpenseDraft {
  id?: string
  name: string
  amountWon: number
  occurredAt: IsoDateTime
}

export function saveExpense(
  state: FinanceState,
  draft: ExpenseDraft,
  todayDate: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertDateKey(todayDate)
  assertZonedDateTime(recordedAt)
  assertZonedDateTime(draft.occurredAt)
  assertWonAmount(draft.amountWon, 'expense')
  if (!draft.name.trim()) {
    throw new TypeError('Expense name cannot be empty.')
  }

  const date = kstDateKeyFromInstant(draft.occurredAt)
  if (date > todayDate) {
    throw new RangeError('Future expenses are not allowed.')
  }

  const existing = draft.id
    ? state.expenses.find((expense) => expense.id === draft.id)
    : undefined
  if (draft.id && !existing) {
    throw new Error(`Expense ${draft.id} was not found.`)
  }
  if (existing?.deletedAt) {
    throw new Error(`Expense ${draft.id} is deleted and cannot be edited.`)
  }

  const id = existing?.id ?? idFactory()
  assertUuid(id)
  const expense: ExpenseRecord = {
    id,
    name: draft.name.trim(),
    amountWon: draft.amountWon,
    occurredAt: draft.occurredAt,
    createdAt: existing?.createdAt ?? recordedAt,
    updatedAt: recordedAt,
  }
  const expenses = existing
    ? state.expenses.map((item) => (item.id === existing.id ? expense : item))
    : [...state.expenses, expense]

  const firstAffectedDate = existing
    ? minDate(date, kstDateKeyFromInstant(existing.occurredAt))
    : date

  return reconcileSettledDays(
    { ...state, expenses },
    firstAffectedDate,
    recordedAt,
    idFactory,
  )
}

export function deleteExpense(
  state: FinanceState,
  expenseId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(recordedAt)
  const existing = state.expenses.find((expense) => expense.id === expenseId)
  if (!existing) {
    throw new Error(`Expense ${expenseId} was not found.`)
  }
  if (existing.deletedAt) {
    return state
  }

  const expense: ExpenseRecord = {
    ...existing,
    deletedAt: recordedAt,
    permanentDeletionDueAt: oneKstCalendarYearAfter(recordedAt),
    deletionCycleId: `${existing.id}:${recordedAt}`,
    deletionReason: 'user-requested',
    permanentDeletionCancelledAt: undefined,
    updatedAt: recordedAt,
  }
  const nextState = {
    ...state,
    expenses: state.expenses.map((item) =>
      item.id === existing.id ? expense : item,
    ),
  }

  return reconcileSettledDays(
    nextState,
    kstDateKeyFromInstant(existing.occurredAt),
    recordedAt,
    idFactory,
  )
}

export function restoreExpense(
  state: FinanceState,
  expenseId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(recordedAt)
  const existing = state.expenses.find((expense) => expense.id === expenseId)
  if (!existing) {
    throw new Error(`Expense ${expenseId} was not found.`)
  }
  if (!existing.deletedAt) return state

  const {
    deletedAt: _deletedAt,
    permanentDeletionDueAt: _permanentDeletionDueAt,
    deletionCycleId: _deletionCycleId,
    deletionReason: _deletionReason,
    permanentDeletionCancelledAt: _permanentDeletionCancelledAt,
    ...restoredExpense
  } = existing
  const expenses = state.expenses.map((expense) =>
    expense.id === expenseId
      ? { ...restoredExpense, updatedAt: recordedAt }
      : expense,
  )
  return reconcileSettledDays(
    { ...state, expenses },
    kstDateKeyFromInstant(existing.occurredAt),
    recordedAt,
    idFactory,
  )
}

export function changeBudgetRule(
  state: FinanceState,
  draft: BudgetRuleDraft,
  selectedDate: DateKey,
  currentDate: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(recordedAt)
  let sequence = -1
  for (const rule of state.budgetRules) {
    sequence = Math.max(sequence, rule.sequence)
  }
  sequence += 1
  if (!Number.isSafeInteger(sequence)) {
    throw new RangeError('Budget rule sequence exceeded the safe integer range.')
  }

  const id = idFactory()
  assertUuid(id)
  const rule = scheduleBudgetChange(
    draft,
    selectedDate,
    currentDate,
    id,
    sequence,
  )
  const budgetRules: BudgetRule[] = [...state.budgetRules, rule]
  const effectiveDate = rule.kind === 'date' ? rule.date : rule.effectiveFrom

  return reconcileSettledDays(
    { ...state, budgetRules },
    effectiveDate,
    recordedAt,
    idFactory,
  )
}

export function deleteDateBudgetRule(
  state: FinanceState,
  date: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertDateKey(date)
  assertZonedDateTime(recordedAt)
  const activeRules = state.budgetRules.filter(
    (rule) => rule.kind === 'date' && rule.date === date && !rule.deletedAt,
  )
  if (activeRules.length === 0) {
    return state
  }

  const budgetRules = state.budgetRules.map((rule) =>
    activeRules.some((active) => active.id === rule.id)
      ? { ...rule, deletedAt: recordedAt }
      : rule,
  )
  return reconcileSettledDays(
    { ...state, budgetRules },
    date,
    recordedAt,
    idFactory,
  )
}

export function changeUserLedgerEntry(
  state: FinanceState,
  entryId: string,
  replacement: Pick<SavingsLedgerEntry, 'amountWon' | 'occurredAt'>,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  return {
    ...state,
    savingsLedger: replaceUserLedgerEntry(
      state.savingsLedger,
      entryId,
      replacement,
      recordedAt,
      idFactory,
    ),
  }
}

export function cancelSavingsEntry(
  state: FinanceState,
  entryId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  return {
    ...state,
    savingsLedger: cancelLedgerEntry(
      state.savingsLedger,
      entryId,
      recordedAt,
      idFactory,
    ),
  }
}

export function restoreSavingsEntry(
  state: FinanceState,
  entryId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  return {
    ...state,
    savingsLedger: restoreLedgerEntry(
      state.savingsLedger,
      entryId,
      recordedAt,
      idFactory,
    ),
  }
}

export function summarizeDate(
  state: FinanceState,
  date: DateKey,
): DailyBudgetSummary {
  return calculateDailyBudgetSummary(date, state.budgetRules, state.expenses)
}

function minDate(left: DateKey, right: DateKey): DateKey {
  return left < right ? left : right
}
