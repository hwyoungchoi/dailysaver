import { describe, expect, it } from 'vitest'
import {
  calculateDailyBudgetSummary,
  resolveBudgetForDate,
  scheduleBudgetChange,
} from './budgets'
import { kstDateKeyFromInstant } from './dates'
import type { BudgetRule, ExpenseRecord } from '../models'

const date = '2026-12-06'
const timestamp = '2026-12-06T12:00:00+09:00'
const uuid = '00000000-0000-4000-8000-000000000001'

function baseRule(amountWon: number): BudgetRule {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    kind: 'base',
    amountWon,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

function weekdayRule(amountWon: number): BudgetRule {
  return {
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'weekday',
    amountWon,
    weekday: 7,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

function expense(amountWon: number, occurredAt = timestamp): ExpenseRecord {
  return {
    id: '00000000-0000-4000-8000-000000000020',
    name: '테스트 지출',
    amountWon,
    occurredAt,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

describe('budget resolution and daily summary', () => {
  it('uses the base budget when it is the only rule', () => {
    expect(resolveBudgetForDate([baseRule(30000)], date)).toMatchObject({
      amountWon: 30000,
      type: 'base',
      configured: true,
    })
  })

  it('prefers a matching weekday budget over the base budget', () => {
    expect(
      resolveBudgetForDate([baseRule(30000), weekdayRule(20000)], date),
    ).toMatchObject({ amountWon: 20000, type: 'weekday' })
  })

  it('prefers a date budget over a matching weekday budget', () => {
    const dateRule: BudgetRule = {
      id: '00000000-0000-4000-8000-000000000012',
      kind: 'date',
      date,
      amountWon: 15000,
      sequence: 1,
    }

    expect(
      resolveBudgetForDate(
        [baseRule(30000), weekdayRule(20000), dateRule],
        date,
      ),
    ).toMatchObject({ amountWon: 15000, type: 'date' })
  })

  it('keeps an unconfigured date distinct from a configured zero-won budget', () => {
    expect(calculateDailyBudgetSummary(date, [], [expense(5000)])).toMatchObject({
      amountWon: 0,
      type: 'unconfigured',
      configured: false,
      totalExpensesWon: 5000,
      remainingBudgetWon: 0,
      overrunAmountWon: 0,
    })
  })

  it('reports zero expenses for a configured day without spending', () => {
    expect(calculateDailyBudgetSummary(date, [baseRule(1)], [])).toMatchObject({
      totalExpensesWon: 0,
      remainingBudgetWon: 1,
      overrunAmountWon: 0,
    })
  })

  it('calculates remaining budget when spending is below budget', () => {
    expect(
      calculateDailyBudgetSummary(date, [baseRule(10000)], [expense(6000)]),
    ).toMatchObject({ remainingBudgetWon: 4000, overrunAmountWon: 0 })
  })

  it('returns zero remaining budget when spending exactly equals budget', () => {
    expect(
      calculateDailyBudgetSummary(date, [baseRule(10000)], [expense(10000)]),
    ).toMatchObject({ remainingBudgetWon: 0, overrunAmountWon: 0 })
  })

  it('reports a one-won overrun', () => {
    expect(
      calculateDailyBudgetSummary(date, [baseRule(10000)], [expense(10001)]),
    ).toMatchObject({ remainingBudgetWon: 0, overrunAmountWon: 1 })
  })

  it('reports a large overrun using integer arithmetic', () => {
    expect(
      calculateDailyBudgetSummary(date, [baseRule(1)], [expense(9000000000000)]),
    ).toMatchObject({
      remainingBudgetWon: 0,
      overrunAmountWon: 8999999999999,
    })
  })

  it('accepts zero and one-won budgets without fractional arithmetic', () => {
    expect(
      calculateDailyBudgetSummary(date, [baseRule(0)], [expense(0)]),
    ).toMatchObject({ configured: true, remainingBudgetWon: 0 })
    expect(
      calculateDailyBudgetSummary(date, [baseRule(1)], [expense(0)]),
    ).toMatchObject({ remainingBudgetWon: 1 })
  })

  it('supports safe-integer maximum values and rejects overflow', () => {
    const maximum = Number.MAX_SAFE_INTEGER
    expect(
      calculateDailyBudgetSummary(date, [baseRule(maximum)], [expense(maximum - 1)]),
    ).toMatchObject({ remainingBudgetWon: 1 })
    expect(() =>
      calculateDailyBudgetSummary(date, [baseRule(maximum)], [
        expense(maximum),
        {
          ...expense(1),
          id: '00000000-0000-4000-8000-000000000021',
        },
      ]),
    ).toThrow(/safe integer/)
  })

  it('schedules changes to the current date for the following date', () => {
    expect(
      scheduleBudgetChange(
        { kind: 'date', amountWon: 9000 },
        date,
        date,
        uuid,
        1,
      ),
    ).toMatchObject({ kind: 'date', date: '2026-12-07', amountWon: 9000 })
  })

  it('leaves past and future budget change dates unchanged', () => {
    expect(
      scheduleBudgetChange(
        { kind: 'base', amountWon: 9000 },
        '2026-12-05',
        date,
        uuid,
        1,
      ),
    ).toMatchObject({ kind: 'base', effectiveFrom: '2026-12-05' })
    expect(
      scheduleBudgetChange(
        { kind: 'base', amountWon: 9000 },
        '2026-12-10',
        date,
        uuid,
        2,
      ),
    ).toMatchObject({ kind: 'base', effectiveFrom: '2026-12-10' })
  })

  it('groups expenses by their KST calendar date', () => {
    const beforeMidnightUtc = '2026-12-05T14:59:59Z'
    const atMidnightUtc = '2026-12-05T15:00:00Z'
    expect(kstDateKeyFromInstant(beforeMidnightUtc)).toBe('2026-12-05')
    expect(kstDateKeyFromInstant(atMidnightUtc)).toBe('2026-12-06')

    const summary = calculateDailyBudgetSummary(date, [baseRule(10000)], [
      expense(4000, beforeMidnightUtc),
      {
        ...expense(3000, atMidnightUtc),
        id: '00000000-0000-4000-8000-000000000022',
      },
    ])
    expect(summary.totalExpensesWon).toBe(3000)
  })
})
