import type {
  IsoDateTime,
  SavingsLedgerEntry,
  SavingsTransactionKind,
} from '../models'
import { assertZonedDateTime } from './dates'
import { assertUuid, type IdFactory } from './ids'
import { addWon, assertSignedWonAmount } from './money'

export type { IdFactory } from './ids'

export interface LedgerBalanceLine {
  entry: SavingsLedgerEntry
  balanceBeforeWon: number
  balanceAfterWon: number
}

export interface LedgerEntryDraft {
  kind: Exclude<SavingsTransactionKind, 'cancellation' | 'correction'>
  amountWon: number
  occurredAt: IsoDateTime
  recordedAt: IsoDateTime
  settlementId?: string
  overdraftId?: string
}

export function calculateLedgerBalances(
  entries: readonly SavingsLedgerEntry[],
  openingBalanceWon = 0,
): LedgerBalanceLine[] {
  assertSignedWonAmount(openingBalanceWon, 'opening balance')

  const sortedEntries = entries
    .map((entry, index) => {
      assertKindAmount(entry.kind, entry.amountWon, `ledger entry ${entry.id}`)
      assertZonedDateTime(entry.occurredAt)
      assertZonedDateTime(entry.recordedAt)
      if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 0) {
        throw new RangeError(`Ledger entry ${entry.id} has an invalid sequence.`)
      }

      return { entry, index, instant: Date.parse(entry.occurredAt) }
    })
    .sort(
      (left, right) =>
        left.instant - right.instant ||
        left.entry.sequence - right.entry.sequence ||
        left.index - right.index,
    )

  let balanceWon = openingBalanceWon
  return sortedEntries.map(({ entry }) => {
    const balanceBeforeWon = balanceWon
    balanceWon = addWon(balanceWon, entry.amountWon)
    return { entry, balanceBeforeWon, balanceAfterWon: balanceWon }
  })
}

export function getSavingsBalance(
  entries: readonly SavingsLedgerEntry[],
  openingBalanceWon = 0,
): number {
  const lines = calculateLedgerBalances(entries, openingBalanceWon)
  return lines.at(-1)?.balanceAfterWon ?? openingBalanceWon
}

export function appendLedgerEntry(
  entries: readonly SavingsLedgerEntry[],
  draft: LedgerEntryDraft,
  idFactory: IdFactory,
): SavingsLedgerEntry {
  assertKindAmount(draft.kind, draft.amountWon)
  assertZonedDateTime(draft.occurredAt)
  assertZonedDateTime(draft.recordedAt)
  const id = idFactory()
  assertUuid(id)

  return {
    id,
    ...draft,
    sequence: nextLedgerSequence(entries),
  }
}

export function cancelLedgerEntry(
  entries: readonly SavingsLedgerEntry[],
  entryId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): SavingsLedgerEntry[] {
  const original = entries.find((entry) => entry.id === entryId)
  if (!original) {
    throw new Error(`Ledger entry ${entryId} was not found.`)
  }
  if (!isUserManagedKind(original.kind)) {
    throw new Error('System ledger entries must be corrected through reconciliation.')
  }
  assertPurchaseHasNoRefunds(entries, original)
  assertKindAmount(original.kind, original.amountWon, `ledger entry ${entryId}`)
  if (activeCancellation(entries, entryId)) {
    return [...entries]
  }

  assertZonedDateTime(recordedAt)
  const cancellationId = idFactory()
  assertUuid(cancellationId)
  const cancellation: SavingsLedgerEntry = {
    id: cancellationId,
    kind: 'cancellation',
    amountWon: -original.amountWon,
    occurredAt: original.occurredAt,
    recordedAt,
    sequence: nextLedgerSequence(entries),
    settlementId: original.settlementId,
    overdraftId: original.overdraftId,
    reversesEntryId: original.id,
  }

  return [...entries, cancellation]
}

export function restoreLedgerEntry(
  entries: readonly SavingsLedgerEntry[],
  entryId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): SavingsLedgerEntry[] {
  const original = entries.find((entry) => entry.id === entryId)
  if (!original) {
    throw new Error(`Ledger entry ${entryId} was not found.`)
  }
  if (!isUserManagedKind(original.kind)) {
    throw new Error('System ledger entries must be corrected through reconciliation.')
  }
  assertPurchaseHasNoRefunds(entries, original)
  assertKindAmount(original.kind, original.amountWon, `ledger entry ${entryId}`)

  const cancellation = activeCancellation(entries, entryId)
  if (!cancellation) {
    return [...entries]
  }

  assertZonedDateTime(recordedAt)
  const restorationId = idFactory()
  assertUuid(restorationId)
  const restoration: SavingsLedgerEntry = {
    id: restorationId,
    kind: 'correction',
    amountWon: -cancellation.amountWon,
    occurredAt: cancellation.occurredAt,
    recordedAt,
    sequence: nextLedgerSequence(entries),
    settlementId: cancellation.settlementId,
    overdraftId: cancellation.overdraftId,
    correctsEntryId: cancellation.id,
  }

  return [...entries, restoration]
}

export function replaceUserLedgerEntry(
  entries: readonly SavingsLedgerEntry[],
  entryId: string,
  replacement: Pick<LedgerEntryDraft, 'amountWon' | 'occurredAt'>,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): SavingsLedgerEntry[] {
  const original = entries.find((entry) => entry.id === entryId)
  if (!original) {
    throw new Error(`Ledger entry ${entryId} was not found.`)
  }
  if (!isUserManagedKind(original.kind)) {
    throw new Error('System ledger entries must be corrected through reconciliation.')
  }
  assertPurchaseHasNoRefunds(entries, original)
  assertKindAmount(original.kind, original.amountWon, `ledger entry ${entryId}`)
  if (activeCancellation(entries, entryId)) {
    throw new Error(`Ledger entry ${entryId} is already cancelled.`)
  }

  assertKindAmount(original.kind, replacement.amountWon, 'replacement amount')
  assertZonedDateTime(replacement.occurredAt)
  assertZonedDateTime(recordedAt)

  const cancellationId = idFactory()
  const replacementId = idFactory()
  assertUuid(cancellationId)
  assertUuid(replacementId)
  const cancellation: SavingsLedgerEntry = {
    id: cancellationId,
    kind: 'cancellation',
    amountWon: -original.amountWon,
    occurredAt: original.occurredAt,
    recordedAt,
    sequence: nextLedgerSequence(entries),
    reversesEntryId: original.id,
  }
  const updatedEntries = [...entries, cancellation]
  const replacementEntry: SavingsLedgerEntry = {
    id: replacementId,
    kind: original.kind,
    amountWon: replacement.amountWon,
    occurredAt: replacement.occurredAt,
    recordedAt,
    sequence: nextLedgerSequence(updatedEntries),
    correctsEntryId: original.id,
  }

  return [...updatedEntries, replacementEntry]
}

export function nextLedgerSequence(entries: readonly SavingsLedgerEntry[]): number {
  let highestSequence = -1
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.sequence) || entry.sequence < 0) {
      throw new RangeError(`Ledger entry ${entry.id} has an invalid sequence.`)
    }
    highestSequence = Math.max(highestSequence, entry.sequence)
  }

  const next = highestSequence + 1
  if (!Number.isSafeInteger(next)) {
    throw new RangeError('The ledger sequence exceeded the safe integer range.')
  }
  return next
}

function assertKindAmount(
  kind: SavingsTransactionKind,
  amountWon: number,
  label = 'amount',
): void {
  assertSignedWonAmount(amountWon, label)

  if (
    (kind === 'daily-surplus' || kind === 'manual-deposit') &&
    amountWon < 0
  ) {
    throw new RangeError(`${kind} entries must be credits or zero.`)
  }
  if (
    (kind === 'overdraft-settlement' ||
      kind === 'direct-purchase' ||
      kind === 'wishlist-purchase' ||
      kind === 'manual-withdrawal') &&
    amountWon > 0
  ) {
    throw new RangeError(`${kind} entries must be debits or zero.`)
  }
}

function activeCancellation(
  entries: readonly SavingsLedgerEntry[],
  entryId: string,
): SavingsLedgerEntry | undefined {
  const cancellations = entries
    .filter(
      (entry) => entry.kind === 'cancellation' && entry.reversesEntryId === entryId,
    )
    .sort((left, right) => right.sequence - left.sequence)

  return cancellations.find(
    (cancellation) =>
      !entries.some(
        (entry) =>
          entry.kind === 'correction' &&
          entry.correctsEntryId === cancellation.id,
      ),
  )
}

function assertPurchaseHasNoRefunds(
  entries: readonly SavingsLedgerEntry[],
  original: SavingsLedgerEntry,
): void {
  if (entries.some((entry) => entry.refundEvent?.purchaseId === original.id)) {
    throw new Error('환불 이력이 있는 구매는 거래를 수정하거나 취소할 수 없습니다.')
  }
}

function isUserManagedKind(
  kind: SavingsTransactionKind,
): kind is
  | 'direct-purchase'
  | 'wishlist-purchase'
  | 'manual-deposit'
  | 'manual-withdrawal' {
  return (
    kind === 'direct-purchase' ||
    kind === 'wishlist-purchase' ||
    kind === 'manual-deposit' ||
    kind === 'manual-withdrawal'
  )
}
