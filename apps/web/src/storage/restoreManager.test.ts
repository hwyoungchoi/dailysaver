import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExpenseRecord, PermanentDeletionRecord, StorageOperation } from '../domain/models'
import {
  createBackupContent,
  getOrCreateDeviceBackupKey,
  previewBackupContent,
  readBackupSnapshot,
  type BackupPreview,
  type BackupSnapshot,
} from './backupArchive'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { OperationLeaseConflictError, RevisionConflictError } from './repository'
import {
  inspectRestore,
  markInterruptedRestores,
  planBackupMerge,
  prepareOverwriteConfirmation,
  prepareUndoConfirmation,
  resolveBackupMerge,
  restoreBackupMerge,
  restoreBackupOverwrite as executeOverwrite,
  undoLatestRestore as executeUndo,
  cleanupExpiredRollbackArtifacts,
  type RestoreDeletionExceptions,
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
    financeOperations: [],
  }
}

async function createRepository(name: string): Promise<IndexedDbSavingsRepository> {
  const repository = new IndexedDbSavingsRepository(`${name}-${crypto.randomUUID()}`)
  repositories.push(repository)
  await repository.initialize()
  return repository
}

async function seed(repository: IndexedDbSavingsRepository, operations: StorageOperation[]) {
  const { revision } = await repository.readSnapshot([])
  await repository.commitIfRevision(operations, revision)
}

async function restoreBackupOverwrite(
  repository: IndexedDbSavingsRepository, preview: BackupPreview, time: string,
  exceptions: RestoreDeletionExceptions = { expenseIds: new Set() },
) {
  const { confirmation } = await prepareOverwriteConfirmation(repository, preview, time, exceptions)
  return executeOverwrite(repository, preview, time, exceptions, confirmation)
}

async function undoLatestRestore(repository: IndexedDbSavingsRepository, operationId: string, time: string) {
  const { confirmation } = await prepareUndoConfirmation(repository, operationId, time)
  return executeUndo(repository, operationId, time, confirmation)
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('backup restore and merge', () => {
  it('does not mark an actively owned restore as interrupted in another repository', async () => {
    const name = `live-restore-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    const other = new IndexedDbSavingsRepository(name)
    repositories.push(repository, other)
    await Promise.all([repository.initialize(), other.initialize()])
    const preview = await previewBackupContent(await createBackupContent(snapshot([expense(uuid(300), '복원', 100)]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const commit = repository.commitIfRevision.bind(repository)
    repository.commitIfRevision = async (operations, revision, lease, restoreOperation) => {
      if (operations.some((op) => op.store === 'backupOperations' && op.type === 'put' && op.value.status === 'success')) {
        expect(await markInterruptedRestores(other, now)).toBe(0)
        expect(restoreOperation).toBeDefined()
        expect(await other.getRestoreOperation(restoreOperation!.value.id)).toMatchObject({ status: 'pending' })
      }
      await commit(operations, revision, lease, restoreOperation)
    }
    await restoreBackupOverwrite(repository, preview, now)
    expect(await other.list('backupOperations')).toMatchObject([{ status: 'success' }])
    expect(await other.list('expenses')).toMatchObject([{ id: uuid(300) }])
    expect(await other.list('errorLogs')).toHaveLength(0)
  })

  it('blocks the actual restore after an expired owner is replaced', async () => {
    const name = `stale-restore-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    const other = new IndexedDbSavingsRepository(name)
    repositories.push(repository, other)
    await Promise.all([repository.initialize(), other.initialize()])
    const original = expense(uuid(301), '기존', 200)
    await seed(repository, [{ type: 'put', store: 'expenses', value: original }])
    const preview = await previewBackupContent(await createBackupContent(snapshot([expense(uuid(302), '백업', 100)]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const commit = repository.commitIfRevision.bind(repository)
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    let replacement
    repository.commitIfRevision = async (operations, revision, lease, restoreOperation) => {
      if (operations.some((op) => op.store === 'backupOperations' && op.type === 'put' && op.value.status === 'success')) {
        expect(lease && 'active' in lease).toBe(true)
        if (!lease || !('active' in lease)) throw new Error('lease missing')
        clock += 60_001
        replacement = await other.acquireOperationLease(lease.active.operationId, 60_000)
        await expect(commit(operations, revision, lease, restoreOperation)).rejects.toBeInstanceOf(OperationLeaseConflictError)
        throw new OperationLeaseConflictError()
      }
      await commit(operations, revision, lease, restoreOperation)
    }
    await expect(restoreBackupOverwrite(repository, preview, now)).rejects.toThrow()
    expect(await other.list('expenses')).toEqual([original])
    expect(await other.list('backupOperations')).toEqual([])
    expect(await other.listRestoreOperations()).toMatchObject([{ status: 'pending' }])
    expect(replacement).toBeDefined()
  })

  it('keeps an unchanged failed restore retryable with the same durable ID', async () => {
    const repository = await createRepository('renewal-error')
    const preview = await previewBackupContent(await createBackupContent(snapshot([expense(uuid(303), '복원', 100)]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const commit = repository.commitIfRevision.bind(repository)
    let injected = false
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (!injected && mutation?.value.status === 'completed') {
        injected = true
        throw new Error('injected before commit')
      }
      await commit(operations, revision, lease, mutation)
    }
    await expect(restoreBackupOverwrite(repository, preview, now)).rejects.toThrow('injected before commit')
    expect(await repository.list('expenses')).toEqual([])
    const [pending] = await repository.listRestoreOperations()
    expect(await inspectRestore(repository, pending.id)).toMatchObject({ status: 'in-progress', safeToRetry: true })
    repository.commitIfRevision = commit
    const retryConfirmation = await prepareOverwriteConfirmation(repository, preview, now, { expenseIds: new Set() })
    await expect(executeOverwrite(repository, preview, now, { expenseIds: new Set() }, retryConfirmation.confirmation, pending.id))
      .resolves.toMatchObject({ operationId: pending.id })
  })

  it('reports the saved snapshot fingerprint conservatively without changing the restore status', async () => {
    const repository = await createRepository('restore-inspection')
    const preview = await previewBackupContent(await createBackupContent(snapshot([expense(uuid(306), '백업', 100)]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const operation = (await repository.list('backupOperations'))[0]
    expect(await inspectRestore(repository, operation.id)).toMatchObject({
      status: 'completed', rollbackArtifactPresent: true, savedFingerprintMatches: true,
      tombstonedExpenseDetailsPresent: false, savingsBalanceWon: 0,
    })
    await seed(repository, [{ type: 'put', store: 'expenses', value: expense(uuid(307), '이후', 50) }])
    expect(await inspectRestore(repository, operation.id)).toMatchObject({ savedFingerprintMatches: false })
    expect((await repository.get('backupOperations', operation.id))?.status).toBe('success')
  })
  it('rejects a merge plan when the local data changes after preview', async () => {
    const repository = await createRepository('stale-merge')
    await getOrCreateDeviceBackupKey(repository, now)
    const local = await readBackupSnapshot(repository)
    const plan = await planBackupMerge(local, snapshot([expense(uuid(100), 'backup', 100)]))
    const resolved = resolveBackupMerge(plan, new Map())
    const concurrent = expense(uuid(101), 'concurrent', 200)
    await seed(repository, [{ type: 'put', store: 'expenses', value: concurrent }])
    await expect(restoreBackupMerge(repository, resolved.snapshot, 0, 0, now))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([concurrent])
  })

  it('rejects a merge plan even if intervening changes are later reverted', async () => {
    const repository = await createRepository('merge-aba')
    await getOrCreateDeviceBackupKey(repository, now)
    const plan = await planBackupMerge(await readBackupSnapshot(repository), snapshot())
    const resolved = resolveBackupMerge(plan, new Map())
    const concurrent = expense(uuid(110), 'temporary', 200)
    await seed(repository, [{ type: 'put', store: 'expenses', value: concurrent }])
    await seed(repository, [{ type: 'delete', store: 'expenses', id: concurrent.id }])
    await expect(restoreBackupMerge(repository, resolved.snapshot, 0, 0, now))
      .rejects.toBeInstanceOf(RevisionConflictError)
  })

  it('preserves a concurrent write and rollback artifact when the replacement races', async () => {
    const repository = await createRepository('racing-restore')
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const concurrent = expense(uuid(102), 'concurrent', 200)
    const commit = repository.commitIfRevision.bind(repository)
    let injected = false
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (!injected && operations.some((op) =>
        op.store === 'backupOperations' && op.type === 'put' && op.value.status === 'success',
      )) {
        injected = true
        await commit([{ type: 'put', store: 'expenses', value: concurrent }],
          (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision, lease, mutation)
    }
    await expect(restoreBackupOverwrite(repository, preview, now))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([concurrent])
    expect(await repository.list('backupArtifacts')).toEqual([])
    expect(await repository.list('backupOperations')).toEqual([])
    expect(await repository.listRestoreOperations()).toMatchObject([{ status: 'needs-review' }])
  })

  it('rejects undo if data changes after the user-confirmed snapshot', async () => {
    const repository = await createRepository('stale-undo')
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const operation = (await repository.list('backupOperations'))[0]
    const { confirmation } = await prepareUndoConfirmation(repository, operation.id, now)
    const concurrent = expense(uuid(103), 'new', 300)
    await seed(repository, [{ type: 'put', store: 'expenses', value: concurrent }])
    await expect(executeUndo(repository, operation.id, now, confirmation))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([concurrent])
    expect(await repository.list('backupArtifacts')).toHaveLength(1)
  })

  it('fences the actual undo when ownership has moved to another repository', async () => {
    const name = `stale-undo-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    const other = new IndexedDbSavingsRepository(name)
    repositories.push(repository, other)
    await Promise.all([repository.initialize(), other.initialize()])
    const original = expense(uuid(304), '복원 전', 100)
    await seed(repository, [{ type: 'put', store: 'expenses', value: original }])
    const restored = expense(uuid(305), '복원 후', 200)
    const preview = await previewBackupContent(await createBackupContent(snapshot([restored]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const restore = (await repository.list('backupOperations')).find((record) => record.kind === 'restore-overwrite')!
    const { confirmation } = await prepareUndoConfirmation(repository, restore.id, now)
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const commit = repository.commitIfRevision.bind(repository)
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (operations.some((op) =>
        op.store === 'backupOperations' && op.type === 'put' && op.value.kind === 'restore-undo',
      )) {
        if (!lease || !('active' in lease)) throw new Error('undo lease missing')
        clock += 60_001
        await other.acquireOperationLease(lease.active.operationId, 60_000)
      }
      await commit(operations, revision, lease, mutation)
    }
    await expect(executeUndo(repository, restore.id, now, confirmation)).rejects.toThrow()
    expect(await other.list('expenses')).toEqual([restored])
    expect(await other.list('backupArtifacts')).toHaveLength(1)
    const operations = await other.list('backupOperations')
    expect(operations).toHaveLength(1)
    expect(operations[0]).toMatchObject({ id: restore.id, status: 'success' })
    expect(operations[0].undoCompletedAt).toBeUndefined()
  })

  it('requires a new overwrite confirmation after a concurrent change', async () => {
    const repository = await createRepository('overwrite-confirmation')
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const exceptions = { expenseIds: new Set<string>() }
    const { confirmation } = await prepareOverwriteConfirmation(repository, preview, now, exceptions)
    const concurrent = expense(uuid(105), 'new', 500)
    await seed(repository, [{ type: 'put', store: 'expenses', value: concurrent }])
    await expect(executeOverwrite(repository, preview, now, exceptions, confirmation))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([concurrent])
    expect(await repository.list('backupArtifacts')).toEqual([])
  })

  it('allows a legacy undo after warning and confirmation while protecting later changes', async () => {
    const repository = await createRepository('legacy-undo')
    const previous = expense(uuid(106), 'before', 100)
    await seed(repository, [{ type: 'put', store: 'expenses', value: previous }])
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const operation = (await repository.list('backupOperations'))[0]
    const legacy = { ...operation } as typeof operation & { undoFingerprint?: string }
    delete legacy.undoFingerprint
    await repository.commit([{ type: 'put', store: 'backupOperations', value: legacy }])
    const changed = expense(uuid(107), 'after', 500)
    await seed(repository, [{ type: 'put', store: 'expenses', value: changed }])
    const first = await prepareUndoConfirmation(repository, operation.id, now)
    expect(first.changes).toBe('unknown')
    const later = expense(uuid(108), 'later', 600)
    await seed(repository, [{ type: 'put', store: 'expenses', value: later }])
    await expect(executeUndo(repository, operation.id, now, first.confirmation))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([changed, later])
    const second = await prepareUndoConfirmation(repository, operation.id, now)
    expect(second.changes).toBe('unknown')
    await executeUndo(repository, operation.id, now, second.confirmation)
    expect(await repository.list('expenses')).toEqual([previous])
  })

  it('reports changed post-restore data before a confirmed undo', async () => {
    const repository = await createRepository('changed-undo')
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const operation = (await repository.list('backupOperations'))[0]
    await seed(repository, [{ type: 'put', store: 'expenses', value: expense(uuid(109), 'new', 100) }])
    const { changes, confirmation } = await prepareUndoConfirmation(repository, operation.id, now)
    expect(changes).toBe('changed')
    await executeUndo(repository, operation.id, now, confirmation)
    expect(await repository.list('expenses')).toEqual([])
  })

  it('rejects an undo if another write lands after its snapshot', async () => {
    const repository = await createRepository('racing-undo')
    const preview = await previewBackupContent(await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    await restoreBackupOverwrite(repository, preview, now)
    const operation = (await repository.list('backupOperations'))[0]
    const concurrent = expense(uuid(104), 'concurrent', 400)
    const commit = repository.commitIfRevision.bind(repository)
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (operations.some((op) =>
        op.store === 'backupOperations' && op.type === 'put' && op.value.kind === 'restore-undo',
      )) {
        await commit([{ type: 'put', store: 'expenses', value: concurrent }],
          (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision, lease, mutation)
    }
    await expect(undoLatestRestore(repository, operation.id, now))
      .rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repository.list('expenses')).toEqual([concurrent])
    expect(await repository.list('backupArtifacts')).toHaveLength(1)
  })

  it('previews, overwrites atomically, protects deletion IDs, and supports undo for 24 hours', async () => {
    const repository = await createRepository('restore-overwrite')
    const deletedId = uuid(90)
    const localTombstone: PermanentDeletionRecord = {
      id: uuid(91),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await seed(repository, [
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

  it('rejects explicit exceptions and never reintroduces a tombstoned expense', async () => {
    const repository = await createRepository('restore-deleted-expense')
    const deletedId = uuid(92)
    const tombstone: PermanentDeletionRecord = {
      id: uuid(93),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await seed(repository, [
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
    await expect(restoreBackupOverwrite(repository, preview, now, restoreExceptions))
      .rejects.toThrow('추가 승인으로도 복원할 수 없습니다')
    await expect(repository.get('expenses', deletedId)).resolves.toBeUndefined()
    await expect(repository.get('permanentDeletionIds', tombstone.id)).resolves.toEqual(tombstone)
    await expect(repository.list('expenseDeletionEvents')).resolves.not.toContainEqual(
      expect.objectContaining({ type: 'restored-from-backup', targetId: deletedId }))
  })

  it('rejects deletion exceptions in merge and excludes the expense without one', async () => {
    const repository = await createRepository('merge-deleted-expense')
    const deletedId = uuid(94)
    const tombstone: PermanentDeletionRecord = {
      id: uuid(95),
      store: 'expenses',
      targetId: deletedId,
      deletedAt: now,
    }
    await seed(repository, [
      { type: 'put', store: 'permanentDeletionIds', value: tombstone },
    ])
    await getOrCreateDeviceBackupKey(repository, now)
    const local = await readBackupSnapshot(repository)
    const imported = snapshot([expense(deletedId, '백업 거래', 900)])
    const restoreExceptions = { expenseIds: new Set([deletedId]) }
    await expect(planBackupMerge(local, imported, restoreExceptions)).rejects.toThrow('추가 승인으로도 복원할 수 없습니다')
    const plan = await planBackupMerge(local, imported)
    expect(plan.tombstoneExcludedCount).toBe(1)
    const resolved = resolveBackupMerge(plan, new Map())

    await restoreBackupMerge(
      repository,
      resolved.snapshot,
      resolved.resolvedCount,
      plan.duplicateCount,
      now,
    )
    await expect(repository.get('expenses', deletedId)).resolves.toBeUndefined()
    await expect(repository.get('permanentDeletionIds', tombstone.id)).resolves.toEqual(tombstone)
  })

  it('scrubs old deletion notifications during overwrite and merge without modifying the backup', async () => {
    const repository = await createRepository('restore-private-notification')
    const deletedId = uuid(96)
    const tombstone: PermanentDeletionRecord = { id: uuid(97), store: 'expenses', targetId: deletedId, deletedAt: now }
    await seed(repository, [{ type: 'put', store: 'permanentDeletionIds', value: tombstone }])
    const old = snapshot([Object.assign(expense(deletedId, '비밀 지출', 900), { memo: '비밀 메모' }), expense(uuid(98), '유지 지출', 100)])
    old.notifications = [{
      id: 'legacy-notice', type: 'permanent-deletion', title: '삭제 예정',
      message: '비밀 지출 · 비밀 메모', createdAt: now, route: 'settings',
      sourceId: 'old-event', details: { expenseId: deletedId, name: '비밀 지출' },
    }]
    const content = await createBackupContent(old, {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const preview = await previewBackupContent(content)
    await getOrCreateDeviceBackupKey(repository, now)
    const plan = await planBackupMerge(await readBackupSnapshot(repository), preview.snapshot)
    expect(JSON.stringify(plan)).not.toContain('비밀 지출')
    expect(JSON.stringify(plan)).not.toContain('비밀 메모')
    const resolved = resolveBackupMerge(plan, new Map())
    await restoreBackupMerge(repository, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, now)
    expect(await repository.get('expenses', deletedId)).toBeUndefined()
    expect(JSON.stringify(await repository.list('notifications'))).not.toContain('비밀')
    await restoreBackupOverwrite(repository, preview, now)
    expect(await repository.get('expenses', deletedId)).toBeUndefined()
    expect(await repository.get('expenses', uuid(98))).toMatchObject({ name: '유지 지출' })
    expect(JSON.stringify(await repository.list('notifications'))).not.toContain('비밀')
    expect((await previewBackupContent(content)).snapshot.expenses[0].name).toBe('비밀 지출')
    expect(await repository.list('permanentDeletionIds')).toContainEqual(tombstone)
  })

  it('preserves new tombstones and removes matching details when undoing an older restore', async () => {
    const repository = await createRepository('undo-after-permanent-delete')
    const deletedId = uuid(99)
    const original = expense(deletedId, '삭제된 과거 항목', 400)
    await seed(repository, [{ type: 'put', store: 'expenses', value: original }])
    const content = await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    await restoreBackupOverwrite(repository, await previewBackupContent(content), now)
    const restore = (await repository.list('backupOperations')).find((record) => record.kind === 'restore-overwrite')!
    const tombstone: PermanentDeletionRecord = { id: uuid(100), store: 'expenses', targetId: deletedId, deletedAt: now }
    await seed(repository, [{ type: 'put', store: 'permanentDeletionIds', value: tombstone }])
    await undoLatestRestore(repository, restore.id, '2026-12-06T13:00:00+09:00')
    expect(await repository.get('expenses', deletedId)).toBeUndefined()
    expect(await repository.get('permanentDeletionIds', tombstone.id)).toEqual(tombstone)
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

  it('requires a decision for every conflict and marks ownerless restores for review', async () => {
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
      { status: 'needs-review', error: expect.stringContaining('소유권을 확인할 수 없습니다') },
    ])
    expect(await inspectRestore(repository, uuid(21))).toMatchObject({
      status: 'needs-review', savedFingerprintMatches: undefined, rollbackArtifactPresent: false,
    })
    await expect(repository.list('errorLogs')).resolves.toHaveLength(1)
    const content = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    expect((await previewBackupContent(content)).snapshot.backupOperations).toMatchObject([
      { id: uuid(21), status: 'needs-review' },
    ])
  })

  it('executes a resolved merge and reports additions, changes, and resolved conflicts', async () => {
    const repository = await createRepository('restore-merge')
    const current = expense(uuid(40), '현재 이름', 100)
    const imported = expense(uuid(40), '백업 이름', 200)
    await seed(repository, [
      { type: 'put', store: 'settings', value: { id: 'app-settings', theme: 'system', fontSize: 'medium' } },
      { type: 'put', store: 'expenses', value: current },
    ])

    await getOrCreateDeviceBackupKey(repository, now)
    const plan = await planBackupMerge(await readBackupSnapshot(repository), snapshot([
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
    await seed(repository, [{ type: 'put', store: 'expenses', value: previous }])
    const archive = await createBackupContent(snapshot([incoming]), {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt: now,
    })
    const preview = await previewBackupContent(archive)
    const commit = repository.commitIfRevision.bind(repository)
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (mutation?.value.status === 'completed') {
        throw new Error('injected restore failure')
      }
      await commit(operations, revision, lease, mutation)
    }

    await expect(restoreBackupOverwrite(repository, preview, now)).rejects.toThrow(
      'injected restore failure',
    )
    await expect(repository.list('expenses')).resolves.toEqual([previous])
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
    await expect(repository.list('backupOperations')).resolves.toEqual([])
    await expect(repository.listRestoreOperations()).resolves.toMatchObject([{ kind: 'restore-overwrite', status: 'pending' }])
  })

  it('checks restore history before reporting a lost response after a successful commit', async () => {
    const repository = await createRepository('restore-lost-response')
    const incoming = expense(uuid(52), '복원된 지출', 200)
    const archive = await createBackupContent(snapshot([incoming]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const preview = await previewBackupContent(archive)
    const commit = repository.commitIfRevision.bind(repository)
    let responseLost = false
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      await commit(operations, revision, lease, mutation)
      if (!responseLost && operations.some((operation) =>
        operation.store === 'backupOperations' && operation.type === 'put' &&
        operation.value.kind === 'restore-overwrite' && operation.value.status === 'success')) {
        responseLost = true
        throw new Error('injected lost response')
      }
    }
    const result = await restoreBackupOverwrite(repository, preview, now)
    expect(responseLost).toBe(true)
    expect(result.validationPassed).toBe(true)
    expect(await repository.list('expenses')).toEqual([incoming])
    expect(await repository.list('backupOperations')).toMatchObject([
      { kind: 'restore-overwrite', status: 'success', rollbackArtifactId: result.rollbackArtifactId },
    ])
    expect(await repository.list('backupArtifacts')).toHaveLength(1)
  })

  it('returns a completed restore by ID, rejects changed requests, and survives history deletion', async () => {
    const repository = await createRepository('restore-idempotent')
    const firstExpense = expense(uuid(308), '첫 백업', 100)
    const firstPreview = await previewBackupContent(await createBackupContent(snapshot([firstExpense]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const first = await restoreBackupOverwrite(repository, firstPreview, now)
    const committedRevision = (await repository.readSnapshot([])).revision

    await expect(executeOverwrite(
      repository, firstPreview, now, { expenseIds: new Set() }, undefined, first.operationId,
    )).resolves.toEqual(first)
    expect((await repository.readSnapshot([])).revision).toBe(committedRevision)

    const differentPreview = await previewBackupContent(await createBackupContent(snapshot([
      expense(uuid(309), '다른 백업', 200),
    ]), { compressed: false, encryption: { kind: 'none' }, createdAt: now }))
    await restoreBackupOverwrite(repository, differentPreview, now)
    await expect(executeOverwrite(
      repository, differentPreview, now, { expenseIds: new Set() }, undefined, first.operationId,
    )).rejects.toThrow('다른 요청 내용')
    expect(await repository.list('expenses')).toEqual([expect.objectContaining({ id: uuid(309) })])
    await repository.commit((await repository.list('backupOperations')).map(({ id }) => ({
      type: 'delete' as const, store: 'backupOperations' as const, id,
    })))
    expect(await repository.getRestoreOperation(first.operationId)).toMatchObject({
      status: 'completed', kind: 'restore-overwrite',
    })
    await expect(executeOverwrite(
      repository, firstPreview, now, { expenseIds: new Set() }, undefined, first.operationId,
    )).resolves.toEqual(first)
    expect(await repository.list('expenses')).toEqual([expect.objectContaining({ id: uuid(309) })])
  })

  it('returns a completed undo by its independent durable ID and rejects a different target', async () => {
    const repository = await createRepository('undo-idempotent')
    const before = expense(uuid(310), '이전 자료', 100)
    await seed(repository, [{ type: 'put', store: 'expenses', value: before }])
    const preview = await previewBackupContent(await createBackupContent(snapshot([expense(uuid(311), '복원 자료', 200)]), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    }))
    const restored = await restoreBackupOverwrite(repository, preview, now)
    const undoConfirmation = await prepareUndoConfirmation(repository, restored.operationId, now)
    const undoId = crypto.randomUUID()
    await executeUndo(repository, restored.operationId, now, undoConfirmation.confirmation, undoId)
    const undoRecord = await repository.getRestoreOperation(undoId)
    expect(undoRecord).toMatchObject({
      kind: 'restore-undo', targetOperationId: restored.operationId, status: 'completed',
    })
    const revision = (await repository.readSnapshot([])).revision
    await expect(executeUndo(repository, restored.operationId, now, undefined, undoId)).resolves.toBeUndefined()
    await expect(executeUndo(repository, uuid(312), now, undefined, undoId)).rejects.toThrow()
    expect((await repository.readSnapshot([])).revision).toBe(revision)
    expect(await repository.list('expenses')).toEqual([before])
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
    await seed(repository, [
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
