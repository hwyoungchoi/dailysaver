import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cancelSavingsEntry,
  createSavingsEntry,
  createUuid,
  getSavingsBalance,
  purchaseWishlistItem,
  saveWishlistItem,
  saveExpense,
  settleDay,
  settleOverdraft,
  type FinanceState,
} from '../domain/finance'
import type { BudgetRule, ExpenseRecord } from '../domain/models'
import { createEmptyFinanceState } from '../domain/finance/state'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { commitFinanceSnapshot, commitFinanceState, loadFinanceState, mutateFinanceAtomically, readFinanceSnapshot } from './financeRepository'
import { RevisionConflictError } from './repository'
import { runSettlementCatchUp } from './settlementScheduler'
import { appendPurchaseRefund, cancelPurchase, purchaseRefundHistory, summarizePurchaseRefunds } from '../domain/finance/purchaseRefunds'

const recordedAt = '2026-12-06T12:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

function budgetRule(): Extract<BudgetRule, { kind: 'base' }> {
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

const concurrentRepositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(concurrentRepositories.splice(0).map((repository) => repository.close()))
})

async function concurrentPair(): Promise<[IndexedDbSavingsRepository, IndexedDbSavingsRepository]> {
  const name = `finance-concurrent-${crypto.randomUUID()}`
  const left = new IndexedDbSavingsRepository(name)
  const right = new IndexedDbSavingsRepository(name)
  concurrentRepositories.push(left, right)
  await Promise.all([left.initialize(), right.initialize()])
  return [left, right]
}

function synchronizeFirstCommits(repositories: readonly IndexedDbSavingsRepository[]) {
  let arrivals = 0
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  for (const repository of repositories) {
    const commit = repository.commitIfRevision.bind(repository)
    let first = true
    vi.spyOn(repository, 'commitIfRevision').mockImplementation(async (operations, revision) => {
      if (first) {
        first = false
        arrivals += 1
        if (arrivals === repositories.length) release()
        await barrier
      }
      await commit(operations, revision)
    })
  }
}

function savingsChange(kind: 'manual-deposit' | 'manual-withdrawal' | 'direct-purchase', amountWon: number) {
  return (state: FinanceState) => createSavingsEntry(state, {
    kind, amountWon, occurredAt: recordedAt, recordedAt,
  }, createUuid)
}

describe('finance repository transactions', () => {
  it('rolls back cancellation ledger and wishlist together on a transaction error', async () => {
    const [repository] = await concurrentPair()
    const initial = await mutateFinanceAtomically(repository, (state) =>
      saveWishlistItem(state, { name: '취소 대상', amountWon: 5000 }, recordedAt, createUuid))
    const purchased = await mutateFinanceAtomically(repository, (state) =>
      purchaseWishlistItem(state, initial.wishlist[0].id, recordedAt, recordedAt, 1000, createUuid))
    const snapshot = await readFinanceSnapshot(repository)
    const next = cancelPurchase(snapshot.state, purchased.savingsLedger[0].id, recordedAt, createUuid)
    const badExpense = new Proxy(expense(), {})
    await expect(commitFinanceSnapshot(repository, snapshot, next, [
      { type: 'put', store: 'expenses', value: badExpense },
    ])).rejects.toThrow()
    const after = await readFinanceSnapshot(repository)
    expect(after.revision).toBe(snapshot.revision)
    expect(after.state).toEqual(snapshot.state)
  })

  it('allows only one concurrent cancellation after revision conflict', async () => {
    const [left, right] = await concurrentPair()
    const purchased = await mutateFinanceAtomically(left, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 5000, occurredAt: recordedAt, recordedAt,
    }, createUuid))
    synchronizeFirstCommits([left, right])
    const id = purchased.savingsLedger[0].id
    const results = await Promise.allSettled([left, right].map((repository) =>
      mutateFinanceAtomically(repository, (state) => cancelPurchase(state, id, recordedAt, createUuid))))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const final = await loadFinanceState(left)
    expect(final.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(final.savingsLedger)).toBe(0)
  })

  it('recalculates concurrent cancellation and partial refund without double recovery', async () => {
    const [left, right] = await concurrentPair()
    const purchased = await mutateFinanceAtomically(left, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 5000, externalPaymentWon: 1000,
      occurredAt: recordedAt, recordedAt,
    }, createUuid))
    const id = purchased.savingsLedger[0].id
    synchronizeFirstCommits([left, right])
    const results = await Promise.allSettled([
      mutateFinanceAtomically(left, (state) => cancelPurchase(state, id, recordedAt, createUuid)),
      mutateFinanceAtomically(right, (state) => appendPurchaseRefund(state, id, {
        kind: 'refund', savingsWon: 2000, externalExpectedWon: 500, occurredAt: recordedAt,
      }, recordedAt, createUuid)),
    ])
    expect(results[0].status).toBe('fulfilled')
    const final = await loadFinanceState(left)
    expect(getSavingsBalance(final.savingsLedger)).toBe(0)
    const history = purchaseRefundHistory(final.savingsLedger, id)
    expect(history.filter((event) => event.kind === 'purchase-cancellation')).toHaveLength(1)
    expect(summarizePurchaseRefunds({ id, savingsWon: 4000, externalWon: 1000 }, history))
      .toMatchObject({ cancelled: true, savingsRefundedWon: 4000, externalExpectedWon: 1000 })
  })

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
    await repository.commitIfRevision([
      { type: 'put', store: 'budgetRules', value: budgetRule() },
    ], (await repository.readSnapshot([])).revision)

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

describe('concurrent finance operations', () => {
  it('recomputes simultaneous refunds against the same purchase without exceeding its funding', async () => {
    const [left, right] = await concurrentPair()
    const purchased = await mutateFinanceAtomically(left, savingsChange('direct-purchase', 10000))
    const purchaseId = purchased.savingsLedger[0].id
    synchronizeFirstCommits([left, right])
    const results = await Promise.allSettled([left, right].map((repository) =>
      mutateFinanceAtomically(repository, (state) => appendPurchaseRefund(state, purchaseId, {
        kind: 'refund', savingsWon: 6000, externalExpectedWon: 0, occurredAt: recordedAt,
      }, recordedAt, createUuid)),
    ))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const saved = await loadFinanceState(left)
    expect(saved.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(saved.savingsLedger)).toBe(-4000)
    expect(summarizePurchaseRefunds(
      { id: purchaseId, savingsWon: 10000, externalWon: 0 },
      purchaseRefundHistory(saved.savingsLedger, purchaseId),
    ).savingsRefundedWon).toBe(6000)
  })

  it('does not save any refund records when the commit fails', async () => {
    const [repository] = await concurrentPair()
    const purchased = await mutateFinanceAtomically(repository, savingsChange('direct-purchase', 10000))
    vi.spyOn(repository, 'commitIfRevision').mockRejectedValueOnce(new Error('injected storage failure'))
    await expect(mutateFinanceAtomically(repository, (state) => appendPurchaseRefund(state, purchased.savingsLedger[0].id, {
      kind: 'refund', savingsWon: 5000, externalExpectedWon: 0, occurredAt: recordedAt,
    }, recordedAt, createUuid))).rejects.toThrow('injected storage failure')
    const saved = await loadFinanceState(repository)
    expect(saved.savingsLedger).toEqual(purchased.savingsLedger)
    expect(getSavingsBalance(saved.savingsLedger)).toBe(-10000)
  })

  it.each([
    ['deposit and purchase', 'manual-deposit', 20000, 'direct-purchase', 25000, -5000],
    ['deposit and withdrawal', 'manual-deposit', 20000, 'manual-withdrawal', 3000, 17000],
    ['two purchases', 'direct-purchase', 8000, 'direct-purchase', 3000, -11000],
  ] as const)('recomputes %s across repository handles', async (_label, firstKind, firstAmount, secondKind, secondAmount, expected) => {
    const [left, right] = await concurrentPair()
    synchronizeFirstCommits([left, right])
    await Promise.all([
      mutateFinanceAtomically(left, savingsChange(firstKind, firstAmount)),
      mutateFinanceAtomically(right, savingsChange(secondKind, secondAmount)),
    ])
    const state = await loadFinanceState(left)
    expect(state.savingsLedger).toHaveLength(2)
    expect(state.savingsLedger.map(({ sequence }) => sequence).sort()).toEqual([0, 1])
    expect(getSavingsBalance(state.savingsLedger)).toBe(expected)
  })

  it('saves a concurrent deposit and wishlist purchase without losing either', async () => {
    const [left, right] = await concurrentPair()
    const created = await mutateFinanceAtomically(left, (state) =>
      saveWishlistItem(state, { name: '항목', amountWon: 25000 }, recordedAt, createUuid))
    synchronizeFirstCommits([left, right])
    await Promise.all([
      mutateFinanceAtomically(left, savingsChange('manual-deposit', 20000)),
      mutateFinanceAtomically(right, (state) =>
        purchaseWishlistItem(state, created.wishlist[0].id, recordedAt, recordedAt, 0, createUuid)),
    ])
    const state = await loadFinanceState(left)
    expect(state.wishlist[0].purchasedAt).toBe(recordedAt)
    expect(state.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(state.savingsLedger)).toBe(-5000)
  })

  it('settles the same missed date only once while a deposit is saved', async () => {
    const [left, right] = await concurrentPair()
    await left.commitIfRevision([{ type: 'put', store: 'budgetRules', value: {
      ...budgetRule(), effectiveFrom: '2026-12-01',
    } }], (await left.readSnapshot([])).revision)
    synchronizeFirstCommits([left, right])
    await Promise.all([
      runSettlementCatchUp(left, '2026-12-02T00:01:00+09:00'),
      mutateFinanceAtomically(right, savingsChange('manual-deposit', 20000)),
    ])
    const state = await loadFinanceState(left)
    expect(state.settlements.map(({ date }) => date)).toEqual(['2026-12-01'])
    expect(state.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(state.savingsLedger)).toBe(30000)
  })

  it('does not duplicate simultaneous catch-up settlement', async () => {
    const [left, right] = await concurrentPair()
    await left.commitIfRevision([{ type: 'put', store: 'budgetRules', value: {
      ...budgetRule(), effectiveFrom: '2026-12-01',
    } }], (await left.readSnapshot([])).revision)
    synchronizeFirstCommits([left, right])
    await Promise.all([
      runSettlementCatchUp(left, '2026-12-02T00:01:00+09:00'),
      runSettlementCatchUp(right, '2026-12-02T00:01:00+09:00'),
    ])
    const state = await loadFinanceState(left)
    expect(state.settlements).toHaveLength(1)
    expect(state.savingsLedger).toHaveLength(1)
    expect(getSavingsBalance(state.savingsLedger)).toBe(10000)
  })

  it('reconciles an expense edit racing settlement without losing either', async () => {
    const [left, right] = await concurrentPair()
    await left.commitIfRevision([
      { type: 'put', store: 'budgetRules', value: { ...budgetRule(), effectiveFrom: '2026-12-01' } },
      { type: 'put', store: 'expenses', value: expense() },
    ], (await left.readSnapshot([])).revision)
    synchronizeFirstCommits([left, right])
    await Promise.all([
      runSettlementCatchUp(left, '2026-12-02T00:01:00+09:00'),
      mutateFinanceAtomically(right, (state) => saveExpense(state, {
        id: uuid(2), name: '수정된 지출', amountWon: 6000,
        occurredAt: '2026-12-01T12:00:00+09:00',
      }, '2026-12-06', recordedAt, createUuid)),
    ])
    const state = await loadFinanceState(left)
    expect(state.expenses[0].amountWon).toBe(6000)
    expect(state.settlements).toHaveLength(1)
    expect(state.settlements[0].creditedSurplusWon).toBe(4000)
    expect(getSavingsBalance(state.savingsLedger)).toBe(4000)
  })

  it('settles an overdraft once alongside a concurrent deposit', async () => {
    const [left, right] = await concurrentPair()
    const overrun = { ...expense(), amountWon: 12000 }
    const initial = { ...createEmptyFinanceState(), budgetRules: [budgetRule()], expenses: [overrun] }
    const settled = settleDay(initial, '2026-12-01', recordedAt, createUuid)
    await commitFinanceState(left, createEmptyFinanceState(), settled)
    synchronizeFirstCommits([left, right])
    await Promise.all([
      mutateFinanceAtomically(left, (state) => settleOverdraft(state, settled.overdrafts[0].id, recordedAt, createUuid)),
      mutateFinanceAtomically(right, savingsChange('manual-deposit', 5000)),
    ])
    const state = await loadFinanceState(left)
    expect(state.overdrafts[0].status).toBe('settled')
    expect(state.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(state.savingsLedger)).toBe(3000)
  })

  it('applies purchase and cancellation of an existing purchase together', async () => {
    const [left, right] = await concurrentPair()
    await mutateFinanceAtomically(left, savingsChange('direct-purchase', 4000))
    const original = (await loadFinanceState(left)).savingsLedger[0]
    synchronizeFirstCommits([left, right])
    await Promise.all([
      mutateFinanceAtomically(left, (state) => cancelSavingsEntry(state, original.id, recordedAt, createUuid)),
      mutateFinanceAtomically(right, savingsChange('direct-purchase', 7000)),
    ])
    const state = await loadFinanceState(left)
    expect(state.savingsLedger).toHaveLength(3)
    expect(getSavingsBalance(state.savingsLedger)).toBe(-7000)
  })

  it('does not purchase the same wishlist item twice on concurrent submission', async () => {
    const [left, right] = await concurrentPair()
    const created = await mutateFinanceAtomically(left, (state) =>
      saveWishlistItem(state, { name: '항목', amountWon: 5000 }, recordedAt, createUuid))
    const id = created.wishlist[0].id
    synchronizeFirstCommits([left, right])
    const purchase = (state: FinanceState) =>
      purchaseWishlistItem(state, id, recordedAt, recordedAt, 0, createUuid)
    const results = await Promise.allSettled([
      mutateFinanceAtomically(left, purchase),
      mutateFinanceAtomically(right, purchase),
    ])
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    const state = await loadFinanceState(left)
    expect(state.savingsLedger).toHaveLength(1)
    expect(state.wishlist[0].purchasedAt).toBe(recordedAt)
    expect(getSavingsBalance(state.savingsLedger)).toBe(-5000)
  })

  it('stops after three revision conflicts without saving any part of the operation', async () => {
    const [repository] = await concurrentPair()
    const commit = vi.spyOn(repository, 'commitIfRevision').mockRejectedValue(new RevisionConflictError())
    await expect(mutateFinanceAtomically(repository, savingsChange('manual-deposit', 1000)))
      .rejects.toThrow('세 번 시도')
    expect(commit).toHaveBeenCalledTimes(3)
    expect((await loadFinanceState(repository)).savingsLedger).toEqual([])
  })
})
