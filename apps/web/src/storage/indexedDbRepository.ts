import type {
  RepositoryRecordMap,
  StorageOperation,
  StoreName,
} from '../domain/models'
import type { SavingsRepository } from './repository'

const DATABASE_NAME = 'haru-savings'
const DATABASE_VERSION = 5
const STORE_NAMES: StoreName[] = [
  'settings',
  'budgetRules',
  'expenses',
  'savingsLedger',
  'settlements',
  'overdrafts',
  'wishlist',
  'notifications',
  'backupArtifacts',
  'backupOperations',
  'errorLogs',
  'permanentDeletionIds',
  'deviceKeys',
  'expenseDeletionEvents',
  'financialDeletionAudits',
]

export class IndexedDbSavingsRepository implements SavingsRepository {
  private database: IDBDatabase | undefined
  private initialization: Promise<void> | undefined
  private readonly databaseName: string

  constructor(databaseName = DATABASE_NAME) {
    this.databaseName = databaseName
  }

  initialize(): Promise<void> {
    if (this.database) {
      return Promise.resolve()
    }
    if (!this.initialization) {
      this.initialization = this.openDatabase()
        .then((database) => {
          this.database = database
        })
        .finally(() => {
          this.initialization = undefined
        })
    }
    return this.initialization
  }

  async get<K extends StoreName>(
    storeName: K,
    id: string,
  ): Promise<RepositoryRecordMap[K] | undefined> {
    const database = this.getDatabase()
    const transaction = database.transaction(storeName, 'readonly')
    const request = transaction.objectStore(storeName).get(id)

    return new Promise<RepositoryRecordMap[K] | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as RepositoryRecordMap[K] | undefined)
      request.onerror = () => {
        reject(request.error ?? new Error(`Could not read from ${storeName}.`))
      }
    })
  }

  async list<K extends StoreName>(
    storeName: K,
  ): Promise<RepositoryRecordMap[K][]> {
    const database = this.getDatabase()
    const transaction = database.transaction(storeName, 'readonly')
    const request = transaction.objectStore(storeName).getAll()

    return new Promise<RepositoryRecordMap[K][]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as RepositoryRecordMap[K][])
      request.onerror = () => {
        reject(request.error ?? new Error(`Could not list ${storeName}.`))
      }
    })
  }

  async commit(operations: readonly StorageOperation[]): Promise<void> {
    if (operations.length === 0) {
      return
    }

    const database = this.getDatabase()
    const storeNames = [...new Set(operations.map((operation) => operation.store))]
    const transaction = database.transaction(storeNames, 'readwrite')
    let assertionFailure: Error | undefined

    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => {
        reject(
          assertionFailure ??
            transaction.error ??
            new Error('The storage transaction was aborted.'),
        )
      }
      transaction.onerror = () => {
        reject(transaction.error ?? new Error('The storage transaction failed.'))
      }

      try {
        for (const operation of operations) {
          const store = transaction.objectStore(operation.store)

          if (operation.type === 'put') {
            store.put(operation.value)
          } else if (operation.type === 'add') {
            store.add(operation.value)
          } else if (
            operation.type === 'assert-absent' ||
            operation.type === 'assert-matches'
          ) {
            const request = store.get(operation.id)
            request.onsuccess = () => {
              const record = request.result as Record<string, unknown> | undefined
              const assertionPassed = operation.type === 'assert-absent'
                ? record === undefined
                : record !== undefined &&
                  Object.entries(operation.expected).every(([key, value]) =>
                    Object.is(record[key], value),
                  )
              if (!assertionPassed) {
                assertionFailure = new Error(
                  `Storage precondition failed for ${operation.store}:${operation.id}.`,
                )
                transaction.abort()
              }
            }
          } else {
            store.delete(operation.id)
          }
        }
      } catch (error) {
        transaction.abort()
        reject(error)
      }
    })
  }

  async close(): Promise<void> {
    this.database?.close()
    this.database = undefined
  }

  private getDatabase(): IDBDatabase {
    if (!this.database) {
      throw new Error('Initialize the IndexedDB repository before using it.')
    }

    return this.database
  }

  private openDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, DATABASE_VERSION)

      request.onupgradeneeded = () => {
        const upgradeTransaction = request.transaction
        if (!upgradeTransaction) {
          throw new Error('The IndexedDB upgrade transaction is unavailable.')
        }

        for (const storeName of STORE_NAMES) {
          const store = request.result.objectStoreNames.contains(storeName)
            ? upgradeTransaction.objectStore(storeName)
            : request.result.createObjectStore(storeName, {
              keyPath: 'id',
            })
          if (
            storeName === 'settlements' &&
            !store.indexNames.contains('by-date')
          ) {
              store.createIndex('by-date', 'date', { unique: true })
          } else if (
            storeName === 'overdrafts' &&
            !store.indexNames.contains('by-settlement-id')
          ) {
              store.createIndex('by-settlement-id', 'settlementId', {
                unique: true,
              })
          }
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => {
        reject(request.error ?? new Error('Could not open the IndexedDB database.'))
      }
      request.onblocked = () => {
        reject(new Error('Opening the IndexedDB database was blocked.'))
      }
    })
  }
}
