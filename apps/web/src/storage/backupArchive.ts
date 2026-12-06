import type {
  BackupDataStore,
  BackupDeviceKey,
  BackupPreferences,
  BackupArtifact,
  RepositoryRecordMap,
} from '../domain/models'
import { calculateLedgerBalances } from '../domain/finance/ledger'
import { assertUuid } from '../domain/finance/ids'
import { validateCancellationWishlist, validateRefundLedger } from '../domain/finance/purchaseRefunds'
import { oneKstCalendarYearAfter } from '../domain/finance/dates'
import {
  BACKUP_DATA_STRUCTURE_ID,
  BACKUP_SCHEMA_STORES,
  CURRENT_BACKUP_SCHEMA_VERSION,
  BackupMigrationError,
  migrateBackupData,
  snapshotForCurrentBackup,
} from './backupMigrations'
import { RevisionConflictError, type SavingsRepository } from './repository'
import {
  PREVIEW_ONLY_SCHEMA_VERSION, SCHEMA_9_RESTORE_BLOCKED, migrateSchema8OperationForPreview,
  validateSchema8Operations, validateSchema9Operations,
} from './backupSchema9'

export const BACKUP_DATA_STORES = BACKUP_SCHEMA_STORES
export const CURRENT_APP_VERSION = '0.0.0'
export const CURRENT_BACKUP_FORMAT_VERSION = 1
export { CURRENT_BACKUP_SCHEMA_VERSION } from './backupMigrations'

export type BackupSnapshot = {
  [K in BackupDataStore]: RepositoryRecordMap[K][]
}

export interface BackupPreview {
  createdAt: string
  appVersion: string
  currentAppVersion: string
  formatVersion: number
  sourceSchemaVersion: number
  schemaVersion: number
  dataStructureId: string
  includedData: readonly BackupDataStore[]
  migrationRequired: boolean
  migrationSteps: string[]
  defaultsApplied: string[]
  countsBefore: Partial<Record<BackupDataStore, number>>
  countsAfter: Partial<Record<BackupDataStore, number>>
  compressed: boolean
  encrypted: boolean
  encryption: 'none' | 'password' | 'device'
  sizeBytes: number
  includedCounts: Partial<Record<BackupDataStore, number>>
  expenseSamples: BackupSnapshot['expenses']
  savingsSamples: BackupSnapshot['savingsLedger']
  snapshot: BackupSnapshot
  schema9Snapshot: BackupSnapshot
  schema9MigrationSteps: string[]
  storageTrust: 'portable-imported'
  referenceWarnings: string[]
  integrity: 'valid'
}

export type BackupEncryption =
  | { kind: 'none' }
  | { kind: 'password'; password: string }
  | { kind: 'device'; key: CryptoKey }

export interface CreateBackupOptions {
  compressed: boolean
  encryption: BackupEncryption
  createdAt: string
  appVersion?: string
}

interface BackupPayload {
  format: 'haru-savings-data'
  formatVersion: 1
  schemaVersion?: number
  dataStructureId?: string
  includedData?: readonly BackupDataStore[]
  createdAt: string
  appVersion: string
  data: BackupSnapshot
  sha256: string
}

interface BackupEnvelope {
  format: 'haru-savings-backup'
  formatVersion: 1
  schemaVersion?: number
  dataStructureId?: string
  includedData?: readonly string[]
  createdAt: string
  appVersion: string
  compressed: boolean
  encrypted: boolean
  encryption: 'none' | 'password' | 'device'
  salt?: string
  iv?: string
  content: string
}

export async function readBackupSnapshot(
  repository: SavingsRepository,
): Promise<BackupSnapshot> {
  const { records, revision } = await repository.readSnapshot(BACKUP_DATA_STORES)
  snapshotRevisions.set(records, revision)
  snapshotRepositories.set(records, repository)
  return records
}

const snapshotRevisions = new WeakMap<BackupSnapshot, number>()
const snapshotRepositories = new WeakMap<BackupSnapshot, SavingsRepository>()

export function backupSnapshotRevision(snapshot: BackupSnapshot): number | undefined {
  return snapshotRevisions.get(snapshot)
}

export function backupSnapshotRepository(snapshot: BackupSnapshot): SavingsRepository | undefined {
  return snapshotRepositories.get(snapshot)
}

export async function createBackupContent(
  snapshot: BackupSnapshot,
  options: CreateBackupOptions,
): Promise<string> {
  const normalizedSnapshot = snapshotForCurrentBackup(snapshot)
  validateBackupSnapshot(normalizedSnapshot)
  const appVersion = options.appVersion ?? CURRENT_APP_VERSION
  const dataMetadata = {
    schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
    dataStructureId: BACKUP_DATA_STRUCTURE_ID,
    includedData: BACKUP_DATA_STORES,
    data: normalizedSnapshot,
  }
  const hash = await sha256(new TextEncoder().encode(JSON.stringify(dataMetadata)))
  const payload: BackupPayload = {
    format: 'haru-savings-data',
    formatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    ...dataMetadata,
    createdAt: options.createdAt,
    appVersion,
    sha256: hash,
  }
  let bytes = new TextEncoder().encode(JSON.stringify(payload))
  if (options.compressed) bytes = await transformBytes(bytes, 'gzip', true)

  let salt: Uint8Array | undefined
  let iv: Uint8Array | undefined
  if (options.encryption.kind !== 'none') {
    iv = crypto.getRandomValues(new Uint8Array(12))
    let key: CryptoKey
    if (options.encryption.kind === 'password') {
      if (options.encryption.password.length < 8) {
        throw new Error('암호화 비밀번호는 8자 이상이어야 합니다.')
      }
      salt = crypto.getRandomValues(new Uint8Array(16))
      key = await derivePasswordKey(options.encryption.password, salt)
    } else {
      key = options.encryption.key
    }
    bytes = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 }, key, toArrayBuffer(bytes)),
    )
  }

  const envelope: BackupEnvelope = {
    format: 'haru-savings-backup',
    formatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
    dataStructureId: BACKUP_DATA_STRUCTURE_ID,
    includedData: BACKUP_DATA_STORES,
    createdAt: options.createdAt,
    appVersion,
    compressed: options.compressed,
    encrypted: options.encryption.kind !== 'none',
    encryption: options.encryption.kind,
    salt: salt ? encodeBase64(salt) : undefined,
    iv: iv ? encodeBase64(iv) : undefined,
    content: encodeBase64(bytes),
  }
  return JSON.stringify(envelope)
}

export async function previewBackupContent(
  content: string,
  password?: string,
  deviceKey?: CryptoKey,
): Promise<BackupPreview> {
  let parsedEnvelope: unknown
  try {
    parsedEnvelope = JSON.parse(content)
  } catch {
    throw new Error('백업 파일이 올바른 JSON 형식이 아닙니다.')
  }
  const envelope = validateEnvelope(parsedEnvelope)
  let bytes = decodeBase64(envelope.content)

  if (envelope.encrypted) {
    const iv = envelope.iv ? decodeBase64(envelope.iv) : undefined
    if (!iv) throw new Error('암호화 백업의 초기화 벡터가 없습니다.')
    try {
      let key: CryptoKey
      if (envelope.encryption === 'password') {
        if (!password) throw new Error('복원 비밀번호를 입력해 주세요.')
        const salt = envelope.salt ? decodeBase64(envelope.salt) : undefined
        if (!salt) throw new Error('암호화 백업의 키 유도 정보가 없습니다.')
        key = await derivePasswordKey(password, salt)
      } else {
        if (!deviceKey) {
          throw new Error('자동 백업은 생성한 이 기기의 브라우저 저장소에서만 복원할 수 있습니다.')
        }
        key = deviceKey
      }
      bytes = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 },
          key,
          toArrayBuffer(bytes),
        ),
      )
    } catch (error) {
      if (error instanceof Error && error.message.includes('입력')) throw error
      if (error instanceof Error && error.message.includes('기기')) throw error
      throw new Error('비밀번호가 틀렸거나 백업 파일이 손상되었습니다.')
    }
  }

  if (envelope.compressed) {
    try {
      bytes = await transformBytes(bytes, 'gzip', false)
    } catch {
      throw new Error('압축된 백업을 해제하지 못했습니다. 파일이 손상되었을 수 있습니다.')
    }
  }

  let payloadValue: unknown
  try {
    payloadValue = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new Error('백업 데이터가 손상되었거나 올바른 UTF-8 JSON이 아닙니다.')
  }
  const payload = validatePayload(payloadValue)
  if (
    (envelope.schemaVersion !== undefined &&
      envelope.schemaVersion !== payload.schemaVersion) ||
    (envelope.dataStructureId !== undefined &&
      envelope.dataStructureId !== payload.dataStructureId) ||
    (envelope.includedData !== undefined &&
      JSON.stringify(envelope.includedData) !== JSON.stringify(payload.includedData)) ||
    envelope.createdAt !== payload.createdAt ||
    envelope.appVersion !== payload.appVersion
  ) {
    throw new Error('백업 파일의 헤더와 데이터 버전 정보가 일치하지 않습니다.')
  }
  if (
    payload.schemaVersion !== undefined &&
      payload.schemaVersion > PREVIEW_ONLY_SCHEMA_VERSION
  ) {
    throw new BackupMigrationError(
      `백업 스키마 ${payload.schemaVersion}은 현재 버전 ${CURRENT_BACKUP_SCHEMA_VERSION}보다 새 버전입니다. 최신 앱에서 복원해 주세요.`,
      payload.schemaVersion,
    )
  }
  const integrityData = payload.schemaVersion !== undefined && payload.schemaVersion >= 5
    ? {
        schemaVersion: payload.schemaVersion,
        dataStructureId: payload.dataStructureId,
        includedData: payload.includedData,
        data: payload.data,
      }
    : payload.data
  const expectedHash = await sha256(new TextEncoder().encode(JSON.stringify(integrityData)))
  const legacyMetadataHash = payload.schemaVersion !== undefined && payload.schemaVersion < 5 &&
    payload.dataStructureId !== undefined && payload.includedData !== undefined
    ? await sha256(new TextEncoder().encode(JSON.stringify({
        schemaVersion: payload.schemaVersion,
        dataStructureId: payload.dataStructureId,
        includedData: payload.includedData,
        data: payload.data,
      })))
    : undefined
  if (payload.sha256 !== expectedHash && payload.sha256 !== legacyMetadataHash) {
    throw new Error('백업 데이터 무결성 검사에 실패했습니다.')
  }
  if (payload.schemaVersion === 8 || payload.schemaVersion === PREVIEW_ONLY_SCHEMA_VERSION) {
    if (payload.dataStructureId !== BACKUP_DATA_STRUCTURE_ID ||
        JSON.stringify(payload.includedData) !== JSON.stringify(BACKUP_DATA_STORES) ||
        !isRecord(payload.data)) {
      throw new Error('백업의 데이터 구조 또는 포함 항목 명세가 올바르지 않습니다.')
    }
    if (payload.schemaVersion === 8) validateSchema8Operations(payload.data.financeOperations)
    else validateSchema9Operations(payload.data.financeOperations)
    const operationIds = new Set(payload.data.financeOperations.map(({ id }) => id))
    for (const store of BACKUP_DATA_STORES) {
      if (store === 'financeOperations') continue
      const entries: unknown = payload.data[store]
      if (!Array.isArray(entries)) throw new Error(`백업 데이터 '${store}'가 없습니다.`)
      for (const entry of entries) {
        if (isRecord(entry) && typeof entry.id === 'string' && operationIds.has(entry.id)) {
          throw new Error(`백업 전체에 중복 UUID ${entry.id}가 있습니다.`)
        }
      }
    }
    const validationData = { ...payload.data, financeOperations: [] }
    const validation = migrateBackupData({
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      formatVersion: payload.formatVersion,
      dataStructureId: payload.dataStructureId,
      includedData: payload.includedData,
      data: validationData,
    })
    validateBackupSnapshot(validation.snapshot)
    const snapshot = {
      ...payload.data,
      financeOperations: payload.schemaVersion === 8
        ? payload.data.financeOperations.map(migrateSchema8OperationForPreview)
        : payload.data.financeOperations,
      __schema9PreviewOnly: true,
    }
    validateSchema9Operations(snapshot.financeOperations)
    const referenceWarnings: string[] = []
    const recordIdsByStore = new Map(BACKUP_DATA_STORES.map((store) =>
      [store, new Set(snapshot[store].map(({ id }) => id))] as const,
    ))
    for (const operation of snapshot.financeOperations) {
      const references = operation.legacySchema8?.result?.records ?? operation.result?.records ?? []
      for (const reference of references) {
        const present = recordIdsByStore.get(reference.store)?.has(reference.id) ?? false
        const deleted = 'change' in reference && reference.change === 'deleted'
        if (present === deleted) {
          referenceWarnings.push(`작업 ${operation.id}의 기록 ${reference.id}은 현재 스냅샷과 대조가 필요합니다.`)
        }
      }
    }
    for (const entry of snapshot.savingsLedger) {
      if (!isRecord(entry) || entry.operationId === undefined) continue
      if (typeof entry.operationId !== 'string') throw new Error('저축 거래의 작업 ID가 올바르지 않습니다.')
      assertUuid(entry.operationId)
      if (!operationIds.has(entry.operationId)) {
        referenceWarnings.push(`저축 거래 ${entry.id}의 작업 ${entry.operationId}을 확인할 수 없습니다.`)
      }
    }
    const counts = countSnapshot(snapshot)
    return {
      createdAt: payload.createdAt, appVersion: payload.appVersion,
      currentAppVersion: CURRENT_APP_VERSION, formatVersion: envelope.formatVersion,
      sourceSchemaVersion: payload.schemaVersion, schemaVersion: PREVIEW_ONLY_SCHEMA_VERSION,
      dataStructureId: BACKUP_DATA_STRUCTURE_ID, includedData: BACKUP_DATA_STORES,
      migrationRequired: payload.schemaVersion === 8,
      migrationSteps: payload.schemaVersion === 8 ? ['v8 → v9: 금융 작업을 확인 필요 증거로 변환'] : [],
      schema9MigrationSteps: payload.schemaVersion === 8 ? ['v8 → v9: 금융 작업을 확인 필요 증거로 변환'] : [],
      defaultsApplied: [],
      countsBefore: counts, countsAfter: counts, includedCounts: counts,
      compressed: envelope.compressed, encrypted: envelope.encrypted, encryption: envelope.encryption,
      sizeBytes: new TextEncoder().encode(content).byteLength,
      expenseSamples: snapshot.expenses.slice(0, 5), savingsSamples: snapshot.savingsLedger.slice(0, 5),
      snapshot, schema9Snapshot: snapshot, storageTrust: 'portable-imported', referenceWarnings, integrity: 'valid',
    }
  }
  const migration = migrateBackupData({
    schemaVersion: payload.schemaVersion,
    formatVersion: payload.formatVersion,
    dataStructureId: payload.dataStructureId,
    includedData: payload.includedData,
    data: payload.data,
  })
  validateBackupSnapshot(migration.snapshot)
  const schema8Snapshot = {
    ...migration.snapshot,
    financeOperations: migration.snapshot.financeOperations.map((operation) => ({ ...operation })),
  }
  validateSchema8Operations(schema8Snapshot.financeOperations)
  const schema9Snapshot = {
    ...schema8Snapshot,
    financeOperations: schema8Snapshot.financeOperations.map(migrateSchema8OperationForPreview),
    __schema9PreviewOnly: true,
  }
  validateSchema9Operations(schema9Snapshot.financeOperations)

  return {
    createdAt: payload.createdAt,
    appVersion: payload.appVersion,
    currentAppVersion: CURRENT_APP_VERSION,
    formatVersion: envelope.formatVersion,
    sourceSchemaVersion: migration.sourceSchemaVersion,
    schemaVersion: migration.schemaVersion,
    dataStructureId: migration.dataStructureId,
    includedData: migration.includedData,
    migrationRequired: migration.migrationSteps.length > 0,
    migrationSteps: migration.migrationSteps,
    defaultsApplied: migration.defaultsApplied,
    countsBefore: migration.countsBefore,
    countsAfter: migration.countsAfter,
    compressed: envelope.compressed,
    encrypted: envelope.encrypted,
    encryption: envelope.encryption,
    sizeBytes: new TextEncoder().encode(content).byteLength,
    includedCounts: countSnapshot(migration.snapshot),
    expenseSamples: migration.snapshot.expenses.slice(0, 5),
    savingsSamples: migration.snapshot.savingsLedger.slice(0, 5),
    snapshot: migration.snapshot,
    schema9Snapshot,
    schema9MigrationSteps: [
      ...migration.migrationSteps,
      'v7 → v8: 기존 금융 작업 필드 보존',
      'v8 → v9: 금융 작업을 확인 필요 증거로 변환',
    ],
    storageTrust: 'portable-imported',
    referenceWarnings: [],
    integrity: 'valid',
  }
}

export async function getOrCreateDeviceBackupKey(
  repository: SavingsRepository,
  createdAt: string,
): Promise<CryptoKey> {
  let key: CryptoKey | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    const { records, revision } = await repository.readSnapshot(['deviceKeys'])
    const existing = records.deviceKeys.find(({ id }) => id === 'automatic-backup-key')
    if (existing) return existing.key
    key ??= await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    const record: BackupDeviceKey = { id: 'automatic-backup-key', key, createdAt }
    try {
      await repository.commitIfRevision([{ type: 'put', store: 'deviceKeys', value: record }], revision)
      return key
    } catch (error) {
      if (!(error instanceof RevisionConflictError) || attempt === 2) throw error
    }
  }
  throw new Error('기기 백업 키를 만들지 못했습니다.')
}

export function createBackupArtifact(
  content: string,
  options: {
    id: string
    kind: BackupArtifact['kind']
    fileName: string
    createdAt: string
    appVersion?: string
    compressed: boolean
    encryption: BackupEncryption['kind']
    snapshot: BackupSnapshot
    scheduledDate?: string
    expiresAt?: string
    restoreOperationId?: string
  },
): BackupArtifact {
  return {
    id: options.id,
    kind: options.kind,
    fileName: options.fileName,
    createdAt: options.createdAt,
    appVersion: options.appVersion ?? CURRENT_APP_VERSION,
    compressed: options.compressed,
    encrypted: options.encryption !== 'none',
    sizeBytes: new TextEncoder().encode(content).byteLength,
    includedCounts: countSnapshot(options.snapshot),
    content,
    formatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
    status: 'ready',
    scheduledDate: options.scheduledDate,
    expiresAt: options.expiresAt,
    restoreOperationId: options.restoreOperationId,
  }
}

export function backupFileName(
  date: Date,
  compressed: boolean,
  encrypted: boolean,
): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '00'
  const base = `하루저금_${value('year')}${value('month')}${value('day')}_${value('hour')}${value('minute')}${value('second')}.json`
  return `${base}${compressed ? '.gz' : ''}${encrypted ? '.enc' : ''}`
}

export function normalizeBackupFileName(
  value: string,
  compressed: boolean,
  encrypted: boolean,
): string {
  const safe = value.trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\0/g, '')
  const base = safe.replace(/(\.json)?(\.gz)?(\.enc)?$/i, '').trim()
  if (!base) throw new Error('백업 파일명을 입력해 주세요.')
  return `${base}.json${compressed ? '.gz' : ''}${encrypted ? '.enc' : ''}`
}

export interface BackupFileGateway {
  save(fileName: string, content: string, contentType: string): Promise<void>
  read(file: File): Promise<string>
}

interface SaveFileHandle {
  createWritable(): Promise<{
    write(data: Blob): Promise<void>
    close(): Promise<void>
  }>
}

interface WindowWithSavePicker extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{ description: string; accept: Record<string, string[]> }>
  }) => Promise<SaveFileHandle>
}

export class BrowserBackupFileGateway implements BackupFileGateway {
  async save(fileName: string, content: string, contentType: string): Promise<void> {
    const showSaveFilePicker = (window as WindowWithSavePicker).showSaveFilePicker
    if (showSaveFilePicker) {
      const handle = await showSaveFilePicker.call(window, {
        suggestedName: fileName,
        types: [{
          description: contentType.startsWith('text/csv') ? 'CSV file' : 'JSON backup',
          accept: { [contentType.split(';')[0]]: [fileName.slice(fileName.lastIndexOf('.'))] },
        }],
      })
      const writable = await handle.createWritable()
      await writable.write(new Blob([content], { type: contentType }))
      await writable.close()
      return
    }

    const url = URL.createObjectURL(new Blob([content], { type: contentType }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  read(file: File): Promise<string> {
    return file.text()
  }
}

export function countSnapshot(
  snapshot: BackupSnapshot,
): Partial<Record<BackupDataStore, number>> {
  return Object.fromEntries(
    BACKUP_DATA_STORES.map((store) => [store, snapshot[store].length]),
  ) as Partial<Record<BackupDataStore, number>>
}

export function validateBackupSnapshot(value: unknown): asserts value is BackupSnapshot {
  if (!isRecord(value)) throw new Error('백업에 데이터 목록이 없습니다.')
  if (value.__schema9PreviewOnly !== undefined) throw new Error(SCHEMA_9_RESTORE_BLOCKED)
  const globalIds = new Set<string>()
  for (const store of BACKUP_DATA_STORES) {
    const records = value[store]
    if (!Array.isArray(records)) throw new Error(`백업 데이터 '${store}'가 없습니다.`)
    const storeIds = new Set<string>()
    for (const item of records) {
      if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) {
        throw new Error(`백업 데이터 '${store}'에 유효하지 않은 ID가 있습니다.`)
      }
      if (storeIds.has(item.id)) {
        throw new Error(`백업 데이터 '${store}'에 중복 ID ${item.id}가 있습니다.`)
      }
      storeIds.add(item.id)
      if (globalIds.has(item.id)) {
        throw new Error(`백업 전체에 중복 UUID ${item.id}가 있습니다.`)
      }
      globalIds.add(item.id)
    }
  }
  const snapshot = value as unknown as BackupSnapshot
  for (const operation of snapshot.financeOperations) {
    if (
      !isRecord(operation) ||
      Object.keys(operation).some((key) => !['id', 'requestSalt', 'requestDigest', 'status', 'createdAt', 'result', 'resultNeedsReview'].includes(key)) ||
      typeof operation.requestSalt !== 'string' ||
      !/^[0-9a-f]{64}$/.test(operation.requestDigest) ||
      !Number.isFinite(Date.parse(operation.createdAt)) ||
      (operation.resultNeedsReview !== undefined && typeof operation.resultNeedsReview !== 'boolean') ||
      (operation.status !== 'pending' && operation.status !== 'completed') ||
      (operation.status === 'pending' && (operation.result !== undefined || operation.resultNeedsReview !== undefined)) ||
      (operation.status === 'completed' && (
        !isRecord(operation.result) ||
        Object.keys(operation.result).some((key) => !['balanceWon', 'records'].includes(key)) ||
        !Number.isSafeInteger(operation.result.balanceWon) ||
        !Array.isArray(operation.result.records) ||
        operation.result.records.some((entry) =>
          !isRecord(entry) ||
          Object.keys(entry).some((key) => !['store', 'id'].includes(key)) ||
          !['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'].includes(String(entry.store)) ||
          typeof entry.id !== 'string' || entry.id.length === 0)
      ))
    ) {
      throw new Error(`금융 작업 ${operation.id}의 이력이 올바르지 않습니다.`)
    }
    assertUuid(operation.id)
    assertUuid(operation.requestSalt)
  }
  const tombstoneTargets = new Set<string>()
  for (const tombstone of snapshot.permanentDeletionIds) {
    const target = `${tombstone.store}:${tombstone.targetId}`
    if (tombstoneTargets.has(target)) {
      throw new Error(`영구 삭제 ID ${target}가 중복되어 있습니다.`)
    }
    tombstoneTargets.add(target)
  }
  for (const expense of snapshot.expenses) {
    if (!expense.deletedAt) {
      if (
        expense.permanentDeletionDueAt ||
        expense.deletionCycleId ||
        expense.deletionReason ||
        expense.permanentDeletionCancelledAt
      ) {
        throw new Error(`지출 ${expense.id}의 삭제 수명주기 상태가 일치하지 않습니다.`)
      }
      continue
    }
    if (
      !expense.permanentDeletionDueAt ||
      !expense.deletionCycleId ||
      !expense.deletionReason ||
      Date.parse(expense.permanentDeletionDueAt) !==
        Date.parse(oneKstCalendarYearAfter(expense.deletedAt))
    ) {
      throw new Error(`지출 ${expense.id}의 영구 삭제 예정일이 올바르지 않습니다.`)
    }
  }
  const deletionEventIds = new Set<string>()
  for (const event of snapshot.expenseDeletionEvents) {
    const dueAtRequired = event.type !== 'restored-from-backup'
    if (
      !event.targetId ||
      !event.deletionCycleId ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      (dueAtRequired && !event.dueAt) ||
      (event.dueAt !== undefined && !Number.isFinite(Date.parse(event.dueAt))) ||
      deletionEventIds.has(event.id)
    ) {
      throw new Error(`거래 삭제 이력 ${event.id}가 올바르지 않습니다.`)
    }
    deletionEventIds.add(event.id)
  }
  for (const audit of snapshot.financialDeletionAudits) {
    if (
      !Number.isSafeInteger(audit.amountWon) ||
      audit.amountWon < 0 ||
      !Number.isFinite(Date.parse(audit.occurredAt)) ||
      !Number.isFinite(Date.parse(audit.deletedAt)) ||
      !Number.isFinite(Date.parse(audit.dueAt)) ||
      !tombstoneTargets.has(`expenses:${audit.targetId}`)
    ) {
      throw new Error(`금융 삭제 감사 기록 ${audit.id}가 올바르지 않습니다.`)
    }
  }
  const expenseIds = new Set(snapshot.expenses.map(({ id }) => id))
  const settlementIds = new Set(snapshot.settlements.map(({ id }) => id))
  const ledgerIds = new Set(snapshot.savingsLedger.map(({ id }) => id))
  for (const event of snapshot.expenseDeletionEvents) {
    if (
      !expenseIds.has(event.targetId) &&
      !tombstoneTargets.has(`expenses:${event.targetId}`)
    ) {
      throw new Error(`거래 삭제 이력 ${event.id}의 원본 거래나 영구 삭제 ID가 없습니다.`)
    }
  }
  for (const audit of snapshot.financialDeletionAudits) {
    if (
      audit.settlementIds.some((id) => !settlementIds.has(id)) ||
      audit.linkedLedgerEntryIds.some((id) => !ledgerIds.has(id))
    ) {
      throw new Error(`금융 삭제 감사 기록 ${audit.id}의 장부 연결이 끊겼습니다.`)
    }
  }
  for (const expense of snapshot.expenses) {
    if (!Number.isSafeInteger(expense.amountWon) || expense.amountWon < 0) {
      throw new Error(`지출 ${expense.id}의 금액이 올바르지 않습니다.`)
    }
  }
  for (const rule of snapshot.budgetRules) {
    if (!Number.isSafeInteger(rule.amountWon) || rule.amountWon < 0) {
      throw new Error(`예산 ${rule.id}의 금액이 올바르지 않습니다.`)
    }
  }
  calculateLedgerBalances(snapshot.savingsLedger)
  validateRefundLedger(snapshot.savingsLedger)
  validateCancellationWishlist(snapshot.savingsLedger, snapshot.wishlist)
  for (const entry of snapshot.savingsLedger) {
    if (entry.wishlistPurchase === undefined) continue
    const link = entry.wishlistPurchase
    if (
      entry.kind !== 'wishlist-purchase' ||
      !isRecord(link) ||
      typeof link.itemId !== 'string' || !link.itemId ||
      !Number.isSafeInteger(link.sequence) || link.sequence < 0 ||
      (link.previousItemId !== undefined && (typeof link.previousItemId !== 'string' || !link.previousItemId)) ||
      (link.nextItemId !== undefined && (typeof link.nextItemId !== 'string' || !link.nextItemId)) ||
      link.previousItemId === link.itemId ||
      link.nextItemId === link.itemId ||
      (link.previousItemId !== undefined && link.previousItemId === link.nextItemId)
    ) {
      throw new Error(`위시 구매 ${entry.id}의 항목 또는 순서 정보가 올바르지 않습니다.`)
    }
  }

  const settlementsByDate = new Set<string>()
  for (const settlement of snapshot.settlements) {
    if (settlementsByDate.has(settlement.date)) {
      throw new Error(`정산 날짜 ${settlement.date}가 중복되어 있습니다.`)
    }
    settlementsByDate.add(settlement.date)
    if (settlement.surplusEntryId && !ledgerIds.has(settlement.surplusEntryId)) {
      throw new Error(`정산 ${settlement.id}의 저축 거래 연결이 끊겼습니다.`)
    }
  }
  for (const overdraft of snapshot.overdrafts) {
    if (!settlementIds.has(overdraft.settlementId)) {
      throw new Error(`초과 기록 ${overdraft.id}의 정산 연결이 끊겼습니다.`)
    }
    if (overdraft.settlementEntryId && !ledgerIds.has(overdraft.settlementEntryId)) {
      throw new Error(`초과 기록 ${overdraft.id}의 거래 연결이 끊겼습니다.`)
    }
  }
}

export function backupPreferencesWithDefaults(
  preferences: BackupPreferences | undefined,
): BackupPreferences {
  return {
    automaticEnabled: true,
    retentionCount: 30,
    retentionDays: 30,
    retryIntervalMinutes: 60,
    automaticBackupFailures: 0,
    preferredCompressed: true,
    preferredEncrypted: true,
    ...preferences,
  }
}

async function derivePasswordKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations: 310_000 },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes)),
  )
  return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
}

async function transformBytes(
  bytes: Uint8Array,
  format: 'gzip',
  compress: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
  const Constructor = compress ? CompressionStream : DecompressionStream
  if (typeof Constructor === 'undefined') {
    throw new Error('이 브라우저는 표준 gzip 압축 기능을 지원하지 않습니다.')
  }
  const transform = new Constructor(format)
  const reader = transform.readable.getReader()
  const chunks: Uint8Array[] = []
  let totalSize = 0
  const readAll = (async () => {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      chunks.push(value)
      totalSize += value.byteLength
    }
  })()
  const writer = transform.writable.getWriter()
  await writer.write(new Uint8Array(toArrayBuffer(bytes)))
  await writer.close()
  await readAll
  const result = new Uint8Array(new ArrayBuffer(totalSize))
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function validateEnvelope(value: unknown): BackupEnvelope {
  if (
    !isRecord(value) ||
    value.format !== 'haru-savings-backup' ||
    value.formatVersion !== CURRENT_BACKUP_FORMAT_VERSION ||
    (value.schemaVersion !== undefined &&
      (!Number.isSafeInteger(value.schemaVersion) || Number(value.schemaVersion) < 1)) ||
    (value.dataStructureId !== undefined && typeof value.dataStructureId !== 'string') ||
    (value.includedData !== undefined &&
      (!Array.isArray(value.includedData) ||
        !value.includedData.every((store) => typeof store === 'string'))) ||
    typeof value.createdAt !== 'string' ||
    typeof value.appVersion !== 'string' ||
    typeof value.compressed !== 'boolean' ||
    typeof value.encrypted !== 'boolean' ||
    (value.encryption !== 'none' &&
      value.encryption !== 'password' &&
      value.encryption !== 'device') ||
    typeof value.content !== 'string' ||
    value.encrypted !== (value.encryption !== 'none')
  ) {
    throw new Error('지원하지 않거나 손상된 백업 파일입니다.')
  }
  return value as unknown as BackupEnvelope
}

function validatePayload(value: unknown): BackupPayload {
  if (
    !isRecord(value) ||
    value.format !== 'haru-savings-data' ||
    value.formatVersion !== CURRENT_BACKUP_FORMAT_VERSION ||
    (value.schemaVersion !== undefined &&
      (!Number.isSafeInteger(value.schemaVersion) || Number(value.schemaVersion) < 1)) ||
    (value.dataStructureId !== undefined && typeof value.dataStructureId !== 'string') ||
    (value.includedData !== undefined &&
      (!Array.isArray(value.includedData) ||
        !value.includedData.every((store) => typeof store === 'string'))) ||
    typeof value.createdAt !== 'string' ||
    typeof value.appVersion !== 'string' ||
    typeof value.sha256 !== 'string' ||
    !isRecord(value.data)
  ) {
    throw new Error('백업 데이터 버전이 지원되지 않거나 파일이 손상되었습니다.')
  }
  return value as unknown as BackupPayload
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function decodeBase64(value: string): Uint8Array {
  try {
    const binary = atob(value)
    return Uint8Array.from(binary, (character) => character.charCodeAt(0))
  } catch {
    throw new Error('백업의 바이너리 데이터가 손상되었습니다.')
  }
}
