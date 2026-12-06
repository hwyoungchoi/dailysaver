import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  FinanceOperationRecord,
  SavingsLedgerEntry,
  StoreName,
} from '../domain/models'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { inspectFinancialIntegrity } from './financialIntegrity'
import type { SavingsRepository } from './repository'

const repositories: IndexedDbSavingsRepository[] = []
const now = '2026-12-06T12:00:00+09:00'

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

function ledger(
  id: number,
  kind: SavingsLedgerEntry['kind'],
  amountWon: number,
  sequence: number,
  other: Partial<SavingsLedgerEntry> = {},
): SavingsLedgerEntry {
  return {
    id: uuid(id),
    kind,
    amountWon,
    occurredAt: now,
    recordedAt: now,
    sequence,
    ...other,
  }
}

async function createRepository(): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`integrity-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  return repository
}

async function seed(
  repository: IndexedDbSavingsRepository,
  operations: Parameters<IndexedDbSavingsRepository['commit']>[0],
): Promise<void> {
  await repository.commitIfRevision(operations, (await repository.readSnapshot([])).revision)
}

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('financial integrity inspection', () => {
  it('classifies a clean empty repository as normal without modifying its revision', async () => {
    const repository = await createRepository()
    const before = (await repository.readSnapshot([])).revision

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.status).toBe('normal')
    expect(report.snapshotConsistency).toBe('consistent')
    expect(report.savingsBalanceWon).toBe(0)
    expect(report.findings.every((finding) => finding.automaticRepairPossible === false)).toBe(true)
    expect((await repository.readSnapshot([])).revision).toBe(before)
  })

  it('reports ledger corrections, cumulative balance and duplicate sequence inconsistencies', async () => {
    const repository = await createRepository()
    const deposit = ledger(1, 'manual-deposit', 2000, 0)
    const cancellation = ledger(2, 'cancellation', -1000, 1, {
      reversesEntryId: deposit.id,
    })
    await seed(repository, [
      { type: 'put', store: 'savingsLedger', value: deposit },
      { type: 'put', store: 'savingsLedger', value: cancellation },
      { type: 'put', store: 'savingsLedger', value: ledger(3, 'manual-deposit', 50, 1) },
    ])

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.status).toBe('mismatch')
    expect(report.savingsBalanceWon).toBe(1050)
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'ledger-links',
      status: 'mismatch',
      recordIds: expect.arrayContaining([cancellation.id]),
    }))
  })

  it('finds dangling purchase refund relationships and missing completed operation results', async () => {
    const repository = await createRepository()
    const entryId = uuid(10)
    const missingPurchaseId = uuid(11)
    const refundEntry: SavingsLedgerEntry = {
      ...ledger(10, 'purchase-refund', 100, 0),
      refundEvent: {
        id: entryId,
        purchaseId: missingPurchaseId,
        operationId: uuid(12),
        kind: 'refund',
        savingsWon: 100,
        externalExpectedWon: 0,
        occurredAt: now,
        recordedAt: now,
      },
    }
    const operation: FinanceOperationRecord = {
      id: uuid(13),
      requestSalt: uuid(14),
      requestDigest: 'a'.repeat(64),
      status: 'completed',
      createdAt: now,
      result: {
        balanceWon: 500,
        records: [{ store: 'savingsLedger', id: uuid(15) }],
      },
    }
    await seed(repository, [
      { type: 'put', store: 'savingsLedger', value: refundEntry },
      { type: 'put', store: 'financeOperations', value: operation },
    ])

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.status).toBe('mismatch')
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'purchase-refund-links',
      status: 'mismatch',
    }))
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'finance-operation-results',
      status: 'mismatch',
      recordIds: expect.arrayContaining([operation.id, uuid(15)]),
    }))
  })

  it('keeps negative balances as warnings and pending finance operations as unknown', async () => {
    const repository = await createRepository()
    const operation: FinanceOperationRecord = {
      id: uuid(20),
      requestSalt: uuid(21),
      requestDigest: 'b'.repeat(64),
      status: 'pending',
      createdAt: now,
    }
    await seed(repository, [
      { type: 'put', store: 'savingsLedger', value: ledger(22, 'manual-withdrawal', -75, 0) },
      { type: 'put', store: 'financeOperations', value: operation },
    ])

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.status).toBe('unknown')
    expect(report.savingsBalanceWon).toBe(-75)
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'negative-balance-open',
      status: 'warning',
    }))
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'finance-operation-results',
      status: 'unknown',
      recordIds: expect.arrayContaining([operation.id]),
    }))
  })

  it('reports settlement date duplication and does not infer a healthy budget result', async () => {
    const repository = await createRepository()
    const settlement = {
      id: uuid(30),
      date: '2026-12-05',
      status: 'completed' as const,
      budgetAmountWon: 1000,
      budgetType: 'base' as const,
      budgetConfigured: true,
      totalExpensesWon: 0,
      remainingBudgetWon: 1000,
      overrunAmountWon: 0,
      settledAt: now,
      creditedSurplusWon: 0,
    }
    const originalReadSnapshot = repository.readSnapshot.bind(repository)
    const duplicateReader = new Proxy(repository, {
      get(target, property) {
        if (property === 'readSnapshot') {
          return async (stores: readonly StoreName[]) => {
            const result = await originalReadSnapshot(stores)
            if (stores.includes('settlements')) Object.assign(result.records, {
              settlements: [settlement, { ...settlement, id: uuid(31) }],
            })
            return result
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as SavingsRepository

    const report = await inspectFinancialIntegrity(duplicateReader, now)

    expect(report.status).toBe('mismatch')
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'settlement-reconciliation',
      status: 'mismatch',
      recordIds: expect.arrayContaining([settlement.id, uuid(31)]),
    }))
  })

  it('reconciles an overdraft settlement against its ledger entry without deletion audits', async () => {
    const repository = await createRepository()
    const settlementId = uuid(35)
    const overdraftId = uuid(36)
    const settlementEntryId = uuid(37)
    await seed(repository, [
      { type: 'put', store: 'budgetRules', value: {
        id: uuid(38), kind: 'base' as const, amountWon: 1000, effectiveFrom: '2026-12-01', sequence: 0,
      } },
      { type: 'put', store: 'expenses', value: {
        id: uuid(39), name: 'test expense', amountWon: 1500,
        occurredAt: '2026-12-05T12:00:00+09:00', createdAt: now, updatedAt: now,
      } },
      { type: 'put', store: 'settlements', value: {
        id: settlementId, date: '2026-12-05', status: 'completed' as const,
        budgetAmountWon: 1000, budgetType: 'base', budgetConfigured: true,
        totalExpensesWon: 1500, remainingBudgetWon: 0, overrunAmountWon: 500,
        settledAt: now, creditedSurplusWon: 0,
      } },
      { type: 'put', store: 'overdrafts', value: {
        id: overdraftId, date: '2026-12-05', settlementId,
        amountWon: 500, status: 'settled' as const, settledAmountWon: 500, settlementEntryId,
      } },
      { type: 'put', store: 'savingsLedger', value: {
        ...ledger(37, 'overdraft-settlement', -500, 0),
        id: settlementEntryId, settlementId, overdraftId,
      } },
    ])

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'settlement-reconciliation',
      status: 'normal',
    }))
  })

  it('detects tombstoned expense details and private deletion notifications resurfacing', async () => {
    const repository = await createRepository()
    const targetId = uuid(40)
    const tombstoneId = uuid(41)
    await seed(repository, [
      { type: 'put', store: 'permanentDeletionIds', value: {
        id: tombstoneId, store: 'expenses', targetId, deletedAt: now,
      } },
      { type: 'put', store: 'expenses', value: {
        id: targetId, name: 'removed private expense', amountWon: 100,
        occurredAt: now, createdAt: now, updatedAt: now,
      } },
      { type: 'put', store: 'notifications', value: {
        id: uuid(42), type: 'permanent-deletion', title: 'Private expense',
        message: 'private memo', createdAt: now, route: 'settings',
        sourceId: uuid(43), details: { expenseId: targetId },
      } },
    ])

    const report = await inspectFinancialIntegrity(repository, now)
    const deletionFinding = report.findings.find(({ code }) => code === 'permanent-deletion-protection')

    expect(report.status).toBe('mismatch')
    expect(deletionFinding).toMatchObject({
      status: 'mismatch',
      recordIds: expect.arrayContaining([targetId, tombstoneId]),
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  })

  it('marks legacy restore evidence and unverifiable request hashes as unknown', async () => {
    const repository = await createRepository()
    const id = uuid(50)
    await seed(repository, [{
      type: 'put', store: 'backupOperations', value: {
        id, kind: 'restore-overwrite', occurredAt: now, appVersion: '0.0.0', status: 'success',
      },
    }])

    const report = await inspectFinancialIntegrity(repository, now)

    expect(report.status).toBe('unknown')
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'restore-operation-records',
      status: 'unknown',
      recordIds: expect.arrayContaining([id]),
    }))
  })

  it('marks the report unknown when every inspection snapshot races with a write', async () => {
    const repository = await createRepository()
    const readSnapshot = repository.readSnapshot.bind(repository)
    let injectedWrites = 0
    const racingRepository = new Proxy(repository, {
      get(target, property) {
        if (property === 'readSnapshot') {
          return async (stores: readonly StoreName[]) => {
            if (stores.length === 0 && injectedWrites < 3) {
              const nextId = uuid(60 + injectedWrites)
              await seed(repository, [{ type: 'put', store: 'errorLogs', value: {
                id: nextId, operation: 'test', occurredAt: now, message: 'test-only concurrent change',
              } }])
              injectedWrites += 1
            }
            return readSnapshot(stores)
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
    }) as SavingsRepository

    const report = await inspectFinancialIntegrity(racingRepository, now)

    expect(report.snapshotConsistency).toBe('changed-during-check')
    expect(report.status).toBe('unknown')
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'snapshot-changed',
      status: 'unknown',
    }))
  })
})
