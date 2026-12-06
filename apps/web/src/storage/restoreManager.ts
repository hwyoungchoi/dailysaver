import { createUuid, getSavingsBalance, restoreExpense } from '../domain/finance'
import type {
  BackupDataStore,
  BackupOperationRecord,
  ErrorLogRecord,
  PermanentDeletionRecord,
  StorageOperation,
} from '../domain/models'
import {
  BACKUP_DATA_STORES,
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
import type { SavingsRepository } from './repository'

const RESTORE_UNDO_MS = 24 * 60 * 60 * 1000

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
  addedCount: number
  changedCount: number
  conflictResolvedCount: number
  duplicateCount: number
  finalBalanceWon: number
  validationPassed: true
  undoUntil: string
  rollbackArtifactId: string
}

export interface RestoreDeletionExceptions {
  expenseIds: ReadonlySet<string>
}

export async function planBackupMerge(
  local: BackupSnapshot,
  imported: BackupSnapshot,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
): Promise<BackupMergePlan> {
  validateBackupSnapshot(local)
  validateBackupSnapshot(imported)
  const tombstones = mergeTombstones(
    local.permanentDeletionIds,
    imported.permanentDeletionIds,
  )
  const tombstoned = blockedTombstones(tombstones, restoreExceptions.expenseIds)
  const conflicts: MergeConflict[] = []
  const possibleDuplicates: PossibleDuplicate[] = []
  let addedCount = 0
  let duplicateCount = 0
  let tombstoneExcludedCount = 0
  const merged: Partial<BackupSnapshot> = {}

  for (const store of BACKUP_DATA_STORES) {
    const localRecords = asMergeRecords(local[store])
    const importedRecords = asMergeRecords(imported[store])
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
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
): Promise<RestoreResult> {
  return restoreBackup(repository, preview.snapshot, 'restore-overwrite', now, 0, 0, restoreExceptions)
}

export async function restoreBackupMerge(
  repository: SavingsRepository,
  snapshot: BackupSnapshot,
  conflictResolvedCount: number,
  duplicateCount: number,
  now: string,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
): Promise<RestoreResult> {
  return restoreBackup(
    repository,
    snapshot,
    'restore-merge',
    now,
    conflictResolvedCount,
    duplicateCount,
    restoreExceptions,
  )
}

export async function cleanupExpiredRollbackArtifacts(
  repository: SavingsRepository,
  now: string,
): Promise<number> {
  const expired = (await repository.list('backupArtifacts')).filter(
    (artifact) =>
      artifact.kind === 'rollback' &&
      artifact.expiresAt !== undefined &&
      Date.parse(artifact.expiresAt) <= Date.parse(now),
  )
  if (expired.length) {
    await repository.commit(expired.map(({ id }) => ({
      type: 'delete' as const,
      store: 'backupArtifacts' as const,
      id,
    })))
  }
  return expired.length
}

export async function undoLatestRestore(
  repository: SavingsRepository,
  operationId: string,
  now: string,
): Promise<void> {
  const operation = await repository.get('backupOperations', operationId)
  if (
    !operation ||
    operation.status !== 'success' ||
    !operation.rollbackArtifactId ||
    !operation.undoAvailableUntil
  ) {
    throw new Error('취소할 수 있는 복원 작업을 찾지 못했습니다.')
  }
  if (Date.parse(now) > Date.parse(operation.undoAvailableUntil)) {
    throw new Error('복원 후 24시간이 지나 취소할 수 없습니다.')
  }
  const artifact = await repository.get('backupArtifacts', operation.rollbackArtifactId)
  if (!artifact || artifact.kind !== 'rollback') {
    throw new Error('복원 전 임시 백업이 없어 취소할 수 없습니다.')
  }
  const keyRecord = await repository.get('deviceKeys', 'automatic-backup-key')
  if (!keyRecord) throw new Error('복원 전 임시 백업의 기기 키를 찾지 못했습니다.')
  const preview = await previewBackupContent(artifact.content, undefined, keyRecord.key)
  const undoOperation: BackupOperationRecord = {
    id: createUuid(),
    kind: 'restore-undo',
    fileName: artifact.fileName,
    occurredAt: now,
    appVersion: CURRENT_APP_VERSION,
    status: 'success',
    processedCounts: preview.includedCounts,
  }
  const replaceOperations = await snapshotReplaceOperations(
    repository,
    preview.snapshot,
  )
  replaceOperations.push(
    { type: 'delete', store: 'backupArtifacts', id: artifact.id },
    { type: 'put', store: 'backupOperations', value: undoOperation },
    {
      type: 'put',
      store: 'backupOperations',
      value: { ...operation, undoCompletedAt: now },
    },
  )
  await repository.commit(replaceOperations)
}

export async function markInterruptedRestores(
  repository: SavingsRepository,
  now: string,
): Promise<number> {
  const pending = (await repository.list('backupOperations')).filter(
    (operation) =>
      operation.status === 'in-progress' &&
      (operation.kind === 'restore-overwrite' || operation.kind === 'restore-merge'),
  )
  if (!pending.length) return 0
  const operations = pending.flatMap((operation) => {
    const failure: BackupOperationRecord = {
      ...operation,
      status: 'failed',
      occurredAt: now,
      error: '복원 작업 중 앱이 종료되어 작업을 중단했습니다. 원본 데이터는 그대로 유지되었습니다.',
    }
    const error: ErrorLogRecord = {
      id: createUuid(),
      operation: operation.kind,
      occurredAt: now,
      message: failure.error!,
    }
    return [
      { type: 'put' as const, store: 'backupOperations' as const, value: failure },
      { type: 'put' as const, store: 'errorLogs' as const, value: error },
    ]
  })
  await repository.commit(operations)
  return pending.length
}

async function restoreBackup(
  repository: SavingsRepository,
  imported: BackupSnapshot,
  kind: 'restore-overwrite' | 'restore-merge',
  now: string,
  conflictResolvedCount = 0,
  duplicateCount = 0,
  restoreExceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
): Promise<RestoreResult> {
  validateBackupSnapshot(imported)
  const local = await readBackupSnapshot(repository)
  const id = createUuid()
  const rollbackArtifactId = createUuid()
  const undoUntil = new Date(Date.parse(now) + RESTORE_UNDO_MS).toISOString()
  const key = await getOrCreateDeviceBackupKey(repository, now)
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
  const inProgress: BackupOperationRecord = {
    id,
    kind,
    occurredAt: now,
    appVersion: CURRENT_APP_VERSION,
    status: 'in-progress',
    rollbackArtifactId,
  }
  await repository.commit([
    { type: 'put', store: 'backupArtifacts', value: rollbackArtifact },
    { type: 'put', store: 'backupOperations', value: inProgress },
  ])
  try {
    const protectedSnapshot = protectPermanentDeletions(
      local,
      imported,
      now,
      restoreExceptions,
    )
    validateBackupSnapshot(protectedSnapshot)
    const finalBalance = getSavingsBalance(protectedSnapshot.savingsLedger)
    const success: BackupOperationRecord = {
      ...inProgress,
      status: 'success',
      occurredAt: now,
      processedCounts: countSnapshotForRestore(protectedSnapshot),
      rollbackArtifactId,
      undoAvailableUntil: undoUntil,
    }
    const operations = await snapshotReplaceOperations(repository, protectedSnapshot)
    operations.push(
      { type: 'put', store: 'backupOperations', value: success },
      { type: 'put', store: 'backupArtifacts', value: rollbackArtifact },
    )
    await repository.commit(operations)
    return {
      addedCount: countRecordDifference(local, protectedSnapshot),
      changedCount: countChangedRecords(local, protectedSnapshot),
      conflictResolvedCount,
      duplicateCount,
      finalBalanceWon: finalBalance,
      validationPassed: true,
      undoUntil,
      rollbackArtifactId,
    }
  } catch (error) {
    const failed: BackupOperationRecord = {
      ...inProgress,
      status: 'failed',
      occurredAt: now,
      error: message(error),
    }
    const errorRecord: ErrorLogRecord = {
      id: createUuid(),
      operation: kind,
      occurredAt: now,
      message: message(error),
    }
    try {
      await repository.commit([
        { type: 'delete', store: 'backupArtifacts', id: rollbackArtifactId },
        { type: 'put', store: 'backupOperations', value: failed },
        { type: 'put', store: 'errorLogs', value: errorRecord },
      ])
    } catch (recordingError) {
      throw new Error(
        `복원 실패: ${message(error)}. 오류 이력 저장도 실패했습니다: ${message(recordingError)}`,
      )
    }
    throw error
  }
}

async function snapshotReplaceOperations(
  repository: SavingsRepository,
  snapshot: BackupSnapshot,
): Promise<StorageOperation[]> {
  const operations: StorageOperation[] = []
  for (const store of BACKUP_DATA_STORES) {
    for (const { id } of await repository.list(store)) {
      operations.push(deleteRecord(store, id))
    }
    for (const value of snapshot[store]) {
      operations.push(putRecord(store, value))
    }
  }
  return operations
}

function protectPermanentDeletions(
  local: BackupSnapshot,
  imported: BackupSnapshot,
  now: string,
  restoreExceptions: RestoreDeletionExceptions,
): BackupSnapshot {
  const snapshot = { ...imported } as BackupSnapshot
  const tombstones = mergeTombstones(
    local.permanentDeletionIds,
    imported.permanentDeletionIds,
  )
  for (const targetId of restoreExceptions.expenseIds) {
    const index = tombstones.findIndex(
      (record) => record.store === 'expenses' && record.targetId === targetId,
    )
    if (index < 0) {
      throw new Error(`복원 예외를 승인한 거래 ${targetId}의 영구 삭제 기록이 없습니다.`)
    }
    tombstones[index] = { ...tombstones[index], restorationExceptionAt: now }
  }
  const blocked = blockedTombstones(tombstones, restoreExceptions.expenseIds)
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

  if (restoreExceptions.expenseIds.size) {
    let restoredState = {
      budgetRules: snapshot.budgetRules,
      expenses: snapshot.expenses,
      savingsLedger: snapshot.savingsLedger,
      settlements: snapshot.settlements,
      overdrafts: snapshot.overdrafts,
      wishlist: snapshot.wishlist,
    }
    const restoredEvents = new Map(snapshot.expenseDeletionEvents.map((event) => [event.id, event]))
    for (const expenseId of restoreExceptions.expenseIds) {
      const expense = restoredState.expenses.find(({ id }) => id === expenseId)
      if (!expense) throw new Error(`복원 대상으로 선택한 거래 ${expenseId}를 찾지 못했습니다.`)
      if (expense.deletedAt) {
        restoredState = restoreExpense(restoredState, expenseId, now, createUuid)
        const restored = restoredState.expenses.find(({ id }) => id === expenseId)
        if (restored?.deletionCycleId && restored.permanentDeletionDueAt) {
          const event = {
            id: `expense-deletion:${restored.deletionCycleId}:restored-from-backup`,
            targetId: expenseId,
            deletionCycleId: restored.deletionCycleId,
            type: 'restored-from-backup' as const,
            occurredAt: now,
            dueAt: restored.permanentDeletionDueAt,
            reason: 'user-approved-backup-restore',
          }
          restoredEvents.set(event.id, event)
        }
      } else {
        const cycleId = `restored-backup:${expenseId}:${now}`
        const event = {
          id: `expense-deletion:${cycleId}:restored-from-backup`,
          targetId: expenseId,
          deletionCycleId: cycleId,
          type: 'restored-from-backup' as const,
          occurredAt: now,
          reason: 'user-approved-backup-restore',
        }
        restoredEvents.set(event.id, event)
      }
    }
    Object.assign(snapshot, restoredState, { expenseDeletionEvents: [...restoredEvents.values()] })
  }
  return snapshot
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
  restoreExpenseIds: ReadonlySet<string>,
): Set<string> {
  return new Set(
    tombstones
      .filter(
        (record) =>
          !(record.store === 'expenses' && restoreExpenseIds.has(record.targetId)),
      )
      .map((record) => `${record.store}:${record.targetId}`),
  )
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
