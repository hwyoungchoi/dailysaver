import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  createBackupContent,
  getOrCreateDeviceBackupKey,
  previewBackupContent,
  readBackupSnapshot,
} from './backupArchive'
import { createManualBackup, runAutomaticBackupIfDue } from './backupManager'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

async function createRepository(name: string): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`${name}-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  await repository.commit([
    {
      type: 'put',
      store: 'settings',
      value: {
        id: 'app-settings',
        theme: 'system',
        fontSize: 'medium',
        backupPreferences: {
          automaticEnabled: true,
          retentionCount: 30,
          retentionDays: 30,
          retryIntervalMinutes: 60,
          automaticBackupFailures: 0,
          preferredCompressed: true,
          preferredEncrypted: true,
        },
      },
    },
  ])
  return repository
}

describe('backup manager', () => {
  it('uses the same persisted key when two creators race', async () => {
    const repository = await createRepository('device-key-race')
    const commit = repository.commitIfRevision.bind(repository)
    let arrivals = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    repository.commitIfRevision = async (operations, revision) => {
      if (operations.some((op) => op.store === 'deviceKeys' && op.type === 'put')) {
        arrivals++
        if (arrivals === 2) release()
        await gate
      }
      await commit(operations, revision)
    }
    const now = '2026-12-06T03:00:00+09:00'
    const keys = await Promise.all([
      getOrCreateDeviceBackupKey(repository, now),
      getOrCreateDeviceBackupKey(repository, now),
    ])
    const persisted = (await repository.get('deviceKeys', 'automatic-backup-key'))!.key
    const snapshot = await readBackupSnapshot(repository)
    for (const key of keys) {
      const content = await createBackupContent(snapshot, {
        compressed: false, encryption: { kind: 'device', key }, createdAt: now,
      })
      await expect(previewBackupContent(content, undefined, persisted))
        .resolves.toMatchObject({ integrity: 'valid' })
    }
    expect(await repository.list('deviceKeys')).toHaveLength(1)
  })

  it('recomputes a manual backup when settings change during creation', async () => {
    const repository = await createRepository('manual-race')
    const commit = repository.commitIfRevision.bind(repository)
    let injected = false
    repository.commitIfRevision = async (operations, revision) => {
      if (!injected && operations.some((op) => op.store === 'backupArtifacts' && op.type === 'put')) {
        injected = true
        const settings = (await repository.get('settings', 'app-settings'))!
        await repository.commit([{ type: 'put', store: 'settings', value: { ...settings, theme: 'dark' } }])
      }
      await commit(operations, revision)
    }
    const artifact = await createManualBackup(repository, {
      fileName: 'backup', compressed: false,
    }, '2026-12-06T03:00:00+09:00')
    expect(await repository.get('settings', 'app-settings')).toMatchObject({ theme: 'dark' })
    const preview = await previewBackupContent(artifact.content)
    expect(preview.snapshot.settings).toMatchObject([{ theme: 'dark' }])
    expect(await repository.list('backupArtifacts')).toHaveLength(1)
  })

  it('creates portable manual backups and remembers the chosen settings', async () => {
    const repository = await createRepository('manual-backup')
    const artifact = await createManualBackup(
      repository,
      {
        fileName: '내 데이터 백업',
        compressed: false,
        password: 'a-secure-passphrase',
      },
      '2026-12-06T03:00:00+09:00',
    )

    expect(artifact).toMatchObject({
      kind: 'manual',
      fileName: '내 데이터 백업.json.enc',
      encrypted: true,
      compressed: false,
      status: 'ready',
    })
    await expect(repository.list('backupArtifacts')).resolves.toHaveLength(1)
    await expect(repository.list('backupOperations')).resolves.toMatchObject([
      { kind: 'manual-backup', status: 'success' },
    ])
    await expect(repository.get('settings', 'app-settings')).resolves.toMatchObject({
      backupPreferences: {
        lastManualBackupAt: '2026-12-06T03:00:00+09:00',
        preferredCompressed: false,
        preferredEncrypted: true,
      },
    })
  })

  it('runs only after 03:00 KST, stores an encrypted device-local backup, and deduplicates the schedule', async () => {
    const repository = await createRepository('automatic-backup')
    await expect(
      runAutomaticBackupIfDue(repository, '2026-12-06T02:59:00+09:00'),
    ).resolves.toMatchObject({ created: false })

    const result = await runAutomaticBackupIfDue(
      repository,
      '2026-12-06T03:00:00+09:00',
    )
    expect(result).toMatchObject({ created: true, scheduledDate: '2026-12-06' })
    expect(result.artifact).toMatchObject({
      kind: 'automatic',
      encrypted: true,
      compressed: true,
      scheduledDate: '2026-12-06',
    })
    await expect(repository.list('deviceKeys')).resolves.toHaveLength(1)
    const key = await repository.get('deviceKeys', 'automatic-backup-key')
    await expect(
      previewBackupContent(result.artifact!.content, undefined, key?.key),
    ).resolves.toMatchObject({ integrity: 'valid', encryption: 'device' })
    await expect(previewBackupContent(result.artifact!.content)).rejects.toThrow(
      '이 기기의 브라우저 저장소',
    )
    await expect(
      runAutomaticBackupIfDue(repository, '2026-12-06T03:30:00+09:00'),
    ).resolves.toMatchObject({ created: false })
    await expect(repository.list('backupArtifacts')).resolves.toHaveLength(1)
  })

  it('removes expired automatic backups but leaves manual backups untouched', async () => {
    const repository = await createRepository('backup-retention')
    await repository.commit([
      {
        type: 'put',
        store: 'backupArtifacts',
        value: {
          id: 'old-auto',
          kind: 'automatic',
          fileName: 'old-auto.json.gz.enc',
          createdAt: '2026-10-01T03:00:00+09:00',
          appVersion: '0.0.0',
          compressed: true,
          encrypted: true,
          sizeBytes: 1,
          includedCounts: {},
          content: '',
          formatVersion: 1,
          status: 'ready',
        },
      },
      {
        type: 'put',
        store: 'backupArtifacts',
        value: {
          id: 'old-manual',
          kind: 'manual',
          fileName: 'old-manual.json',
          createdAt: '2026-10-01T03:00:00+09:00',
          appVersion: '0.0.0',
          compressed: false,
          encrypted: false,
          sizeBytes: 1,
          includedCounts: {},
          content: '',
          formatVersion: 1,
          status: 'ready',
        },
      },
    ])

    await runAutomaticBackupIfDue(repository, '2026-12-06T03:00:00+09:00')

    const artifacts = await repository.list('backupArtifacts')
    expect(artifacts).toHaveLength(2)
    expect(artifacts.some(({ id }) => id === 'old-manual')).toBe(true)
    expect(artifacts.some(({ id }) => id === 'old-auto')).toBe(false)
  })

  it('enforces automatic backup count retention', async () => {
    const repository = await createRepository('backup-count-retention')
    const settings = await repository.get('settings', 'app-settings')
    await repository.commit([{
      type: 'put',
      store: 'settings',
      value: {
        ...settings!,
        backupPreferences: {
          ...settings!.backupPreferences!,
          retentionCount: 10,
          retentionDays: 30,
        },
      },
    }])
    await repository.commit(Array.from({ length: 10 }, (_, index) => ({
      type: 'put' as const,
      store: 'backupArtifacts' as const,
      value: {
        id: `count-${index}`,
        kind: 'automatic' as const,
        fileName: `count-${index}.json.gz.enc`,
        createdAt: `2026-12-${String(index + 1).padStart(2, '0')}T03:00:00+09:00`,
        appVersion: '0.0.0',
        compressed: true,
        encrypted: true,
        sizeBytes: 1,
        includedCounts: {},
        content: '',
        formatVersion: 1,
        status: 'ready' as const,
      },
    })))

    await runAutomaticBackupIfDue(repository, '2026-12-20T03:00:00+09:00')
    const automatic = (await repository.list('backupArtifacts'))
      .filter(({ kind }) => kind === 'automatic')
    expect(automatic).toHaveLength(10)
    expect(automatic.some(({ id }) => id === 'count-0')).toBe(false)
  })

  it('stops after three retries and records all four failed attempts', async () => {
    const repository = await createRepository('backup-retries')
    await repository.commitIfRevision([{
      type: 'put',
      store: 'expenses',
      value: {
        id: crypto.randomUUID(),
        name: 'invalid test expense',
        amountWon: -1,
        occurredAt: '2026-12-06T03:00:00+09:00',
        createdAt: '2026-12-06T03:00:00+09:00',
        updatedAt: '2026-12-06T03:00:00+09:00',
      },
    }], (await repository.readSnapshot([])).revision)
    for (const hour of [3, 4, 5, 6]) {
      await expect(
        runAutomaticBackupIfDue(
          repository,
          `2026-12-06T${String(hour).padStart(2, '0')}:00:00+09:00`,
        ),
      ).rejects.toThrow('자동 백업')
    }
    await expect(
      runAutomaticBackupIfDue(repository, '2026-12-06T07:00:00+09:00'),
    ).resolves.toMatchObject({ created: false })

    const failed = (await repository.list('backupOperations'))
      .filter(({ kind, status }) => kind === 'automatic-backup' && status === 'failed')
    expect(failed).toHaveLength(4)
    await expect(repository.get('settings', 'app-settings')).resolves.toMatchObject({
      backupPreferences: { automaticBackupFailures: 4 },
    })
  })
})
