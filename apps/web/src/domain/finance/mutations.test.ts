import { describe, expect, it } from 'vitest'
import {
  changeBudgetRule,
  changeUserLedgerEntry,
  deleteDateBudgetRule,
  deleteExpense,
  getSavingsBalance,
  resolveBudgetForDate,
  restoreExpense,
  saveExpense,
  settleDay,
  settleOverdraft,
} from './index'
import type {
  BudgetRule,
  ExpenseRecord,
  SavingsLedgerEntry,
} from '../models'
import { createEmptyFinanceState } from './state'

const currentDate = '2026-12-06'
const now = '2026-12-06T12:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

function baseRule(amountWon = 10000): BudgetRule {
  return {
    id: uuid(1),
    kind: 'base',
    amountWon,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

function expense(
  date: string,
  amountWon: number,
  id = uuid(2),
): ExpenseRecord {
  const occurredAt = `${date}T12:00:00+09:00`
  return {
    id,
    name: '테스트 지출',
    amountWon,
    occurredAt,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  }
}

function settleWithExpense(amountWon: number) {
  const state = {
    ...createEmptyFinanceState(),
    budgetRules: [baseRule()],
    expenses: [expense('2026-12-01', amountWon)],
  }
  return settleDay(state, '2026-12-01', '2026-12-02T00:00:00+09:00', idFactory())
}

describe('past finance changes', () => {
  it('reconciles a newly added expense on an already settled date', () => {
    const state = settleWithExpense(2000)
    const updated = saveExpense(
      state,
      {
        name: '추가 지출',
        amountWon: 5000,
        occurredAt: '2026-12-01T18:00:00+09:00',
      },
      currentDate,
      now,
      idFactory(500),
    )

    expect(updated.settlements[0].totalExpensesWon).toBe(7000)
    expect(updated.settlements[0].creditedSurplusWon).toBe(3000)
    expect(updated.savingsLedger.map((entry) => entry.kind)).toEqual([
      'daily-surplus',
      'correction',
    ])
    expect(getSavingsBalance(updated.savingsLedger)).toBe(3000)
  })

  it('recalculates the old and new dates when a settled expense date changes', () => {
    const firstExpense = expense('2026-12-01', 1000)
    const secondExpense = expense('2026-12-02', 2000, uuid(3))
    let state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule()],
      expenses: [firstExpense, secondExpense],
    }
    state = settleDay(state, '2026-12-01', '2026-12-02T00:00:00+09:00', idFactory())
    state = settleDay(state, '2026-12-02', '2026-12-03T00:00:00+09:00', idFactory(200))

    const updated = saveExpense(
      state,
      {
        id: firstExpense.id,
        name: firstExpense.name,
        amountWon: 3000,
        occurredAt: '2026-12-02T20:00:00+09:00',
      },
      currentDate,
      now,
      idFactory(500),
    )

    expect(updated.settlements.find((item) => item.date === '2026-12-01'))
      .toMatchObject({ totalExpensesWon: 0, creditedSurplusWon: 10000 })
    expect(updated.settlements.find((item) => item.date === '2026-12-02'))
      .toMatchObject({ totalExpensesWon: 5000, creditedSurplusWon: 5000 })
    expect(updated.savingsLedger.some((entry) => entry.kind === 'correction')).toBe(true)
  })

  it('soft-deletes a settled expense and restores the corresponding surplus through a correction', () => {
    const state = settleWithExpense(3000)
    const updated = deleteExpense(state, uuid(2), now, idFactory(500))

    expect(updated.expenses[0].deletedAt).toBe(now)
    expect(updated.expenses[0].permanentDeletionDueAt).toBe('2027-12-06T03:00:00.000Z')
    expect(updated.settlements[0]).toMatchObject({
      totalExpensesWon: 0,
      creditedSurplusWon: 10000,
    })
    expect(updated.savingsLedger.at(-1)).toMatchObject({
      kind: 'correction',
      amountWon: 3000,
    })
    expect(getSavingsBalance(updated.savingsLedger)).toBe(10000)
  })

  it('restores a soft-deleted expense and recalculates its settlement and ledger', () => {
    const deleted = deleteExpense(settleWithExpense(3000), uuid(2), now, idFactory(500))
    const restored = restoreExpense(
      deleted,
      uuid(2),
      '2026-12-07T12:00:00+09:00',
      idFactory(800),
    )

    expect(restored.expenses[0]).not.toHaveProperty('deletedAt')
    expect(restored.expenses[0]).not.toHaveProperty('permanentDeletionDueAt')
    expect(restored.settlements[0]).toMatchObject({
      totalExpensesWon: 3000,
      creditedSurplusWon: 7000,
    })
    expect(getSavingsBalance(restored.savingsLedger)).toBe(7000)
  })

  it('recalculates a past settlement after a past base-budget change', () => {
    const state = settleWithExpense(3000)
    const updated = changeBudgetRule(
      state,
      { kind: 'base', amountWon: 5000 },
      '2026-12-01',
      currentDate,
      now,
      idFactory(500),
    )

    expect(updated.settlements[0]).toMatchObject({
      budgetAmountWon: 5000,
      remainingBudgetWon: 2000,
      creditedSurplusWon: 2000,
    })
    expect(getSavingsBalance(updated.savingsLedger)).toBe(2000)
  })

  it('recalculates after a past date-specific budget override', () => {
    const state = settleWithExpense(3000)
    const updated = changeBudgetRule(
      state,
      { kind: 'date', amountWon: 4000 },
      '2026-12-01',
      currentDate,
      now,
      idFactory(500),
    )

    expect(updated.settlements[0]).toMatchObject({
      budgetType: 'date',
      budgetAmountWon: 4000,
      creditedSurplusWon: 1000,
    })
    expect(getSavingsBalance(updated.savingsLedger)).toBe(1000)
  })

  it('removes a date-specific override without deleting its history', () => {
    const state = {
      ...settleWithExpense(3000),
      budgetRules: [
        baseRule(),
        {
          id: uuid(9),
          kind: 'date' as const,
          date: '2026-12-01',
          amountWon: 5000,
          sequence: 1,
        },
      ],
    }
    const settled = {
      ...state,
      settlements: [],
      savingsLedger: [],
      overdrafts: [],
    }
    const dateSettled = settleDay(
      settled,
      '2026-12-01',
      '2026-12-02T00:00:00+09:00',
      idFactory(200),
    )
    const updated = deleteDateBudgetRule(
      dateSettled,
      '2026-12-01',
      now,
      idFactory(500),
    )

    expect(updated.budgetRules.find((rule) => rule.id === uuid(9))?.deletedAt).toBe(now)
    expect(resolveBudgetForDate(updated.budgetRules, '2026-12-01').amountWon).toBe(10000)
    expect(updated.settlements[0].creditedSurplusWon).toBe(7000)
    expect(updated.savingsLedger.some((entry) => entry.kind === 'correction')).toBe(true)
  })

  it('defers a current-date budget change and applies a future date rule on its date', () => {
    const state = { ...createEmptyFinanceState(), budgetRules: [baseRule()] }
    const todayChange = changeBudgetRule(
      state,
      { kind: 'base', amountWon: 8000 },
      currentDate,
      currentDate,
      now,
      idFactory(500),
    )

    expect(resolveBudgetForDate(todayChange.budgetRules, currentDate).amountWon).toBe(
      10000,
    )
    expect(resolveBudgetForDate(todayChange.budgetRules, '2026-12-07').amountWon).toBe(
      8000,
    )

    const futureChange = changeBudgetRule(
      state,
      { kind: 'date', amountWon: 4000 },
      '2026-12-10',
      currentDate,
      now,
      idFactory(700),
    )
    expect(resolveBudgetForDate(futureChange.budgetRules, '2026-12-09').amountWon)
      .toBe(10000)
    expect(resolveBudgetForDate(futureChange.budgetRules, '2026-12-10').amountWon)
      .toBe(4000)
  })

  it('does not allow future expenses or edits that implicitly restore a deleted expense', () => {
    const state = settleWithExpense(3000)
    expect(() =>
      saveExpense(
        state,
        {
          name: '미래 지출',
          amountWon: 1,
          occurredAt: '2026-12-07T00:00:00+09:00',
        },
        currentDate,
        now,
        idFactory(500),
      ),
    ).toThrow(/Future expenses/)

    const deleted = deleteExpense(state, uuid(2), now, idFactory(600))
    expect(() =>
      saveExpense(
        deleted,
        {
          id: uuid(2),
          name: '삭제된 항목 수정',
          amountWon: 1,
          occurredAt: '2026-12-01T12:00:00+09:00',
        },
        currentDate,
        now,
        idFactory(700),
      ),
    ).toThrow(/deleted/)
  })

  it('corrects an already charged overrun after a past expense is edited', () => {
    const expenseRecord = expense('2026-12-01', 15000)
    const initial = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule()],
      expenses: [expenseRecord],
    }
    const settled = settleDay(
      initial,
      '2026-12-01',
      '2026-12-02T00:00:00+09:00',
      idFactory(),
    )
    const overdraft = settled.overdrafts[0]
    const charged = settleOverdraft(settled, overdraft.id, now, idFactory(500))
    const updated = saveExpense(
      charged,
      {
        id: expenseRecord.id,
        name: expenseRecord.name,
        amountWon: 12000,
        occurredAt: expenseRecord.occurredAt,
      },
      currentDate,
      now,
      idFactory(800),
    )

    expect(updated.settlements[0].overrunAmountWon).toBe(2000)
    expect(updated.overdrafts[0]).toMatchObject({
      status: 'settled',
      amountWon: 2000,
      settledAmountWon: 2000,
    })
    expect(getSavingsBalance(updated.savingsLedger)).toBe(-2000)
    expect(updated.savingsLedger.find(
      (entry) => entry.kind === 'correction' && entry.amountWon === 3000,
    )).toMatchObject({ occurredAt: now })
  })

  it('updates a user ledger entry time and amount without deleting its source', () => {
    const entry: SavingsLedgerEntry = {
      id: uuid(8),
      kind: 'manual-deposit',
      amountWon: 1000,
      occurredAt: '2026-12-01T12:00:00+09:00',
      recordedAt: '2026-12-01T12:00:00+09:00',
      sequence: 0,
    }
    const updated = changeUserLedgerEntry(
      { ...createEmptyFinanceState(), savingsLedger: [entry] },
      entry.id,
      { amountWon: 2000, occurredAt: '2026-12-02T12:00:00+09:00' },
      now,
      idFactory(500),
    )

    expect(updated.savingsLedger[0]).toEqual(entry)
    expect(updated.savingsLedger).toHaveLength(3)
    expect(getSavingsBalance(updated.savingsLedger)).toBe(2000)
  })
})
