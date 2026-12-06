import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import type { BackupSnapshot } from './backupArchive'
import {
  BACKUP_DATA_STORES,
  CURRENT_BACKUP_SCHEMA_VERSION,
  createBackupContent,
  previewBackupContent,
} from './backupArchive'
import { DEFAULT_WIDGET_PREFERENCES } from '../domain/widgetPreferences'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../domain/notifications'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  planBackupMerge,
  resolveBackupMerge,
  restoreBackupMerge,
  restoreBackupOverwrite,
} from './restoreManager'

const createdAt = '2026-12-06T03:00:00+09:00'
const repositories: IndexedDbSavingsRepository[] = []

function snapshot(): BackupSnapshot {
  return {
    settings: [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
    }],
    budgetRules: [],
    expenses: [],
    savingsLedger: [],
    settlements: [],
    overdrafts: [],
    wishlist: [],
    notifications: [],
    backupOperations: [],
    errorLogs: [],
    permanentDeletionIds: [],
    expenseDeletionEvents: [],
    financialDeletionAudits: [],
  }
}

async function hashData(data: unknown): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify(data)),
    ),
  )
  return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function toBase64(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

async function legacyArchive(
  data: Record<string, unknown>,
  schemaVersion?: number,
): Promise<string> {
  const payload = {
    format: 'haru-savings-data',
    formatVersion: 1,
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
    createdAt,
    appVersion: '0.0.0',
    data,
    sha256: await hashData(data),
  }
  const envelope = {
    format: 'haru-savings-backup',
    formatVersion: 1,
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
    createdAt,
    appVersion: '0.0.0',
    compressed: false,
    encrypted: false,
    encryption: 'none',
    content: toBase64(JSON.stringify(payload)),
  }
  return JSON.stringify(envelope)
}

async function createRepository(name: string): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`${name}-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  return repository
}

function decodePayload(content: string): {
  envelope: Record<string, unknown>
  payload: Record<string, unknown>
} {
  const envelope = JSON.parse(content) as Record<string, unknown>
  const binary = atob(String(envelope['content']))
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  const payload = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
  return { envelope, payload }
}

describe('backup schema migration', () => {
  afterEach(async () => {
    await Promise.all(repositories.splice(0).map((repository) => repository.close()))
  })

  it('creates a current versioned backup with structure identity and a manifest', async () => {
    const archive = await createBackupContent(snapshot(), {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt,
      appVersion: '0.0.0',
    })
    const { envelope, payload } = decodePayload(archive)

    expect(envelope).toMatchObject({
      formatVersion: 1,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      dataStructureId: 'haru-savings.finance-snapshot',
    })
    expect(payload).toMatchObject({
      formatVersion: 1,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      dataStructureId: 'haru-savings.finance-snapshot',
      includedData: BACKUP_DATA_STORES,
    })
    await expect(previewBackupContent(archive)).resolves.toMatchObject({
      sourceSchemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationRequired: false,
      integrity: 'valid',
    })
  })

  it('migrates a known versionless Phase 6 backup through each schema in order', async () => {
    const data = snapshot() as unknown as Record<string, unknown>
    const original = JSON.stringify(data)
    const archive = await legacyArchive(data)
    const preview = await previewBackupContent(archive)

    expect(preview).toMatchObject({
      sourceSchemaVersion: 1,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationRequired: true,
      migrationSteps: [
        'v1 → v2: 설정 기본값 및 위젯 디자인 설정 추가',
        'v2 → v3: 데이터 구조 식별자와 포함 항목 명세 추가',
        'v3 → v4: 거래 삭제 수명주기 및 금융 감사 기록 추가',
      ],
      countsBefore: { expenses: 0, savingsLedger: 0 },
      countsAfter: { expenses: 0, savingsLedger: 0 },
    })
    expect(preview.defaultsApplied).toContain('settings[app-settings].widgetPreferences')
    expect(preview.snapshot.settings[0].widgetPreferences).toEqual(DEFAULT_WIDGET_PREFERENCES)
    expect(JSON.stringify(data)).toBe(original)
  })

  it('migrates an explicitly versioned schema 2 backup without guessing its source version', async () => {
    const data = snapshot() as unknown as Record<string, unknown>
    const preview = await previewBackupContent(await legacyArchive(data, 2))

    expect(preview).toMatchObject({
      sourceSchemaVersion: 2,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationSteps: [
        'v2 → v3: 데이터 구조 식별자와 포함 항목 명세 추가',
        'v3 → v4: 거래 삭제 수명주기 및 금융 감사 기록 추가',
      ],
    })
  })

  it('uses the known schema signature rather than guessing a missing version', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    const preview = await previewBackupContent(await legacyArchive(legacy))
    expect(preview.sourceSchemaVersion).toBe(1)

    const unknown = { ...legacy, expenses: undefined }
    await expect(previewBackupContent(await legacyArchive(unknown))).rejects.toThrow(
      '알려진 과거 데이터 구조와 일치하지 않아 안전한 복원을 할 수 없습니다',
    )
  })

  it('stops when required financial collections are missing', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    delete legacy['expenses']
    await expect(
      previewBackupContent(await legacyArchive(legacy, 1)),
    ).rejects.toThrow('expenses')
  })

  it('applies safe defaults for missing optional settings and reports each field', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    const preview = await previewBackupContent(await legacyArchive(legacy, 1))

    expect(preview.defaultsApplied).toEqual(expect.arrayContaining([
      'settings[app-settings].savingsReasons',
      'settings[app-settings].notifications',
      'settings[app-settings].backupPreferences',
      'settings[app-settings].widgetPreferences',
    ]))
    expect(preview.snapshot.settings[0]).toMatchObject({
      savingsReasons: ['월급 일부', '용돈', '보너스', '기타'],
      widgetPreferences: DEFAULT_WIDGET_PREFERENCES,
    })

  })

  it('backfills legacy deleted-expense retention metadata without changing the source backup', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    legacy['settings'] = [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      savingsReasons: ['기타'],
      notifications: DEFAULT_NOTIFICATION_PREFERENCES,
      backupPreferences: {
        automaticEnabled: true,
        retentionCount: 30,
        retentionDays: 30,
        retryIntervalMinutes: 60,
        automaticBackupFailures: 0,
        preferredCompressed: true,
        preferredEncrypted: true,
      },
      widgetPreferences: DEFAULT_WIDGET_PREFERENCES,
    }]
    const deletedExpense = {
      id: 'legacy-deleted-expense',
      name: '보관 중인 거래',
      amountWon: 800,
      occurredAt: createdAt,
      createdAt,
      updatedAt: createdAt,
      deletedAt: '2025-12-06T03:00:00+09:00',
    }
    legacy['expenses'] = [deletedExpense]
    const original = JSON.stringify(legacy)
    const preview = await previewBackupContent(await legacyArchive(legacy, 3))

    expect(preview.migrationSteps).toContain(
      'v3 → v4: 거래 삭제 수명주기 및 금융 감사 기록 추가',
    )
    expect(preview.snapshot.expenses[0]).toMatchObject({
      permanentDeletionDueAt: '2026-12-05T18:00:00.000Z',
      deletionCycleId: 'legacy-deleted-expense:2025-12-06T03:00:00+09:00',
      deletionReason: 'legacy-soft-delete',
    })
    expect(preview.snapshot.expenseDeletionEvents).toContainEqual(
      expect.objectContaining({ type: 'deleted', targetId: 'legacy-deleted-expense' }),
    )
    expect(JSON.stringify(legacy)).toBe(original)
  })

  it('fills only missing nested preference fields and rejects invalid preference values', async () => {
    const partial = snapshot() as unknown as Record<string, unknown>
    partial['settings'] = [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      notifications: { 'settlement-complete': false },
      backupPreferences: { retentionCount: 30 },
      widgetPreferences: { theme: 'dark' },
    }]
    const preview = await previewBackupContent(await legacyArchive(partial, 1))

    expect(preview.snapshot.settings[0]).toMatchObject({
      notifications: { 'settlement-complete': false, 'budget-overrun': true },
      backupPreferences: { retentionCount: 30, retentionDays: 30 },
      widgetPreferences: { theme: 'dark', transparencyPercent: 0 },
    })
    expect(preview.defaultsApplied).toContain(
      'settings[app-settings].notifications.budget-overrun',
    )
    expect(preview.defaultsApplied).toContain(
      'settings[app-settings].backupPreferences.retentionDays',
    )
    expect(preview.defaultsApplied).toContain(
      'settings[app-settings].widgetPreferences.transparencyPercent',
    )

    partial['settings'] = [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      notifications: { 'settlement-complete': 'yes' },
    }]
    await expect(
      previewBackupContent(await legacyArchive(partial, 1)),
    ).rejects.toThrow('알림 설정 settlement-complete이 올바르지 않습니다')
  })

  it('preserves unknown record fields and refuses unknown data collections', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    legacy['settings'] = [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      preservedByMigration: { value: 7 },
    }]
    const migrated = await previewBackupContent(await legacyArchive(legacy, 1))
    expect(migrated.snapshot.settings[0]).toMatchObject({
      preservedByMigration: { value: 7 },
    })

    await expect(
      previewBackupContent(await legacyArchive({ ...legacy, unknownStore: [] }, 1)),
    ).rejects.toThrow('지원하지 않는 데이터 항목')
  })

  it('rejects future schema versions without attempting a downgrade', async () => {
    const archive = await createBackupContent(snapshot(), {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt,
    })
    const { envelope, payload } = decodePayload(archive)
    envelope['schemaVersion'] = CURRENT_BACKUP_SCHEMA_VERSION + 1
    payload['schemaVersion'] = CURRENT_BACKUP_SCHEMA_VERSION + 1
    await expect(
      previewBackupContent(JSON.stringify({
        ...envelope,
        content: toBase64(JSON.stringify(payload)),
      })),
    ).rejects.toThrow('최신 앱에서 복원')
  })

  it('rejects corrupt ledger data and invalid widget settings before restore', async () => {
    const legacy = snapshot() as unknown as Record<string, unknown>
    legacy['savingsLedger'] = [{
      id: 'bad-ledger',
      kind: 'manual-deposit',
      amountWon: 1.5,
      occurredAt: createdAt,
      recordedAt: createdAt,
      sequence: 0,
    }]
    await expect(
      previewBackupContent(await legacyArchive(legacy, 1)),
    ).rejects.toThrow()

    const invalidWidget = snapshot() as unknown as Record<string, unknown>
    invalidWidget['settings'] = [{
      id: 'app-settings',
      theme: 'system',
      fontSize: 'medium',
      widgetPreferences: {
        ...DEFAULT_WIDGET_PREFERENCES,
        transparencyPercent: 101,
      },
    }]
    await expect(
      previewBackupContent(await legacyArchive(invalidWidget, 1)),
    ).rejects.toThrow('위젯 디자인 값이 유효하지 않습니다')
  })

  it('migrates before overwrite and restores the widget defaults without creating finance data', async () => {
    const repository = await createRepository('legacy-overwrite')
    const data = snapshot() as unknown as Record<string, unknown>
    const migratedExpense = {
      id: 'legacy-expense',
      name: '과거 지출',
      amountWon: 1200,
      occurredAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    }
    data['expenses'] = [migratedExpense]
    const original = JSON.stringify(data)
    const preview = await previewBackupContent(await legacyArchive(data))

    await expect(restoreBackupOverwrite(repository, preview, createdAt))
      .resolves.toMatchObject({ validationPassed: true, finalBalanceWon: 0 })
    await expect(repository.list('expenses')).resolves.toEqual([migratedExpense])
    await expect(repository.get('settings', 'app-settings')).resolves.toMatchObject({
      widgetPreferences: DEFAULT_WIDGET_PREFERENCES,
    })
    await expect(repository.list('savingsLedger')).resolves.toEqual([])
    expect(JSON.stringify(data)).toBe(original)
  })

  it('round-trips saved widget design settings through a current backup and overwrite restore', async () => {
    const repository = await createRepository('widget-round-trip')
    const currentSnapshot = snapshot()
    currentSnapshot.settings[0].widgetPreferences = {
      ...DEFAULT_WIDGET_PREFERENCES,
      theme: 'dark',
      transparencyPercent: 35,
      largeLayout: 'detailed',
    }
    const archive = await createBackupContent(currentSnapshot, {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt,
    })
    const preview = await previewBackupContent(archive)

    await restoreBackupOverwrite(repository, preview, createdAt)
    await expect(repository.get('settings', 'app-settings')).resolves.toMatchObject({
      widgetPreferences: {
        theme: 'dark',
        transparencyPercent: 35,
        largeLayout: 'detailed',
      },
    })
  })

  it('migrates before merge conflict planning and preserves imported widget preferences', async () => {
    const repository = await createRepository('legacy-merge')
    const currentExpense = {
      id: 'shared-expense',
      name: '현재 지출',
      amountWon: 900,
      occurredAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    }
    await repository.commit([
      { type: 'put', store: 'expenses', value: currentExpense },
    ])
    const data = snapshot() as unknown as Record<string, unknown>
    data['expenses'] = [
      { ...currentExpense, name: '백업 지출', amountWon: 1200 },
      {
        id: 'new-expense',
        name: '추가 지출',
        amountWon: 400,
        occurredAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      },
    ]
    const preview = await previewBackupContent(await legacyArchive(data, 1))
    const local = {
      settings: [],
      budgetRules: [],
      expenses: [currentExpense],
      savingsLedger: [],
      settlements: [],
      overdrafts: [],
      wishlist: [],
      notifications: [],
      backupOperations: [],
      errorLogs: [],
      permanentDeletionIds: [],
      expenseDeletionEvents: [],
      financialDeletionAudits: [],
    } satisfies BackupSnapshot
    const plan = await planBackupMerge(local, preview.snapshot)
    const choices = new Map(plan.conflicts.map(({ key }) => [key, 'imported' as const]))
    const resolved = resolveBackupMerge(plan, choices)
    const result = await restoreBackupMerge(
      repository,
      resolved.snapshot,
      resolved.resolvedCount,
      plan.duplicateCount,
      createdAt,
    )

    expect(result).toMatchObject({
      conflictResolvedCount: 1,
      validationPassed: true,
    })
    await expect(repository.list('expenses')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'shared-expense', amountWon: 1200 }),
        expect.objectContaining({ id: 'new-expense', amountWon: 400 }),
      ]),
    )
    await expect(repository.get('settings', 'app-settings')).resolves.toMatchObject({
      widgetPreferences: DEFAULT_WIDGET_PREFERENCES,
    })
  })
})
