import type {
  DailySettlement,
  DateKey,
  IsoDateTime,
  OverdraftRecord,
  SavingsLedgerEntry,
} from '../models'
import { calculateDailyBudgetSummary } from './budgets'
import {
  assertDateKey,
  assertZonedDateTime,
  kstDateKeyFromInstant,
  kstMidnight,
  nextDateKey,
} from './dates'
import { assertUuid } from './ids'
import { appendLedgerEntry, nextLedgerSequence, type IdFactory } from './ledger'
import { assertSignedWonAmount, assertWonAmount, subtractWon } from './money'
import type { FinanceState } from './state'

export function settleDay(
  state: FinanceState,
  date: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertDateKey(date)
  assertZonedDateTime(recordedAt)
  assertUniqueSettlementDates(state.settlements)

  if (state.settlements.some((settlement) => settlement.date === date)) {
    return state
  }

  const summary = calculateDailyBudgetSummary(date, state.budgetRules, state.expenses)
  const settlementId = idFactory()
  assertUuid(settlementId)
  const settledAt = kstMidnight(nextDateKey(date))
  const newLedgerEntries: SavingsLedgerEntry[] = []
  let surplusEntryId: string | undefined

  if (summary.configured && summary.remainingBudgetWon > 0) {
    const surplusEntry = appendLedgerEntry(
      state.savingsLedger,
      {
        kind: 'daily-surplus',
        amountWon: summary.remainingBudgetWon,
        occurredAt: settledAt,
        recordedAt,
        settlementId,
      },
      idFactory,
    )
    newLedgerEntries.push(surplusEntry)
    surplusEntryId = surplusEntry.id
  }

  const settlement: DailySettlement = {
    id: settlementId,
    date,
    status: 'completed',
    budgetAmountWon: summary.amountWon,
    budgetType: summary.type,
    budgetConfigured: summary.configured,
    totalExpensesWon: summary.totalExpensesWon,
    remainingBudgetWon: summary.remainingBudgetWon,
    overrunAmountWon: summary.overrunAmountWon,
    settledAt,
    creditedSurplusWon: summary.configured ? summary.remainingBudgetWon : 0,
    surplusEntryId,
  }

  let overdrafts = state.overdrafts
  if (summary.overrunAmountWon > 0) {
    const overdraftId = idFactory()
    assertUuid(overdraftId)
    const overdraft: OverdraftRecord = {
      id: overdraftId,
      date,
      settlementId,
      amountWon: summary.overrunAmountWon,
      status: 'pending',
      settledAmountWon: 0,
    }
    overdrafts = [...overdrafts, overdraft]
  }

  return {
    ...state,
    savingsLedger: [...state.savingsLedger, ...newLedgerEntries],
    settlements: [...state.settlements, settlement],
    overdrafts,
  }
}

export function settleCatchUp(
  state: FinanceState,
  firstDate: DateKey,
  todayDate: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertDateKey(firstDate)
  assertDateKey(todayDate)
  assertZonedDateTime(recordedAt)

  let currentState = state
  let date = firstDate
  while (date < todayDate) {
    currentState = settleDay(currentState, date, recordedAt, idFactory)
    date = nextDateKey(date)
  }

  return currentState
}

export function catchUpSettlements(
  state: FinanceState,
  firstDate: DateKey,
  now: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(now)
  return settleCatchUp(
    state,
    firstDate,
    kstDateKeyFromInstant(now),
    now,
    idFactory,
  )
}

export function settleOverdraft(
  state: FinanceState,
  overdraftId: string,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertZonedDateTime(recordedAt)
  const overdraft = state.overdrafts.find((record) => record.id === overdraftId)
  if (!overdraft) {
    throw new Error(`Overdraft ${overdraftId} was not found.`)
  }
  if (overdraft.status !== 'pending') {
    return state
  }

  assertWonAmount(overdraft.amountWon, `overdraft ${overdraft.id}`)
  const settlement = state.settlements.find(
    (record) => record.id === overdraft.settlementId,
  )
  if (!settlement) {
    throw new Error(`Settlement ${overdraft.settlementId} was not found.`)
  }

  const entry = appendLedgerEntry(
    state.savingsLedger,
    {
      kind: 'overdraft-settlement',
      amountWon: -overdraft.amountWon,
      occurredAt: recordedAt,
      recordedAt,
      settlementId: settlement.id,
      overdraftId: overdraft.id,
    },
    idFactory,
  )

  return {
    ...state,
    savingsLedger: [...state.savingsLedger, entry],
    overdrafts: state.overdrafts.map((record) =>
      record.id === overdraft.id
        ? {
            ...record,
            status: 'settled',
            settledAmountWon: record.amountWon,
            settlementEntryId: entry.id,
          }
        : record,
    ),
  }
}

export function reconcileSettledDays(
  state: FinanceState,
  fromDate: DateKey,
  recordedAt: IsoDateTime,
  idFactory: IdFactory,
): FinanceState {
  assertDateKey(fromDate)
  assertZonedDateTime(recordedAt)
  assertUniqueSettlementDates(state.settlements)

  let currentState = state
  const settlements = [...state.settlements]
    .filter((settlement) => settlement.date >= fromDate)
    .sort((left, right) => left.date.localeCompare(right.date))

  for (const previous of settlements) {
    const summary = calculateDailyBudgetSummary(
      previous.date,
      currentState.budgetRules,
      currentState.expenses,
    )
    const settlement = currentState.settlements.find(
      (record) => record.id === previous.id,
    )
    if (!settlement) {
      throw new Error(`Settlement ${previous.id} disappeared during reconciliation.`)
    }

    const targetSurplusWon = summary.configured ? summary.remainingBudgetWon : 0
    const surplusCorrectionWon = subtractWon(
      targetSurplusWon,
      settlement.creditedSurplusWon,
    )
    let savingsLedger = currentState.savingsLedger

    if (surplusCorrectionWon !== 0) {
      savingsLedger = [
        ...savingsLedger,
        createCorrectionEntry(
          savingsLedger,
          surplusCorrectionWon,
          settlement.settledAt,
          recordedAt,
          settlement.id,
          undefined,
          settlement.surplusEntryId,
          idFactory,
        ),
      ]
    }

    let overdrafts = [...currentState.overdrafts]
    const currentOverdraft = overdrafts.find(
      (record) => record.settlementId === settlement.id,
    )
    let nextOverdraft: OverdraftRecord | undefined = currentOverdraft

    if (summary.overrunAmountWon > 0 && !currentOverdraft) {
      const id = idFactory()
      assertUuid(id)
      nextOverdraft = {
        id,
        date: settlement.date,
        settlementId: settlement.id,
        amountWon: summary.overrunAmountWon,
        status: 'pending',
        settledAmountWon: 0,
      }
      overdrafts.push(nextOverdraft)
    } else if (currentOverdraft) {
      if (currentOverdraft.status === 'settled') {
        const correctionWon = subtractWon(
          currentOverdraft.settledAmountWon,
          summary.overrunAmountWon,
        )
        if (correctionWon !== 0) {
          const originalChargeTime = currentOverdraft.settlementEntryId
            ? currentState.savingsLedger.find(
                (entry) => entry.id === currentOverdraft.settlementEntryId,
              )?.occurredAt
            : undefined
          savingsLedger = [
            ...savingsLedger,
            createCorrectionEntry(
              savingsLedger,
              correctionWon,
              originalChargeTime ?? settlement.settledAt,
              recordedAt,
              settlement.id,
              currentOverdraft.id,
              currentOverdraft.settlementEntryId,
              idFactory,
            ),
          ]
        }
        nextOverdraft = {
          ...currentOverdraft,
          amountWon: summary.overrunAmountWon,
          settledAmountWon: summary.overrunAmountWon,
        }
      } else {
        nextOverdraft = {
          ...currentOverdraft,
          amountWon: summary.overrunAmountWon,
          status: summary.overrunAmountWon > 0 ? 'pending' : 'cancelled',
          settledAmountWon: 0,
        }
      }
      overdrafts = overdrafts.map((record) =>
        record.id === nextOverdraft?.id ? nextOverdraft : record,
      )
    }

    const updatedSettlement: DailySettlement = {
      ...settlement,
      budgetAmountWon: summary.amountWon,
      budgetType: summary.type,
      budgetConfigured: summary.configured,
      totalExpensesWon: summary.totalExpensesWon,
      remainingBudgetWon: summary.remainingBudgetWon,
      overrunAmountWon: summary.overrunAmountWon,
      creditedSurplusWon: targetSurplusWon,
    }

    currentState = {
      ...currentState,
      savingsLedger,
      overdrafts,
      settlements: currentState.settlements.map((record) =>
        record.id === updatedSettlement.id ? updatedSettlement : record,
      ),
    }
  }

  return currentState
}

function createCorrectionEntry(
  entries: readonly SavingsLedgerEntry[],
  amountWon: number,
  occurredAt: IsoDateTime,
  recordedAt: IsoDateTime,
  settlementId: string,
  overdraftId: string | undefined,
  correctsEntryId: string | undefined,
  idFactory: IdFactory,
): SavingsLedgerEntry {
  assertSignedWonAmount(amountWon, 'correction')
  const id = idFactory()
  assertUuid(id)

  return {
    id,
    kind: 'correction',
    amountWon,
    occurredAt,
    recordedAt,
    sequence: nextLedgerSequence(entries),
    settlementId,
    overdraftId,
    correctsEntryId,
  }
}

function assertUniqueSettlementDates(settlements: readonly DailySettlement[]): void {
  const dates = new Set<DateKey>()
  for (const settlement of settlements) {
    assertDateKey(settlement.date)
    if (dates.has(settlement.date)) {
      throw new Error(`More than one settlement exists for ${settlement.date}.`)
    }
    dates.add(settlement.date)
  }
}
