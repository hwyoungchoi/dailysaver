import { createUuid, kstDateKeyFromInstant, previousDateKey } from '../domain/finance'
import type {
  AppSettings,
  BackupArtifact,
  BackupOperationRecord,
  BackupPreferences,
  DateKey,
  ErrorLogRecord,
  StorageOperation,
} from '../domain/models'
import {
  backupFileName,
  backupPreferencesWithDefaults,
  createBackupArtifact,
  createBackupContent,
  CURRENT_APP_VERSION,
  getOrCreateDeviceBackupKey,
  normalizeBackupFileName,
  readBackupSnapshot,
} from './backupArchive'
import type { SavingsRepository } from './repository'

const SETTINGS_ID = 'app-settings'
const AUTOMATIC_BACKUP_HOUR_KST = 3

export interface ManualBackupOptions {
  fileName: string
  compressed: boolean
  password?: string
}

export interface AutomaticBackupResult {
  created: boolean
  scheduledDate?: DateKey
  artifact?: BackupArtifact
}

export async function createManualBackup(
  repository: SavingsRepository,
  options: ManualBackupOptions,
  now: string,
): Promise<BackupArtifact> {
  try {
    return await createManualBackupInternal(repository, options, now)
  } catch (error) {
    const operation: BackupOperationRecord = {
      id: createUuid(),
      kind: 'manual-backup',
      fileName: options.fileName,
      occurredAt: now,
      appVersion: CURRENT_APP_VERSION,
      status: 'failed',
      error: errorMessage(error),
    }
    const errorRecord: ErrorLogRecord = {
      id: createUuid(),
      operation: 'manual-backup',
      occurredAt: now,
      message: errorMessage(error),
    }
    try {
      await repository.commit([
        { type: 'put', store: 'backupOperations', value: operation },
        { type: 'put', store: 'errorLogs', value: errorRecord },
      ])
    } catch (recordingError) {
      throw new Error(
        `수동 백업 실패: ${errorMessage(error)}. 실패 이력을 저장하지 못했습니다: ${errorMessage(recordingError)}`,
      )
    }
    throw error
  }
}

async function createManualBackupInternal(
  repository: SavingsRepository,
  options: ManualBackupOptions,
  now: string,
): Promise<BackupArtifact> {
  const settings = normalizeSettings(await repository.get('settings', SETTINGS_ID))
  const previousPreferences = backupPreferencesWithDefaults(settings.backupPreferences)
  const compressed = options.compressed
  const encrypted = options.password !== undefined
  if (encrypted && options.password!.length < 8) {
    throw new Error('암호화 비밀번호는 8자 이상이어야 합니다.')
  }
  const fileName = normalizeBackupFileName(options.fileName, compressed, encrypted)
  const snapshot = await readBackupSnapshot(repository)
  const nextPreferences: BackupPreferences = {
    ...previousPreferences,
    lastManualBackupAt: now,
    preferredCompressed: compressed,
    preferredEncrypted: encrypted,
  }
  snapshot.settings = snapshot.settings.map((item) =>
    item.id === SETTINGS_ID
      ? { ...item, backupPreferences: nextPreferences }
      : item,
  )
  if (!snapshot.settings.some((item) => item.id === SETTINGS_ID)) {
    snapshot.settings.push({ ...settings, backupPreferences: nextPreferences })
  }
  const content = await createBackupContent(snapshot, {
    compressed,
    encryption: options.password === undefined
      ? { kind: 'none' }
      : { kind: 'password', password: options.password },
    createdAt: now,
    appVersion: CURRENT_APP_VERSION,
  })
  const artifact = createBackupArtifact(content, {
    id: createUuid(),
    kind: 'manual',
    fileName,
    createdAt: now,
    appVersion: CURRENT_APP_VERSION,
    compressed,
    encryption: encrypted ? 'password' : 'none',
    snapshot,
  })
  const operation: BackupOperationRecord = {
    id: createUuid(),
    kind: 'manual-backup',
    fileName,
    occurredAt: now,
    appVersion: CURRENT_APP_VERSION,
    status: 'success',
    sizeBytes: artifact.sizeBytes,
    processedCounts: artifact.includedCounts,
  }
  await repository.commit([
    { type: 'put', store: 'backupArtifacts', value: artifact },
    { type: 'put', store: 'settings', value: { ...settings, backupPreferences: nextPreferences } },
    { type: 'put', store: 'backupOperations', value: operation },
  ])
  return artifact
}

export async function runAutomaticBackupIfDue(
  repository: SavingsRepository,
  now: string,
): Promise<AutomaticBackupResult> {
  const settings = normalizeSettings(await repository.get('settings', SETTINGS_ID))
  const preferences = backupPreferencesWithDefaults(settings.backupPreferences)
  if (!preferences.automaticEnabled) return { created: false }
  const nowDate = new Date(now)
  if (Number.isNaN(nowDate.getTime())) throw new Error('자동 백업 시각이 올바르지 않습니다.')
  const today = kstDateKeyFromInstant(now)
  const localClock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(nowDate)
  const hour = Number(localClock.find(({ type }) => type === 'hour')?.value)
  const minute = Number(localClock.find(({ type }) => type === 'minute')?.value)
  const latestDueDate = hour > AUTOMATIC_BACKUP_HOUR_KST ||
      (hour === AUTOMATIC_BACKUP_HOUR_KST && minute >= 0)
    ? today
    : preferences.lastAutomaticBackupDate
      ? previousDateKey(today)
      : undefined
  if (!latestDueDate || latestDueDate <= (preferences.lastAutomaticBackupDate ?? '0000-00-00')) {
    return { created: false, scheduledDate: latestDueDate }
  }

  const sameJob = preferences.lastAutomaticBackupScheduledDate === latestDueDate
  const failureCount = sameJob ? preferences.automaticBackupFailures : 0
  if (failureCount >= 4) return { created: false, scheduledDate: latestDueDate }
  if (
    sameJob &&
    failureCount > 0 &&
    preferences.lastAutomaticBackupAttemptAt &&
    nowDate.getTime() - Date.parse(preferences.lastAutomaticBackupAttemptAt) <
      preferences.retryIntervalMinutes * 60_000
  ) {
    return { created: false, scheduledDate: latestDueDate }
  }

  try {
    const snapshot = await readBackupSnapshot(repository)
    const key = await getOrCreateDeviceBackupKey(repository, now)
    const content = await createBackupContent(snapshot, {
      compressed: true,
      encryption: { kind: 'device', key },
      createdAt: now,
      appVersion: CURRENT_APP_VERSION,
    })
    const artifact = createBackupArtifact(content, {
      id: createUuid(),
      kind: 'automatic',
      fileName: backupFileName(nowDate, true, true),
      createdAt: now,
      appVersion: CURRENT_APP_VERSION,
      compressed: true,
      encryption: 'device',
      snapshot,
      scheduledDate: latestDueDate,
    })
    const operation: BackupOperationRecord = {
      id: createUuid(),
      kind: 'automatic-backup',
      fileName: artifact.fileName,
      occurredAt: now,
      appVersion: CURRENT_APP_VERSION,
      status: 'success',
      sizeBytes: artifact.sizeBytes,
      processedCounts: artifact.includedCounts,
    }
    const updatedSettings: AppSettings = {
      ...settings,
      backupPreferences: {
        ...preferences,
        lastAutomaticBackupDate: latestDueDate,
        lastAutomaticBackupScheduledDate: latestDueDate,
        lastAutomaticBackupAttemptAt: now,
        automaticBackupFailures: 0,
      },
    }
    const operations: StorageOperation[] = [
      { type: 'put', store: 'backupArtifacts', value: artifact },
      { type: 'put', store: 'settings', value: updatedSettings },
      { type: 'put', store: 'backupOperations', value: operation },
    ]
    operations.push(...await automaticRetentionOperations(repository, artifact, preferences, nowDate))
    await repository.commit(operations)
    return { created: true, scheduledDate: latestDueDate, artifact }
  } catch (error) {
    const nextFailureCount = failureCount + 1
    const failedOperation: BackupOperationRecord = {
      id: createUuid(),
      kind: 'automatic-backup',
      occurredAt: now,
      appVersion: CURRENT_APP_VERSION,
      status: 'failed',
      error: errorMessage(error),
    }
    const errorRecord: ErrorLogRecord = {
      id: createUuid(),
      operation: 'automatic-backup',
      occurredAt: now,
      message: errorMessage(error),
    }
    const updatedSettings: AppSettings = {
      ...settings,
      backupPreferences: {
        ...preferences,
        lastAutomaticBackupScheduledDate: latestDueDate,
        lastAutomaticBackupAttemptAt: now,
        automaticBackupFailures: nextFailureCount,
      },
    }
    try {
      await repository.commit([
        { type: 'put', store: 'settings', value: updatedSettings },
        { type: 'put', store: 'backupOperations', value: failedOperation },
        { type: 'put', store: 'errorLogs', value: errorRecord },
      ])
    } catch (recordingError) {
      throw new Error(
        `자동 백업 실패: ${errorMessage(error)}. 실패 이력도 저장하지 못했습니다: ${errorMessage(recordingError)}`,
      )
    }
    throw new Error(
      `자동 백업에 실패했습니다 (${nextFailureCount}/4회 시도). ${errorMessage(error)}`,
    )
  }
}

export async function deleteBackupArtifacts(
  repository: SavingsRepository,
  ids: readonly string[],
): Promise<void> {
  const all = await repository.list('backupArtifacts')
  const selected = all.filter((artifact) => ids.includes(artifact.id))
  if (selected.some((artifact) => artifact.kind === 'rollback')) {
    throw new Error('복원 취소에 필요한 임시 백업은 직접 삭제할 수 없습니다.')
  }
  await repository.commit(
    selected.map(({ id }) => ({
      type: 'delete' as const,
      store: 'backupArtifacts' as const,
      id,
    })),
  )
}

export async function browserStorageEstimate(): Promise<{
  usageBytes?: number
  quotaBytes?: number
}> {
  if (!navigator.storage?.estimate) return {}
  const estimate = await navigator.storage.estimate()
  return {
    usageBytes: estimate.usage,
    quotaBytes: estimate.quota,
  }
}

async function automaticRetentionOperations(
  repository: SavingsRepository,
  added: BackupArtifact,
  preferences: BackupPreferences,
  now: Date,
): Promise<StorageOperation[]> {
  const automatic = (await repository.list('backupArtifacts'))
    .filter((artifact) => artifact.kind === 'automatic' && artifact.id !== added.id)
    .concat(added)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  const expiresBefore = now.getTime() - preferences.retentionDays * 86_400_000
  const retained = new Set(
    automatic
      .filter((artifact) => Date.parse(artifact.createdAt) >= expiresBefore)
      .slice(0, preferences.retentionCount)
      .map(({ id }) => id),
  )
  return automatic
    .filter(({ id }) => !retained.has(id))
    .map(({ id }) => ({ type: 'delete' as const, store: 'backupArtifacts' as const, id }))
}

function normalizeSettings(settings: AppSettings | undefined): AppSettings {
  return {
    id: SETTINGS_ID,
    theme: 'system',
    fontSize: 'medium',
    ...settings,
    backupPreferences: backupPreferencesWithDefaults(settings?.backupPreferences),
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '알 수 없는 오류'
}
