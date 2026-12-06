import type {
  RepositoryRecordMap,
  StorageOperation,
  StoreName,
} from '../domain/models'
import { assertUuid } from '../domain/finance/ids'
import {
  OperationLeaseConflictError,
  DurableFinanceOperationConflictError,
  DurableRestoreOperationConflictError,
  RevisionConflictError,
  type DurableRestoreOperation,
  type DurableRestoreOperationMutation,
  type DurableFinanceCommit,
  type DurableFinanceCompletion,
  type DurableFinanceEffect,
  type FinanceEffectStore,
  type LeasePrecondition,
  type OperationLease,
  type SavingsRepository,
} from './repository'

const DATABASE_NAME = 'haru-savings'
const DATABASE_VERSION = 8
const METADATA_STORE = '__repositoryMetadata'
const FINANCE_COMPLETION_STORE = '__durableFinanceCompletions'
const FINANCE_EFFECT_STORE = '__durableFinanceEffects'
const REVISION_KEY = 'revision'
const LEASE_PREFIX = 'operation-lease:'
const RESTORE_OPERATION_PREFIX = 'durable-restore-operation:'
const FINANCE_INTENT_PREFIX = 'durable-finance-intent:'
const FINANCE_STORES: ReadonlySet<StoreName> = new Set([
  'budgetRules',
  'expenses',
  'savingsLedger',
  'settlements',
  'overdrafts',
  'wishlist',
  'financeOperations',
])
const financeEvents = new EventTarget()
const financeEventSource = `${Date.now()}-${Math.random()}-${Math.random()}`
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
  'financeOperations',
]
const EFFECT_STORES: ReadonlySet<StoreName> = new Set([
  'settings', 'budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts',
  'wishlist', 'notifications', 'backupOperations', 'errorLogs', 'permanentDeletionIds',
  'expenseDeletionEvents', 'financialDeletionAudits',
])

function validateDurableFinanceCommit(input: DurableFinanceCommit, revision: number): void {
  if (!input || typeof input !== 'object' ||
      Object.keys(input).some((key) => ![
        'id', 'kind', 'digestAlgorithm', 'digestVersion', 'normalizationVersion',
        'salt', 'digest', 'result', 'completedAt', 'operations', 'leases', 'effectHints',
      ].includes(key))) throw new Error('영구 금융 완료 요청 형식이 올바르지 않습니다.')
  assertUuid(input.id)
  assertUuid(input.salt)
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      typeof input.kind !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.kind) ||
      input.digestAlgorithm !== 'SHA-256' || input.digestVersion !== 1 || input.normalizationVersion !== 1 ||
      typeof input.digest !== 'string' || !/^[0-9a-f]{64}$/.test(input.digest) ||
      !input.result || Object.keys(input.result).some((key) => key !== 'balanceWon') ||
      !Number.isSafeInteger(input.result.balanceWon) ||
      typeof input.completedAt !== 'string' || !Number.isFinite(Date.parse(input.completedAt)) ||
      !Array.isArray(input.operations) || !Array.isArray(input.leases) ||
      (input.effectHints !== undefined && !Array.isArray(input.effectHints))) {
    throw new Error('영구 금융 완료 요청이 올바르지 않습니다.')
  }
  const writes = new Set<string>()
  for (const operation of input.operations) {
    if (!EFFECT_STORES.has(operation.store)) throw new Error('영구 금융 작업에 허용되지 않은 저장소입니다.')
    if (!['put', 'add', 'delete', 'assert-absent', 'assert-matches'].includes(operation.type)) {
      throw new Error('영구 금융 작업의 저장 유형이 올바르지 않습니다.')
    }
    if (operation.type === 'assert-absent' || operation.type === 'assert-matches') continue
    const id = operation.type === 'delete' ? operation.id : operation.value.id
    if (typeof id !== 'string' || !id) throw new Error('금융 효과의 대상 ID가 없습니다.')
    const key = JSON.stringify([operation.store, id])
    if (writes.has(key)) throw new Error('같은 금융 효과 대상을 두 번 변경할 수 없습니다.')
    writes.add(key)
  }
  if (!input.operations.some((operation) =>
    FINANCE_STORES.has(operation.store) && operation.store !== 'financeOperations' &&
    operation.type !== 'assert-absent' && operation.type !== 'assert-matches',
  )) throw new Error('금융 데이터 변경이 없는 완료 기록은 저장할 수 없습니다.')
  const hints = new Set<string>()
  for (const hint of input.effectHints ?? []) {
    const key = JSON.stringify([hint.store, hint.recordId])
    if (Object.keys(hint).some((key) => !['store', 'recordId', 'kind'].includes(key)) ||
        !writes.has(key) || hints.has(key) || !['cancelled', 'restored', 'unknown'].includes(hint.kind)) {
      throw new Error('금융 효과 분류가 올바르지 않습니다.')
    }
    hints.add(key)
  }
  for (const lease of input.leases) {
    if (!lease || typeof lease !== 'object' ||
        ('active' in lease
          ? typeof lease.active?.operationId !== 'string' || !lease.active.operationId ||
            typeof lease.active.ownerToken !== 'string' || !lease.active.ownerToken ||
            !Number.isSafeInteger(lease.active.fencingToken) || lease.active.fencingToken < 1
          : typeof lease.inactiveOperationId !== 'string' || !lease.inactiveOperationId)) {
      throw new Error('금융 작업의 Lease 조건이 올바르지 않습니다.')
    }
  }
}

function readDurableFinanceCompletion(value: unknown, id: string): DurableFinanceCompletion | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('영구 금융 완료 기록이 손상되었습니다.')
  }
  const record = value as DurableFinanceCompletion
  if (record.id !== id || record.formatVersion !== 1 || record.digestAlgorithm !== 'SHA-256' ||
      record.digestVersion !== 1 || record.normalizationVersion !== 1 ||
      typeof record.kind !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(record.kind) ||
      typeof record.digest !== 'string' || !/^[0-9a-f]{64}$/.test(record.digest) ||
      !record.result || !Number.isSafeInteger(record.result.balanceWon) ||
      !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      typeof record.completedAt !== 'string' || !Number.isFinite(Date.parse(record.completedAt)) ||
      record.origin !== 'local' || record.storageTrust !== 'local-atomic' ||
      record.verification !== 'unverified' || record.effectsComplete !== false ||
      !Array.isArray(record.effectIds) || !record.effectIds.length ||
      new Set(record.effectIds).size !== record.effectIds.length ||
      !Array.isArray(record.history) || record.history.length !== 1 ||
      record.history[0]?.from !== null || record.history[0]?.to !== 'completed' ||
      record.history[0]?.source !== 'execution' || record.history[0]?.changedAt !== record.completedAt) {
    throw new Error('영구 금융 완료 기록이 손상되었습니다.')
  }
  assertUuid(record.id)
  assertUuid(record.salt)
  for (const effectId of record.effectIds) assertUuid(effectId)
  return record
}

function readDurableFinanceEffect(value: unknown, operationId: string): DurableFinanceEffect {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('영구 금융 효과가 손상되었습니다.')
  }
  const effect = value as DurableFinanceEffect
  if (effect.operationId !== operationId || effect.formatVersion !== 1 ||
      !EFFECT_STORES.has(effect.store) || typeof effect.recordId !== 'string' || !effect.recordId ||
      !['created', 'updated', 'deleted', 'cancelled', 'restored', 'unknown'].includes(effect.kind) ||
      !['created', 'updated', 'deleted'].includes(effect.writeKind) ||
      !['write-observed', 'unverified'].includes(effect.verification) ||
      (effect.verification === 'write-observed' && effect.kind !== effect.writeKind) ||
      ((effect.kind === 'cancelled' || effect.kind === 'restored' || effect.kind === 'unknown') &&
        effect.verification !== 'unverified') ||
      !Number.isSafeInteger(effect.revision) || effect.revision < 1) {
    throw new Error('영구 금융 효과가 손상되었습니다.')
  }
  assertUuid(effect.id)
  assertUuid(effect.operationId)
  return effect
}

function readRevision(value: unknown): number {
  if (value === undefined) return 0
  if (
    typeof value !== 'object' || value === null ||
    !('value' in value) || typeof value.value !== 'number' ||
    !Number.isSafeInteger(value.value) || value.value < 0
  ) {
    throw new Error('The storage revision is corrupt.')
  }
  return value.value
}

interface LeaseRecord {
  id: string
  ownerToken: string | null
  fencingToken: number
  expiresAt: number
}

function readLease(value: unknown, id: string): LeaseRecord | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || !('id' in value) || value.id !== id ||
      !('ownerToken' in value) || (value.ownerToken !== null && typeof value.ownerToken !== 'string') ||
      !('fencingToken' in value) || typeof value.fencingToken !== 'number' ||
      !Number.isSafeInteger(value.fencingToken) || value.fencingToken < 1 ||
      !('expiresAt' in value) || typeof value.expiresAt !== 'number' ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt < 0) {
    throw new Error('작업 소유권 기록이 손상되었습니다.')
  }
  return {
    id,
    ownerToken: value.ownerToken,
    fencingToken: value.fencingToken,
    expiresAt: value.expiresAt,
  }
}

function activeLease(record: LeaseRecord | undefined): boolean {
  return record !== undefined && record.ownerToken !== null && record.expiresAt > Date.now()
}

function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(Date.now() + ttlMs)) {
    throw new RangeError('작업 소유권 유지 시간이 올바르지 않습니다.')
  }
}

function isDurableRestoreOperationEntry(value: unknown): value is { id: string; operation: DurableRestoreOperation } {
  return typeof value === 'object' && value !== null &&
    'id' in value && typeof value.id === 'string' &&
    value.id.startsWith(RESTORE_OPERATION_PREFIX)
}

function readDurableRestoreOperation(
  value: unknown,
  storageId: string,
): DurableRestoreOperation | undefined {
  if (value === undefined) return undefined
  if (!isDurableRestoreOperationEntry(value) || value.id !== storageId) {
    throw new Error('영구 복원 작업 기록이 손상되었습니다.')
  }
  const operation = value.operation
  validateDurableRestoreOperation(operation)
  if (storageId !== RESTORE_OPERATION_PREFIX + operation.id) {
    throw new Error('영구 복원 작업 ID가 저장 키와 일치하지 않습니다.')
  }
  return operation
}

function validateDurableRestoreOperation(value: DurableRestoreOperation): void {
  if (!value || typeof value !== 'object' ||
      !['restore-overwrite', 'restore-merge', 'restore-undo'].includes(value.kind) ||
      !['pending', 'completed', 'needs-review'].includes(value.status) ||
      !/^[0-9a-f]{64}$/.test(value.requestHash) ||
      !/^[0-9a-f]{64}$/.test(value.beforeSnapshotHash) ||
      (value.afterSnapshotHash !== undefined && !/^[0-9a-f]{64}$/.test(value.afterSnapshotHash)) ||
      !Number.isSafeInteger(value.beforeRevision) || value.beforeRevision < 0 ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      !Number.isFinite(Date.parse(value.statusChangedAt)) ||
      (value.status === 'completed' && (!value.completedAt || !Number.isFinite(Date.parse(value.completedAt)) || !value.result || !value.afterSnapshotHash)) ||
      (value.status !== 'completed' && (value.completedAt !== undefined || value.result !== undefined || value.afterSnapshotHash !== undefined))) {
    throw new Error(`영구 복원 작업 ${value?.id ?? ''}의 데이터가 올바르지 않습니다.`)
  }
}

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

  async readSnapshot<K extends StoreName>(stores: readonly K[]): Promise<{
    revision: number
    records: { [P in K]: RepositoryRecordMap[P][] }
  }> {
    const database = this.getDatabase()
    const storeNames = [...new Set(stores)]
    const transaction = database.transaction([...storeNames, METADATA_STORE], 'readonly')
    const records = {} as { [P in K]: RepositoryRecordMap[P][] }
    let revision = 0
    let failure: unknown

    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve({ revision, records })
      transaction.onabort = () => reject(
        failure ?? transaction.error ?? new Error('The snapshot transaction was aborted.'),
      )

      const request = transaction.objectStore(METADATA_STORE).get(REVISION_KEY)
      request.onsuccess = () => {
        try {
          revision = readRevision(request.result)
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
      for (const store of storeNames) {
        const storeRequest = transaction.objectStore(store).getAll()
        storeRequest.onsuccess = () => {
          records[store] = storeRequest.result as RepositoryRecordMap[typeof store][]
        }
      }
    })
  }

  async commit(operations: readonly StorageOperation[]): Promise<void> {
    if (operations.length === 0) {
      return
    }
    if (operations.some((operation) =>
      FINANCE_STORES.has(operation.store) &&
      operation.type !== 'assert-absent' &&
      operation.type !== 'assert-matches',
    )) {
      throw new Error('Finance store writes require commitIfRevision.')
    }
    return this.commitWithRevision(operations)
  }

  async commitIfRevision(
    operations: readonly StorageOperation[],
    revision: number,
    lease?: LeasePrecondition | readonly LeasePrecondition[],
    restoreOperation?: DurableRestoreOperationMutation,
  ): Promise<void> {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new RangeError('The expected storage revision must be a non-negative safe integer.')
    }
    return this.commitWithRevision(operations, revision, lease, restoreOperation)
  }

  async reserveDurableFinanceId(): Promise<string> {
    const operationId = crypto.randomUUID()
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readwrite')
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(operationId)
      transaction.onabort = () => reject(transaction.error ?? new Error('금융 작업 ID 예약이 중단되었습니다.'))
      transaction.objectStore(METADATA_STORE).add({ id: FINANCE_INTENT_PREFIX + operationId, operationId })
    })
  }

  async commitDurableFinance(input: DurableFinanceCommit, revision: number): Promise<void> {
    const request = structuredClone(input)
    validateDurableFinanceCommit(request, revision)
    await this.commitWithRevision(request.operations, revision, request.leases, undefined, request)
  }

  async getDurableFinanceCompletion(id: string): Promise<DurableFinanceCompletion | undefined> {
    const transaction = this.getDatabase().transaction(FINANCE_COMPLETION_STORE, 'readonly')
    const request = transaction.objectStore(FINANCE_COMPLETION_STORE).get(id)
    return new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try { resolve(readDurableFinanceCompletion(request.result, id)) }
        catch (error) { reject(error) }
      }
      request.onerror = () => reject(request.error ?? new Error('영구 금융 완료 기록을 읽지 못했습니다.'))
    })
  }

  async listDurableFinanceEffects(operationId: string): Promise<DurableFinanceEffect[]> {
    const transaction = this.getDatabase().transaction(FINANCE_EFFECT_STORE, 'readonly')
    const request = transaction.objectStore(FINANCE_EFFECT_STORE).index('by-operation-id').getAll(operationId)
    return new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try { resolve((request.result as unknown[]).map((value) => readDurableFinanceEffect(value, operationId))) }
        catch (error) { reject(error) }
      }
      request.onerror = () => reject(request.error ?? new Error('영구 금융 효과를 읽지 못했습니다.'))
    })
  }

  async reserveRestoreOperation(operation: DurableRestoreOperation): Promise<DurableRestoreOperation> {
    validateDurableRestoreOperation(operation)
    const id = RESTORE_OPERATION_PREFIX + operation.id
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readwrite')
    const store = transaction.objectStore(METADATA_STORE)
    let result: DurableRestoreOperation | undefined
    let failure: unknown
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => {
        if (result) resolve(result)
        else reject(new Error('복원 작업 이력을 저장하지 못했습니다.'))
      }
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('복원 작업 예약이 중단되었습니다.'))
      const request = store.get(id)
      request.onsuccess = () => {
        try {
          if (request.result === undefined) {
            result = operation
            store.add({ id, operation })
            return
          }
          const existing = readDurableRestoreOperation(request.result, id)
          if (!existing) throw new Error('저장된 복원 작업 기록을 읽지 못했습니다.')
          if (existing.kind !== operation.kind || existing.requestHash !== operation.requestHash) {
            throw new DurableRestoreOperationConflictError()
          }
          result = existing
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
    })
  }

  async getRestoreOperation(operationId: string): Promise<DurableRestoreOperation | undefined> {
    const id = RESTORE_OPERATION_PREFIX + operationId
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readonly')
    const request = transaction.objectStore(METADATA_STORE).get(id)
    return new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try { resolve(readDurableRestoreOperation(request.result, id)) }
        catch (error) { reject(error) }
      }
      request.onerror = () => reject(request.error ?? new Error('복원 작업 이력을 읽지 못했습니다.'))
    })
  }

  async listRestoreOperations(): Promise<DurableRestoreOperation[]> {
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readonly')
    const request = transaction.objectStore(METADATA_STORE).getAll()
    return new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try {
          resolve((request.result as unknown[])
            .filter((entry) => isDurableRestoreOperationEntry(entry))
            .map((entry) => readDurableRestoreOperation(entry, (entry as { id: string }).id)!)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt)))
        } catch (error) {
          reject(error)
        }
      }
      request.onerror = () => reject(request.error ?? new Error('복원 작업 이력을 조회하지 못했습니다.'))
    })
  }

  async markRestoreOperationNeedsReview(operationId: string, requestHash: string): Promise<void> {
    const id = RESTORE_OPERATION_PREFIX + operationId
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readwrite')
    const store = transaction.objectStore(METADATA_STORE)
    let failure: unknown
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('복원 작업 상태 저장이 중단되었습니다.'))
      const request = store.get(id)
      request.onsuccess = () => {
        try {
          const operation = readDurableRestoreOperation(request.result, id)
          if (!operation || operation.requestHash !== requestHash || operation.status === 'completed') {
            throw new DurableRestoreOperationConflictError()
          }
          store.put({ id, operation: { ...operation, status: 'needs-review', statusChangedAt: new Date().toISOString() } })
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
    })
  }

  async acquireOperationLease(operationId: string, ttlMs: number): Promise<OperationLease> {
    assertTtl(ttlMs)
    if (!operationId) throw new Error('작업 ID가 필요합니다.')
    const ownerToken = crypto.randomUUID()
    return this.updateLease(operationId, (record) => {
      if (activeLease(record)) throw new OperationLeaseConflictError()
      const fencingToken = (record?.fencingToken ?? 0) + 1
      if (!Number.isSafeInteger(fencingToken)) throw new Error('작업 fencing 값이 허용 범위를 초과했습니다.')
      return {
        record: { id: LEASE_PREFIX + operationId, ownerToken, fencingToken, expiresAt: Date.now() + ttlMs },
        result: { operationId, ownerToken, fencingToken },
      }
    })
  }

  async renewOperationLease(lease: OperationLease, ttlMs: number): Promise<void> {
    assertTtl(ttlMs)
    await this.updateLease(lease.operationId, (record) => {
      if (!activeLease(record) || record?.ownerToken !== lease.ownerToken ||
          record.fencingToken !== lease.fencingToken) throw new OperationLeaseConflictError()
      return { record: { ...record, expiresAt: Date.now() + ttlMs }, result: undefined }
    })
  }

  async releaseOperationLease(lease: OperationLease): Promise<void> {
    await this.updateLease(lease.operationId, (record) => {
      if (!record || record.ownerToken !== lease.ownerToken ||
          record.fencingToken !== lease.fencingToken) throw new OperationLeaseConflictError()
      return { record: { ...record, ownerToken: null, expiresAt: 0 }, result: undefined }
    })
  }

  async isOperationLeaseActive(operationId: string): Promise<boolean> {
    const database = this.getDatabase()
    const transaction = database.transaction(METADATA_STORE, 'readonly')
    const request = transaction.objectStore(METADATA_STORE).get(LEASE_PREFIX + operationId)
    return new Promise((resolve, reject) => {
      request.onsuccess = () => {
        try { resolve(activeLease(readLease(request.result, LEASE_PREFIX + operationId))) }
        catch (error) { reject(error) }
      }
      request.onerror = () => reject(request.error ?? new Error('작업 소유권을 읽지 못했습니다.'))
    })
  }

  private updateLease<T>(
    operationId: string,
    update: (record: LeaseRecord | undefined) => { record: LeaseRecord; result: T },
  ): Promise<T> {
    const id = LEASE_PREFIX + operationId
    const transaction = this.getDatabase().transaction(METADATA_STORE, 'readwrite')
    const store = transaction.objectStore(METADATA_STORE)
    let result: T
    let failure: unknown
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('작업 소유권 저장이 중단되었습니다.'))
      const request = store.get(id)
      request.onsuccess = () => {
        try {
          const next = update(readLease(request.result, id))
          result = next.result
          store.put(next.record)
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
    })
  }

  subscribeFinanceChanges(listener: () => void): () => void {
    const handler = () => listener()
    financeEvents.addEventListener(this.databaseName, handler)
    let channel: BroadcastChannel | undefined
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(`haru-savings-finance:${this.databaseName}`)
        channel.onmessage = (event: MessageEvent<unknown>) => {
          if (typeof event.data === 'string' && event.data !== financeEventSource) listener()
        }
      } catch (error) {
        console.error('금융 변경 알림 채널을 열지 못했습니다.', error)
      }
    }
    return () => {
      financeEvents.removeEventListener(this.databaseName, handler)
      channel?.close()
    }
  }

  private async commitWithRevision(
    operations: readonly StorageOperation[],
    expectedRevision?: number,
    lease?: LeasePrecondition | readonly LeasePrecondition[],
    restoreOperation?: DurableRestoreOperationMutation,
    financeCompletion?: DurableFinanceCommit,
  ): Promise<void> {
    const database = this.getDatabase()
    const storeNames = [...new Set(operations.map((operation) => operation.store))]
    const leases: readonly LeasePrecondition[] = lease === undefined ? [] : Array.isArray(lease) ? lease : [lease as LeasePrecondition]
    const transactionStores = financeCompletion
      ? [...storeNames, 'financeOperations', METADATA_STORE, FINANCE_COMPLETION_STORE, FINANCE_EFFECT_STORE]
      : [...storeNames, METADATA_STORE]
    const transaction = database.transaction([...new Set(transactionStores)], 'readwrite')
    let failure: unknown

    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => {
        reject(
          failure ??
            transaction.error ??
            new Error('The storage transaction was aborted.'),
        )
      }

      const metadata = transaction.objectStore(METADATA_STORE)
      let conditionsRemaining = leases.length + (restoreOperation ? 1 : 0) + (financeCompletion ? 4 : 0)
      const validated = () => {
        conditionsRemaining -= 1
        if (conditionsRemaining === 0) applyOperations()
      }
      const applyOperations = () => {
        const revisionRequest = metadata.get(REVISION_KEY)
        revisionRequest.onsuccess = () => {
          try {
            const revision = readRevision(revisionRequest.result)
            if (expectedRevision !== undefined && expectedRevision !== revision) {
              throw new RevisionConflictError()
            }
            if (operations.length === 0) return
            if (revision === Number.MAX_SAFE_INTEGER) {
              throw new RangeError('The storage revision cannot be incremented safely.')
            }
            const applyWrites = () => {
              metadata.put({ id: REVISION_KEY, value: revision + 1 })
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
                      failure = new Error(
                        `Storage precondition failed for ${operation.store}:${operation.id}.`,
                      )
                      transaction.abort()
                    }
                  }
                } else {
                  store.delete(operation.id)
                }
              }
            }
            if (!financeCompletion) {
              applyWrites()
              return
            }
            const writes = operations.filter((operation) =>
              operation.type !== 'assert-absent' && operation.type !== 'assert-matches')
            const effects: DurableFinanceEffect[] = []
            let remaining = writes.length
            for (const operation of writes) {
              const recordId = operation.type === 'delete' ? operation.id : operation.value.id
              const request = transaction.objectStore(operation.store).get(recordId)
              request.onsuccess = () => {
                try {
                  const before = request.result
                  if (operation.type === 'delete' && before === undefined) {
                    throw new Error('삭제할 금융 효과 대상을 찾지 못했습니다.')
                  }
                  const changed = operation.type === 'delete' || before === undefined ||
                    JSON.stringify(before) !== JSON.stringify(operation.value)
                  const hint = financeCompletion.effectHints?.find((item) =>
                    item.store === operation.store && item.recordId === recordId)
                  if (hint && !changed) throw new Error('변경되지 않은 대상에 금융 효과 분류를 적용할 수 없습니다.')
                  if (changed) {
                    const writeKind = operation.type === 'delete' ? 'deleted' : before === undefined ? 'created' : 'updated'
                    effects.push({
                      id: crypto.randomUUID(), operationId: financeCompletion.id,
                      store: operation.store as FinanceEffectStore, recordId,
                      kind: hint?.kind ?? writeKind, writeKind,
                      verification: hint ? 'unverified' : 'write-observed',
                      revision: revision + 1, formatVersion: 1,
                    })
                  }
                  remaining -= 1
                  if (remaining !== 0) return
                  if (!effects.some((effect) => FINANCE_STORES.has(effect.store))) {
                    throw new Error('실제로 변경된 금융 효과가 없습니다.')
                  }
                  for (const effect of effects) transaction.objectStore(FINANCE_EFFECT_STORE).add(effect)
                  const completed: DurableFinanceCompletion = {
                    id: financeCompletion.id, kind: financeCompletion.kind,
                    digestAlgorithm: financeCompletion.digestAlgorithm,
                    digestVersion: financeCompletion.digestVersion, normalizationVersion: financeCompletion.normalizationVersion,
                    salt: financeCompletion.salt, digest: financeCompletion.digest,
                    result: { balanceWon: financeCompletion.result.balanceWon },
                    effectIds: effects.map(({ id }) => id), effectsComplete: false,
                    completedAt: financeCompletion.completedAt, revision: revision + 1,
                    origin: 'local', storageTrust: 'local-atomic', verification: 'unverified', formatVersion: 1,
                    history: [{ from: null, to: 'completed', changedAt: financeCompletion.completedAt, source: 'execution' }],
                  }
                  transaction.objectStore(FINANCE_COMPLETION_STORE).add(completed)
                  metadata.delete(FINANCE_INTENT_PREFIX + financeCompletion.id)
                  applyWrites()
                } catch (error) {
                  failure = error
                  transaction.abort()
                }
              }
            }
          } catch (error) {
            failure = error
            transaction.abort()
          }
        }
      }
      if (financeCompletion) {
        const completionRequest = transaction.objectStore(FINANCE_COMPLETION_STORE).get(financeCompletion.id)
        completionRequest.onsuccess = () => {
          try {
            const existing = readDurableFinanceCompletion(completionRequest.result, financeCompletion.id)
            if (existing) {
              const sameRequest = existing.kind === financeCompletion.kind &&
                existing.digestAlgorithm === financeCompletion.digestAlgorithm &&
                existing.digestVersion === financeCompletion.digestVersion &&
                existing.normalizationVersion === financeCompletion.normalizationVersion &&
                existing.salt === financeCompletion.salt && existing.digest === financeCompletion.digest
              throw new DurableFinanceOperationConflictError(sameRequest
                ? '이미 완료된 금융 작업 ID입니다. 기존 결과를 확인해 주세요.'
                : '같은 금융 작업 ID의 요청 정보가 충돌합니다.')
            }
            validated()
            const intentRequest = metadata.get(FINANCE_INTENT_PREFIX + financeCompletion.id)
            intentRequest.onsuccess = () => {
              if (!intentRequest.result || intentRequest.result.operationId !== financeCompletion.id) {
                failure = new DurableFinanceOperationConflictError('이 설치에서 예약한 새 금융 작업 ID가 아닙니다.')
                transaction.abort()
              } else validated()
            }
          } catch (error) {
            failure = error
            transaction.abort()
          }
        }
        const legacyRequest = transaction.objectStore('financeOperations').get(financeCompletion.id)
        legacyRequest.onsuccess = () => {
          if (legacyRequest.result !== undefined) {
            failure = new DurableFinanceOperationConflictError('기존 금융 작업 ID는 로컬 완료 증거로 자동 승격할 수 없습니다.')
            transaction.abort()
          } else validated()
        }
        const restoreRequest = metadata.get(RESTORE_OPERATION_PREFIX + financeCompletion.id)
        restoreRequest.onsuccess = () => {
          if (restoreRequest.result !== undefined) {
            failure = new DurableFinanceOperationConflictError('복원 작업과 같은 ID를 사용할 수 없습니다.')
            transaction.abort()
          } else validated()
        }
      }
      if (restoreOperation) {
        const id = RESTORE_OPERATION_PREFIX + restoreOperation.value.id
        const request = metadata.get(id)
        request.onsuccess = () => {
          try {
            const existing = readDurableRestoreOperation(request.result, id)
            validateDurableRestoreOperation(restoreOperation.value)
            if (!existing || existing.status !== 'pending' ||
                existing.requestHash !== restoreOperation.expectedRequestHash ||
                existing.requestHash !== restoreOperation.value.requestHash ||
                existing.kind !== restoreOperation.value.kind) {
              throw new DurableRestoreOperationConflictError()
            }
            metadata.put({ id, operation: restoreOperation.value })
            validated()
          } catch (error) {
            failure = error
            transaction.abort()
          }
        }
      }
      if (conditionsRemaining === 0) {
        applyOperations()
      }
      for (const condition of leases) {
        const operationId = 'active' in condition ? condition.active.operationId : condition.inactiveOperationId
        const id = LEASE_PREFIX + operationId
        const request = metadata.get(id)
        request.onsuccess = () => {
          try {
            // 소유권 검사와 모든 쓰기는 같은 트랜잭션에서 직렬화한다.
            const record = readLease(request.result, id)
            if ('active' in condition) {
              if (!activeLease(record) || record?.ownerToken !== condition.active.ownerToken ||
                  record.fencingToken !== condition.active.fencingToken) throw new OperationLeaseConflictError()
            } else if (activeLease(record)) {
              throw new OperationLeaseConflictError()
            }
            validated()
          } catch (error) {
            failure = error
            transaction.abort()
          }
        }
      }
    })
    if (operations.some((operation) =>
      FINANCE_STORES.has(operation.store) &&
      operation.type !== 'assert-absent' &&
      operation.type !== 'assert-matches',
    )) {
      financeEvents.dispatchEvent(new Event(this.databaseName))
      if (typeof BroadcastChannel !== 'undefined') {
        try {
          const channel = new BroadcastChannel(`haru-savings-finance:${this.databaseName}`)
          try {
            channel.postMessage(financeEventSource)
          } finally {
            channel.close()
          }
        } catch (error) {
          console.error('금융 변경 알림을 전송하지 못했습니다.', error)
        }
      }
    }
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
      let blocked = false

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
        if (!request.result.objectStoreNames.contains(METADATA_STORE)) {
          request.result.createObjectStore(METADATA_STORE, { keyPath: 'id' })
        }
        if (!request.result.objectStoreNames.contains(FINANCE_COMPLETION_STORE)) {
          request.result.createObjectStore(FINANCE_COMPLETION_STORE, { keyPath: 'id' })
        }
        const effects = request.result.objectStoreNames.contains(FINANCE_EFFECT_STORE)
          ? upgradeTransaction.objectStore(FINANCE_EFFECT_STORE)
          : request.result.createObjectStore(FINANCE_EFFECT_STORE, { keyPath: 'id' })
        if (!effects.indexNames.contains('by-operation-id')) {
          effects.createIndex('by-operation-id', 'operationId')
        }
      }
      request.onsuccess = () => {
        const database = request.result
        if (blocked) {
          database.close()
          return
        }
        database.onversionchange = () => {
          database.close()
          if (this.database === database) this.database = undefined
        }
        resolve(database)
      }
      request.onerror = () => {
        reject(request.error ?? new Error('Could not open the IndexedDB database.'))
      }
      request.onblocked = () => {
        blocked = true
        reject(new Error('Opening the IndexedDB database was blocked.'))
      }
    })
  }
}
