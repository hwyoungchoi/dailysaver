import { describe, expect, it } from 'vitest'
import {
  calculateLedgerBalances,
  cancelLedgerEntry,
  getSavingsBalance,
  replaceUserLedgerEntry,
  restoreLedgerEntry,
} from './ledger'
import type { SavingsLedgerEntry } from '../models'

const firstTime = '2026-12-01T10:00:00+09:00'
const recordedAt = '2026-12-02T10:00:00+09:00'

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
}

function idFactory(start = 100): () => string {
  let next = start
  return () => uuid(next++)
}

function entry(
  id: string,
  kind: SavingsLedgerEntry['kind'],
  amountWon: number,
  occurredAt = firstTime,
  sequence = 0,
): SavingsLedgerEntry {
  return {
    id,
    kind,
    amountWon,
    occurredAt,
    recordedAt,
    sequence,
  }
}

describe('savings ledger', () => {
  it('orders entries by instant and then registration sequence', () => {
    const lines = calculateLedgerBalances([
      entry(uuid(2), 'manual-deposit', 1000, firstTime, 2),
      entry(uuid(1), 'manual-withdrawal', -500, firstTime, 1),
      entry(uuid(3), 'manual-deposit', 2000, '2026-12-01T02:00:00Z', 0),
    ])

    expect(lines.map((line) => line.entry.id)).toEqual([
      uuid(1),
      uuid(2),
      uuid(3),
    ])
    expect(lines.map((line) => line.balanceAfterWon)).toEqual([-500, 500, 2500])
  })

  it('allows negative balances and credits the full deposit amount', () => {
    const lines = calculateLedgerBalances([
      entry(uuid(1), 'direct-purchase', -10000),
      entry(uuid(2), 'manual-deposit', 20000, recordedAt, 1),
    ])

    expect(lines).toMatchObject([
      { balanceBeforeWon: 0, balanceAfterWon: -10000 },
      { balanceBeforeWon: -10000, balanceAfterWon: 10000 },
    ])
  })

  it('cancels a transaction with an append-only reversal and prevents duplicate cancellation', () => {
    const original = entry(uuid(1), 'manual-deposit', 2000)
    const cancelled = cancelLedgerEntry([original], original.id, recordedAt, idFactory())

    expect(cancelled).toHaveLength(2)
    expect(cancelled[1]).toMatchObject({
      kind: 'cancellation',
      amountWon: -2000,
      reversesEntryId: original.id,
    })
    expect(getSavingsBalance(cancelled)).toBe(0)
    expect(cancelLedgerEntry(cancelled, original.id, recordedAt, idFactory())).toHaveLength(2)
  })

  it('restores a cancelled transaction with a correction rather than deleting history', () => {
    const original = entry(uuid(1), 'manual-deposit', 2000)
    const cancelled = cancelLedgerEntry([original], original.id, recordedAt, idFactory())
    const restored = restoreLedgerEntry(cancelled, original.id, recordedAt, idFactory())

    expect(restored).toHaveLength(3)
    expect(restored[2]).toMatchObject({
      kind: 'correction',
      amountWon: 2000,
      correctsEntryId: cancelled[1].id,
    })
    expect(getSavingsBalance(restored)).toBe(2000)
    expect(restoreLedgerEntry(restored, original.id, recordedAt, idFactory())).toHaveLength(3)
  })

  it('moves a user transaction using a cancellation and replacement', () => {
    const original = entry(uuid(1), 'manual-deposit', 3000)
    const updated = replaceUserLedgerEntry(
      [original],
      original.id,
      { amountWon: 5000, occurredAt: '2026-12-03T08:00:00+09:00' },
      recordedAt,
      idFactory(),
    )

    expect(updated).toHaveLength(3)
    expect(updated[1]).toMatchObject({
      kind: 'cancellation',
      reversesEntryId: original.id,
      amountWon: -3000,
    })
    expect(updated[2]).toMatchObject({
      kind: 'manual-deposit',
      correctsEntryId: original.id,
      amountWon: 5000,
    })
    expect(getSavingsBalance(updated)).toBe(5000)
  })

  it('does not allow direct replacement of system-generated settlement entries', () => {
    const systemEntry = entry(uuid(1), 'daily-surplus', 3000)

    expect(() =>
      replaceUserLedgerEntry(
        [systemEntry],
        systemEntry.id,
        { amountWon: 1000, occurredAt: firstTime },
        recordedAt,
        idFactory(),
      ),
    ).toThrow(/reconciliation/)
  })

  it('does not allow user cancellation of system-generated settlement entries', () => {
    const systemEntry = entry(uuid(1), 'daily-surplus', 3000)

    expect(() =>
      cancelLedgerEntry([systemEntry], systemEntry.id, recordedAt, idFactory()),
    ).toThrow(/reconciliation/)
  })

  it('handles zero and one-won ledger entries and detects safe-integer overflow', () => {
    expect(
      getSavingsBalance([
        entry(uuid(1), 'manual-deposit', 0),
        entry(uuid(2), 'manual-deposit', 1, recordedAt, 1),
      ]),
    ).toBe(1)

    expect(() =>
      calculateLedgerBalances([
        entry(uuid(1), 'manual-deposit', Number.MAX_SAFE_INTEGER),
        entry(uuid(2), 'manual-deposit', 1, recordedAt, 1),
      ]),
    ).toThrow(/safe integer/)
  })
})
