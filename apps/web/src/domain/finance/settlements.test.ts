import { describe, expect, it } from 'vitest'
import {
  catchUpSettlements,
  getSavingsBalance,
  settleCatchUp,
  settleDay,
  settleOverdraft,
} from './index'
import type {
  BudgetRule,
  ExpenseRecord,
  SavingsLedgerEntry,
} from '../models'
import { createEmptyFinanceState } from './state'

const recordedAt = '2026-12-06T12:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

function baseRule(amountWon: number): BudgetRule {
  return {
    id: uuid(1),
    kind: 'base',
    amountWon,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

function expense(date: string, amountWon: number): ExpenseRecord {
  const occurredAt = `${date}T12:00:00+09:00`
  return {
    id: uuid(2),
    name: '테스트 지출',
    amountWon,
    occurredAt,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  }
}

function ledgerEntry(
  kind: SavingsLedgerEntry['kind'],
  amountWon: number,
  sequence = 0,
): SavingsLedgerEntry {
  return {
    id: uuid(3),
    kind,
    amountWon,
    occurredAt: '2026-12-01T10:00:00+09:00',
    recordedAt: '2026-12-01T10:00:00+09:00',
    sequence,
  }
}

describe('daily settlement', () => {
  it('credits the entire remaining configured budget once', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(10000)],
      expenses: [expense('2026-12-05', 2500)],
    }

    const result = settleDay(state, '2026-12-05', recordedAt, idFactory())

    expect(result.settlements[0]).toMatchObject({
      date: '2026-12-05',
      status: 'completed',
      totalExpensesWon: 2500,
      remainingBudgetWon: 7500,
      overrunAmountWon: 0,
      settledAt: '2026-12-06T00:00:00+09:00',
      creditedSurplusWon: 7500,
    })
    expect(result.savingsLedger).toMatchObject([
      { kind: 'daily-surplus', amountWon: 7500 },
    ])
    expect(getSavingsBalance(result.savingsLedger)).toBe(7500)
  })

  it('does not auto-save or create an overrun for an unconfigured date', () => {
    const state = {
      ...createEmptyFinanceState(),
      expenses: [expense('2026-12-05', 4000)],
    }

    const result = settleDay(state, '2026-12-05', recordedAt, idFactory())

    expect(result.settlements[0]).toMatchObject({
      budgetConfigured: false,
      budgetType: 'unconfigured',
      remainingBudgetWon: 0,
      overrunAmountWon: 0,
      creditedSurplusWon: 0,
    })
    expect(result.savingsLedger).toHaveLength(0)
    expect(result.overdrafts).toHaveLength(0)
  })

  it('settles a configured zero budget as configured and creates a pending overrun', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(0)],
      expenses: [expense('2026-12-05', 1)],
    }

    const result = settleDay(state, '2026-12-05', recordedAt, idFactory())

    expect(result.settlements[0]).toMatchObject({
      budgetConfigured: true,
      overrunAmountWon: 1,
    })
    expect(result.overdrafts[0]).toMatchObject({
      amountWon: 1,
      status: 'pending',
      settledAmountWon: 0,
    })
    expect(result.savingsLedger).toHaveLength(0)
  })

  it('does not create duplicate settlements for the same date', () => {
    const state = { ...createEmptyFinanceState(), budgetRules: [baseRule(1000)] }
    const first = settleDay(state, '2026-12-05', recordedAt, idFactory())
    const repeated = settleDay(first, '2026-12-05', recordedAt, idFactory(500))

    expect(repeated).toBe(first)
    expect(repeated.settlements).toHaveLength(1)
    expect(repeated.savingsLedger).toHaveLength(1)
  })

  it('catches up missed dates in order and remains idempotent on a second run', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(1000)],
    }
    const caughtUp = settleCatchUp(
      state,
      '2026-12-03',
      '2026-12-06',
      recordedAt,
      idFactory(),
    )

    expect(caughtUp.settlements.map((settlement) => settlement.date)).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
    ])
    expect(caughtUp.savingsLedger.map((entry) => entry.sequence)).toEqual([0, 1, 2])
    expect(
      settleCatchUp(
        caughtUp,
        '2026-12-03',
        '2026-12-06',
        recordedAt,
        idFactory(500),
      ),
    ).toBe(caughtUp)
  })

  it('uses the KST date to choose which dates are eligible for catch-up', () => {
    const beforeKstMidnight = catchUpSettlements(
      createEmptyFinanceState(),
      '2026-12-05',
      '2026-12-05T14:59:59Z',
      idFactory(),
    )
    const afterKstMidnight = catchUpSettlements(
      createEmptyFinanceState(),
      '2026-12-05',
      '2026-12-05T15:00:00Z',
      idFactory(),
    )

    expect(beforeKstMidnight.settlements).toHaveLength(0)
    expect(afterKstMidnight.settlements.map((settlement) => settlement.date)).toEqual([
      '2026-12-05',
    ])
  })

  it('keeps an overrun pending without changing the savings balance', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(10000)],
      expenses: [expense('2026-12-05', 15000)],
    }
    const result = settleDay(state, '2026-12-05', recordedAt, idFactory())

    expect(result.overdrafts[0]).toMatchObject({
      amountWon: 5000,
      status: 'pending',
    })
    expect(getSavingsBalance(result.savingsLedger)).toBe(0)
  })

  it('deducts a selected overrun once even when the savings balance goes negative', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(10000)],
      expenses: [expense('2026-12-05', 15000)],
      savingsLedger: [ledgerEntry('direct-purchase', -20000)],
    }
    const settled = settleDay(state, '2026-12-05', recordedAt, idFactory())
    const overdraftId = settled.overdrafts[0].id
    const charged = settleOverdraft(settled, overdraftId, recordedAt, idFactory(500))
    const repeated = settleOverdraft(charged, overdraftId, recordedAt, idFactory(800))

    expect(charged.overdrafts[0]).toMatchObject({
      status: 'settled',
      settledAmountWon: 5000,
    })
    expect(getSavingsBalance(charged.savingsLedger)).toBe(-25000)
    expect(repeated).toBe(charged)
  })

  it('keeps overdraft settlement independent for separate dates', () => {
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(1000)],
      expenses: [expense('2026-12-04', 2000), expense('2026-12-05', 3000)],
    }
    const firstDay = settleDay(state, '2026-12-04', recordedAt, idFactory())
    const secondDay = settleDay(firstDay, '2026-12-05', recordedAt, idFactory(200))
    const secondDayOverdraft = secondDay.overdrafts.find(
      (record) => record.date === '2026-12-05',
    )
    if (!secondDayOverdraft) {
      throw new Error('Expected the second date to have a pending overrun.')
    }
    const settled = settleOverdraft(
      secondDay,
      secondDayOverdraft.id,
      recordedAt,
      idFactory(300),
    )

    expect(settled.overdrafts.map((record) => record.status)).toEqual([
      'pending',
      'settled',
    ])
    expect(getSavingsBalance(settled.savingsLedger)).toBe(-2000)
  })

  it('uses safe integer amounts for large settlements', () => {
    const amountWon = Number.MAX_SAFE_INTEGER
    const state = {
      ...createEmptyFinanceState(),
      budgetRules: [baseRule(amountWon)],
    }
    const result = settleDay(state, '2026-12-05', recordedAt, idFactory())

    expect(result.savingsLedger[0].amountWon).toBe(amountWon)
    expect(getSavingsBalance(result.savingsLedger)).toBe(amountWon)
  })
})
