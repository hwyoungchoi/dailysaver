import type {
  BackupDataStore,
  RepositoryRecordMap,
  StorageOperation,
  StoreName,
} from '../domain/models'

export class RevisionConflictError extends Error {
  constructor() {
    super('The storage revision has changed.')
    this.name = 'RevisionConflictError'
  }
}

export interface OperationLease {
  operationId: string
  ownerToken: string
  fencingToken: number
}

export class OperationLeaseConflictError extends Error {
  constructor() {
    super('작업 소유권이 만료되었거나 다른 탭으로 넘어갔습니다. 결과를 확인해 주세요.')
    this.name = 'OperationLeaseConflictError'
  }
}

export type LeasePrecondition =
  | { active: OperationLease }
  | { inactiveOperationId: string }

export type FinanceEffectStore = Exclude<BackupDataStore, 'financeOperations'>
export type DurableFinanceEffectKind = 'created' | 'updated' | 'deleted' | 'cancelled' | 'restored' | 'unknown'

export interface DurableFinanceEffect {
  id: string
  operationId: string
  store: FinanceEffectStore
  recordId: string
  kind: DurableFinanceEffectKind
  writeKind: 'created' | 'updated' | 'deleted'
  verification: 'write-observed' | 'unverified'
  revision: number
  formatVersion: 1
}

export interface DurableFinanceCompletion {
  id: string
  kind: string
  digestAlgorithm: 'SHA-256'
  digestVersion: 1
  normalizationVersion: 1
  salt: string
  digest: string
  result: { balanceWon: number }
  effectIds: string[]
  effectsComplete: false
  completedAt: string
  revision: number
  origin: 'local'
  storageTrust: 'local-atomic'
  verification: 'unverified'
  formatVersion: 1
  history: [{ from: null; to: 'completed'; changedAt: string; source: 'execution' }]
}

export interface DurableFinanceCommit {
  id: string
  kind: string
  digestAlgorithm: 'SHA-256'
  digestVersion: 1
  normalizationVersion: 1
  salt: string
  digest: string
  result: { balanceWon: number }
  completedAt: string
  operations: readonly StorageOperation[]
  leases: readonly LeasePrecondition[]
  effectHints?: readonly { store: FinanceEffectStore; recordId: string; kind: 'cancelled' | 'restored' | 'unknown' }[]
}

export class DurableFinanceOperationConflictError extends Error {
  constructor(message = '같은 금융 작업 ID가 이미 존재하거나 요청 정보가 충돌합니다.') {
    super(message)
    this.name = 'DurableFinanceOperationConflictError'
  }
}

export type DurableRestoreOperationKind = 'restore-overwrite' | 'restore-merge' | 'restore-undo'

export interface DurableRestoreOperation {
  id: string
  kind: DurableRestoreOperationKind
  requestHash: string
  status: 'pending' | 'completed' | 'needs-review'
  createdAt: string
  statusChangedAt: string
  beforeRevision: number
  beforeSnapshotHash: string
  afterSnapshotHash?: string
  targetOperationId?: string
  completedAt?: string
  result?: {
    addedCount?: number
    changedCount?: number
    conflictResolvedCount?: number
    duplicateCount?: number
    finalBalanceWon?: number
    undoUntil?: string
    rollbackArtifactId?: string
    targetOperationId?: string
  }
}

export interface DurableRestoreOperationMutation {
  expectedRequestHash: string
  value: DurableRestoreOperation
}

export class DurableRestoreOperationConflictError extends Error {
  constructor() {
    super('같은 복원 작업 ID에 다른 요청 내용이 연결되어 있습니다.')
    this.name = 'DurableRestoreOperationConflictError'
  }
}

export interface SavingsRepository {
  initialize(): Promise<void>
  get<K extends StoreName>(
    store: K,
    id: string,
  ): Promise<RepositoryRecordMap[K] | undefined>
  list<K extends StoreName>(store: K): Promise<RepositoryRecordMap[K][]>
  readSnapshot<K extends StoreName>(stores: readonly K[]): Promise<{
    revision: number
    records: { [P in K]: RepositoryRecordMap[P][] }
  }>
  commit(operations: readonly StorageOperation[]): Promise<void>
  commitIfRevision(
    operations: readonly StorageOperation[],
    revision: number,
    lease?: LeasePrecondition | readonly LeasePrecondition[],
    restoreOperation?: DurableRestoreOperationMutation,
  ): Promise<void>
  reserveDurableFinanceId(): Promise<string>
  commitDurableFinance(input: DurableFinanceCommit, revision: number): Promise<void>
  getDurableFinanceCompletion(id: string): Promise<DurableFinanceCompletion | undefined>
  listDurableFinanceEffects(operationId: string): Promise<DurableFinanceEffect[]>
  reserveRestoreOperation(operation: DurableRestoreOperation): Promise<DurableRestoreOperation>
  getRestoreOperation(id: string): Promise<DurableRestoreOperation | undefined>
  listRestoreOperations(): Promise<DurableRestoreOperation[]>
  markRestoreOperationNeedsReview(id: string, requestHash: string): Promise<void>
  acquireOperationLease(operationId: string, ttlMs: number): Promise<OperationLease>
  renewOperationLease(lease: OperationLease, ttlMs: number): Promise<void>
  releaseOperationLease(lease: OperationLease): Promise<void>
  isOperationLeaseActive(operationId: string): Promise<boolean>
  subscribeFinanceChanges(listener: () => void): () => void
  close(): Promise<void>
}
