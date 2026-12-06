import type { IsoDateTime, SavingsLedgerEntry, WishlistItem } from '../models'
import { assertZonedDateTime } from './dates'
import { kstDateKeyFromInstant } from './dates'
import { assertUuid, type IdFactory } from './ids'
import { getSavingsBalance, nextLedgerSequence } from './ledger'
import { addWon, assertWonAmount, subtractWon } from './money'
import type { FinanceState } from './state'

export interface PurchaseFunding {
  id: string
  savingsWon: number
  externalWon: number
}

interface RefundEventBase {
  id: string
  purchaseId: string
  operationId: string
  recordedAt: IsoDateTime
  occurredAt: IsoDateTime
}

export type PurchaseRefundEvent =
  | (RefundEventBase & {
      kind: 'refund'
      savingsWon: number
      externalExpectedWon: number
    })
  | (RefundEventBase & {
      kind: 'purchase-cancellation'
      savingsWon: number
      externalExpectedWon: number
      restoredWishlistItemId?: string
    })
  | (RefundEventBase & {
      kind: 'external-receipt'
      externalReceivedWon: number
    })
  | (RefundEventBase & {
      kind: 'reversal'
      reversesEventId: string
      reason: string
    })

export interface PurchaseRefundSummary {
  savingsRefundedWon: number
  externalExpectedWon: number
  externalReceivedWon: number
  externalPendingWon: number
  savingsUnrefundedWon: number
  externalUnrefundedWon: number
  cancelled: boolean
}

interface Effect {
  savings: number
  expected: number
  received: number
  cancellations: number
}

export function summarizePurchaseRefunds(
  purchase: PurchaseFunding,
  events: readonly PurchaseRefundEvent[],
): PurchaseRefundSummary {
  assertUuid(purchase.id)
  assertWonAmount(purchase.savingsWon, 'purchase savings payment')
  assertWonAmount(purchase.externalWon, 'purchase external payment')
  if (addWon(purchase.savingsWon, purchase.externalWon) === 0) {
    throw new RangeError('Purchase payment must be at least 1 won.')
  }
  return summarizeValidated(purchase, events)
}

export function purchaseFunding(
    entries: readonly SavingsLedgerEntry[],
    purchaseId: string,
  ): PurchaseFunding {
    const purchase = entries.find((entry) => entry.id === purchaseId)
    if (!purchase || (purchase.kind !== 'direct-purchase' && purchase.kind !== 'wishlist-purchase')) {
      throw new Error('환불할 원본 구매를 찾을 수 없습니다.')
    }
    if (purchase.correctsEntryId || purchase.reversesEntryId || entries.some((entry) =>
      entry.reversesEntryId === purchase.id || entry.correctsEntryId === purchase.id,
    )) {
      throw new Error('기존 정정 또는 취소 이력이 있는 구매는 환불할 수 없습니다.')
    }
    const savingsWon = -purchase.amountWon
    const externalWon = purchase.externalPaymentWon ?? 0
    assertWonAmount(savingsWon, 'purchase savings payment')
    assertWonAmount(externalWon, 'purchase external payment')
    return { id: purchase.id, savingsWon, externalWon }
  }

  export function purchaseRefundHistory(
    entries: readonly SavingsLedgerEntry[],
    purchaseId: string,
  ): PurchaseRefundEvent[] {
    return entries
      .filter((entry) => entry.refundEvent?.purchaseId === purchaseId)
      .sort((left, right) => left.sequence - right.sequence)
      .map((entry) => entry.refundEvent!)
  }

export function externalRefundsInRange(
  entries: readonly SavingsLedgerEntry[],
  startDate: string,
  endDate: string,
): number {
  validateRefundLedger(entries)
  const amounts = new Map<string, number>()
  let total = 0
  for (const entry of [...entries].sort((a, b) => a.sequence - b.sequence)) {
    const event = entry.refundEvent
    if (!event) continue
    const amount = event.kind === 'external-receipt'
      ? event.externalReceivedWon
      : event.kind === 'reversal'
        ? -(amounts.get(event.reversesEventId) ?? 0)
        : 0
    amounts.set(event.id, amount)
    const date = kstDateKeyFromInstant(event.occurredAt)
    if (date >= startDate && date <= endDate) total = addWon(total, amount)
  }
  return total
}

  export function validateRefundLedger(entries: readonly SavingsLedgerEntry[]): void {
    const groups = new Map<string, SavingsLedgerEntry[]>()
    for (const entry of entries) {
      if (entry.kind !== 'purchase-refund' && entry.refundEvent === undefined) continue
      if (
        entry.kind !== 'purchase-refund' ||
        typeof entry.refundEvent !== 'object' || entry.refundEvent === null ||
        entry.refundEvent.id !== entry.id ||
        entry.refundEvent.occurredAt !== entry.occurredAt ||
        entry.refundEvent.recordedAt !== entry.recordedAt
      ) {
        throw new Error('환불 장부와 환불 이력이 일치하지 않습니다.')
      }
      const purchaseId = entry.refundEvent.purchaseId
      const group = groups.get(purchaseId) ?? []
      group.push(entry)
      groups.set(purchaseId, group)
    }
    for (const [purchaseId, group] of groups) {
      const funding = purchaseFunding(entries, purchaseId)
      const sorted = [...group].sort((a, b) => a.sequence - b.sequence)
      const events: PurchaseRefundEvent[] = []
      let previousSavings = 0
      const sequences = new Set<number>()
      for (const entry of sorted) {
        if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 0 || sequences.has(entry.sequence)) {
          throw new Error('환불 이력 순서가 올바르지 않습니다.')
        }
        sequences.add(entry.sequence)
        const event = entry.refundEvent!
        if (event.kind === 'purchase-cancellation' && event.restoredWishlistItemId !== undefined) {
          assertUuid(event.restoredWishlistItemId)
          const purchase = entries.find((candidate) => candidate.id === purchaseId)
          if (purchase?.wishlistPurchase?.itemId !== event.restoredWishlistItemId) {
            throw new Error('구매 취소 이력의 위시 항목 연결이 올바르지 않습니다.')
          }
        }
        if (event.kind === 'reversal' && events.some((prior) =>
          prior.kind === 'purchase-cancellation' && prior.id === event.reversesEventId,
        )) {
          throw new Error('구매 취소 이력은 역거래할 수 없습니다.')
        }
        events.push(event)
        const summary = summarizePurchaseRefunds(funding, events)
        if (entry.amountWon !== subtractWon(summary.savingsRefundedWon, previousSavings)) {
          throw new Error('환불 이력과 저축 장부 금액이 일치하지 않습니다.')
        }
        previousSavings = summary.savingsRefundedWon
      }
    }
  }

  export function validateCancellationWishlist(
    entries: readonly SavingsLedgerEntry[], wishlist: readonly WishlistItem[],
  ): void {
    const ids = new Set(wishlist.map((item) => item.id))
    for (const entry of entries) {
      const event = entry.refundEvent
      if (event?.kind === 'purchase-cancellation' && event.restoredWishlistItemId &&
          !ids.has(event.restoredWishlistItemId)) {
        throw new Error('구매 취소로 복원한 위시 항목을 찾을 수 없습니다.')
      }
    }
  }

  export type RefundDraft =
    | { kind: 'refund'; savingsWon: number; externalExpectedWon: number; occurredAt: IsoDateTime }
    | { kind: 'external-receipt'; externalReceivedWon: number; occurredAt: IsoDateTime }

  export function appendPurchaseRefund(
    state: FinanceState,
    purchaseId: string,
    draft: RefundDraft,
    recordedAt: IsoDateTime,
    idFactory: IdFactory,
  ): FinanceState {
    assertZonedDateTime(draft.occurredAt)
    assertZonedDateTime(recordedAt)
    if (Date.parse(draft.occurredAt) > Date.parse(recordedAt)) {
      throw new RangeError('미래 시각의 환불을 실제 환불로 기록할 수 없습니다.')
    }
    return appendRefundEvents(state, purchaseId, [{ ...draft, recordedAt }], idFactory)
  }

  export function reversePurchaseRefund(
    state: FinanceState,
    purchaseId: string,
    eventId: string,
    recordedAt: IsoDateTime,
    reason: string,
    idFactory: IdFactory,
    replacement?: RefundDraft,
  ): FinanceState {
    const history = purchaseRefundHistory(state.savingsLedger, purchaseId)
    const original = history.find((event) => event.id === eventId)
    if (!original || original.kind === 'reversal' || original.kind === 'purchase-cancellation') {
      throw new Error('수정하거나 삭제할 환불 거래를 찾을 수 없습니다.')
    }
    if (original.kind === 'refund' && summarizePurchaseRefunds(
      purchaseFunding(state.savingsLedger, purchaseId), history,
    ).cancelled) {
      throw new Error('구매 취소 후에는 기존 환불 배분을 수정하거나 삭제할 수 없습니다.')
    }
    if (replacement && replacement.kind !== original.kind) {
      throw new Error('환불 거래 유형을 변경할 수 없습니다.')
    }
    if (replacement) {
      assertZonedDateTime(replacement.occurredAt)
      assertZonedDateTime(recordedAt)
      if (Date.parse(replacement.occurredAt) > Date.parse(recordedAt)) {
        throw new RangeError('미래 시각의 환불을 실제 환불로 기록할 수 없습니다.')
      }
    }
    const before: EventDraft[] = []
    const after: EventDraft[] = []
    if (original.kind === 'refund') {
      const current = summarizePurchaseRefunds(purchaseFunding(state.savingsLedger, purchaseId), history)
      const finalExpected = current.externalExpectedWon - original.externalExpectedWon +
        (replacement?.kind === 'refund' ? replacement.externalExpectedWon : 0)
      if (finalExpected < current.externalReceivedWon) {
        throw new RangeError('이미 수령한 외부 환불액보다 예정액을 줄일 수 없습니다.')
      }
      if (current.externalExpectedWon - original.externalExpectedWon < current.externalReceivedWon) {
        const reversed = new Set(history.filter((event) => event.kind === 'reversal').map((event) =>
          event.kind === 'reversal' ? event.reversesEventId : '',
        ))
        const receipts = history.filter((event) => event.kind === 'external-receipt' && !reversed.has(event.id))
        if (receipts.reduce((sum, event) =>
          event.kind === 'external-receipt' ? addWon(sum, event.externalReceivedWon) : sum, 0,
        ) !== current.externalReceivedWon) {
          throw new Error('외부 수령 이력이 복잡하여 자동으로 수정할 수 없습니다.')
        }
        for (const receipt of receipts) {
          if (receipt.kind !== 'external-receipt') continue
          before.push({ kind: 'reversal', reversesEventId: receipt.id, reason: '환불 수정 중 수령 이력 보존', occurredAt: receipt.occurredAt, recordedAt })
          after.push({ kind: 'external-receipt', externalReceivedWon: receipt.externalReceivedWon, occurredAt: receipt.occurredAt, recordedAt })
        }
      }
    }
    return appendRefundEvents(state, purchaseId, [
      ...before,
      { kind: 'reversal', reversesEventId: original.id, reason, occurredAt: original.occurredAt, recordedAt },
      ...(replacement ? [{ ...replacement, recordedAt }] : []),
      ...after,
    ], idFactory)
  }

  type EventDraft = (RefundDraft | {
    kind: 'purchase-cancellation'
    savingsWon: number
    externalExpectedWon: number
    restoredWishlistItemId?: string
    occurredAt: IsoDateTime
  } | {
    kind: 'reversal'
    reversesEventId: string
    reason: string
    occurredAt: IsoDateTime
  }) & { recordedAt: IsoDateTime }

  export interface PurchaseCancellationPreview {
    purchaseAmountWon: number
    savingsPaymentWon: number
    externalPaymentWon: number
    savingsRefundedWon: number
    externalExpectedWon: number
    externalReceivedWon: number
    externalPendingWon: number
    savingsRecoveryWon: number
    balanceAfterWon: number
    wishlistStatus: 'restore' | 'already-active' | 'unlinked' | 'not-applicable'
    wishlistItemId?: string
    wishlistOrder: string[]
  }

  export function previewPurchaseCancellation(state: FinanceState, purchaseId: string): PurchaseCancellationPreview {
    validateRefundLedger(state.savingsLedger)
    const funding = purchaseFunding(state.savingsLedger, purchaseId)
    const summary = summarizePurchaseRefunds(funding, purchaseRefundHistory(state.savingsLedger, purchaseId))
    if (summary.cancelled) throw new Error('이미 취소된 구매입니다.')
    const purchase = state.savingsLedger.find((entry) => entry.id === purchaseId)!
    const active = state.wishlist.filter((item) => !item.deletedAt && !item.purchasedAt)
      .sort((left, right) => left.sequence - right.sequence)
    let wishlistStatus: PurchaseCancellationPreview['wishlistStatus'] = 'not-applicable'
    const link = purchase.wishlistPurchase
    let wishlistItemId: string | undefined
    if (purchase.kind === 'wishlist-purchase') {
      wishlistStatus = 'unlinked'
      if (link) {
        assertUuid(link.itemId)
        const matches = state.wishlist.filter((item) => item.id === link.itemId)
        if (matches.length !== 1) throw new Error('연결된 위시 항목을 안전하게 찾을 수 없습니다.')
        const item = matches[0]
        if (item.deletedAt || (item.purchasedAt && item.purchasedAt !== purchase.recordedAt)) {
          throw new Error('위시 항목 상태가 구매 당시와 달라 자동 복원할 수 없습니다.')
        }
        wishlistItemId = item.id
        if (!item.purchasedAt) {
          wishlistStatus = 'already-active'
        } else {
          wishlistStatus = 'restore'
          const previousIndex = active.findIndex((candidate) => candidate.id === link.previousItemId)
          const nextIndex = active.findIndex((candidate) => candidate.id === link.nextItemId)
          const index = previousIndex >= 0 ? previousIndex + 1 : nextIndex >= 0 ? nextIndex : active.length
          active.splice(index, 0, item)
        }
      }
    }
    return {
      purchaseAmountWon: addWon(funding.savingsWon, funding.externalWon),
      savingsPaymentWon: funding.savingsWon,
      externalPaymentWon: funding.externalWon,
      savingsRefundedWon: summary.savingsRefundedWon,
      externalExpectedWon: summary.externalExpectedWon,
      externalReceivedWon: summary.externalReceivedWon,
      externalPendingWon: summary.externalPendingWon,
      savingsRecoveryWon: summary.savingsUnrefundedWon,
      balanceAfterWon: addWon(getSavingsBalance(state.savingsLedger), summary.savingsUnrefundedWon),
      wishlistStatus,
      wishlistItemId,
      wishlistOrder: active.map((item) => item.id),
    }
  }

  export function cancelPurchase(
    state: FinanceState, purchaseId: string, recordedAt: IsoDateTime, idFactory: IdFactory,
  ): FinanceState {
    assertZonedDateTime(recordedAt)
    const preview = previewPurchaseCancellation(state, purchaseId)
    const next = appendRefundEvents(state, purchaseId, [{
      kind: 'purchase-cancellation',
      savingsWon: preview.savingsRecoveryWon,
      externalExpectedWon: subtractWon(preview.externalPaymentWon, preview.externalExpectedWon),
      restoredWishlistItemId: preview.wishlistStatus === 'restore' ? preview.wishlistItemId : undefined,
      occurredAt: recordedAt,
      recordedAt,
    }], idFactory)
    if (preview.wishlistStatus !== 'restore') return next
    return {
      ...next,
      wishlist: next.wishlist.map((item) => {
        const sequence = preview.wishlistOrder.indexOf(item.id)
        if (sequence < 0) return item
        return item.id === preview.wishlistItemId
          ? { ...item, purchasedAt: undefined, sequence, updatedAt: recordedAt }
          : { ...item, sequence }
      }),
    }
  }

  function appendRefundEvents(
    state: FinanceState,
    purchaseId: string,
    drafts: readonly EventDraft[],
    idFactory: IdFactory,
  ): FinanceState {
    validateRefundLedger(state.savingsLedger)
    const funding = purchaseFunding(state.savingsLedger, purchaseId)
    const history = purchaseRefundHistory(state.savingsLedger, purchaseId)
    const entries = [...state.savingsLedger]
    let summary = summarizePurchaseRefunds(funding, history)
    for (const draft of drafts) {
      const id = idFactory()
      const operationId = idFactory()
      const event: PurchaseRefundEvent = { ...draft, id, operationId, purchaseId }
      const next = summarizePurchaseRefunds(funding, [...history, event])
      entries.push({
        id,
        kind: 'purchase-refund',
        amountWon: subtractWon(next.savingsRefundedWon, summary.savingsRefundedWon),
        occurredAt: event.occurredAt,
        recordedAt: event.recordedAt,
        sequence: nextLedgerSequence(entries),
        refundEvent: event,
      })
      history.push(event)
      summary = next
    }
    validateRefundLedger(entries)
    return { ...state, savingsLedger: entries }
  }

function summarizeValidated(
  purchase: PurchaseFunding,
  events: readonly PurchaseRefundEvent[],
): PurchaseRefundSummary {
  const effects = new Map<string, Effect>()
  const reversed = new Set<string>()
  let savings = 0
  let expected = 0
  let received = 0
  let cancellations = 0

  for (const event of events) {
    assertUuid(event.id)
    assertUuid(event.operationId)
    assertUuid(event.purchaseId)
    assertZonedDateTime(event.recordedAt)
    assertZonedDateTime(event.occurredAt)
    if (event.purchaseId !== purchase.id || effects.has(event.id)) {
      throw new Error('Refund history has a wrong purchase or duplicate event ID.')
    }

    let effect: Effect
    if (event.kind === 'reversal') {
      assertUuid(event.reversesEventId)
      const original = effects.get(event.reversesEventId)
      if (!original || reversed.has(event.reversesEventId) || !event.reason.trim()) {
        throw new Error('Refund reversal must reference an unreversed earlier event and include a reason.')
      }
      reversed.add(event.reversesEventId)
      effect = {
        savings: -original.savings,
        expected: -original.expected,
        received: -original.received,
        cancellations: -original.cancellations,
      }
    } else if (event.kind === 'external-receipt') {
      assertWonAmount(event.externalReceivedWon, 'external refund receipt')
      if (event.externalReceivedWon === 0) throw new RangeError('Refund receipt must be at least 1 won.')
      if (Date.parse(event.occurredAt) > Date.parse(event.recordedAt)) {
        throw new RangeError('An external refund cannot be received in the future.')
      }
      effect = { savings: 0, expected: 0, received: event.externalReceivedWon, cancellations: 0 }
    } else if (event.kind === 'refund' || event.kind === 'purchase-cancellation') {
      assertWonAmount(event.savingsWon, 'savings refund')
      assertWonAmount(event.externalExpectedWon, 'expected external refund')
      if (cancellations !== 0) throw new Error('A cancelled purchase cannot receive a new refund allocation.')
      if (event.kind === 'purchase-cancellation') {
        if (
          event.savingsWon !== subtractWon(purchase.savingsWon, savings) ||
          event.externalExpectedWon !== subtractWon(purchase.externalWon, expected)
        ) {
          throw new RangeError('Purchase cancellation must use the remaining amounts for each payment source.')
        }
      } else if (addWon(event.savingsWon, event.externalExpectedWon) === 0) {
        throw new RangeError('Refund must be at least 1 won.')
      }
      effect = {
        savings: event.savingsWon,
        expected: event.externalExpectedWon,
        received: 0,
        cancellations: event.kind === 'purchase-cancellation' ? 1 : 0,
      }
    } else {
      throw new Error('Unsupported refund event kind.')
    }

    savings = addWon(savings, effect.savings)
    expected = addWon(expected, effect.expected)
    received = addWon(received, effect.received)
    cancellations += effect.cancellations
    if (
      savings < 0 || savings > purchase.savingsWon ||
      expected < 0 || expected > purchase.externalWon ||
      received < 0 || received > expected ||
      cancellations < 0 || cancellations > 1 ||
      (cancellations === 1 && (savings !== purchase.savingsWon || expected !== purchase.externalWon))
    ) {
      throw new RangeError('Refund history exceeds its payment source or expected receipt.')
    }
    effects.set(event.id, effect)
  }

  return {
    savingsRefundedWon: savings,
    externalExpectedWon: expected,
    externalReceivedWon: received,
    externalPendingWon: subtractWon(expected, received),
    savingsUnrefundedWon: subtractWon(purchase.savingsWon, savings),
    externalUnrefundedWon: subtractWon(purchase.externalWon, received),
    cancelled: cancellations === 1,
  }
}
