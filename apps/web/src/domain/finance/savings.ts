import type {
  IsoDateTime,
  SavingsTransactionKind,
  WishlistItem,
} from '../models'
import { assertZonedDateTime } from './dates'
import { assertUuid, type IdFactory } from './ids'
import {
  appendLedgerEntry,
  getSavingsBalance,
  type LedgerEntryDraft,
} from './ledger'
import { assertWonAmount } from './money'
import type { FinanceState } from './state'

type UserSavingsKind =
  | 'direct-purchase'
  | 'wishlist-purchase'
  | 'manual-deposit'
  | 'manual-withdrawal'

export interface SavingsEntryDraft {
  kind: UserSavingsKind
  amountWon: number
  occurredAt: IsoDateTime
  recordedAt: IsoDateTime
  description?: string
  externalPaymentWon?: number
}

export function createSavingsEntry(
  state: FinanceState,
  draft: SavingsEntryDraft,
  idFactory: IdFactory,
): FinanceState {
  assertWonAmount(draft.amountWon, 'savings transaction')
  assertZonedDateTime(draft.occurredAt)
  assertZonedDateTime(draft.recordedAt)
  if (draft.amountWon === 0) {
    throw new RangeError('Savings transaction must be at least 1 won.')
  }
  if (
    draft.kind !== 'direct-purchase' &&
    draft.kind !== 'wishlist-purchase' &&
    draft.externalPaymentWon
  ) {
    throw new TypeError('External payment is only supported for purchases.')
  }

  const externalPaymentWon = draft.externalPaymentWon ?? 0
  assertWonAmount(externalPaymentWon, 'external payment')
  if (externalPaymentWon > draft.amountWon) {
    throw new RangeError('External payment cannot exceed the purchase amount.')
  }

  const amountWon =
    draft.kind === 'manual-deposit'
      ? draft.amountWon
      : -(draft.amountWon - externalPaymentWon)
  const entryDraft: LedgerEntryDraft = {
    kind: draft.kind,
    amountWon,
    occurredAt: draft.occurredAt,
    recordedAt: draft.recordedAt,
  }
  const entry = {
    ...appendLedgerEntry(state.savingsLedger, entryDraft, idFactory),
    description: draft.description?.trim() || undefined,
    externalPaymentWon:
      draft.kind === 'direct-purchase' || draft.kind === 'wishlist-purchase'
        ? externalPaymentWon
        : undefined,
  }

  return { ...state, savingsLedger: [...state.savingsLedger, entry] }
}

export function saveWishlistItem(
  state: FinanceState,
  draft: { id?: string; name: string; amountWon: number },
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(recordedAt)
  assertWonAmount(draft.amountWon, 'wishlist price')
  if (draft.amountWon === 0) {
    throw new RangeError('Wishlist price must be at least 1 won.')
  }
  const name = draft.name.trim()
  if (!name) {
    throw new TypeError('Wishlist item name cannot be empty.')
  }
  const existing = draft.id
    ? state.wishlist.find((item) => item.id === draft.id)
    : undefined
  if (draft.id && (!existing || existing.deletedAt || existing.purchasedAt)) {
    throw new Error(`Wishlist item ${draft.id} cannot be edited.`)
  }
  const id = existing?.id ?? idFactory()
  assertUuid(id)
  const sequence =
    existing?.sequence ??
    state.wishlist.reduce((max, item) => Math.max(max, item.sequence), -1) + 1
  if (!Number.isSafeInteger(sequence)) {
    throw new RangeError('Wishlist order exceeded the safe integer range.')
  }
  const item: WishlistItem = {
    id,
    name,
    amountWon: draft.amountWon,
    sequence,
    createdAt: existing?.createdAt ?? recordedAt,
    updatedAt: recordedAt,
  }
  return {
    ...state,
    wishlist: existing
      ? state.wishlist.map((current) => (current.id === id ? item : current))
      : [...state.wishlist, item],
  }
}

export function deleteWishlistItem(
  state: FinanceState,
  id: string,
  recordedAt: IsoDateTime,
): FinanceState {
  assertZonedDateTime(recordedAt)
  const existing = state.wishlist.find((item) => item.id === id)
  if (!existing || existing.deletedAt || existing.purchasedAt) {
    throw new Error(`Wishlist item ${id} cannot be deleted.`)
  }
  return {
    ...state,
    wishlist: state.wishlist.map((item) =>
      item.id === id ? { ...item, deletedAt: recordedAt, updatedAt: recordedAt } : item,
    ),
  }
}

export function reorderWishlist(
  state: FinanceState,
  orderedIds: readonly string[],
  recordedAt: IsoDateTime,
): FinanceState {
  assertZonedDateTime(recordedAt)
  const activeItems = state.wishlist
    .filter((item) => !item.deletedAt && !item.purchasedAt)
    .sort((left, right) => left.sequence - right.sequence)
  if (
    orderedIds.length !== activeItems.length ||
    new Set(orderedIds).size !== orderedIds.length ||
    orderedIds.some((id) => !activeItems.some((item) => item.id === id))
  ) {
    throw new Error('Wishlist order must contain each active item exactly once.')
  }

  return {
    ...state,
    wishlist: state.wishlist.map((item) => {
      const sequence = orderedIds.indexOf(item.id)
      return sequence === -1
        ? item
        : { ...item, sequence, updatedAt: recordedAt }
    }),
  }
}

export function purchaseWishlistItem(
  state: FinanceState,
  id: string,
  occurredAt: IsoDateTime,
  recordedAt: IsoDateTime,
  externalPaymentWon: number,
  idFactory: IdFactory,
): FinanceState {
  const item = state.wishlist.find((candidate) => candidate.id === id)
  if (!item || item.deletedAt || item.purchasedAt) {
    throw new Error(`Wishlist item ${id} cannot be purchased.`)
  }
  if (getSavingsBalance(state.savingsLedger) < 0) {
    throw new RangeError('A negative savings balance must be recovered before wishlist purchases.')
  }
  const activeItems = state.wishlist
    .filter((candidate) => !candidate.deletedAt && !candidate.purchasedAt)
    .sort((left, right) => left.sequence - right.sequence)
  if (
    activeItems.some((candidate) =>
      !candidate.id || !Number.isSafeInteger(candidate.sequence) || candidate.sequence < 0,
    ) ||
    new Set(activeItems.map((candidate) => candidate.id)).size !== activeItems.length
  ) {
    throw new RangeError('Wishlist purchase order is invalid.')
  }
  const itemIndex = activeItems.findIndex((candidate) => candidate.id === item.id)

  const next = createSavingsEntry(
    state,
    {
      kind: 'wishlist-purchase',
      amountWon: item.amountWon,
      occurredAt,
      recordedAt,
      description: item.name,
      externalPaymentWon,
    },
    idFactory,
  )
  const purchase = next.savingsLedger[next.savingsLedger.length - 1]
  return {
    ...next,
    savingsLedger: [
      ...next.savingsLedger.slice(0, -1),
      {
        ...purchase,
        wishlistPurchase: {
          itemId: item.id,
          sequence: item.sequence,
          previousItemId: activeItems[itemIndex - 1]?.id,
          nextItemId: activeItems[itemIndex + 1]?.id,
        },
      },
    ],
    wishlist: next.wishlist.map((candidate) =>
      candidate.id === id
        ? { ...candidate, purchasedAt: recordedAt, updatedAt: recordedAt }
        : candidate,
    ),
  }
}

export function savingsEntryKindLabel(kind: SavingsTransactionKind): string {
  const labels: Record<SavingsTransactionKind, string> = {
    'daily-surplus': '하루 잔여 예산 저축',
    'overdraft-settlement': '예산 초과 정산',
    'direct-purchase': '직접 구매',
    'wishlist-purchase': '위시리스트 구매',
    'manual-deposit': '수동 저축 입금',
    'manual-withdrawal': '수동 저축 차감',
    'purchase-refund': '구매 환불',
    cancellation: '거래 취소',
    correction: '정정 거래',
  }
  return labels[kind]
}
