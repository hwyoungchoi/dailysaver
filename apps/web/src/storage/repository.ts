import type {
  RepositoryRecordMap,
  StorageOperation,
  StoreName,
} from '../domain/models'

export interface SavingsRepository {
  initialize(): Promise<void>
  get<K extends StoreName>(
    store: K,
    id: string,
  ): Promise<RepositoryRecordMap[K] | undefined>
  list<K extends StoreName>(store: K): Promise<RepositoryRecordMap[K][]>
  commit(operations: readonly StorageOperation[]): Promise<void>
  close(): Promise<void>
}
