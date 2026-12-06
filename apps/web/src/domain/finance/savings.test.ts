import { describe, expect, it } from 'vitest'
import {
  createSavingsEntry,
  createEmptyFinanceState,
  getSavingsBalance,
  purchaseWishlistItem,
  reorderWishlist,
  saveWishlistItem,
} from './index'

const time = '2026-12-06T12:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

describe('savings transactions and wishlist', () => {
  it('records a full manual deposit that recovers a negative balance', () => {
    const purchase = createSavingsEntry(
      createEmptyFinanceState(),
      {
        kind: 'direct-purchase',
        amountWon: 10000,
        description: '장바구니',
        occurredAt: time,
        recordedAt: time,
      },
      idFactory(),
    )
    const recovered = createSavingsEntry(
      purchase,
      {
        kind: 'manual-deposit',
        amountWon: 20000,
        description: '용돈',
        occurredAt: '2026-12-06T13:00:00+09:00',
        recordedAt: '2026-12-06T13:00:00+09:00',
      },
      idFactory(200),
    )

    expect(recovered.savingsLedger[1]).toMatchObject({
      amountWon: 20000,
      description: '용돈',
    })
    expect(getSavingsBalance(recovered.savingsLedger)).toBe(10000)
  })

  it('supports a direct purchase with a mixed payment while allowing a negative balance', () => {
    const result = createSavingsEntry(
      {
        ...createEmptyFinanceState(),
        savingsLedger: [
          {
            id: uuid(1),
            kind: 'manual-deposit',
            amountWon: 1000,
            occurredAt: time,
            recordedAt: time,
            sequence: 0,
          },
        ],
      },
      {
        kind: 'direct-purchase',
        amountWon: 5000,
        externalPaymentWon: 1000,
        description: '책',
        occurredAt: '2026-12-06T13:00:00+09:00',
        recordedAt: '2026-12-06T13:00:00+09:00',
      },
      idFactory(200),
    )

    expect(result.savingsLedger[1]).toMatchObject({
      amountWon: -4000,
      externalPaymentWon: 1000,
    })
    expect(getSavingsBalance(result.savingsLedger)).toBe(-3000)
  })

  it('persists wishlist order and records a confirmed mixed-payment purchase', () => {
    const first = saveWishlistItem(
      createEmptyFinanceState(),
      { name: '가방', amountWon: 20000 },
      time,
      idFactory(),
    )
    const second = saveWishlistItem(
      first,
      { name: '책', amountWon: 10000 },
      time,
      idFactory(200),
    )
    const reordered = reorderWishlist(
      second,
      [second.wishlist[1].id, second.wishlist[0].id],
      time,
    )
    const savedOrder = reordered.wishlist
      .filter((item) => !item.deletedAt)
      .sort((left, right) => left.sequence - right.sequence)
    expect(savedOrder.map((item) => item.name)).toEqual(['책', '가방'])

    const funded = createSavingsEntry(
      reordered,
      {
        kind: 'manual-deposit',
        amountWon: 5000,
        occurredAt: time,
        recordedAt: time,
      },
      idFactory(300),
    )
    const purchased = purchaseWishlistItem(
      funded,
      second.wishlist[1].id,
      '2026-12-06T13:00:00+09:00',
      '2026-12-06T13:00:00+09:00',
      2000,
      idFactory(400),
    )

    expect(purchased.wishlist.find((item) => item.id === second.wishlist[1].id)?.purchasedAt)
      .toBe('2026-12-06T13:00:00+09:00')
    expect(purchased.savingsLedger.at(-1)).toMatchObject({
      kind: 'wishlist-purchase',
      amountWon: -8000,
      externalPaymentWon: 2000,
      description: '책',
    })
    expect(getSavingsBalance(purchased.savingsLedger)).toBe(-3000)
  })

  it('rejects wishlist purchases when the balance is negative', () => {
    const state = saveWishlistItem(
      {
        ...createEmptyFinanceState(),
        savingsLedger: [{
          id: uuid(1),
          kind: 'direct-purchase',
          amountWon: -1,
          occurredAt: time,
          recordedAt: time,
          sequence: 0,
        }],
      },
      { name: '책', amountWon: 1 },
      time,
      idFactory(),
    )

    expect(() =>
      purchaseWishlistItem(
        state,
        state.wishlist[0].id,
        time,
        time,
        0,
        idFactory(200),
      ),
    ).toThrow(/negative savings balance/)
  })
})
