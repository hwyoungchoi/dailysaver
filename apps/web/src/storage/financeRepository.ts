import type {
  PutOperation,
  RepositoryRecordMap,
  StorageOperation,
} from '../domain/models'
import type { SavingsRepository } from './repository'
import type { FinanceState } from '../domain/finance/state'

export async function loadFinanceState(
  repository: SavingsRepository,
): Promise<FinanceState> {
  const [budgetRules, expenses, savingsLedger, settlements, overdrafts, wishlist] =
    await Promise.all([
      repository.list('budgetRules'),
      repository.list('expenses'),
      repository.list('savingsLedger'),
      repository.list('settlements'),
      repository.list('overdrafts'),
      repository.list('wishlist'),
    ])

  return { budgetRules, expenses, savingsLedger, settlements, overdrafts, wishlist }
}

export async function mutateFinanceAtomically(
  repository: SavingsRepository,
  mutate: (state: FinanceState) => FinanceState,
): Promise<FinanceState> {
  const previous = await loadFinanceState(repository)
  const next = mutate(previous)
  await commitFinanceState(repository, previous, next)
  return next
}

export async function commitFinanceState(
  repository: SavingsRepository,
  previous: FinanceState,
  next: FinanceState,
  additionalOperations: readonly StorageOperation[] = [],
): Promise<void> {
  const operations: StorageOperation[] = [
    ...diffRecords('budgetRules', previous.budgetRules, next.budgetRules),
    ...diffRecords('expenses', previous.expenses, next.expenses),
    ...diffRecords('savingsLedger', previous.savingsLedger, next.savingsLedger),
    ...diffRecords('settlements', previous.settlements, next.settlements),
    ...diffRecords('overdrafts', previous.overdrafts, next.overdrafts),
    ...diffRecords('wishlist', previous.wishlist, next.wishlist),
    ...additionalOperations,
  ]

  await repository.commit(operations)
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
