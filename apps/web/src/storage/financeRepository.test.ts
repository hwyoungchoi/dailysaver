import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import {
  saveWishlistItem,
  saveExpense,
  settleDay,
} from '../domain/finance'
import type { BudgetRule, ExpenseRecord } from '../domain/models'
import { createEmptyFinanceState } from '../domain/finance/state'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { commitFinanceState, loadFinanceState, mutateFinanceAtomically } from './financeRepository'

const recordedAt = '2026-12-06T12:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

function budgetRule(): BudgetRule {
  return {
    id: uuid(1),
    kind: 'base',
    amountWon: 10000,
    effectiveFrom: '2026-01-01',
    sequence: 0,
  }
}

function expense(): ExpenseRecord {
  const occurredAt = '2026-12-01T12:00:00+09:00'
  return {
    id: uuid(2),
    name: '테스트 지출',
    amountWon: 2000,
    occurredAt,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  }
}

describe('finance repository transactions', () => {
  it('persists finance changes and recalculations in one repository commit', async () => {
    const repository = new IndexedDbSavingsRepository(`finance-${crypto.randomUUID()}`)
    await repository.initialize()

    const empty = createEmptyFinanceState()
    const initial = {
      ...empty,
      budgetRules: [budgetRule()],
      expenses: [expense()],
    }
    const settled = settleDay(
      initial,
      '2026-12-01',
      '2026-12-02T00:00:00+09:00',
      idFactory(),
    )
    await commitFinanceState(repository, empty, settled)

    const updated = await mutateFinanceAtomically(repository, (state) =>
      saveExpense(
        state,
        {
          id: uuid(2),
          name: '수정된 지출',
          amountWon: 6000,
          occurredAt: '2026-12-01T12:00:00+09:00',
        },
        '2026-12-06',
        recordedAt,
        idFactory(500),
      ),
    )
    const persisted = await loadFinanceState(repository)

    expect(updated.settlements[0].creditedSurplusWon).toBe(4000)
    expect(persisted.expenses[0].amountWon).toBe(6000)
    expect(persisted.settlements[0].creditedSurplusWon).toBe(4000)
    expect(persisted.savingsLedger.map((entry) => entry.kind)).toEqual([
      'daily-surplus',
      'correction',
    ])
    await repository.close()
  })

  it('does not write anything when a calculation fails before commit', async () => {
    const repository = new IndexedDbSavingsRepository(`rollback-${crypto.randomUUID()}`)
    await repository.initialize()
    await repository.commit([
      { type: 'put', store: 'budgetRules', value: budgetRule() },
    ])

    await expect(
      mutateFinanceAtomically(repository, (state) => {
        saveExpense(
          state,
          {
            name: '잘못된 지출',
            amountWon: -1,
            occurredAt: '2026-12-01T12:00:00+09:00',
          },
          '2026-12-06',
          recordedAt,
          idFactory(500),
        )
        return state
      }),
    ).rejects.toThrow(/non-negative safe integer/)

    await expect(repository.list('expenses')).resolves.toEqual([])
    await expect(repository.list('budgetRules')).resolves.toHaveLength(1)
    await repository.close()
  })

  it('atomically stores wishlist changes alongside finance state', async () => {
    const repository = new IndexedDbSavingsRepository(`wishlist-${crypto.randomUUID()}`)
    await repository.initialize()

    await mutateFinanceAtomically(repository, (state) =>
      saveWishlistItem(
        state,
        { name: '테스트 위시', amountWon: 5000 },
        recordedAt,
        idFactory(),
      ),
    )

    await expect(loadFinanceState(repository)).resolves.toMatchObject({
      wishlist: [{ name: '테스트 위시', amountWon: 5000, sequence: 0 }],
    })
    await repository.close()
  })
})
