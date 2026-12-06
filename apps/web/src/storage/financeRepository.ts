import type {
  AppSettings,
  FinanceOperationRecord,
  PutOperation,
  RepositoryRecordMap,
  StorageOperation,
} from '../domain/models'
import { RevisionConflictError, type SavingsRepository } from './repository'
import type { FinanceState } from '../domain/finance/state'
import { validateCancellationWishlist, validateRefundLedger } from '../domain/finance/purchaseRefunds'

const FINANCE_STORES = [
  'budgetRules',
  'expenses',
  'savingsLedger',
  'settlements',
  'overdrafts',
  'wishlist',
] as const
const FINANCE_SNAPSHOT_STORES = [...FINANCE_STORES, 'settings', 'financeOperations'] as const
export const MAX_FINANCE_ATTEMPTS = 3

export interface FinanceSnapshot {
  state: FinanceState
  settings: AppSettings | undefined
  revision: number
  financeOperations: FinanceOperationRecord[]
}

export async function readFinanceSnapshot(
  repository: SavingsRepository,
): Promise<FinanceSnapshot> {
  const { records, revision } = await repository.readSnapshot(FINANCE_SNAPSHOT_STORES)
  validateRefundLedger(records.savingsLedger)
  validateCancellationWishlist(records.savingsLedger, records.wishlist)
  return {
    state: {
      budgetRules: records.budgetRules,
      expenses: records.expenses,
      savingsLedger: records.savingsLedger,
      settlements: records.settlements,
      overdrafts: records.overdrafts,
      wishlist: records.wishlist,
    },
    settings: records.settings.find(({ id }) => id === 'app-settings'),
    revision,
    financeOperations: records.financeOperations,
  }
}

export async function loadFinanceState(
  repository: SavingsRepository,
): Promise<FinanceState> {
  return (await readFinanceSnapshot(repository)).state
}

export async function mutateFinanceAtomically(
  repository: SavingsRepository,
  mutate: (state: FinanceState) => FinanceState,
): Promise<FinanceState> {
  for (let attempt = 0; attempt < MAX_FINANCE_ATTEMPTS; attempt += 1) {
    const snapshot = await readFinanceSnapshot(repository)
    const next = mutate(snapshot.state)
    try {
      await commitFinanceSnapshot(repository, snapshot, next)
      return next
    } catch (error) {
      if (!(error instanceof RevisionConflictError)) throw error
      if (attempt === MAX_FINANCE_ATTEMPTS - 1) {
        throw new Error('다른 저장 작업과 충돌하여 금융 저장을 세 번 시도했지만 완료하지 못했습니다.')
      }
    }
  }
  throw new Error('금융 저장 재시도 한도를 초과했습니다.')
}

export async function commitFinanceState(
  repository: SavingsRepository,
  previous: FinanceState,
  next: FinanceState,
  additionalOperations: readonly StorageOperation[] = [],
): Promise<void> {
  const snapshot = await readFinanceSnapshot(repository)
  if (!sameFinanceState(snapshot.state, previous)) {
    throw new RevisionConflictError()
  }
  await commitFinanceSnapshot(repository, snapshot, next, additionalOperations)
}

export async function commitFinanceSnapshot(
  repository: SavingsRepository,
  snapshot: FinanceSnapshot,
  next: FinanceState,
  additionalOperations: readonly StorageOperation[] = [],
): Promise<void> {
  validateRefundLedger(next.savingsLedger)
  validateCancellationWishlist(next.savingsLedger, next.wishlist)
  const operationIds = new Set(snapshot.financeOperations.map(({ id }) => id))
  for (const operation of additionalOperations) {
    if (operation.store === 'financeOperations' && (operation.type === 'add' || operation.type === 'put')) {
      operationIds.add(operation.value.id)
    }
  }
  for (const store of FINANCE_STORES) {
    if (next[store].some((record) => operationIds.has(record.id))) {
      throw new Error('금융 작업 ID가 기존 금융 데이터의 ID와 충돌합니다.')
    }
  }
  const previous = snapshot.state
  const operations: StorageOperation[] = [
    ...diffRecords('budgetRules', previous.budgetRules, next.budgetRules),
    ...diffRecords('expenses', previous.expenses, next.expenses),
    ...diffRecords('savingsLedger', previous.savingsLedger, next.savingsLedger),
    ...diffRecords('settlements', previous.settlements, next.settlements),
    ...diffRecords('overdrafts', previous.overdrafts, next.overdrafts),
    ...diffRecords('wishlist', previous.wishlist, next.wishlist),
    ...additionalOperations,
  ]

  await repository.commitIfRevision(operations, snapshot.revision)
}

export function sameFinanceState(left: FinanceState, right: FinanceState): boolean {
  return FINANCE_STORES.every((store) => {
    const byId = (a: { id: string }, b: { id: string }) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    return JSON.stringify([...left[store]].sort(byId)) ===
      JSON.stringify([...right[store]].sort(byId))
  })
}

type FinancialStoreName = keyof FinanceState

function diffRecords<K extends FinancialStoreName>(
  store: K,
  previous: readonly RepositoryRecordMap[K][],
  next: readonly RepositoryRecordMap[K][],
): PutOperation<K>[] {
  const previousById = new Map(previous.map((record) => [record.id, record]))
  const nextById = new Map(next.map((record) => [record.id, record]))

  for (const id of previousById.keys()) {
    if (!nextById.has(id)) {
      throw new Error(
        `Cannot physically remove ${store} record ${id}; use a correction or tombstone.`,
      )
    }
  }

  const operations: PutOperation<K>[] = []
  for (const record of next) {
    const oldRecord = previousById.get(record.id)
    if (!oldRecord || JSON.stringify(oldRecord) !== JSON.stringify(record)) {
      operations.push({ type: 'put', store, value: record })
    }
  }

  return operations
}
