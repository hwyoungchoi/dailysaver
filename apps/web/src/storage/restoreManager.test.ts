import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExpenseRecord, PermanentDeletionRecord } from '../domain/models'
import {
  createBackupContent,
  previewBackupContent,
  type BackupSnapshot,
} from './backupArchive'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  markInterruptedRestores,
  planBackupMerge,
  resolveBackupMerge,
  restoreBackupMerge,
  restoreBackupOverwrite,
  undoLatestRestore,
  cleanupExpiredRollbackArtifacts,
} from './restoreManager'

const repositories: IndexedDbSavingsRepository[] = []
const now = '2026-12-06T12:00:00+09:00'

function uuid(number: number): string {
  return `00000000-0000-4000-8000-${number.toString().padStart(12, '0')}`
}

function expense(id: string, name: string, amountWon: number): ExpenseRecord {
  return {
    id,
    name,
    amountWon,
    occurredAt: now,
    createdAt: now,
    updatedAt: now,
  }
}

function snapshot(
  expenses: ExpenseRecord[] = [],
  permanentDeletionIds: PermanentDeletionRecord[] = [],
): BackupSnapshot {
  return {
    settings: [{ id: 'app-settings', theme: 'system', fontSize: 'medium' }],
    budgetRules: [],
    expenses,
    savingsLedger: [],
    settlements: [],
    overdrafts: [],
    wishlist: [],
    notifications: [],
    backupOperations: [],
    errorLogs: [],
    permanentDeletionIds,
    expenseDeletionEvents: [],
    financialDeletionAudits: [],
  }
}

async function createRepository(name: string): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`${name}-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  return repository
}

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('backup restore and merge', () => {
  it('previews, overwrites atomically, protects deletion IDs, and supports undo for 24 hours', async () => {
    const repository = await createRepository('restore-overwrite')
    const deletedId = uuid(90)
    const localTombstone: PermanentDeletionRecord = {
      id: uuid(91),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await repository.commit([
      { type: 'put', store: 'expenses', value: expense(uuid(1), '기존 자료', 100) },
      { type: 'put', store: 'permanentDeletionIds', value: localTombstone },
    ])
    const imported = snapshot([
      expense(deletedId, '삭제된 항목', 250),
      expense(uuid(2), '백업 자료', 300),
    ])
    const archive = await createBackupContent(imported, {
      compressed: true,
      encryption: { kind: 'none' },
      createdAt: now,
    })

    const preview = await previewBackupContent(archive)
    expect(preview.integrity).toBe('valid')
    expect(preview.expenseSamples).toHaveLength(2)

    const result = await restoreBackupOverwrite(repository, preview, now)
    expect(result).toMatchObject({
      addedCount: 2,
      validationPassed: true,
      finalBalanceWon: 0,
    })
    await expect(repository.list('expenses')).resolves.toEqual([
      expect.objectContaining({ id: uuid(2), name: '백업 자료' }),
    ])
    await expect(repository.list('permanentDeletionIds')).resolves.toContainEqual(localTombstone)

    const restoreOperation = (await repository.list('backupOperations'))
      .find(({ kind }) => kind === 'restore-overwrite')
    expect(restoreOperation?.undoAvailableUntil).toBeDefined()
    await undoLatestRestore(
      repository,
      restoreOperation!.id,
      '2026-12-07T11:59:59+09:00',
    )
    await expect(repository.list('expenses')).resolves.toEqual([
      expect.objectContaining({ id: uuid(1), name: '기존 자료' }),
    ])
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
    await expect(repository.list('backupOperations')).resolves.toContainEqual(
      expect.objectContaining({ id: restoreOperation?.id, undoCompletedAt: '2026-12-07T11:59:59+09:00' }),
    )
  })

  it('requires an explicit restore exception to reintroduce a tombstoned expense', async () => {
    const repository = await createRepository('restore-deleted-expense')
    const deletedId = uuid(92)
    const tombstone: PermanentDeletionRecord = {
      id: uuid(93),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await repository.commit([
      { type: 'put', store: 'permanentDeletionIds', value: tombstone },
    ])
    const backup = await createBackupContent(
      snapshot([expense(deletedId, '과거 삭제 거래', 500)]),
      { compressed: false, encryption: { kind: 'none' }, createdAt: now },
    )
    const preview = await previewBackupContent(backup)

    await restoreBackupOverwrite(repository, preview, now)
    await expect(repository.get('expenses', deletedId)).resolves.toBeUndefined()
    await expect(repository.list('permanentDeletionIds')).resolves.toContainEqual(tombstone)

    const restoreExceptions = { expenseIds: new Set([deletedId]) }
    await restoreBackupOverwrite(repository, preview, now, restoreExceptions)
    await expect(repository.get('expenses', deletedId)).resolves.toMatchObject({
      name: '과거 삭제 거래',
    })
    await expect(repository.get('permanentDeletionIds', tombstone.id)).resolves.toMatchObject({
      targetId: deletedId,
      restorationExceptionAt: now,
    })
    await expect(repository.list('expenseDeletionEvents')).resolves.toContainEqual(
      expect.objectContaining({ type: 'restored-from-backup', targetId: deletedId }),
    )
  })

  it('applies the same explicit deletion exception during merge planning and restore', async () => {
    const repository = await createRepository('merge-deleted-expense')
    const deletedId = uuid(94)
    const tombstone: PermanentDeletionRecord = {
      id: uuid(95),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await repository.commit([
      { type: 'put', store: 'permanentDeletionIds', value: tombstone },
    ])
    const local = snapshot([], [tombstone])
    const imported = snapshot([expense(deletedId, '백업 거래', 900)])
    const restoreExceptions = { expenseIds: new Set([deletedId]) }
    const plan = await planBackupMerge(local, imported, restoreExceptions)
    expect(plan.tombstoneExcludedCount).toBe(0)
    const resolved = resolveBackupMerge(plan, new Map())

    await restoreBackupMerge(
      repository,
      resolved.snapshot,
      resolved.resolvedCount,
      plan.duplicateCount,
      now,
      restoreExceptions,
    )
    await expect(repository.get('expenses', deletedId)).resolves.toMatchObject({
      name: '백업 거래',
    })
    await expect(repository.get('permanentDeletionIds', tombstone.id)).resolves.toMatchObject({
      restorationExceptionAt: now,
    })
  })

  it('plans exact duplicates, similar UUID records, and explicit per-record conflict choices', async () => {
    const common = expense(uuid(10), '점심', 12000)
    const similar = expense(uuid(11), '점심', 12000)
    const changed = expense(uuid(12), '저녁', 15000)
    const importedChanged = { ...changed, amountWon: 18000 }
    const plan = await planBackupMerge(
      snapshot([common, changed]),
      snapshot([common, similar, importedChanged]),
    )

    expect(plan.duplicateCount).toBe(2)
    expect(plan.addedCount).toBe(1)
    expect(plan.possibleDuplicates).toHaveLength(1)
    expect(plan.conflicts).toHaveLength(1)
    expect(plan.conflicts[0].changedFields).toContain('amountWon')

    const resolution = resolveBackupMerge(
      plan,
      new Map([[plan.conflicts[0].key, 'imported']]),
    )
    expect(resolution.changedCount).toBe(1)
    expect(resolution.snapshot.expenses.find(({ id }) => id === uuid(12))?.amountWon)
      .toBe(18000)
  })

  it('requires a decision for every conflict and records interrupted restores as failed', async () => {
    const plan = await planBackupMerge(
      snapshot([expense(uuid(20), '현재', 100)]),
      snapshot([expense(uuid(20), '백업', 200)]),
    )
    expect(() => resolveBackupMerge(plan, new Map())).toThrow('해결 방법을 선택')

    const repository = await createRepository('interrupted-restore')
    await repository.commit([{
      type: 'put',
      store: 'backupOperations',
      value: {
        id: uuid(21),
        kind: 'restore-merge',
        occurredAt: now,
        appVersion: '0.0.0',
        status: 'in-progress',
      },
    }])
    await expect(markInterruptedRestores(repository, now)).resolves.toBe(1)
    await expect(repository.list('backupOperations')).resolves.toMatchObject([
      { status: 'failed', error: expect.stringContaining('앱이 종료') },
    ])
    await expect(repository.list('errorLogs')).resolves.toHaveLength(1)
  })

  it('executes a resolved merge and reports additions, changes, and resolved conflicts', async () => {
    const repository = await createRepository('restore-merge')
    const current = expense(uuid(40), '현재 이름', 100)
    const imported = expense(uuid(40), '백업 이름', 200)
    await repository.commit([
      { type: 'put', store: 'settings', value: { id: 'app-settings', theme: 'system', fontSize: 'medium' } },
      { type: 'put', store: 'expenses', value: current },
    ])

    const plan = await planBackupMerge(snapshot([current]), snapshot([
      imported,
      expense(uuid(41), '새 지출', 300),
    ]))
    const resolved = resolveBackupMerge(
      plan,
      new Map([[plan.conflicts[0].key, 'imported']]),
    )
    const result = await restoreBackupMerge(
      repository,
      resolved.snapshot,
      resolved.resolvedCount,
      plan.duplicateCount,
      now,
    )

    expect(result).toMatchObject({
      addedCount: 1,
      changedCount: 1,
      conflictResolvedCount: 1,
      validationPassed: true,
    })
    await expect(repository.list('expenses')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: uuid(40), name: '백업 이름', amountWon: 200 }),
        expect.objectContaining({ id: uuid(41), name: '새 지출' }),
      ]),
    )
  })

  it('keeps existing data and removes the rollback artifact when restore commit fails', async () => {
    const repository = await createRepository('restore-rollback')
    const previous = expense(uuid(50), '보존 데이터', 100)
    const incoming = expense(uuid(51), '복원 데이터', 200)
    await repository.commit([{ type: 'put', store: 'expenses', value: previous }])
    const archive = await createBackupContent(snapshot([incoming]), {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt: now,
    })
    const preview = await previewBackupContent(archive)
    const commit = repository.commit.bind(repository)
    repository.commit = async (operations) => {
      if (operations.some((operation) =>
        operation.store === 'expenses' &&
        operation.type === 'put' &&
        operation.value.id === incoming.id,
      )) {
        throw new Error('injected restore failure')
      }
      await commit(operations)
    }

    await expect(restoreBackupOverwrite(repository, preview, now)).rejects.toThrow(
      'injected restore failure',
    )
    await expect(repository.list('expenses')).resolves.toEqual([previous])
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
    await expect(repository.list('backupOperations')).resolves.toMatchObject([
      { kind: 'restore-overwrite', status: 'failed' },
    ])
    await expect(repository.list('errorLogs')).resolves.toMatchObject([
      { message: 'injected restore failure' },
    ])
  })

  it('expires rollback artifacts at their deadline', async () => {
    const repository = await createRepository('restore-expiry')
    await repository.commit([{
      type: 'put',
      store: 'backupArtifacts',
      value: {
        id: uuid(60),
        kind: 'rollback',
        fileName: 'expired.json.gz.enc',
        createdAt: now,
        appVersion: '0.0.0',
        compressed: true,
        encrypted: true,
        sizeBytes: 1,
        includedCounts: {},
        content: 'encrypted',
        formatVersion: 1,
        status: 'ready',
        expiresAt: '2026-12-07T12:00:00+09:00',
      },
    }])

    await expect(
      cleanupExpiredRollbackArtifacts(repository, '2026-12-07T12:00:00+09:00'),
    ).resolves.toBe(1)
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
  })

  it('rejects invalid snapshots before replacing existing data', async () => {
    const repository = await createRepository('restore-invalid')
    await repository.commit([
      { type: 'put', store: 'expenses', value: expense(uuid(30), '유지 자료', 100) },
    ])
    const invalid = snapshot([
      { ...expense(uuid(31), '손상 자료', 200), amountWon: Number.NaN },
    ])
    const archive = await createBackupContent(snapshot(), {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt: now,
    })
    const validPreview = await previewBackupContent(archive)
    const invalidPreview = { ...validPreview, snapshot: invalid }

    await expect(restoreBackupOverwrite(repository, invalidPreview, now)).rejects.toThrow(
      '금액이 올바르지 않습니다',
    )
    await expect(repository.list('expenses')).resolves.toEqual([
      expect.objectContaining({ id: uuid(30), name: '유지 자료' }),
    ])
  })
})
