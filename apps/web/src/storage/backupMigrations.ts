import {
  type AppSettings,
  type BackupDataStore,
  type BackupPreferences,
  type ExpenseDeletionEvent,
  type NotificationPreferences,
  type WidgetPreferences,
} from '../domain/models'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../domain/notifications'
import { oneKstCalendarYearAfter } from '../domain/finance'
import {
  DEFAULT_WIDGET_PREFERENCES,
  normalizeWidgetPreferences,
} from '../domain/widgetPreferences'
import type { BackupSnapshot } from './backupArchive'

export const CURRENT_BACKUP_SCHEMA_VERSION = 7
export const BACKUP_DATA_STRUCTURE_ID = 'haru-savings.finance-snapshot'
export const BACKUP_SCHEMA_STORES: readonly BackupDataStore[] = [
  'settings',
  'budgetRules',
  'expenses',
  'savingsLedger',
  'settlements',
  'overdrafts',
  'wishlist',
  'notifications',
  'backupOperations',
  'errorLogs',
  'permanentDeletionIds',
  'expenseDeletionEvents',
  'financialDeletionAudits',
  'financeOperations',
]
const SCHEMA_4_TO_6_STORES = BACKUP_SCHEMA_STORES.filter((store) => store !== 'financeOperations')
const PREVIOUS_BACKUP_SCHEMA_STORES: readonly BackupDataStore[] = [
  'settings',
  'budgetRules',
  'expenses',
  'savingsLedger',
  'settlements',
  'overdrafts',
  'wishlist',
  'notifications',
  'backupOperations',
  'errorLogs',
  'permanentDeletionIds',
]

export interface BackupMigrationResult {
  snapshot: BackupSnapshot
  sourceSchemaVersion: number
  schemaVersion: typeof CURRENT_BACKUP_SCHEMA_VERSION
  dataStructureId: typeof BACKUP_DATA_STRUCTURE_ID
  includedData: readonly BackupDataStore[]
  migrationSteps: string[]
  defaultsApplied: string[]
  countsBefore: Partial<Record<BackupDataStore, number>>
  countsAfter: Partial<Record<BackupDataStore, number>>
}

export interface BackupMigrationInput {
  schemaVersion?: unknown
  formatVersion: unknown
  dataStructureId?: unknown
  includedData?: unknown
  data: unknown
}

export class BackupMigrationError extends Error {
  readonly sourceSchemaVersion?: number

  constructor(
    message: string,
    sourceSchemaVersion?: number,
  ) {
    super(message)
    this.name = 'BackupMigrationError'
    this.sourceSchemaVersion = sourceSchemaVersion
  }
}

export function migrateBackupData(input: BackupMigrationInput): BackupMigrationResult {
  const sourceSchemaVersion = identifySchemaVersion(input)
  if (sourceSchemaVersion > CURRENT_BACKUP_SCHEMA_VERSION) {
    throw new BackupMigrationError(
      `백업 스키마 ${sourceSchemaVersion}은 현재 버전 ${CURRENT_BACKUP_SCHEMA_VERSION}보다 새 버전입니다. 최신 앱에서 복원해 주세요.`,
      sourceSchemaVersion,
    )
  }
  let snapshot = validateStoreShape(input.data, sourceSchemaVersion)
  const countsBefore = countRecords(snapshot)
  const migrationSteps: string[] = []
  const defaultsApplied: string[] = []

  let schemaVersion = sourceSchemaVersion
  while (schemaVersion < CURRENT_BACKUP_SCHEMA_VERSION) {
    if (schemaVersion === 1) {
      snapshot = migrateV1ToV2(snapshot, defaultsApplied)
      migrationSteps.push('v1 → v2: 설정 기본값 및 위젯 디자인 설정 추가')
    } else if (schemaVersion === 2) {
      snapshot = migrateV1ToV2(snapshot, defaultsApplied, schemaVersion)
      migrationSteps.push('v2 → v3: 데이터 구조 식별자와 포함 항목 명세 추가')
    } else if (schemaVersion === 3) {
      snapshot = migrateV3ToV4(snapshot, defaultsApplied)
      migrationSteps.push('v3 → v4: 거래 삭제 수명주기 및 금융 감사 기록 추가')
    } else if (schemaVersion === 4) {
      migrationSteps.push('v4 → v5: 기존 장부에 환불 이력이 없으면 빈 이력으로 유지')
    } else if (schemaVersion === 5) {
      migrationSteps.push('v5 → v6: 기존 구매에 취소 이력이 없으면 그대로 유지')
    } else if (schemaVersion === 6) {
      migrationSteps.push('v6 → v7: 기존 백업에 금융 작업 이력 기본값 추가')
    } else {
      throw new BackupMigrationError(
        `백업 스키마 ${schemaVersion}에서 현재 스키마로 변환하는 경로가 없습니다.`,
        sourceSchemaVersion,
      )
    }
    schemaVersion += 1
  }

  if (sourceSchemaVersion >= 3) {
    if (
      input.dataStructureId !== undefined &&
      input.dataStructureId !== BACKUP_DATA_STRUCTURE_ID
    ) {
      throw new BackupMigrationError('백업의 데이터 구조 식별자가 지원되지 않습니다.', sourceSchemaVersion)
    }
    if (
      input.includedData !== undefined &&
      !matchesIncludedData(input.includedData, storesForSchema(sourceSchemaVersion))
    ) {
      throw new BackupMigrationError('백업의 포함 항목 명세와 실제 데이터가 일치하지 않습니다.', sourceSchemaVersion)
    }
  }

  if (sourceSchemaVersion === CURRENT_BACKUP_SCHEMA_VERSION) {
    if (input.dataStructureId !== BACKUP_DATA_STRUCTURE_ID) {
      throw new BackupMigrationError('최신 백업에 데이터 구조 식별자가 없습니다.', sourceSchemaVersion)
    }
    if (!matchesIncludedData(input.includedData, BACKUP_SCHEMA_STORES)) {
      throw new BackupMigrationError('최신 백업의 포함 항목 명세가 없거나 올바르지 않습니다.', sourceSchemaVersion)
    }
  }

  validateCurrentWidgetPreferences(snapshot, sourceSchemaVersion)
  validateDeletionLifecycle(snapshot, sourceSchemaVersion)
  return {
    snapshot,
    sourceSchemaVersion,
    schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
    dataStructureId: BACKUP_DATA_STRUCTURE_ID,
    includedData: BACKUP_SCHEMA_STORES,
    migrationSteps,
    defaultsApplied,
    countsBefore,
    countsAfter: countRecords(snapshot),
  }
}

export function snapshotForCurrentBackup(snapshot: BackupSnapshot): BackupSnapshot {
  return migrateV1ToV2(snapshot, [], CURRENT_BACKUP_SCHEMA_VERSION)
}

function identifySchemaVersion(input: BackupMigrationInput): number {
  if (input.schemaVersion === undefined) {
    if (input.formatVersion === 1 && hasKnownLegacyStoreShape(input.data)) return 1
    throw new BackupMigrationError(
      '백업 스키마 버전이 없습니다. 알려진 과거 데이터 구조와 일치하지 않아 안전한 복원을 할 수 없습니다.',
    )
  }
  if (
    typeof input.schemaVersion !== 'number' ||
    !Number.isSafeInteger(input.schemaVersion) ||
    input.schemaVersion < 1
  ) {
    throw new BackupMigrationError('백업 스키마 버전이 올바르지 않습니다.')
  }
  return input.schemaVersion
}

function validateStoreShape(value: unknown, sourceSchemaVersion: number): BackupSnapshot {
  if (!isRecord(value)) {
    throw new BackupMigrationError('백업 데이터가 객체가 아닙니다.', sourceSchemaVersion)
  }
  const unknownStores = Object.keys(value).filter(
    (key) => !BACKUP_SCHEMA_STORES.includes(key as BackupDataStore),
  )
  if (unknownStores.length) {
    throw new BackupMigrationError(
      `지원하지 않는 데이터 항목이 있습니다: ${unknownStores.join(', ')}. 데이터를 버리지 않도록 복원을 중단했습니다.`,
      sourceSchemaVersion,
    )
  }
  const requiredStores = storesForSchema(sourceSchemaVersion)
  const missingStores = requiredStores.filter((store) => !Array.isArray(value[store]))
  if (missingStores.length) {
    throw new BackupMigrationError(
      `필수 데이터 항목이 없거나 배열 형식이 아닙니다: ${missingStores.join(', ')}.`,
      sourceSchemaVersion,
    )
  }
  const expanded = { ...value }
  for (const store of BACKUP_SCHEMA_STORES) {
    if (expanded[store] === undefined) expanded[store] = []
  }
  return expanded as unknown as BackupSnapshot
}

function migrateV3ToV4(
  snapshot: BackupSnapshot,
  defaultsApplied: string[],
): BackupSnapshot {
  const expenses = snapshot.expenses.map((expense) => {
    if (!expense.deletedAt) return expense
    const updated = { ...expense }
    if (!updated.permanentDeletionDueAt) {
      updated.permanentDeletionDueAt = oneKstCalendarYearAfter(expense.deletedAt)
      defaultsApplied.push(`expenses[${expense.id}].permanentDeletionDueAt`)
    }
    if (!updated.deletionCycleId) {
      updated.deletionCycleId = `${expense.id}:${updated.deletedAt}`
      defaultsApplied.push(`expenses[${expense.id}].deletionCycleId`)
    }
    if (!updated.deletionReason) {
      updated.deletionReason = 'legacy-soft-delete'
      defaultsApplied.push(`expenses[${expense.id}].deletionReason`)
    }
    return updated
  })
  const expenseDeletionEvents: ExpenseDeletionEvent[] = [...snapshot.expenseDeletionEvents]
  const eventIds = new Set(expenseDeletionEvents.map(({ id }) => id))
  for (const expense of expenses) {
    const dueAt = expense.permanentDeletionDueAt
    if (!expense.deletedAt || !dueAt || !expense.deletionCycleId) continue
    const id = `expense-deletion:${expense.deletionCycleId}:deleted`
    if (eventIds.has(id)) continue
    expenseDeletionEvents.push({
      id,
      targetId: expense.id,
      deletionCycleId: expense.deletionCycleId,
      type: 'deleted',
      occurredAt: expense.deletedAt,
      dueAt,
      reason: expense.deletionReason,
    })
    eventIds.add(id)
    defaultsApplied.push(`expenseDeletionEvents[${expense.id}].deleted`)
  }
  return {
    ...snapshot,
    expenses,
    expenseDeletionEvents,
    financialDeletionAudits: [...snapshot.financialDeletionAudits],
  }
}

function migrateV1ToV2(
  snapshot: BackupSnapshot,
  defaultsApplied: string[],
  sourceSchemaVersion = 1,
): BackupSnapshot {
  const settings = snapshot.settings.map((setting) => {
    if (!isRecord(setting)) {
      throw new BackupMigrationError('설정 레코드의 필수 구조가 올바르지 않습니다.', sourceSchemaVersion)
    }
    const updated: Record<string, unknown> = { ...setting }
    if (updated['savingsReasons'] === undefined) {
      updated['savingsReasons'] = ['월급 일부', '용돈', '보너스', '기타']
      defaultsApplied.push(`settings[${String(setting.id)}].savingsReasons`)
    } else if (
      !Array.isArray(updated['savingsReasons']) ||
      !updated['savingsReasons'].every((reason) => typeof reason === 'string')
    ) {
      throw new BackupMigrationError(
        `설정 ${String(setting.id)}의 저축 사유가 올바르지 않습니다.`,
        sourceSchemaVersion,
      )
    }

    updated['notifications'] = migrateNotificationPreferences(
      updated['notifications'],
      setting.id,
      defaultsApplied,
      sourceSchemaVersion,
    )
    updated['backupPreferences'] = migrateBackupPreferences(
      updated['backupPreferences'],
      setting.id,
      defaultsApplied,
      sourceSchemaVersion,
    )
    if (updated.widgetPreferences === undefined) {
      updated.widgetPreferences = normalizeWidgetPreferences()
      defaultsApplied.push(`settings[${String(setting.id)}].widgetPreferences`)
    } else {
      if (!isRecord(updated.widgetPreferences)) {
        throw new BackupMigrationError(
          `설정 ${String(setting.id)}의 위젯 설정 구조가 올바르지 않습니다.`,
          sourceSchemaVersion,
        )
      }
      const oldPreferences = updated.widgetPreferences
      for (const field of Object.keys(DEFAULT_WIDGET_PREFERENCES) as (keyof WidgetPreferences)[]) {
        if (oldPreferences[field] === undefined) {
          defaultsApplied.push(`settings[${String(setting.id)}].widgetPreferences.${field}`)
        }
      }
      const currentPreferences = normalizeWidgetPreferences(
        oldPreferences as Partial<WidgetPreferences>,
      )
      updated.widgetPreferences = currentPreferences
    }
    return updated as unknown as AppSettings
  })
  const migrated = { ...snapshot, settings }
  validateCurrentWidgetPreferences(migrated, sourceSchemaVersion)
  return migrated
}

function migrateNotificationPreferences(
  value: unknown,
  settingId: string,
  defaultsApplied: string[],
  sourceSchemaVersion: number,
): NotificationPreferences {
  if (value !== undefined && !isRecord(value)) {
    throw new BackupMigrationError(
      `설정 ${settingId}의 알림 설정이 객체가 아닙니다.`,
      sourceSchemaVersion,
    )
  }
  const preferences = {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    ...(isRecord(value) ? value : {}),
  } as NotificationPreferences
  if (value === undefined) {
    defaultsApplied.push(`settings[${settingId}].notifications`)
  }
  for (const type of Object.keys(DEFAULT_NOTIFICATION_PREFERENCES) as (keyof NotificationPreferences)[]) {
    if (!isRecord(value) || value[type] === undefined) {
      defaultsApplied.push(`settings[${settingId}].notifications.${type}`)
    }
    if (typeof preferences[type] !== 'boolean') {
      throw new BackupMigrationError(
        `설정 ${settingId}의 알림 설정 ${type}이 올바르지 않습니다.`,
        sourceSchemaVersion,
      )
    }
  }
  return preferences
}

function migrateBackupPreferences(
  value: unknown,
  settingId: string,
  defaultsApplied: string[],
  sourceSchemaVersion: number,
): BackupPreferences {
  if (value !== undefined && !isRecord(value)) {
    throw new BackupMigrationError(
      `설정 ${settingId}의 백업 설정이 객체가 아닙니다.`,
      sourceSchemaVersion,
    )
  }
  const defaults = defaultBackupPreferences()
  const preferences = {
    ...defaults,
    ...(isRecord(value) ? value : {}),
  } as BackupPreferences
  if (value === undefined) {
    defaultsApplied.push(`settings[${settingId}].backupPreferences`)
  }
  for (const field of Object.keys(defaults) as (keyof BackupPreferences)[]) {
    if (!isRecord(value) || value[field] === undefined) {
      defaultsApplied.push(`settings[${settingId}].backupPreferences.${field}`)
    }
  }
  if (
    typeof preferences.automaticEnabled !== 'boolean' ||
    ![10, 30, 50, 100].includes(preferences.retentionCount) ||
    !Number.isSafeInteger(preferences.retentionDays) ||
    preferences.retentionDays < 1 ||
    typeof preferences.retryIntervalMinutes !== 'number' ||
    !Number.isSafeInteger(preferences.retryIntervalMinutes) ||
    preferences.retryIntervalMinutes < 1 ||
    !Number.isSafeInteger(preferences.automaticBackupFailures) ||
    preferences.automaticBackupFailures < 0 ||
    typeof preferences.preferredCompressed !== 'boolean' ||
    typeof preferences.preferredEncrypted !== 'boolean'
  ) {
    throw new BackupMigrationError(
      `설정 ${settingId}의 백업 설정 값이 올바르지 않습니다.`,
      sourceSchemaVersion,
    )
  }
  return preferences as BackupPreferences
}

function validateCurrentWidgetPreferences(
  snapshot: BackupSnapshot,
  sourceSchemaVersion: number,
): void {
  for (const setting of snapshot.settings) {
    if (
      (setting.theme !== 'system' && setting.theme !== 'light' && setting.theme !== 'dark') ||
      (setting.fontSize !== 'small' && setting.fontSize !== 'medium' && setting.fontSize !== 'large')
    ) {
      throw new BackupMigrationError(
        `설정 ${setting.id}의 필수 테마 또는 글자 크기가 없습니다.`,
        sourceSchemaVersion,
      )
    }
    const preferences = setting.widgetPreferences as WidgetPreferences | undefined
    if (!preferences) {
      throw new BackupMigrationError(
        `설정 ${setting.id}에 위젯 설정이 없습니다. 복원할 기본값을 적용할 수 없어 중단했습니다.`,
        sourceSchemaVersion,
      )
    }
    if (
      !['system', 'light', 'dark'].includes(preferences.theme) ||
      !['small', 'medium', 'large'].includes(preferences.fontSize) ||
      !Number.isInteger(preferences.transparencyPercent) ||
      preferences.transparencyPercent < 0 ||
      preferences.transparencyPercent > 100 ||
      !['balance', 'remaining-budget'].includes(preferences.smallLayout) ||
      !['summary', 'detailed'].includes(preferences.largeLayout) ||
      typeof preferences.automaticRefreshEnabled !== 'boolean' ||
      ![5, 15, 30, 60].includes(preferences.automaticRefreshMinutes) ||
      typeof preferences.manualRefreshEnabled !== 'boolean'
    ) {
      throw new BackupMigrationError(
        `설정 ${setting.id}의 위젯 디자인 값이 유효하지 않습니다.`,
        sourceSchemaVersion,
      )
    }
    if (
      !Array.isArray(setting.savingsReasons) ||
      !setting.savingsReasons.every((reason) => typeof reason === 'string') ||
      !isRecord(setting.notifications) ||
      !Object.keys(DEFAULT_NOTIFICATION_PREFERENCES).every(
        (type) => typeof setting.notifications?.[type as keyof typeof DEFAULT_NOTIFICATION_PREFERENCES] === 'boolean',
      ) ||
      !isRecord(setting.backupPreferences) ||
      !isValidBackupPreferences(setting.backupPreferences)
    ) {
      throw new BackupMigrationError(
        `설정 ${setting.id}의 필수 설정 데이터가 누락되었거나 올바르지 않습니다.`,
        sourceSchemaVersion,
      )
    }
  }
}

function validateDeletionLifecycle(
  snapshot: BackupSnapshot,
  sourceSchemaVersion: number,
): void {
  for (const expense of snapshot.expenses) {
    const hasLifecycleMetadata = Boolean(
      expense.permanentDeletionDueAt ||
      expense.deletionCycleId ||
      expense.deletionReason ||
      expense.permanentDeletionCancelledAt,
    )
    if (!expense.deletedAt) {
      if (hasLifecycleMetadata) {
        throw new BackupMigrationError(
          `지출 ${expense.id}에 삭제되지 않은 거래의 삭제 수명주기 정보가 남아 있습니다.`,
          sourceSchemaVersion,
        )
      }
      continue
    }
    if (
      !expense.permanentDeletionDueAt ||
      !expense.deletionCycleId ||
      !expense.deletionReason ||
      !Number.isFinite(Date.parse(expense.deletedAt)) ||
      !Number.isFinite(Date.parse(expense.permanentDeletionDueAt)) ||
      Date.parse(expense.permanentDeletionDueAt) !==
        Date.parse(oneKstCalendarYearAfter(expense.deletedAt)) ||
      (expense.permanentDeletionCancelledAt !== undefined &&
        !Number.isFinite(Date.parse(expense.permanentDeletionCancelledAt)))
    ) {
      throw new BackupMigrationError(
        `지출 ${expense.id}의 삭제 예정 정보가 올바르지 않습니다.`,
        sourceSchemaVersion,
      )
    }
  }

  const eventIds = new Set<string>()
  for (const event of snapshot.expenseDeletionEvents) {
    const dueAtRequired = event.type !== 'restored-from-backup'
    if (
      !event.id ||
      eventIds.has(event.id) ||
      !event.targetId ||
      !event.deletionCycleId ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      (dueAtRequired && !event.dueAt) ||
      (event.dueAt !== undefined && !Number.isFinite(Date.parse(event.dueAt)))
    ) {
      throw new BackupMigrationError('거래 삭제 이력에 올바르지 않은 기록이 있습니다.', sourceSchemaVersion)
    }
    eventIds.add(event.id)
  }
  const tombstoneTargets = new Set<string>()
  for (const tombstone of snapshot.permanentDeletionIds) {
    const target = `${tombstone.store}:${tombstone.targetId}`
    if (tombstoneTargets.has(target)) {
      throw new BackupMigrationError('영구 삭제 ID 목록에 중복 거래가 있습니다.', sourceSchemaVersion)
    }
    tombstoneTargets.add(target)
    if (
      !Number.isFinite(Date.parse(tombstone.deletedAt)) ||
      (tombstone.restorationExceptionAt !== undefined &&
        !Number.isFinite(Date.parse(tombstone.restorationExceptionAt)))
    ) {
      throw new BackupMigrationError('영구 삭제 ID의 기록 시각이 올바르지 않습니다.', sourceSchemaVersion)
    }
  }
  for (const audit of snapshot.financialDeletionAudits) {
    if (
      !audit.targetId ||
      !Number.isSafeInteger(audit.amountWon) ||
      audit.amountWon < 0 ||
      !Number.isFinite(Date.parse(audit.occurredAt)) ||
      !Number.isFinite(Date.parse(audit.deletedAt)) ||
      !Number.isFinite(Date.parse(audit.dueAt)) ||
      !Array.isArray(audit.settlementIds) ||
      !audit.settlementIds.every((id) => typeof id === 'string') ||
      !Array.isArray(audit.linkedLedgerEntryIds) ||
      !audit.linkedLedgerEntryIds.every((id) => typeof id === 'string') ||
      !tombstoneTargets.has(`expenses:${audit.targetId}`)
    ) {
      throw new BackupMigrationError(
        `금융 감사 기록 ${audit.id}의 필수 정보나 영구 삭제 ID 연결이 올바르지 않습니다.`,
        sourceSchemaVersion,
      )
    }
  }
}

function isValidBackupPreferences(value: Record<string, unknown>): boolean {
  return typeof value['automaticEnabled'] === 'boolean' &&
    [10, 30, 50, 100].includes(Number(value['retentionCount'])) &&
    Number.isSafeInteger(value['retentionDays']) &&
    Number(value['retentionDays']) >= 1 &&
    Number.isSafeInteger(value['retryIntervalMinutes']) &&
    Number(value['retryIntervalMinutes']) >= 1 &&
    Number.isSafeInteger(value['automaticBackupFailures']) &&
    Number(value['automaticBackupFailures']) >= 0 &&
    typeof value['preferredCompressed'] === 'boolean' &&
    typeof value['preferredEncrypted'] === 'boolean'
}

function hasKnownLegacyStoreShape(value: unknown): boolean {
  return isRecord(value) &&
    PREVIOUS_BACKUP_SCHEMA_STORES.every((store) => Array.isArray(value[store]))
}

function matchesIncludedData(
  value: unknown,
  expected: readonly BackupDataStore[],
): boolean {
  return Array.isArray(value) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
}

function storesForSchema(schemaVersion: number): readonly BackupDataStore[] {
  return schemaVersion >= 7
    ? BACKUP_SCHEMA_STORES
    : schemaVersion >= 4 ? SCHEMA_4_TO_6_STORES : PREVIOUS_BACKUP_SCHEMA_STORES
}

function countRecords(
  snapshot: BackupSnapshot,
): Partial<Record<BackupDataStore, number>> {
  return Object.fromEntries(
    BACKUP_SCHEMA_STORES.map((store) => [store, snapshot[store].length]),
  )
}

function defaultBackupPreferences(): BackupPreferences {
  return {
    automaticEnabled: true,
    retentionCount: 30,
    retentionDays: 30,
    retryIntervalMinutes: 60,
    automaticBackupFailures: 0,
    preferredCompressed: true,
    preferredEncrypted: true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
