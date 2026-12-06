import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { createBackupContent, previewBackupContent, readBackupSnapshot } from './backupArchive'
import { prepareOverwriteConfirmation, restoreBackupOverwrite } from './restoreManager'
import {
  DurableFinanceOperationConflictError, OperationLeaseConflictError, RevisionConflictError,
  type DurableFinanceCommit,
} from './repository'

const now = '2026-12-06T12:00:00+09:00'
const repositories: IndexedDbSavingsRepository[] = []

async function open(name = `durable-finance-${crypto.randomUUID()}`) {
  const repository = new IndexedDbSavingsRepository(name)
  repositories.push(repository)
  await repository.initialize()
  return repository
}

function expense(id: string = crypto.randomUUID(), name = 'private expense') {
  return { id, name, amountWon: 100, occurredAt: now, createdAt: now, updatedAt: now }
}

function request(id: string = crypto.randomUUID(), expenseId: string = crypto.randomUUID()): DurableFinanceCommit {
  return {
    id, kind: 'save-expense', digestAlgorithm: 'SHA-256', digestVersion: 1,
    normalizationVersion: 1, salt: crypto.randomUUID(), digest: 'a'.repeat(64),
    result: { balanceWon: 0 }, completedAt: now, leases: [],
    operations: [{ type: 'put', store: 'expenses', value: expense(expenseId) }],
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('independent durable finance storage', () => {
  it('upgrades v7 without promoting existing operations or losing revision, lease and restore metadata', async () => {
    const name = `durable-v7-${crypto.randomUUID()}`
    const legacyId = crypto.randomUUID()
    const restoreId = crypto.randomUUID()
    const ownerToken = crypto.randomUUID()
    const restore = {
      id: restoreId, kind: 'restore-overwrite', requestHash: 'a'.repeat(64),
      status: 'completed', createdAt: now, statusChangedAt: now, completedAt: now,
      beforeRevision: 2, beforeSnapshotHash: 'b'.repeat(64), afterSnapshotHash: 'c'.repeat(64),
      result: { finalBalanceWon: 0 },
    }
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 7)
      request.onupgradeneeded = () => {
        const db = request.result
        db.createObjectStore('expenses', { keyPath: 'id' }).put(expense())
        db.createObjectStore('financeOperations', { keyPath: 'id' }).put({
          id: legacyId, requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64),
          status: 'completed', createdAt: now, result: { balanceWon: 0, records: [] },
        })
        const metadata = db.createObjectStore('__repositoryMetadata', { keyPath: 'id' })
        metadata.put({ id: 'revision', value: 7 })
        metadata.put({ id: `durable-restore-operation:${restoreId}`, operation: restore })
        metadata.put({ id: 'operation-lease:existing', ownerToken, fencingToken: 3, expiresAt: Date.now() + 60_000 })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    old.close()
    const repo = await open(name)
    expect(await repo.readSnapshot(['expenses', 'financeOperations'])).toMatchObject({
      revision: 7, records: { expenses: [{ name: 'private expense' }], financeOperations: [{ id: legacyId }] },
    })
    expect(await repo.getRestoreOperation(restoreId)).toEqual(restore)
    expect(await repo.isOperationLeaseActive('existing')).toBe(true)
    expect(await repo.getDurableFinanceCompletion(legacyId)).toBeUndefined()
    await expect(repo.commitDurableFinance(request(legacyId), 7)).rejects.toBeInstanceOf(DurableFinanceOperationConflictError)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 8)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(db.objectStoreNames.contains('__durableFinanceCompletions')).toBe(true)
    expect(db.transaction('__durableFinanceEffects').objectStore('__durableFinanceEffects').index('by-operation-id').unique).toBe(false)
    db.close()
  })

  it('commits data, effects and completion together and rejects duplicate or conflicting IDs', async () => {
    const repo = await open()
    const input = request(await repo.reserveDurableFinanceId())
    await repo.commitDurableFinance(input, 0)
    const completion = await repo.getDurableFinanceCompletion(input.id)
    const effects = await repo.listDurableFinanceEffects(input.id)
    expect(completion).toMatchObject({
      id: input.id, digest: input.digest, result: input.result, revision: 1,
      storageTrust: 'local-atomic', verification: 'unverified', effectsComplete: false,
      history: [{ from: null, to: 'completed', source: 'execution' }],
    })
    expect(effects).toMatchObject([{ operationId: input.id, store: 'expenses', kind: 'created', verification: 'write-observed', revision: 1 }])
    expect(completion?.effectIds).toEqual(effects.map(({ id }) => id))
    expect(JSON.stringify({ completion, effects })).not.toContain('private expense')
    await expect(repo.commitDurableFinance(input, 1)).rejects.toThrow(/이미 완료/)
    await expect(repo.commitDurableFinance({ ...input, digest: 'b'.repeat(64) }, 1)).rejects.toThrow(/충돌/)
    expect((await repo.readSnapshot(['expenses'])).records.expenses).toHaveLength(1)
  })

  it('preserves local completion and effects across an older backup overwrite', async () => {
    const repo = await open()
    const content = await createBackupContent(await readBackupSnapshot(repo), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const input = request(await repo.reserveDurableFinanceId())
    await repo.commitDurableFinance(input, 0)
    const completion = await repo.getDurableFinanceCompletion(input.id)
    const effects = await repo.listDurableFinanceEffects(input.id)
    const preview = await previewBackupContent(content)
    const exceptions = { expenseIds: new Set<string>() }
    const { confirmation } = await prepareOverwriteConfirmation(repo, preview, now, exceptions)
    await restoreBackupOverwrite(repo, preview, now, exceptions, confirmation)
    expect(await repo.list('expenses')).toEqual([])
    expect(await repo.getDurableFinanceCompletion(input.id)).toEqual(completion)
    expect(await repo.listDurableFinanceEffects(input.id)).toEqual(effects)
    await expect(repo.commitDurableFinance(input, (await repo.readSnapshot([])).revision))
      .rejects.toBeInstanceOf(DurableFinanceOperationConflictError)
  })

  it('captures updates and deletions without deleted details and keeps semantic hints unverified', async () => {
    const repo = await open()
    const first = request(await repo.reserveDurableFinanceId())
    await repo.commitDurableFinance(first, 0)
    const original = first.operations[0]
    if (original.type !== 'put' || original.store !== 'expenses') throw new Error('test setup')
    const second = request(await repo.reserveDurableFinanceId())
    second.operations = [
      { type: 'put', store: 'expenses', value: { ...original.value, name: 'changed' } },
      { type: 'put', store: 'budgetRules', value: { id: crypto.randomUUID(), kind: 'date', date: '2026-12-06', amountWon: 100, sequence: 1 } },
    ]
    second.effectHints = [{ store: 'expenses', recordId: original.value.id, kind: 'restored' }]
    await repo.commitDurableFinance(second, 1)
    expect(await repo.listDurableFinanceEffects(second.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'restored', writeKind: 'updated', verification: 'unverified', recordId: original.value.id }),
      expect.objectContaining({ kind: 'created', verification: 'write-observed', store: 'budgetRules' }),
    ]))
    const third = request(await repo.reserveDurableFinanceId())
    third.operations = [{ type: 'delete', store: 'expenses', id: original.value.id }]
    await repo.commitDurableFinance(third, 2)
    const deleted = await repo.listDurableFinanceEffects(third.id)
    expect(deleted).toMatchObject([{ kind: 'deleted', recordId: original.value.id }])
    expect(JSON.stringify(deleted)).not.toContain('changed')
    expect(await repo.get('expenses', original.value.id)).toBeUndefined()
  })

  it.each(['cancelled', 'restored', 'unknown'] as const)('does not verify a %s semantic hint', async (kind) => {
    const repo = await open()
    const input = request(await repo.reserveDurableFinanceId())
    const operation = input.operations[0]
    if (operation.type !== 'put' || operation.store !== 'expenses') throw new Error('test setup')
    input.effectHints = [{ store: 'expenses', recordId: operation.value.id, kind }]
    await repo.commitDurableFinance(input, 0)
    expect(await repo.listDurableFinanceEffects(input.id)).toMatchObject([
      { kind, writeKind: 'created', verification: 'unverified' },
    ])
  })

  it('records a physical update and retains completion and effects after reopening', async () => {
    const name = `finance-reopen-${crypto.randomUUID()}`
    const repo = await open(name)
    const first = request(await repo.reserveDurableFinanceId())
    await repo.commitDurableFinance(first, 0)
    const operation = first.operations[0]
    if (operation.type !== 'put' || operation.store !== 'expenses') throw new Error('test setup')
    const next = request(await repo.reserveDurableFinanceId())
    next.operations = [{ type: 'put', store: 'expenses', value: { ...operation.value, amountWon: 200 } }]
    await repo.commitDurableFinance(next, 1)
    await repo.close()
    const reopened = await open(name)
    expect(await reopened.getDurableFinanceCompletion(next.id)).toMatchObject({ revision: 2 })
    expect(await reopened.listDurableFinanceEffects(next.id)).toMatchObject([
      { kind: 'updated', writeKind: 'updated', verification: 'write-observed', recordId: operation.value.id },
    ])
  })

  it('rejects imported-looking records and refuses a completion for an unchanged finance write', async () => {
    const repo = await open()
    const imported = request()
    await expect(repo.commitDurableFinance(imported, 0)).rejects.toThrow(/예약한 새 금융 작업 ID/)
    expect(await repo.getDurableFinanceCompletion(imported.id)).toBeUndefined()
    expect((await repo.readSnapshot(['expenses'])).records.expenses).toEqual([])
    const input = request(await repo.reserveDurableFinanceId())
    await expect(repo.commitDurableFinance({ ...input, storageTrust: 'portable-imported' } as DurableFinanceCommit, 0))
      .rejects.toThrow(/형식/)
    await repo.commitDurableFinance(input, 0)
    const same = request(await repo.reserveDurableFinanceId())
    same.operations = input.operations
    await expect(repo.commitDurableFinance(same, 1)).rejects.toThrow(/변경된 금융 효과/)
    expect(await repo.getDurableFinanceCompletion(same.id)).toBeUndefined()
    expect((await repo.readSnapshot([])).revision).toBe(1)
  })

  it('aborts all writes, effects and history on revision conflict or an IndexedDB index failure', async () => {
    const repo = await open()
    const stale = request(await repo.reserveDurableFinanceId())
    await expect(repo.commitDurableFinance(stale, 1)).rejects.toBeInstanceOf(RevisionConflictError)
    expect(await repo.getDurableFinanceCompletion(stale.id)).toBeUndefined()
    expect(await repo.listDurableFinanceEffects(stale.id)).toEqual([])
    const input = request(await repo.reserveDurableFinanceId())
    const settlement = {
      date: '2026-12-05', status: 'completed' as const, budgetType: 'base' as const,
      budgetConfigured: true, budgetAmountWon: 100, totalExpensesWon: 0,
      remainingBudgetWon: 100, creditedSurplusWon: 100, overrunAmountWon: 0, settledAt: now,
    }
    input.operations = [
      ...input.operations,
      { type: 'put', store: 'settlements', value: { ...settlement, id: crypto.randomUUID() } },
      { type: 'put', store: 'settlements', value: { ...settlement, id: crypto.randomUUID() } },
    ]
    await expect(repo.commitDurableFinance(input, 0)).rejects.toThrow()
    expect((await repo.readSnapshot(['expenses', 'settlements']))).toEqual({
      revision: 0, records: { expenses: [], settlements: [] },
    })
    expect(await repo.getDurableFinanceCompletion(input.id)).toBeUndefined()
    expect(await repo.listDurableFinanceEffects(input.id)).toEqual([])
  })

  it('requires every lease and the inactive restore barrier, and fences an expired owner', async () => {
    const repo = await open()
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const a = await repo.acquireOperationLease('finance-a', 100)
    const b = await repo.acquireOperationLease('finance-b', 100)
    const restore = await repo.acquireOperationLease('restore-barrier', 100)
    const input = request(await repo.reserveDurableFinanceId())
    input.leases = [{ active: a }, { active: { ...b, fencingToken: b.fencingToken + 1 } }]
    await expect(repo.commitDurableFinance(input, 0)).rejects.toBeInstanceOf(OperationLeaseConflictError)
    input.leases = [{ active: a }, { active: b }, { inactiveOperationId: 'restore-barrier' }]
    await expect(repo.commitDurableFinance(input, 0)).rejects.toBeInstanceOf(OperationLeaseConflictError)
    expect(await repo.getDurableFinanceCompletion(input.id)).toBeUndefined()
    expect(await repo.listDurableFinanceEffects(input.id)).toEqual([])
    await repo.releaseOperationLease(restore)
    clock += 101
    const successor = await repo.acquireOperationLease('finance-a', 100)
    await expect(repo.commitDurableFinance(input, 0)).rejects.toBeInstanceOf(OperationLeaseConflictError)
    const newB = await repo.acquireOperationLease('finance-b', 100)
    input.leases = [{ active: successor }, { active: newB }, { inactiveOperationId: 'restore-barrier' }]
    await repo.commitDurableFinance(input, 0)
    expect((await repo.getDurableFinanceCompletion(input.id))?.revision).toBe(1)
  })

  it('supports multiple conditions in the existing commit API without bypassing a failed condition', async () => {
    const repo = await open()
    const lease = await repo.acquireOperationLease('owner', 60_000)
    const barrier = await repo.acquireOperationLease('restore-barrier', 60_000)
    const write = [{ type: 'put' as const, store: 'expenses' as const, value: expense() }]
    await expect(repo.commitIfRevision(write, 0, [
      { active: lease }, { inactiveOperationId: 'restore-barrier' },
    ])).rejects.toBeInstanceOf(OperationLeaseConflictError)
    expect((await repo.readSnapshot(['expenses']))).toEqual({ revision: 0, records: { expenses: [] } })
    await repo.releaseOperationLease(barrier)
    await repo.commitIfRevision(write, 0, [{ active: lease }, { inactiveOperationId: 'restore-barrier' }])
    expect((await repo.readSnapshot(['expenses'])).records.expenses).toHaveLength(1)
  })

  it('serializes competing completions with the same ID across connections', async () => {
    const name = `finance-race-${crypto.randomUUID()}`
    const a = await open(name)
    const b = await open(name)
    const input = request(await a.reserveDurableFinanceId())
    const outcomes = await Promise.allSettled([a.commitDurableFinance(input, 0), b.commitDurableFinance(input, 0)])
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter(({ status }) => status === 'rejected')).toHaveLength(1)
    expect((await a.readSnapshot(['expenses'])).records.expenses).toHaveLength(1)
    expect(await a.listDurableFinanceEffects(input.id)).toHaveLength(1)
  })

  it('aborts an upgrade with invalid existing unique-index data and leaves v7 intact', async () => {
    const name = `upgrade-abort-${crypto.randomUUID()}`
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 7)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('settlements', { keyPath: 'id' })
        store.put({ id: 'one', date: '2026-12-05' })
        store.put({ id: 'two', date: '2026-12-05' })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    old.close()
    const repo = new IndexedDbSavingsRepository(name)
    repositories.push(repo)
    await expect(repo.initialize()).rejects.toThrow()
    const unchanged = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 7)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(unchanged.version).toBe(7)
    expect(unchanged.objectStoreNames.contains('__durableFinanceCompletions')).toBe(false)
    const count = unchanged.transaction('settlements').objectStore('settlements').count()
    expect(await new Promise<number>((resolve, reject) => {
      count.onsuccess = () => resolve(count.result)
      count.onerror = () => reject(count.error)
    })).toBe(2)
    unchanged.close()
  })

  it('reports a blocked v7 upgrade without modifying the open database', async () => {
    const name = `upgrade-blocked-${crypto.randomUUID()}`
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 7)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const repo = new IndexedDbSavingsRepository(name)
    repositories.push(repo)
    try {
      await expect(repo.initialize()).rejects.toThrow('blocked')
      expect(old.version).toBe(7)
    } finally {
      old.close()
    }
  })
})
