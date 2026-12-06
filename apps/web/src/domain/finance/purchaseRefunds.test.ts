import { describe, expect, it } from 'vitest'
import {
  appendPurchaseRefund,
  cancelPurchase,
  previewPurchaseCancellation,
  externalRefundsInRange,
  purchaseRefundHistory,
  purchaseFunding,
  reversePurchaseRefund,
  summarizePurchaseRefunds,
  validateRefundLedger,
  type PurchaseFunding,
  type PurchaseRefundEvent,
} from './purchaseRefunds'
import { createEmptyFinanceState, createSavingsEntry, deleteWishlistItem, getSavingsBalance, purchaseWishlistItem, saveWishlistItem, settleDay } from './index'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

const purchase: PurchaseFunding = { id: uuid(1), savingsWon: 6000, externalWon: 4000 }
const timestamp = '2026-12-06T12:00:00+09:00'
function base(id: number) {
  return {
    id: uuid(id),
    purchaseId: purchase.id,
    operationId: uuid(id + 100),
    recordedAt: timestamp,
    occurredAt: timestamp,
  }
}

describe('purchase refund history', () => {
  it('distinguishes multiple partial refunds, actual external receipts, and unpaid amounts', () => {
    const events: PurchaseRefundEvent[] = [
      { ...base(2), kind: 'refund', savingsWon: 2000, externalExpectedWon: 1500 },
      { ...base(3), kind: 'external-receipt', externalReceivedWon: 500, occurredAt: '2026-11-01T10:00:00+09:00' },
      { ...base(4), kind: 'refund', savingsWon: 4000, externalExpectedWon: 2500 },
      { ...base(5), kind: 'external-receipt', externalReceivedWon: 3500 },
    ]
    expect(summarizePurchaseRefunds(purchase, events.slice(0, 3))).toEqual({
      savingsRefundedWon: 6000, externalExpectedWon: 4000, externalReceivedWon: 500,
      externalPendingWon: 3500, savingsUnrefundedWon: 0, externalUnrefundedWon: 3500, cancelled: false,
    })
    expect(summarizePurchaseRefunds(purchase, events)).toMatchObject({
      externalReceivedWon: 4000, externalPendingWon: 0, externalUnrefundedWon: 0,
    })
    expect(() => summarizePurchaseRefunds(purchase, [
      ...events, { ...base(6), kind: 'refund', savingsWon: 1, externalExpectedWon: 0 },
    ])).toThrow()
  })
})

describe('refund ledger integration', () => {
      it('does not infer funding for a replacement purchase with missing original payment metadata', () => {
        const factory = ids()
        const initial = createSavingsEntry(createEmptyFinanceState(), {
          kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
          occurredAt: timestamp, recordedAt: timestamp,
        }, factory)
        const replacement = {
          ...initial.savingsLedger[0], id: factory(), amountWon: -5000,
          externalPaymentWon: undefined, correctsEntryId: initial.savingsLedger[0].id,
        }
        expect(() => purchaseFunding([...initial.savingsLedger, replacement], replacement.id)).toThrow(/정정/)
      })

      function ids() {
        let value = 20
        return () => uuid(value++)
      }

      it('records partial and full savings refunds without changing the purchase or settlement', () => {
        const factory = ids()
        const initial = {
          ...createEmptyFinanceState(),
          budgetRules: [{ id: uuid(2), kind: 'date' as const, date: '2026-12-01', amountWon: 1000, sequence: 0 }],
        }
        const settled = settleDay(initial, '2026-12-01', timestamp, factory)
        const purchased = createSavingsEntry(settled, {
          kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
          occurredAt: timestamp, recordedAt: timestamp,
        }, factory)
        const purchase = purchased.savingsLedger.at(-1)!
        const refunded = appendPurchaseRefund(purchased, purchase.id, {
          kind: 'refund', savingsWon: 2000, externalExpectedWon: 2000, occurredAt: timestamp,
        }, timestamp, factory)
        const complete = appendPurchaseRefund(refunded, purchase.id, {
          kind: 'refund', savingsWon: 4000, externalExpectedWon: 2000, occurredAt: timestamp,
        }, timestamp, factory)
        expect(complete.savingsLedger.find(({ id }) => id === purchase.id)).toEqual(purchase)
        expect(getSavingsBalance(complete.savingsLedger)).toBe(1000)
        expect(complete.settlements).toEqual(settled.settlements)
        expect(complete.savingsLedger.filter((entry) => entry.kind === 'daily-surplus'))
          .toEqual(settled.savingsLedger)
        expect(() => appendPurchaseRefund(complete, purchase.id, {
          kind: 'refund', savingsWon: 1, externalExpectedWon: 0, occurredAt: timestamp,
        }, timestamp, factory)).toThrow()
        expect(() => appendPurchaseRefund(complete, purchase.id, {
          kind: 'refund', savingsWon: 0, externalExpectedWon: 1, occurredAt: timestamp,
        }, timestamp, factory)).toThrow()
      })

      it('records external promises and receipts separately on their actual dates', () => {
        const factory = ids()
        const initial = createSavingsEntry(createEmptyFinanceState(), {
          kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
          occurredAt: timestamp, recordedAt: timestamp,
        }, factory)
        const purchaseId = initial.savingsLedger[0].id
        const promised = appendPurchaseRefund(initial, purchaseId, {
          kind: 'refund', savingsWon: 0, externalExpectedWon: 4000, occurredAt: timestamp,
        }, timestamp, factory)
        const first = appendPurchaseRefund(promised, purchaseId, {
          kind: 'external-receipt', externalReceivedWon: 1000, occurredAt: '2026-12-01T10:00:00+09:00',
        }, timestamp, factory)
        const second = appendPurchaseRefund(first, purchaseId, {
          kind: 'external-receipt', externalReceivedWon: 3000, occurredAt: timestamp,
        }, timestamp, factory)
        expect(getSavingsBalance(second.savingsLedger)).toBe(-6000)
        expect(externalRefundsInRange(second.savingsLedger, '2026-12-01', '2026-12-01')).toBe(1000)
        expect(externalRefundsInRange(second.savingsLedger, '2026-12-06', '2026-12-06')).toBe(3000)
        expect(() => appendPurchaseRefund(second, purchaseId, {
          kind: 'external-receipt', externalReceivedWon: 1, occurredAt: timestamp,
        }, timestamp, factory)).toThrow()
        const receipt = purchaseRefundHistory(second.savingsLedger, purchaseId)
          .find((event) => event.kind === 'external-receipt')!
        const edited = reversePurchaseRefund(second, purchaseId, receipt.id, timestamp, '수령일 수정', factory, {
          kind: 'external-receipt', externalReceivedWon: 1000, occurredAt: '2026-12-02T10:00:00+09:00',
        })
        expect(externalRefundsInRange(edited.savingsLedger, '2026-12-01', '2026-12-01')).toBe(0)
        expect(externalRefundsInRange(edited.savingsLedger, '2026-12-02', '2026-12-02')).toBe(1000)
      })

      it('preserves actual receipts when their planned refund is edited and rejects invalid reductions', () => {
        const factory = ids()
        const initial = createSavingsEntry(createEmptyFinanceState(), {
          kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
          occurredAt: timestamp, recordedAt: timestamp,
        }, factory)
        const id = initial.savingsLedger[0].id
        const planned = appendPurchaseRefund(initial, id, {
          kind: 'refund', savingsWon: 1000, externalExpectedWon: 4000, occurredAt: timestamp,
        }, timestamp, factory)
        const event = purchaseRefundHistory(planned.savingsLedger, id)[0]
        const received = appendPurchaseRefund(planned, id, {
          kind: 'external-receipt', externalReceivedWon: 2000, occurredAt: '2026-12-01T10:00:00+09:00',
        }, timestamp, factory)
        const edited = reversePurchaseRefund(received, id, event.id, timestamp, '변경', factory, {
          kind: 'refund', savingsWon: 2000, externalExpectedWon: 3000, occurredAt: timestamp,
        })
        expect(getSavingsBalance(edited.savingsLedger)).toBe(-4000)
        expect(externalRefundsInRange(edited.savingsLedger, '2026-12-01', '2026-12-01')).toBe(2000)
        expect(summarizePurchaseRefunds({ id, savingsWon: 6000, externalWon: 4000 },
          purchaseRefundHistory(edited.savingsLedger, id))).toMatchObject({
          savingsRefundedWon: 2000, externalExpectedWon: 3000, externalReceivedWon: 2000,
        })
        expect(() => reversePurchaseRefund(received, id, event.id, timestamp, '변경', factory, {
          kind: 'refund', savingsWon: 1000, externalExpectedWon: 1000, occurredAt: timestamp,
        })).toThrow(/이미 수령/)
      })

      it('corrects and deletes refunds with append-only ledger records and validates corruption', () => {
        const factory = ids()
        const initial = createSavingsEntry(createEmptyFinanceState(), {
          kind: 'direct-purchase', amountWon: 6000, occurredAt: timestamp, recordedAt: timestamp,
        }, factory)
        const purchaseId = initial.savingsLedger[0].id
        const refunded = appendPurchaseRefund(initial, purchaseId, {
          kind: 'refund', savingsWon: 3000, externalExpectedWon: 0, occurredAt: timestamp,
        }, timestamp, factory)
        const original = purchaseRefundHistory(refunded.savingsLedger, purchaseId)[0]
        const corrected = reversePurchaseRefund(refunded, purchaseId, original.id, timestamp, '수정', factory, {
          kind: 'refund', savingsWon: 1000, externalExpectedWon: 0, occurredAt: timestamp,
        })
        expect(getSavingsBalance(corrected.savingsLedger)).toBe(-5000)
        expect(purchaseRefundHistory(corrected.savingsLedger, purchaseId)[0]).toEqual(original)
        const replacement = purchaseRefundHistory(corrected.savingsLedger, purchaseId).at(-1)!
        const deleted = reversePurchaseRefund(corrected, purchaseId, replacement.id, timestamp, '삭제', factory)
        expect(getSavingsBalance(deleted.savingsLedger)).toBe(-6000)
        expect(deleted.savingsLedger).toHaveLength(5)
        expect(() => reversePurchaseRefund(deleted, purchaseId, original.id, timestamp, '중복', factory)).toThrow()
        const corrupt = deleted.savingsLedger.map((entry) =>
          entry.id === original.id ? { ...entry, amountWon: 3001 } : entry,
        )
        expect(() => validateRefundLedger(corrupt)).toThrow()
      })
    })
describe('purchase refund history edge cases', () => {
  it('rejects source over-refunds and receipts that have not been expected', () => {
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...base(2), kind: 'refund', savingsWon: 6001, externalExpectedWon: 0 },
    ])).toThrow()
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...base(2), kind: 'refund', savingsWon: 0, externalExpectedWon: 4001 },
    ])).toThrow()
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...base(2), kind: 'external-receipt', externalReceivedWon: 1 },
    ])).toThrow()
  })

  describe('purchase cancellation and wishlist restoration', () => {
    function fixture(externalPaymentWon = 4000) {
      let counter = 100
      const ids = () => uuid(counter++)
      let state = createEmptyFinanceState()
      for (const name of ['앞', '가운데', '뒤']) {
        state = saveWishlistItem(state, { name, amountWon: 10000 }, timestamp, ids)
      }
      const [before, target, after] = state.wishlist
      state = purchaseWishlistItem(state, target.id, timestamp, timestamp, externalPaymentWon, ids)
      return { state, before, target, after, ids, purchaseId: state.savingsLedger[0].id }
    }

    it.each([0, 4000])('cancels funding with external payment %i without altering the purchase', (external) => {
      const { state, purchaseId, target, ids } = fixture(external)
      const cancelled = cancelPurchase(state, purchaseId, timestamp, ids)
      const summary = summarizePurchaseRefunds(purchaseFunding(cancelled.savingsLedger, purchaseId),
        purchaseRefundHistory(cancelled.savingsLedger, purchaseId))
      expect(cancelled.savingsLedger[0]).toEqual(state.savingsLedger[0])
      expect(getSavingsBalance(cancelled.savingsLedger)).toBe(0)
      expect(summary).toMatchObject({
        cancelled: true, savingsRefundedWon: 10000 - external,
        externalExpectedWon: external, externalReceivedWon: 0, externalPendingWon: external,
      })
      expect(purchaseRefundHistory(cancelled.savingsLedger, purchaseId).at(-1)).toMatchObject({
        kind: 'purchase-cancellation', purchaseId, restoredWishlistItemId: target.id,
      })
      expect(() => cancelPurchase(cancelled, purchaseId, timestamp, ids)).toThrow(/이미 취소/)
    })

    it('only recovers unrefunded savings and preserves external receipts and pending amounts', () => {
      const { state, purchaseId, ids } = fixture()
      const partial = appendPurchaseRefund(state, purchaseId, {
        kind: 'refund', savingsWon: 2000, externalExpectedWon: 2000, occurredAt: timestamp,
      }, timestamp, ids)
      const received = appendPurchaseRefund(partial, purchaseId, {
        kind: 'external-receipt', externalReceivedWon: 500, occurredAt: timestamp,
      }, timestamp, ids)
      const cancelled = cancelPurchase(received, purchaseId, timestamp, ids)
      expect(cancelled.savingsLedger.at(-1)?.amountWon).toBe(4000)
      expect(getSavingsBalance(cancelled.savingsLedger)).toBe(0)
      expect(summarizePurchaseRefunds(purchaseFunding(cancelled.savingsLedger, purchaseId),
        purchaseRefundHistory(cancelled.savingsLedger, purchaseId))).toMatchObject({
        savingsRefundedWon: 6000, externalExpectedWon: 4000, externalReceivedWon: 500, externalPendingWon: 3500,
      })
      expect(cancelled.savingsLedger.slice(0, received.savingsLedger.length)).toEqual(received.savingsLedger)
      const afterReceipt = appendPurchaseRefund(cancelled, purchaseId, {
        kind: 'external-receipt', externalReceivedWon: 3500, occurredAt: timestamp,
      }, timestamp, ids)
      expect(getSavingsBalance(afterReceipt.savingsLedger)).toBe(0)
      expect(() => reversePurchaseRefund(cancelled, purchaseId, partial.savingsLedger.at(-1)!.id,
        timestamp, '수정', ids)).toThrow(/구매 취소 후/)
    })

    it('records a zero-value cancellation after a full refund without another credit', () => {
      const { state, purchaseId, ids } = fixture()
      const refunded = appendPurchaseRefund(state, purchaseId, {
        kind: 'refund', savingsWon: 6000, externalExpectedWon: 4000, occurredAt: timestamp,
      }, timestamp, ids)
      const cancelled = cancelPurchase(refunded, purchaseId, timestamp, ids)
      expect(cancelled.savingsLedger.at(-1)?.amountWon).toBe(0)
      expect(getSavingsBalance(cancelled.savingsLedger)).toBe(0)
      expect(summarizePurchaseRefunds(purchaseFunding(cancelled.savingsLedger, purchaseId),
        purchaseRefundHistory(cancelled.savingsLedger, purchaseId))).toMatchObject({
        cancelled: true, externalPendingWon: 4000,
      })
    })

    it.each([
      { missing: [] as string[], expected: ['앞', '가운데', '뒤'] },
      { missing: ['앞'], expected: ['가운데', '뒤'] },
      { missing: ['뒤'], expected: ['앞', '가운데'] },
      { missing: ['앞', '뒤'], expected: ['가운데'] },
    ])('restores relative to surviving neighbors: $missing', ({ missing, expected }) => {
      const { state, purchaseId, ids } = fixture()
      let current = state
      for (const name of missing) {
        current = deleteWishlistItem(current, current.wishlist.find((item) => item.name === name)!.id, timestamp)
      }
      if (missing.length === 2) {
        current = saveWishlistItem(current, { name: '새 항목', amountWon: 1 }, timestamp, ids)
        expected = ['새 항목', ...expected]
      }
      const result = cancelPurchase(current, purchaseId, timestamp, ids)
      expect(result.wishlist.filter((item) => !item.purchasedAt && !item.deletedAt)
        .sort((a, b) => a.sequence - b.sequence).map((item) => item.name)).toEqual(expected)
    })

    it('does not duplicate an already active wishlist item or infer legacy links', () => {
      const { state, purchaseId, target, ids } = fixture()
      const active = { ...state, wishlist: state.wishlist.map((item) =>
        item.id === target.id ? { ...item, purchasedAt: undefined } : item) }
      expect(previewPurchaseCancellation(active, purchaseId).wishlistStatus).toBe('already-active')
      const result = cancelPurchase(active, purchaseId, timestamp, ids)
      expect(result.wishlist.filter((item) => item.id === target.id)).toHaveLength(1)
      const legacy = { ...state, savingsLedger: state.savingsLedger.map((entry) =>
        entry.id === purchaseId ? { ...entry, wishlistPurchase: undefined } : entry) }
      expect(previewPurchaseCancellation(legacy, purchaseId).wishlistStatus).toBe('unlinked')
      expect(cancelPurchase(legacy, purchaseId, timestamp, ids).wishlist).toEqual(legacy.wishlist)
    })

    it('refuses missing or conflicting linked wishlist data without changing finance', () => {
      const { state, purchaseId, target, ids } = fixture()
      const missing = { ...state, wishlist: state.wishlist.filter((item) => item.id !== target.id) }
      expect(() => cancelPurchase(missing, purchaseId, timestamp, ids)).toThrow(/안전하게/)
      const conflict = { ...state, wishlist: state.wishlist.map((item) =>
        item.id === target.id ? { ...item, purchasedAt: '2026-12-07T12:00:00+09:00' } : item) }
      expect(() => cancelPurchase(conflict, purchaseId, timestamp, ids)).toThrow(/상태/)
      expect(state.savingsLedger).toHaveLength(1)
    })
  })

  it('cancels only the remaining funding and leaves external money pending until received', () => {
    const events: PurchaseRefundEvent[] = [
      { ...base(2), kind: 'refund', savingsWon: 2000, externalExpectedWon: 1000 },
      { ...base(3), kind: 'external-receipt', externalReceivedWon: 500 },
      { ...base(4), kind: 'purchase-cancellation', savingsWon: 4000, externalExpectedWon: 3000 },
    ]
    expect(summarizePurchaseRefunds(purchase, events)).toMatchObject({
      savingsRefundedWon: 6000, externalExpectedWon: 4000,
      externalReceivedWon: 500, externalPendingWon: 3500, cancelled: true,
    })
    expect(() => summarizePurchaseRefunds(purchase, [
      ...events, { ...base(5), kind: 'purchase-cancellation', savingsWon: 0, externalExpectedWon: 0 },
    ])).toThrow()
    expect(() => summarizePurchaseRefunds(purchase, [
      events[0], { ...base(6), kind: 'purchase-cancellation', savingsWon: 6000, externalExpectedWon: 3000 },
    ])).toThrow()
  })

  it('recalculates immutable reversals and reversal of reversal, and prevents duplicate reversal', () => {
    const refund: PurchaseRefundEvent = { ...base(2), kind: 'refund', savingsWon: 2000, externalExpectedWon: 1000 }
    const reversal: PurchaseRefundEvent = { ...base(3), kind: 'reversal', reversesEventId: refund.id, reason: '수정' }
    const restore: PurchaseRefundEvent = { ...base(4), kind: 'reversal', reversesEventId: reversal.id, reason: '복구' }
    expect(summarizePurchaseRefunds(purchase, [refund, reversal])).toMatchObject({
      savingsRefundedWon: 0, externalExpectedWon: 0,
    })
    expect(summarizePurchaseRefunds(purchase, [refund, reversal, restore])).toMatchObject({
      savingsRefundedWon: 2000, externalExpectedWon: 1000,
    })
    expect(() => summarizePurchaseRefunds(purchase, [
      refund, reversal, { ...base(5), kind: 'reversal', reversesEventId: refund.id, reason: '중복' },
    ])).toThrow()
  })

  it('corrects a refund by appending a reversal and replacement without modifying the original', () => {
    const refund: PurchaseRefundEvent = { ...base(2), kind: 'refund', savingsWon: 3000, externalExpectedWon: 1000 }
    const history: PurchaseRefundEvent[] = [
      refund,
      { ...base(3), kind: 'reversal', reversesEventId: refund.id, reason: '금액 수정' },
      { ...base(4), kind: 'refund', savingsWon: 1000, externalExpectedWon: 2000 },
    ]
    expect(summarizePurchaseRefunds(purchase, history)).toMatchObject({
      savingsRefundedWon: 1000, externalExpectedWon: 2000, externalReceivedWon: 0,
    })
    expect(history[0]).toEqual(refund)
  })

  it('does not permit reversing a promise while its external receipt remains active', () => {
    const events: PurchaseRefundEvent[] = [
      { ...base(2), kind: 'refund', savingsWon: 0, externalExpectedWon: 1000 },
      { ...base(3), kind: 'external-receipt', externalReceivedWon: 1000 },
      { ...base(4), kind: 'reversal', reversesEventId: uuid(2), reason: '삭제' },
    ]
    expect(() => summarizePurchaseRefunds(purchase, events)).toThrow()
  })

  it('rejects future receipts and changes that leave a cancelled purchase partly allocated', () => {
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...base(2), kind: 'refund', savingsWon: 0, externalExpectedWon: 1000 },
      { ...base(3), kind: 'external-receipt', externalReceivedWon: 1000, occurredAt: '2026-12-07T12:00:00+09:00' },
    ])).toThrow()
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...base(2), kind: 'refund', savingsWon: 2000, externalExpectedWon: 0 },
      { ...base(3), kind: 'purchase-cancellation', savingsWon: 4000, externalExpectedWon: 4000 },
      { ...base(4), kind: 'reversal', reversesEventId: uuid(2), reason: '수정' },
    ])).toThrow()
  })

  it('rejects duplicate event IDs and events linked to a different purchase', () => {
    const refund: PurchaseRefundEvent = { ...base(2), kind: 'refund', savingsWon: 1000, externalExpectedWon: 0 }
    expect(() => summarizePurchaseRefunds(purchase, [refund, refund])).toThrow()
    expect(() => summarizePurchaseRefunds(purchase, [
      { ...refund, purchaseId: uuid(99) },
    ])).toThrow()
  })
})
