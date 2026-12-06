import { createUuid, getSavingsBalance } from '../domain/finance'
import type {
  BackupDataStore,
  BackupOperationRecord,
  ErrorLogRecord,
  FinanceOperationRecord,
  PermanentDeletionRecord,
  StorageOperation,
} from '../domain/models'
import {
  BACKUP_DATA_STORES,
  backupSnapshotRevision,
  backupSnapshotRepository,
  createBackupArtifact,
  createBackupContent,
  CURRENT_APP_VERSION,
  getOrCreateDeviceBackupKey,
  previewBackupContent,
  readBackupSnapshot,
  validateBackupSnapshot,
  type BackupPreview,
  type BackupSnapshot,
} from './backupArchive'
import { SCHEMA_9_RESTORE_BLOCKED } from './backupSchema9'
import {
  DurableRestoreOperationConflictError,
  OperationLeaseConflictError,
  RevisionConflictError,
  type DurableRestoreOperation,
  type OperationLease,
  type SavingsRepository,
} from './repository'

const RESTORE_UNDO_MS = 24 * 60 * 60 * 1000
const RESTORE_LEASE_MS = 60_000
const RESTORE_LEASE_RENEW_MS = 20_000
class LeaseRenewalError extends Error {}
const mergeBaselines = new WeakMap<BackupSnapshot, {
  snapshot: string
  revision?: number
  repository?: SavingsRepository
}>()
export interface RestoreConfirmation {
  readonly kind: 'overwrite' | 'undo'
}

async function restoreRequestHash(
  kind: 'restore-overwrite' | 'restore-merge',
  imported: BackupSnapshot,
  conflictResolvedCount: number,
  duplicateCount: number,
  restoreExceptions: RestoreDeletionExceptions,
): Promise<string> {
  return digest({
    kind,
    imported,
    conflictResolvedCount,
    duplicateCount,
    deletedExpenseIds: [...restoreExceptions.expenseIds].sort(),
  })
}

const confirmations = new WeakMap<RestoreConfirmation, {
  repository: SavingsRepository
  revision: number
  local: BackupSnapshot
  key: CryptoKey
  operation?: BackupOperationRecord
  artifact?: import('../domain/models').BackupArtifact
  imported?: string
  exceptionIds?: string
}>()

export interface MergeConflict {
  key: string
  store: BackupDataStore
  id: string
  local: MergeRecord
  imported: MergeRecord
  changedFields: string[]
}

export interface PossibleDuplicate {
  store: BackupDataStore
  localId: string
  importedId: string
  summary: string
}

export interface BackupMergePlan {
  snapshot: BackupSnapshot
  conflicts: MergeConflict[]
  possibleDuplicates: PossibleDuplicate[]
  addedCount: number
  duplicateCount: number
  tombstoneExcludedCount: number
}

export interface RestoreResult {
  operationId: string
  addedCount: number
  changedCount: number
  conflictResolvedCount: number
  duplicateCount: number
  finalBalanceWon: number
  validationPassed: true
  undoUntil: string
  rollbackArtifactId: string
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function restoreResultFromOperation(operation: DurableRestoreOperation): RestoreResult {
  if (operation.status !== 'completed' || !operation.result?.rollbackArtifactId ||
      !operation.result.undoUntil || !Number.isSafeInteger(operation.result.finalBalanceWon)) {
    throw new Error(`복원 작업 ${operation.id}의 완료 결과가 불완전합니다.`)
  }
  return {
    operationId: operation.id,
    addedCount: operation.result.addedCount ?? 0,
    changedCount: operation.result.changedCount ?? 0,
    conflictResolvedCount: operation.result.conflictResolvedCount ?? 0,
    duplicateCount: operation.result.duplicateCount ?? 0,
    finalBalanceWon: operation.result.finalBalanceWon!,
    validationPassed: true,
    undoUntil: operation.result.undoUntil,
    rollbackArtifactId: operation.result.rollbackArtifactId,
  }
}

export interface RestoreInspection {
  revision: number
  beforeRevision?: number
  status: BackupOperationRecord['status'] | DurableRestoreOperation['status']
  startedAt: string
  statusChangedAt?: string
  leaseActive: boolean
  rollbackArtifactPresent: boolean
  savingsBalanceWon: number
  tombstonedExpenseDetailsPresent: boolean
  savedFingerprintMatches: boolean | undefined
  completionRecordPresent: boolean
  durableRequestHash?: string
  requestHashValidation: 'format-valid-payload-unavailable' | 'invalid' | 'not-recorded'
  completedSnapshotMatches: boolean | undefined
  safeToRetry: boolean
  retryReason: string
  semanticValidation: 'passed' | 'failed'
  semanticValidationError?: string
}

export async function inspectRestore(
  repository: SavingsRepository,
  operationId: string,
): Promise<RestoreInspection> {
  const { records, revision } = await repository.readSnapshot([...BACKUP_DATA_STORES, 'backupArtifacts'])
  const operation = records.backupOperations.find(({ id }) => id === operationId)
  const durable = await repository.getRestoreOperation(operationId)
  if (!operation && !durable) {
    throw new Error('확인할 복원 작업 이력을 찾지 못했습니다.')
  }
  let semanticValidation: RestoreInspection['semanticValidation'] = 'passed'
  let semanticValidationError: string | undefined
  try {
    validateBackupSnapshot(records)
  } catch (error) {
    semanticValidation = 'failed'
    semanticValidationError = message(error)
  }
  const deletedExpenseIds = new Set(records.permanentDeletionIds
    .filter((record) => record.store === 'expenses').map((record) => record.targetId))
  const fingerprint = (operation as (BackupOperationRecord & { undoFingerprint?: string }) | undefined)?.undoFingerprint
  const currentSnapshotHash = await digest(snapshotData(records))
  const currentHashMatchesBefore = durable !== undefined &&
    durable.beforeRevision === revision && durable.beforeSnapshotHash === currentSnapshotHash
  const completedSnapshotMatches = durable?.status === 'completed'
    ? durable.afterSnapshotHash === currentSnapshotHash
    : undefined
  const operationCompleteRecordPresent = durable !== undefined && records.backupOperations.some(
    ({ id, kind }) => id === durable.id && kind === durable.kind,
  )
  const safeToRetry = durable?.status === 'pending' &&
    currentHashMatchesBefore && !await repository.isOperationLeaseActive(operationId) &&
    !operationCompleteRecordPresent
  const status = durable?.status === 'pending' ? 'in-progress' :
    durable?.status ?? operation!.status
  return {
    revision,
    beforeRevision: durable?.beforeRevision,
    status,
    startedAt: durable?.createdAt ?? operation!.occurredAt,
    statusChangedAt: operation?.statusChangedAt ?? durable?.statusChangedAt,
    leaseActive: await repository.isOperationLeaseActive(operationId),
    rollbackArtifactPresent: records.backupArtifacts.some(({ id }) =>
      id === (durable?.result?.rollbackArtifactId ?? operation?.rollbackArtifactId)),
    savingsBalanceWon: getSavingsBalance(records.savingsLedger),
    tombstonedExpenseDetailsPresent: records.expenses.some(({ id }) => deletedExpenseIds.has(id)),
    savedFingerprintMatches: operation?.status === 'success' && fingerprint
      ? fingerprint === await undoFingerprint(records, operation.id)
      : undefined,
    completionRecordPresent: durable?.status === 'completed' ||
      operationCompleteRecordPresent || operation?.status === 'success',
    durableRequestHash: durable?.requestHash,
    requestHashValidation: durable
      ? /^[0-9a-f]{64}$/.test(durable.requestHash)
        ? 'format-valid-payload-unavailable'
        : 'invalid'
      : 'not-recorded',
    completedSnapshotMatches,
    safeToRetry,
    retryReason: safeToRetry
      ? '저장 revision과 원본 데이터 지문이 예약 당시와 같고 완료 이력이 없습니다.'
      : durable?.status === 'pending'
        ? '저장소 상태가 예약 당시와 다르거나 완료/소유권 상태를 확정할 수 없어 자동 재시도할 수 없습니다.'
        : durable?.status === 'completed'
          ? '완료된 작업은 재실행할 수 없습니다.'
          : '영구 작업 기록이 없거나 결과 확인이 필요합니다.',
    semanticValidation,
    semanticValidationError,
  }
}

export interface RestoreDeletionExceptions {
  expenseIds: ReadonlySet<string>
}

export async function prepareOverwriteConfirmation(
  repository: SavingsRepository,
  preview: BackupPreview,
  now: string,
  restoreExceptions: RestoreDeletionExceptions,
): Promise<{ confirmation: RestoreConfirmation; resurrectionCount: number }> {
  if (preview.sourceSchemaVersion >= 8) throw new Error(SCHEMA_9_RESTORE_BLOCKED)
  validateBackupSnapshot(preview.snapshot)
  rejectDeletionExceptions(restoreExceptions)
  const key = await getOrCreateDeviceBackupKey(repository, now)
  const local = await readBackupSnapshot(repository)
  const confirmation: RestoreConfirmation = { kind: 'overwrite' }
  confirmations.set(confirmation, {
    repository, local, key, revision: backupSnapshotRevision(local)!,
    imported: canonicalJson(preview.snapshot),
    exceptionIds: canonicalJson([...restoreExceptions.expenseIds].sort()),
  })
  const resurrectionCount = mergeTombstones(local.permanentDeletionIds, preview.snapshot.permanentDeletionIds).filter((deletion) =>
    preview.snapshot[deletion.store].some(({ id }) => id === deletion.targetId),
  ).length
  return { confirmation, resurrectionCount }
}

export async function planBackupMerge(
  local: BackupSnapshot,
  imported: BackupSnapshot,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
): Promise<BackupMergePlan> {
  validateBackupSnapshot(local)
  validateBackupSnapshot(imported)
  rejectDeletionExceptions(restoreExceptions)
  const tombstones = mergeTombstones(
    local.permanentDeletionIds,
    imported.permanentDeletionIds,
  )
  const tombstoned = blockedTombstones(tombstones)
  const deletedExpenseIds = new Set(tombstones.filter((record) => record.store === 'expenses').map((record) => record.targetId))
  const deletionEvents = [...local.expenseDeletionEvents, ...imported.expenseDeletionEvents]
  const conflicts: MergeConflict[] = []
  const possibleDuplicates: PossibleDuplicate[] = []
  let addedCount = 0
  let duplicateCount = 0
  let tombstoneExcludedCount = 0
  const merged: Partial<BackupSnapshot> = {}

  for (const store of BACKUP_DATA_STORES) {
    if (store === 'financeOperations') {
      const combined = mergeFinanceOperations(local.financeOperations, imported.financeOperations, false)
      Object.assign(merged, { financeOperations: combined })
      addedCount += imported.financeOperations.filter((record) =>
        !local.financeOperations.some(({ id }) => id === record.id)).length
      duplicateCount += imported.financeOperations.filter((record) =>
        local.financeOperations.some(({ id }) => id === record.id)).length
      continue
    }
    const localRecords = asMergeRecords(store === 'notifications'
      ? sanitizeDeletionNotifications(local.notifications, deletedExpenseIds, deletionEvents) : local[store])
    const importedRecords = asMergeRecords(store === 'notifications'
      ? sanitizeDeletionNotifications(imported.notifications, deletedExpenseIds, deletionEvents) : imported[store])
    const byId = new Map(localRecords.map((record) => [record.id, record]))
    const records = [...localRecords]
    for (const incoming of importedRecords) {
      if (tombstoned.has(`${store}:${incoming.id}`)) {
        tombstoneExcludedCount += 1
        continue
      }
      const current = byId.get(incoming.id)
      if (!current) {
        records.push(incoming)
        byId.set(incoming.id, incoming)
        addedCount += 1
        for (const candidate of localRecords) {
          if (areSimilarRecords(store, candidate, incoming)) {
            possibleDuplicates.push({
              store,
              localId: candidate.id,
              importedId: incoming.id,
              summary: describeSimilarRecord(store, incoming),
            })
          }
        }
        continue
      }
      if (canonicalJson(current) === canonicalJson(incoming)) {
        duplicateCount += 1
        continue
      }
      conflicts.push({
        key: `${store}:${incoming.id}`,
        store,
        id: incoming.id,
        local: current,
        imported: incoming,
        changedFields: changedFields(current, incoming),
      })
    }
    Object.assign(merged, { [store]: records })
  }
  Object.assign(merged, { permanentDeletionIds: tombstones })
  const snapshot = merged as BackupSnapshot
  filterPermanentDeletions(snapshot, tombstoned)
  validateBackupSnapshot(snapshot)
  mergeBaselines.set(snapshot, {
    snapshot: canonicalJson(local),
    revision: backupSnapshotRevision(local),
    repository: backupSnapshotRepository(local),
  })

  return {
    snapshot,
    conflicts,
    possibleDuplicates,
    addedCount,
    duplicateCount,
    tombstoneExcludedCount,
  }
}

export function resolveBackupMerge(
  plan: BackupMergePlan,
  decisions: ReadonlyMap<string, 'local' | 'imported'>,
): { snapshot: BackupSnapshot; changedCount: number; resolvedCount: number } {
  const resolved: Partial<BackupSnapshot> = {}
  for (const store of BACKUP_DATA_STORES) {
    const records = [...asMergeRecords(plan.snapshot[store])]
    for (const conflict of plan.conflicts.filter((item) => item.store === store)) {
      const decision = decisions.get(conflict.key)
      if (!decision) throw new Error(`충돌 ${conflict.key}의 해결 방법을 선택해 주세요.`)
      const index = records.findIndex(({ id }) => id === conflict.id)
      if (index < 0) throw new Error(`충돌 데이터 ${conflict.key}를 찾을 수 없습니다.`)
      if (decision === 'imported') records[index] = conflict.imported
    }
    Object.assign(resolved, { [store]: records })
  }
  Object.assign(resolved, {
    permanentDeletionIds: plan.snapshot.permanentDeletionIds,
  })
  const snapshot = resolved as BackupSnapshot
  validateBackupSnapshot(snapshot)
  const baseline = mergeBaselines.get(plan.snapshot)
  if (baseline !== undefined) mergeBaselines.set(snapshot, baseline)
  return {
    snapshot,
    changedCount: [...decisions.entries()].filter(([, choice]) => choice === 'imported').length,
    resolvedCount: decisions.size,
  }
}

export async function restoreBackupOverwrite(
  repository: SavingsRepository,
  preview: BackupPreview,
  now: string,
  restoreExceptions: RestoreDeletionExceptions,
  confirmation: RestoreConfirmation | undefined,
  operationId?: string,
): Promise<RestoreResult> {
  if (preview.sourceSchemaVersion >= 8) throw new Error(SCHEMA_9_RESTORE_BLOCKED)
  rejectDeletionExceptions(restoreExceptions)
  const requestHash = await restoreRequestHash('restore-overwrite', preview.snapshot, 0, 0, restoreExceptions)
  if (!confirmation) {
    if (!operationId) throw new Error('덮어쓰기 복원을 다시 확인해 주세요.')
    const stored = await repository.getRestoreOperation(operationId)
    if (!stored || stored.kind !== 'restore-overwrite' || stored.requestHash !== requestHash) {
      throw new DurableRestoreOperationConflictError()
    }
    if (stored.status === 'completed') return restoreResultFromOperation(stored)
    throw new Error('미완료 복원은 원본 데이터를 다시 확인하고 명시적으로 재시도해야 합니다.')
  }
  const context = confirmations.get(confirmation)
  if (!context || context.repository !== repository || confirmation.kind !== 'overwrite' ||
      context.imported !== canonicalJson(preview.snapshot) ||
      context.exceptionIds !== canonicalJson([...restoreExceptions.expenseIds].sort())) {
    throw new Error('덮어쓰기 복원을 다시 확인해 주세요.')
  }
  if (confirmation) confirmations.delete(confirmation)
  return restoreBackup(repository, preview.snapshot, 'restore-overwrite', now, 0, 0, restoreExceptions, context, operationId)
}

export async function restoreBackupMerge(
  repository: SavingsRepository,
  snapshot: BackupSnapshot,
  conflictResolvedCount: number,
  duplicateCount: number,
  now: string,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
  operationId?: string,
): Promise<RestoreResult> {
  const requestHash = await restoreRequestHash('restore-merge', snapshot, conflictResolvedCount, duplicateCount, restoreExceptions)
  const stored = operationId ? await repository.getRestoreOperation(operationId) : undefined
  if (stored && (stored.kind !== 'restore-merge' || stored.requestHash !== requestHash)) {
    throw new DurableRestoreOperationConflictError()
  }
  if (stored?.status === 'completed') return restoreResultFromOperation(stored)
  if (stored && !mergeBaselines.has(snapshot)) {
    throw new Error('미완료 병합은 원래의 확인된 계획을 다시 만들어야 합니다.')
  }
  return restoreBackup(
    repository,
    snapshot,
    'restore-merge',
    now,
    conflictResolvedCount,
    duplicateCount,
    restoreExceptions,
    undefined,
    operationId,
  )
}

export async function cleanupExpiredRollbackArtifacts(
  repository: SavingsRepository,
  now: string,
): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const { records, revision } = await repository.readSnapshot(['backupArtifacts'])
    const expired = records.backupArtifacts.filter(
      (artifact) =>
        artifact.kind === 'rollback' &&
        artifact.expiresAt !== undefined &&
        Date.parse(artifact.expiresAt) <= Date.parse(now),
    )
    try {
      if (expired.length) {
        await repository.commitIfRevision(expired.map(({ id }) => ({
          type: 'delete' as const,
          store: 'backupArtifacts' as const,
          id,
        })), revision)
      }
      return expired.length
    } catch (error) {
      if (!(error instanceof RevisionConflictError) || attempt === 2) throw error
    }
  }
}

export async function prepareUndoConfirmation(
  repository: SavingsRepository,
  operationId: string,
  now: string,
): Promise<{ confirmation: RestoreConfirmation; changes: 'unchanged' | 'changed' | 'unknown' }> {
  const { records, revision } = await repository.readSnapshot([
    ...BACKUP_DATA_STORES, 'backupArtifacts', 'deviceKeys',
  ])
  const operation = records.backupOperations.find(({ id }) => id === operationId)
  if (
    !operation ||
    operation.status !== 'success' ||
    !operation.rollbackArtifactId ||
    !operation.undoAvailableUntil ||
    operation.undoCompletedAt
  ) {
    throw new Error('취소할 수 있는 복원 작업을 찾지 못했습니다.')
  }
  if (Date.parse(now) > Date.parse(operation.undoAvailableUntil)) {
    throw new Error('복원 후 24시간이 지나 취소할 수 없습니다.')
  }
  const artifact = records.backupArtifacts.find(({ id }) => id === operation.rollbackArtifactId)
  if (!artifact || artifact.kind !== 'rollback') {
    throw new Error('복원 전 임시 백업이 없어 취소할 수 없습니다.')
  }
  const keyRecord = records.deviceKeys.find(({ id }) => id === 'automatic-backup-key')
  if (!keyRecord) throw new Error('복원 전 임시 백업의 기기 키를 찾지 못했습니다.')
  const expectedFingerprint = (operation as BackupOperationRecord & { undoFingerprint?: string }).undoFingerprint
  const changes = !expectedFingerprint ? 'unknown'
    : expectedFingerprint === await undoFingerprint(records, operation.id) ? 'unchanged' : 'changed'
  const confirmation: RestoreConfirmation = { kind: 'undo' }
  confirmations.set(confirmation, {
    repository, revision, local: records, key: keyRecord.key, operation, artifact,
  })
  return { confirmation, changes }
}

export async function undoLatestRestore(
  repository: SavingsRepository,
  operationId: string,
  now: string,
  confirmation: RestoreConfirmation | undefined,
  undoOperationId?: string,
): Promise<void> {
  if (!confirmation) {
    if (!undoOperationId) throw new Error('복원 취소를 다시 확인해 주세요.')
    const stored = await repository.getRestoreOperation(undoOperationId)
    const expectedHash = await digest({ kind: 'restore-undo', targetOperationId: operationId })
    if (stored?.kind === 'restore-undo' &&
        stored.targetOperationId === operationId &&
        stored.requestHash === expectedHash &&
        stored.status === 'completed') return
    throw new Error('미완료 복원 취소는 원본 상태를 다시 확인하고 명시적으로 재시도해야 합니다.')
  }
  const context = confirmations.get(confirmation)
  if (!context || context.repository !== repository || confirmation.kind !== 'undo' ||
      context.operation?.id !== operationId || !context.artifact) {
    throw new Error('복원 취소를 다시 확인해 주세요.')
  }
  confirmations.delete(confirmation)
  const { local: records, revision, operation, artifact, key } = context
  if (!operation || !operation.undoAvailableUntil || Date.parse(now) > Date.parse(operation.undoAvailableUntil)) {
    throw new Error('복원 후 24시간이 지나 취소할 수 없습니다.')
  }
  const undoId = undoOperationId ?? createUuid()
  const requestHash = await digest({
    kind: 'restore-undo',
    targetOperationId: operation.id,
  })
  const currentSnapshotHash = await digest(snapshotData(records))
  const reserved = await repository.reserveRestoreOperation({
    id: undoId,
    kind: 'restore-undo',
    requestHash,
    status: 'pending',
    createdAt: now,
    statusChangedAt: now,
    beforeRevision: revision,
    beforeSnapshotHash: currentSnapshotHash,
    targetOperationId: operation.id,
  })
  if (reserved.status === 'completed') return
  if (reserved.beforeRevision !== revision || reserved.beforeSnapshotHash !== currentSnapshotHash) {
    await repository.markRestoreOperationNeedsReview(undoId, requestHash)
    throw new Error('복원 취소 이후 저장소가 변경되어 안전한 재시도를 확인할 수 없습니다.')
  }
  if (reserved.status === 'needs-review') {
    throw new Error('복원 취소 결과를 확인해야 합니다. 자동으로 재실행하지 않았습니다.')
  }
  try {
    await withRestoreLease(repository, undoId, async (lease, assertHealthy) => {
    const preview = await previewBackupContent(artifact.content, undefined, key)
    if (preview.sourceSchemaVersion >= 8) throw new Error(SCHEMA_9_RESTORE_BLOCKED)
    const undoOperation: BackupOperationRecord = {
      id: undoId,
      kind: 'restore-undo',
      fileName: artifact.fileName,
      occurredAt: now,
      statusChangedAt: new Date().toISOString(),
      appVersion: CURRENT_APP_VERSION,
      status: 'success',
      processedCounts: preview.includedCounts,
    }
    const protectedSnapshot = protectPermanentDeletions(records, preview.snapshot)
    const restoredOperation: BackupOperationRecord = {
      ...operation,
      undoCompletedAt: now,
      statusChangedAt: new Date().toISOString(),
    }
    protectedSnapshot.backupOperations = [
      ...protectedSnapshot.backupOperations.filter(({ id }) =>
        id !== undoId && id !== operation.id,
      ),
      restoredOperation,
      undoOperation,
    ]
    validateBackupSnapshot(protectedSnapshot)
    const replaceOperations = snapshotReplaceOperations(records, protectedSnapshot)
    replaceOperations.push({ type: 'delete', store: 'backupArtifacts', id: artifact.id })
    await assertHealthy()
    const completed: DurableRestoreOperation = {
      ...reserved,
      status: 'completed',
      completedAt: new Date().toISOString(),
      statusChangedAt: new Date().toISOString(),
      afterSnapshotHash: await digest(snapshotData(protectedSnapshot)),
      result: { targetOperationId: operation.id },
    }
    try {
      // 복원 취소 데이터와 멱등 완료 기록이 이 트랜잭션에서 함께 확정된다.
      await repository.commitIfRevision(
        replaceOperations, revision, { active: lease },
        { expectedRequestHash: requestHash, value: completed },
      )
    } catch (error) {
      const saved = await repository.getRestoreOperation(undoId)
      if (saved?.status === 'completed' && saved.requestHash === requestHash) return
      throw error
    }
    })
  } catch (error) {
    const saved = await repository.getRestoreOperation(undoId)
    if (saved?.status === 'completed' && saved.requestHash === requestHash) return
    const current = await repository.readSnapshot(BACKUP_DATA_STORES)
    const unchanged = current.revision === reserved.beforeRevision &&
      await digest(snapshotData(current.records)) === reserved.beforeSnapshotHash
    if (!unchanged) await repository.markRestoreOperationNeedsReview(undoId, requestHash)
    throw error
  }
}

export async function markInterruptedRestores(
  repository: SavingsRepository,
  now: string,
): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await markInterruptedAttempt(repository, now)
    } catch (error) {
      if (!(error instanceof RevisionConflictError || error instanceof OperationLeaseConflictError) || attempt === 2) throw error
    }
  }
}

async function markInterruptedAttempt(repository: SavingsRepository, now: string): Promise<number> {
  const { records, revision } = await repository.readSnapshot(['backupOperations'])
  const pending = records.backupOperations.filter(
    (operation) =>
      operation.status === 'in-progress' &&
      (operation.kind === 'restore-overwrite' || operation.kind === 'restore-merge'),
  )
  if (!pending.length) return 0
  for (const operation of pending) {
    if (await repository.isOperationLeaseActive(operation.id)) continue
    const review: BackupOperationRecord = {
      ...operation,
      status: 'needs-review',
      statusChangedAt: now,
      error: '소유권을 확인할 수 없습니다. 재실행 전에 복원 이력과 금융 데이터를 확인해 주세요.',
    }
    const error: ErrorLogRecord = {
      id: createUuid(),
      operation: operation.kind,
      occurredAt: now,
      message: review.error!,
    }
    await repository.commitIfRevision([
      { type: 'put', store: 'backupOperations', value: review },
      { type: 'put', store: 'errorLogs', value: error },
    ], revision, { inactiveOperationId: operation.id })
    return 1 + await markInterruptedRestores(repository, now)
  }
  return 0
}

async function restoreBackup(
  repository: SavingsRepository,
  imported: BackupSnapshot,
  kind: 'restore-overwrite' | 'restore-merge',
  now: string,
  conflictResolvedCount = 0,
  duplicateCount = 0,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
  confirmed?: { local: BackupSnapshot; revision: number; key: CryptoKey },
  operationId?: string,
): Promise<RestoreResult> {
  validateBackupSnapshot(imported)
  rejectDeletionExceptions(restoreExceptions)
  const baseline = kind === 'restore-merge' ? mergeBaselines.get(imported) : undefined
  if (kind === 'restore-merge' &&
      (baseline?.revision === undefined || baseline.repository !== repository)) {
    throw new Error('병합 계획을 다시 확인해 주세요.')
  }
  const id = operationId ?? createUuid()
  const requestHash = await restoreRequestHash(
    kind, imported, conflictResolvedCount, duplicateCount, restoreExceptions,
  )
  const existing = await repository.getRestoreOperation(id)
  if (existing && (existing.kind !== kind || existing.requestHash !== requestHash)) {
    throw new DurableRestoreOperationConflictError()
  }
  if (existing?.status === 'completed') return restoreResultFromOperation(existing)
  const key = confirmed?.key ?? await getOrCreateDeviceBackupKey(repository, now)
  const local = confirmed?.local ?? await readBackupSnapshot(repository)
  const revision = confirmed?.revision ?? backupSnapshotRevision(local)!
  if (baseline !== undefined &&
      (baseline.revision !== revision || baseline.snapshot !== canonicalJson(local))) {
    throw new RevisionConflictError()
  }
  const beforeSnapshotHash = await digest(snapshotData(local))
  const reserved = await repository.reserveRestoreOperation({
    id,
    kind,
    requestHash,
    status: 'pending',
    createdAt: now,
    statusChangedAt: now,
    beforeRevision: revision,
    beforeSnapshotHash,
  })
  if (reserved.status === 'completed') return restoreResultFromOperation(reserved)
  if (reserved.status === 'needs-review') {
    throw new Error(`복원 작업 ${id}은 결과 확인이 필요합니다. 자동으로 재실행하지 않았습니다.`)
  }
  if (reserved.beforeRevision !== revision || reserved.beforeSnapshotHash !== beforeSnapshotHash) {
    await repository.markRestoreOperationNeedsReview(id, requestHash)
    throw new Error(`복원 작업 ${id} 이후 데이터가 변경되어 안전한 재시도를 확인할 수 없습니다.`)
  }
  if (BACKUP_DATA_STORES.some((store) => local[store].some((record) => record.id === id))) {
    throw new DurableRestoreOperationConflictError()
  }
  const rollbackArtifactId = createUuid()
  const undoUntil = new Date(Date.parse(now) + RESTORE_UNDO_MS).toISOString()
  const rollbackContent = await createBackupContent(local, {
    compressed: true,
    encryption: { kind: 'device', key },
    createdAt: now,
    appVersion: CURRENT_APP_VERSION,
  })
  const rollbackArtifact = createBackupArtifact(rollbackContent, {
    id: rollbackArtifactId,
    kind: 'rollback',
    fileName: `복원취소_${now.replaceAll(':', '').replaceAll('-', '')}.json.gz.enc`,
    createdAt: now,
    appVersion: CURRENT_APP_VERSION,
    compressed: true,
    encryption: 'device',
    snapshot: local,
    expiresAt: undoUntil,
    restoreOperationId: id,
  })
  const successBase: BackupOperationRecord = {
    id,
    kind,
    occurredAt: now,
    appVersion: CURRENT_APP_VERSION,
    status: 'success',
    statusChangedAt: now,
    rollbackArtifactId,
    undoAvailableUntil: undoUntil,
  }
  return withRestoreLease(repository, id, async (lease, assertHealthy) => {
    let result: RestoreResult | undefined
    try {
      const protectedSnapshot = protectPermanentDeletions(local, imported)
      const finalBalance = getSavingsBalance(protectedSnapshot.savingsLedger)
      const success: BackupOperationRecord & { undoFingerprint: string } = {
        ...successBase,
        statusChangedAt: new Date().toISOString(),
        processedCounts: countSnapshotForRestore(protectedSnapshot),
        undoFingerprint: await undoFingerprint(protectedSnapshot, id),
      }
      const addedCount = countRecordDifference(local, protectedSnapshot)
      const changedCount = countChangedRecords(local, protectedSnapshot)
      protectedSnapshot.backupOperations = [
        ...protectedSnapshot.backupOperations.filter(({ id: existingId }) => existingId !== id),
        success,
      ]
      validateBackupSnapshot(protectedSnapshot)
      const operations = snapshotReplaceOperations(local, protectedSnapshot)
      operations.push({ type: 'put', store: 'backupArtifacts', value: rollbackArtifact })
      result = {
        operationId: id,
        addedCount,
        changedCount,
        conflictResolvedCount,
        duplicateCount,
        finalBalanceWon: finalBalance,
        validationPassed: true,
        undoUntil,
        rollbackArtifactId,
      }
      const completed: DurableRestoreOperation = {
        ...reserved,
        status: 'completed',
        completedAt: new Date().toISOString(),
        statusChangedAt: new Date().toISOString(),
        afterSnapshotHash: await digest(snapshotData(protectedSnapshot)),
        result: {
          addedCount: result.addedCount,
          changedCount: result.changedCount,
          conflictResolvedCount,
          duplicateCount,
          finalBalanceWon: finalBalance,
          undoUntil,
          rollbackArtifactId,
        },
      }
      await assertHealthy()
      await repository.commitIfRevision(
        operations, revision, { active: lease },
        { expectedRequestHash: requestHash, value: completed },
      )
      return result
    } catch (error) {
      let saved: DurableRestoreOperation | undefined
      try {
        saved = await repository.getRestoreOperation(id)
      } catch (verificationError) {
        throw new Error(`복원 ${id}의 결과를 확인하지 못했습니다. 자동 재실행하지 마세요: ${message(verificationError)}`)
      }
      if (saved?.status === 'completed' && saved.requestHash === requestHash) return restoreResultFromOperation(saved)
      const current = await readBackupSnapshot(repository)
      const unchanged = backupSnapshotRevision(current) === reserved.beforeRevision &&
        await digest(snapshotData(current)) === reserved.beforeSnapshotHash
      if (!unchanged) await repository.markRestoreOperationNeedsReview(id, requestHash)
      if (error instanceof RevisionConflictError || error instanceof OperationLeaseConflictError || error instanceof LeaseRenewalError) throw error
      throw error
    }
  })
}

function snapshotData(snapshot: BackupSnapshot): Partial<BackupSnapshot> {
  return Object.fromEntries(BACKUP_DATA_STORES.map((store) => [store, snapshot[store]]))
}

async function withRestoreLease<T>(
  repository: SavingsRepository,
  operationId: string,
  action: (lease: OperationLease, assertHealthy: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const lease = await repository.acquireOperationLease(operationId, RESTORE_LEASE_MS)
  let renewal: Promise<void> = Promise.resolve()
  let renewalFailure: { error: unknown } | undefined
  let renewing = false
  const timer = setInterval(() => {
    if (renewing || renewalFailure) return
    renewing = true
    renewal = repository.renewOperationLease(lease, RESTORE_LEASE_MS)
      .catch((error: unknown) => { renewalFailure = { error } })
      .finally(() => { renewing = false })
  }, RESTORE_LEASE_RENEW_MS)
  const assertHealthy = async () => {
    await renewal
    if (renewalFailure) {
      throw new LeaseRenewalError('복원 작업 소유권 갱신에 실패했습니다. 저장 결과를 확인해 주세요.', { cause: renewalFailure.error })
    }
  }
  let outcome: { value: T } | { error: unknown }
  try {
    outcome = { value: await action(lease, assertHealthy) }
  } catch (error) {
    outcome = { error }
  }
  clearInterval(timer)
  await renewal
  let releaseFailure: { error: unknown } | undefined
  try {
    await repository.releaseOperationLease(lease)
  } catch (error) {
    releaseFailure = { error }
  }
  const errors: unknown[] = []
  if ('error' in outcome) errors.push(outcome.error)
  if (releaseFailure) errors.push(releaseFailure.error)
  if (renewalFailure && !('error' in outcome && outcome.error instanceof LeaseRenewalError)) errors.push(renewalFailure.error)
  if (errors.length === 1) throw errors[0] ?? new Error('복원 작업 또는 소유권 관리에 실패했습니다.')
  if (errors.length > 1) throw new AggregateError(errors, '복원 작업 또는 소유권 관리에 실패했습니다. 작업 이력을 확인해 주세요.')
  if ('value' in outcome) return outcome.value
  throw new Error('복원 작업 결과를 확인하지 못했습니다.')
}

function snapshotReplaceOperations(
  current: BackupSnapshot,
  snapshot: BackupSnapshot,
): StorageOperation[] {
  const operations: StorageOperation[] = []
  for (const store of BACKUP_DATA_STORES) {
    for (const { id } of current[store]) {
      operations.push(deleteRecord(store, id))
    }

    for (const value of snapshot[store]) {
      operations.push(putRecord(store, value))
    }
  }
  return operations
}

async function undoFingerprint(snapshot: BackupSnapshot, operationId: string): Promise<string> {
  const data = Object.fromEntries(BACKUP_DATA_STORES.map((store) => [
    store,
    [...snapshot[store]]
      .filter(({ id }) => store !== 'backupOperations' || id !== operationId)
      .sort((a, b) => a.id.localeCompare(b.id)),
  ]))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(data)))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function protectPermanentDeletions(
  local: BackupSnapshot,
  imported: BackupSnapshot,
): BackupSnapshot {
  const snapshot = { ...imported } as BackupSnapshot
  snapshot.financeOperations = mergeFinanceOperations(local.financeOperations, imported.financeOperations, true)
  const tombstones = mergeTombstones(
    local.permanentDeletionIds,
    imported.permanentDeletionIds,
  )
  const blocked = blockedTombstones(tombstones)
  const localEvents = new Map(local.expenseDeletionEvents.map((event) => [event.id, event]))
  for (const event of snapshot.expenseDeletionEvents) {
    if (!localEvents.has(event.id)) localEvents.set(event.id, event)
  }
  const localAudits = new Map(local.financialDeletionAudits.map((audit) => [audit.id, audit]))
  for (const audit of snapshot.financialDeletionAudits) {
    if (!localAudits.has(audit.id)) localAudits.set(audit.id, audit)
  }
  snapshot.permanentDeletionIds = tombstones
  snapshot.expenseDeletionEvents = [...localEvents.values()]
  snapshot.financialDeletionAudits = [...localAudits.values()]
  filterPermanentDeletions(snapshot, blocked)
  snapshot.notifications = sanitizeDeletionNotifications(
    snapshot.notifications,
    new Set(tombstones.filter((record) => record.store === 'expenses').map((record) => record.targetId)),
    snapshot.expenseDeletionEvents,
  )
  return snapshot
}

function mergeFinanceOperations(
  local: readonly FinanceOperationRecord[],
  imported: readonly FinanceOperationRecord[],
  replacing: boolean,
): FinanceOperationRecord[] {
  const byId = new Map(imported.map((record) => [record.id, record]))
  for (const existing of local) {
    const incoming = byId.get(existing.id)
    if (!incoming) {
      byId.set(existing.id, replacing && existing.status === 'completed'
        ? { ...existing, resultNeedsReview: true }
        : existing)
      continue
    }
    if (existing.requestSalt !== incoming.requestSalt ||
        existing.requestDigest !== incoming.requestDigest ||
        existing.createdAt !== incoming.createdAt ||
        (existing.status === 'completed' && incoming.status === 'completed' &&
          canonicalJson(existing.result) !== canonicalJson(incoming.result))) {
      throw new Error(`금융 작업 ${existing.id}의 요청 또는 결과가 충돌합니다.`)
    }
    const completed = existing.status === 'completed' ? existing : incoming
    byId.set(existing.id, completed.status === 'completed'
      ? { ...completed, ...(existing.resultNeedsReview || incoming.resultNeedsReview ||
          (replacing && existing.status === 'completed' && incoming.status !== 'completed')
          ? { resultNeedsReview: true } : {}) }
      : completed)
  }
  return [...byId.values()]
}

function mergeTombstones(
  local: readonly PermanentDeletionRecord[],
  imported: readonly PermanentDeletionRecord[],
): PermanentDeletionRecord[] {
  const byTarget = new Map<string, PermanentDeletionRecord>()
  for (const record of [...local, ...imported]) {
    const key = `${record.store}:${record.targetId}`
    const previous = byTarget.get(key)
    if (!previous || previous.deletedAt < record.deletedAt) {
      byTarget.set(key, {
        ...record,
        restorationExceptionAt:
          previous?.restorationExceptionAt ?? record.restorationExceptionAt,
      })
    } else if (record.restorationExceptionAt && !previous.restorationExceptionAt) {
      byTarget.set(key, {
        ...previous,
        restorationExceptionAt: record.restorationExceptionAt,
      })
    }
  }
  return [...byTarget.values()]
}

function filterPermanentDeletions(
  snapshot: BackupSnapshot,
  deleted: ReadonlySet<string>,
): void {
  for (const store of BACKUP_DATA_STORES) {
    if (store === 'permanentDeletionIds') continue
    const records = asMergeRecords(snapshot[store])
    const filtered = records.filter((record) => !deleted.has(`${store}:${record.id}`))
    Object.assign(snapshot, { [store]: filtered })
  }
}

function blockedTombstones(
  tombstones: readonly PermanentDeletionRecord[],
): Set<string> {
  return new Set(
    tombstones
      .map((record) => `${record.store}:${record.targetId}`),
  )
}

function rejectDeletionExceptions(exceptions: RestoreDeletionExceptions): void {
  if (exceptions.expenseIds.size) {
    throw new Error('영구 삭제된 지출의 상세 정보는 추가 승인으로도 복원할 수 없습니다.')
  }
}

function sanitizeDeletionNotifications(
  notifications: BackupSnapshot['notifications'],
  deletedExpenseIds: ReadonlySet<string>,
  events: BackupSnapshot['expenseDeletionEvents'],
): BackupSnapshot['notifications'] {
  const relatedEvents = events.filter((event) => deletedExpenseIds.has(event.targetId))
  const eventIds = new Set(relatedEvents.map((event) => event.id))
  const noticeIds = new Set(relatedEvents.flatMap((event) => [
    `deletion-notice:${event.deletionCycleId}:30`,
    `deletion-notice:${event.deletionCycleId}:7`,
  ]))
  return notifications.map((notification) => {
    if (notification.type !== 'permanent-deletion' ||
        !(deletedExpenseIds.has(String(notification.details?.expenseId)) ||
          eventIds.has(notification.sourceId) || noticeIds.has(notification.id))) return notification
    return {
      ...notification,
      title: '영구 삭제된 지출',
      message: '영구 삭제된 지출의 상세 정보는 복원되지 않습니다.',
      details: undefined,
    }
  })
}

function countRecordDifference(
  before: BackupSnapshot,
  after: BackupSnapshot,
): number {
  let added = 0
  for (const store of BACKUP_DATA_STORES) {
    const ids = new Set(asMergeRecords(before[store]).map(({ id }) => id))
    added += asMergeRecords(after[store]).filter(({ id }) => !ids.has(id)).length
  }
  return added
}

function countChangedRecords(
  before: BackupSnapshot,
  after: BackupSnapshot,
): number {
  let changed = 0
  for (const store of BACKUP_DATA_STORES) {
    const previous = new Map(
      asMergeRecords(before[store]).map((record) => [record.id, record]),
    )
    for (const record of asMergeRecords(after[store])) {
      const current = previous.get(record.id)
      if (current && canonicalJson(current) !== canonicalJson(record)) changed += 1
    }
  }
  return changed
}

function countSnapshotForRestore(snapshot: BackupSnapshot) {
  return Object.fromEntries(
    BACKUP_DATA_STORES.map((store) => [store, snapshot[store].length]),
  )
}

function areSimilarRecords(
  store: BackupDataStore,
  left: MergeRecord,
  right: MergeRecord,
): boolean {
  if (store === 'expenses') {
    return left['name'] === right['name'] &&
      left['amountWon'] === right['amountWon'] &&
      left['occurredAt'] === right['occurredAt']
  }
  if (store === 'wishlist') {
    return left['name'] === right['name'] && left['amountWon'] === right['amountWon']
  }
  if (store === 'savingsLedger') {
    return left['kind'] === right['kind'] &&
      left['amountWon'] === right['amountWon'] &&
      left['occurredAt'] === right['occurredAt']
  }
  if (store === 'budgetRules') {
    return left['kind'] === right['kind'] &&
      left['amountWon'] === right['amountWon'] &&
      (left['date'] ?? left['effectiveFrom']) ===
        (right['date'] ?? right['effectiveFrom']) &&
      left['weekday'] === right['weekday']
  }
  return false
}

function describeSimilarRecord(store: BackupDataStore, record: MergeRecord): string {
  if (store === 'expenses' || store === 'wishlist') {
    return `${String(record['name'])} · ${String(record['amountWon'])}원`
  }
  if (store === 'savingsLedger') {
    return `${String(record['kind'])} · ${String(record['amountWon'])}원 · ${String(record['occurredAt'])}`
  }
  return `${store}의 비슷한 레코드`
}

function changedFields(
  left: MergeRecord,
  right: MergeRecord,
): string[] {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...keys].filter((key) => canonicalJson(left[key]) !== canonicalJson(right[key]))
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const sorted = Object.keys(value).sort()
    return `{${sorted.map((key) =>
      `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    ).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : '알 수 없는 오류'
}

interface MergeRecord {
  id: string
  [key: string]: unknown
}

function asMergeRecords(records: readonly { id: string }[]): readonly MergeRecord[] {
  return records as unknown as readonly MergeRecord[]
}

function deleteRecord<K extends BackupDataStore>(store: K, id: string): StorageOperation {
  return { type: 'delete', store, id }
}

function putRecord<K extends BackupDataStore>(
  store: K,
  value: BackupSnapshot[K][number],
): StorageOperation {
  return { type: 'put', store, value } as StorageOperation
}
