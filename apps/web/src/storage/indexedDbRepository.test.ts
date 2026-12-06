import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import {
  DurableRestoreOperationConflictError,
  OperationLeaseConflictError,
  RevisionConflictError,
} from './repository'
import type { ExpenseRecord } from '../domain/models'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('IndexedDbSavingsRepository', () => {
  it('keeps restore idempotency records outside replaceable backup stores and commits them atomically', async () => {
    const name = `durable-restore-${crypto.randomUUID()}`
    const first = new IndexedDbSavingsRepository(name)
    repositories.push(first)
    await first.initialize()
    const pending = {
      id: crypto.randomUUID(),
      kind: 'restore-overwrite' as const,
      requestHash: 'a'.repeat(64),
      status: 'pending' as const,
      createdAt: '2026-12-06T12:00:00.000Z',
      statusChangedAt: '2026-12-06T12:00:00.000Z',
      beforeRevision: 0,
      beforeSnapshotHash: 'b'.repeat(64),
    }
    await expect(first.reserveRestoreOperation(pending)).resolves.toEqual(pending)
    await expect(first.reserveRestoreOperation(pending)).resolves.toEqual(pending)
    await expect(first.reserveRestoreOperation({ ...pending, requestHash: 'c'.repeat(64) }))
      .rejects.toBeInstanceOf(DurableRestoreOperationConflictError)
    const lease = await first.acquireOperationLease(pending.id, 60_000)
    const completed = {
      ...pending,
      status: 'completed' as const,
      completedAt: '2026-12-06T12:01:00.000Z',
      statusChangedAt: '2026-12-06T12:01:00.000Z',
      afterSnapshotHash: 'd'.repeat(64),
      result: { finalBalanceWon: 0, undoUntil: '2026-12-07T12:00:00.000Z', rollbackArtifactId: crypto.randomUUID() },
    }
    const expense = {
      id: crypto.randomUUID(), name: 'restore target', amountWon: 100,
      occurredAt: '2026-12-06T12:00:00.000Z', createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    }
    await expect(first.commitIfRevision([
      { type: 'put', store: 'expenses', value: expense },
    ], 0, { active: lease }, {
      expectedRequestHash: pending.requestHash,
      value: completed,
    })).resolves.toBeUndefined()
    await first.releaseOperationLease(lease)
    expect(await first.getRestoreOperation(pending.id)).toEqual(completed)
    expect(await first.listRestoreOperations()).toEqual([completed])
    await first.commit([{ type: 'delete', store: 'backupOperations', id: pending.id }])
    const reopened = new IndexedDbSavingsRepository(name)
    repositories.push(reopened)
    await reopened.initialize()
    expect(await reopened.getRestoreOperation(pending.id)).toEqual(completed)
    expect(await reopened.get('expenses', expense.id)).toEqual(expense)
  })

  it('aborts financial data writes when a durable restore completion precondition conflicts', async () => {
    const repository = new IndexedDbSavingsRepository(`durable-restore-atomic-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const pending = {
      id: crypto.randomUUID(), kind: 'restore-merge' as const,
      requestHash: 'a'.repeat(64), status: 'pending' as const,
      createdAt: '2026-12-06T12:00:00.000Z', statusChangedAt: '2026-12-06T12:00:00.000Z',
      beforeRevision: 0, beforeSnapshotHash: 'b'.repeat(64),
    }
    await repository.reserveRestoreOperation(pending)
    const lease = await repository.acquireOperationLease(pending.id, 60_000)
    const expense = {
      id: crypto.randomUUID(), name: 'must rollback', amountWon: 100,
      occurredAt: '2026-12-06T12:00:00.000Z', createdAt: '2026-12-06T12:00:00.000Z',
      updatedAt: '2026-12-06T12:00:00.000Z',
    }
    const completed = {
      ...pending, status: 'completed' as const, completedAt: '2026-12-06T12:01:00.000Z',
      statusChangedAt: '2026-12-06T12:01:00.000Z', afterSnapshotHash: 'd'.repeat(64),
      result: { finalBalanceWon: 0, undoUntil: '2026-12-07T12:00:00.000Z', rollbackArtifactId: crypto.randomUUID() },
    }
    await expect(repository.commitIfRevision([
      { type: 'put', store: 'expenses', value: expense },
    ], 0, { active: lease }, {
      expectedRequestHash: 'f'.repeat(64), value: completed,
    })).rejects.toBeInstanceOf(DurableRestoreOperationConflictError)
    expect(await repository.get('expenses', expense.id)).toBeUndefined()
    expect(await repository.getRestoreOperation(pending.id)).toEqual(pending)
  })

  it('serializes leases and fences stale owners without changing the finance revision', async () => {
    const name = `lease-${crypto.randomUUID()}`
    const first = new IndexedDbSavingsRepository(name)
    const second = new IndexedDbSavingsRepository(name)
    repositories.push(first, second)
    await Promise.all([first.initialize(), second.initialize()])
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const [lease, denied] = await Promise.allSettled([
      first.acquireOperationLease('restore', 100),
      second.acquireOperationLease('restore', 100),
    ])
    expect(lease.status).toBe('fulfilled')
    expect(denied.status).toBe('rejected')
    if (lease.status !== 'fulfilled') throw lease.reason
    await first.renewOperationLease(lease.value, 100)
    expect((await first.readSnapshot([])).revision).toBe(0)
    await expect(second.commitIfRevision([
      { type: 'put', store: 'settings', value: { id: 'default', theme: 'dark', fontSize: 'medium' } },
    ], 0, { inactiveOperationId: 'restore' })).rejects.toBeInstanceOf(OperationLeaseConflictError)
    clock += 101
    const next = await second.acquireOperationLease('restore', 100)
    expect(next.fencingToken).toBe(lease.value.fencingToken + 1)
    await expect(first.renewOperationLease(lease.value, 100)).rejects.toBeInstanceOf(OperationLeaseConflictError)
    await expect(first.releaseOperationLease(lease.value)).rejects.toBeInstanceOf(OperationLeaseConflictError)
    const changes = [{ type: 'put' as const, store: 'settings' as const, value: { id: 'default', theme: 'dark' as const, fontSize: 'medium' as const } }]
    await expect(first.commitIfRevision(changes, 0, { active: lease.value })).rejects.toBeInstanceOf(OperationLeaseConflictError)
    expect(await first.get('settings', 'default')).toBeUndefined()
    await second.commitIfRevision(changes, 0, { active: next })
    await expect(second.commitIfRevision(changes, 0, { active: next })).rejects.toBeInstanceOf(RevisionConflictError)
    await expect(first.commitIfRevision(changes, 0, { active: lease.value })).rejects.toBeInstanceOf(OperationLeaseConflictError)
    await second.releaseOperationLease(next)
    const third = await first.acquireOperationLease('restore', 100)
    expect(third.fencingToken).toBe(next.fencingToken + 1)
  })
  it('creates its stores and commits records atomically', async () => {
    const repository = new IndexedDbSavingsRepository(`test-${crypto.randomUUID()}`)
    repositories.push(repository)

    await repository.initialize()
    await repository.commitIfRevision([
      {
        type: 'put',
        store: 'settings',
        value: { id: 'default', theme: 'system', fontSize: 'medium' },
      },
      {
        type: 'put',
        store: 'expenses',
        value: {
          id: 'expense-1',
          name: '점심',
          amountWon: 10000,
          occurredAt: '2026-12-06T12:00:00+09:00',
          createdAt: '2026-12-06T12:00:00+09:00',
          updatedAt: '2026-12-06T12:00:00+09:00',
        },
      },
    ], (await repository.readSnapshot([])).revision)

    await expect(repository.get('settings', 'default')).resolves.toEqual({
      id: 'default',
      theme: 'system',
      fontSize: 'medium',
    })
    await expect(repository.get('expenses', 'expense-1')).resolves.toMatchObject({
      id: 'expense-1',
      amountWon: 10000,
    })
    await expect(repository.list('notifications')).resolves.toEqual([])
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
  })

  it('requires initialization before reads', async () => {
    const repository = new IndexedDbSavingsRepository(`test-${crypto.randomUUID()}`)
    repositories.push(repository)

    await expect(repository.get('settings', 'default')).rejects.toThrow(
      'Initialize the IndexedDB repository',
    )
  })

  it('migrates a Phase 2 database without losing its existing records', async () => {
    const databaseName = `migration-${crypto.randomUUID()}`
    const oldDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('settings', { keyPath: 'id' })
        request.result.createObjectStore('budgetRules', { keyPath: 'id' })
        request.result.createObjectStore('expenses', { keyPath: 'id' })
        request.result.createObjectStore('savingsLedger', { keyPath: 'id' })
        request.transaction?.objectStore('settings').put({
          id: 'default',
          theme: 'dark',
          fontSize: 'large',
        })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    oldDatabase.close()

    const repository = new IndexedDbSavingsRepository(databaseName)
    repositories.push(repository)
    await repository.initialize()

    await expect(repository.get('settings', 'default')).resolves.toMatchObject({
      theme: 'dark',
      fontSize: 'large',
    })
    await expect(repository.list('settlements')).resolves.toEqual([])
  })

  it('migrates a Phase 3 database to the wishlist store without losing finance data', async () => {
    const databaseName = `phase3-migration-${crypto.randomUUID()}`
    const oldDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 2)
      request.onupgradeneeded = () => {
        const database = request.result
        database.createObjectStore('settings', { keyPath: 'id' })
        database.createObjectStore('budgetRules', { keyPath: 'id' })
        database.createObjectStore('expenses', { keyPath: 'id' })
        database.createObjectStore('savingsLedger', { keyPath: 'id' })
        database.createObjectStore('settlements', { keyPath: 'id' }).createIndex('by-date', 'date', { unique: true })
        database.createObjectStore('overdrafts', { keyPath: 'id' }).createIndex('by-settlement-id', 'settlementId', { unique: true })
        request.transaction?.objectStore('expenses').put({
          id: 'existing-expense',
          name: '보존 지출',
          amountWon: 1000,
          occurredAt: '2026-12-06T12:00:00+09:00',
          createdAt: '2026-12-06T12:00:00+09:00',
          updatedAt: '2026-12-06T12:00:00+09:00',
        })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    oldDatabase.close()

    const repository = new IndexedDbSavingsRepository(databaseName)
    repositories.push(repository)
    await repository.initialize()

    await expect(repository.get('expenses', 'existing-expense')).resolves.toMatchObject({
      name: '보존 지출',
    })
    await expect(repository.list('wishlist')).resolves.toEqual([])
    await expect(repository.list('notifications')).resolves.toEqual([])
    await expect(repository.list('backupArtifacts')).resolves.toEqual([])
  })

  it('shares one initialization when two callers open the repository concurrently', async () => {
    const repository = new IndexedDbSavingsRepository(`concurrent-${crypto.randomUUID()}`)
    repositories.push(repository)

    await Promise.all([repository.initialize(), repository.initialize()])
    await repository.commit([
      { type: 'put', store: 'settings', value: { id: 'default', theme: 'system', fontSize: 'medium' } },
    ])

    await expect(repository.get('settings', 'default')).resolves.toMatchObject({
      theme: 'system',
    })
  })

  it('aborts all writes when a value cannot be cloned', async () => {
    const repository = new IndexedDbSavingsRepository(`abort-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()

    const invalidExpense = new Proxy<ExpenseRecord>(
      {
        id: 'expense-1',
        name: '프록시 테스트',
        amountWon: 1,
        occurredAt: '2026-12-06T12:00:00+09:00',
        createdAt: '2026-12-06T12:00:00+09:00',
        updatedAt: '2026-12-06T12:00:00+09:00',
      },
      {},
    )

    await expect(
      repository.commitIfRevision([
        {
          type: 'put',
          store: 'settings',
          value: { id: 'default', theme: 'system', fontSize: 'medium' },
        },
        { type: 'put', store: 'expenses', value: invalidExpense },
      ], (await repository.readSnapshot([])).revision),
    ).rejects.toThrow()
    await expect(repository.get('settings', 'default')).resolves.toBeUndefined()
    await expect(repository.readSnapshot([])).resolves.toEqual({ revision: 0, records: {} })
  })

  it('upgrades a version 5 database without changing data or indexes', async () => {
    const name = `v5-${crypto.randomUUID()}`
    const oldDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 5)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('settings', { keyPath: 'id' })
        request.result.createObjectStore('settlements', { keyPath: 'id' })
          .createIndex('by-date', 'date', { unique: true })
        request.transaction!.objectStore('settings').put({
          id: 'default', theme: 'dark', fontSize: 'large',
        })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    oldDatabase.close()
    const repository = new IndexedDbSavingsRepository(name)
    repositories.push(repository)
    await repository.initialize()

    await expect(repository.readSnapshot(['settings', 'expenses'])).resolves.toEqual({
      revision: 0,
      records: {
        settings: [{ id: 'default', theme: 'dark', fontSize: 'large' }],
        expenses: [],
      },
    })
    await repository.commit([
      { type: 'put', store: 'settings', value: { id: 'default', theme: 'light', fontSize: 'large' } },
    ])
    await expect(repository.readSnapshot(['settings'])).resolves.toMatchObject({
      revision: 1, records: { settings: [{ theme: 'light' }] },
    })
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 8)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(database.transaction('settlements').objectStore('settlements').index('by-date').unique).toBe(true)
    database.close()
  })

  it('upgrades version 6 while preserving finance records and revision', async () => {
    const name = `v6-${crypto.randomUUID()}`
    const oldDatabase = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 6)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('__repositoryMetadata', { keyPath: 'id' })
        request.result.createObjectStore('savingsLedger', { keyPath: 'id' })
        request.transaction!.objectStore('__repositoryMetadata').put({ id: 'revision', value: 7 })
        request.transaction!.objectStore('savingsLedger').put({
          id: 'ledger-1', kind: 'manual-deposit', amountWon: 1000,
          occurredAt: '2026-12-06T12:00:00+09:00', recordedAt: '2026-12-06T12:00:00+09:00', sequence: 0,
        })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    oldDatabase.close()
    const repository = new IndexedDbSavingsRepository(name)
    repositories.push(repository)
    await repository.initialize()
    const snapshot = await repository.readSnapshot(['savingsLedger', 'financeOperations'])
    expect(snapshot.revision).toBe(7)
    expect(snapshot.records.savingsLedger[0]).toMatchObject({ id: 'ledger-1', amountWon: 1000 })
    expect(snapshot.records.financeOperations).toEqual([])
  })

  it('serializes competing guarded writes across handles and counts legacy writes', async () => {
    const name = `cas-${crypto.randomUUID()}`
    const first = new IndexedDbSavingsRepository(name)
    const second = new IndexedDbSavingsRepository(name)
    repositories.push(first, second)
    await Promise.all([first.initialize(), second.initialize()])
    const [a, b] = await Promise.all([
      first.readSnapshot(['settings', 'expenses']),
      second.readSnapshot(['settings', 'expenses']),
    ])
    expect(a).toEqual(b)
    const results = await Promise.allSettled([
      first.commitIfRevision([
        { type: 'put', store: 'settings', value: { id: 'first', theme: 'dark', fontSize: 'medium' } },
      ], a.revision),
      second.commitIfRevision([
        { type: 'put', store: 'settings', value: { id: 'second', theme: 'light', fontSize: 'medium' } },
      ], b.revision),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const failed = results.find((result) => result.status === 'rejected')
    expect(failed?.status === 'rejected' && failed.reason).toBeInstanceOf(RevisionConflictError)
    const snapshot = await first.readSnapshot(['settings', 'expenses'])
    expect(snapshot.revision).toBe(1)
    expect(snapshot.records.settings).toHaveLength(1)
    expect(snapshot.records.expenses).toEqual([])

    await second.commit([
      { type: 'delete', store: 'settings', id: 'missing' },
    ])
    await expect(first.commitIfRevision([], snapshot.revision)).rejects.toBeInstanceOf(RevisionConflictError)
    await expect(first.readSnapshot([])).resolves.toEqual({ revision: 2, records: {} })
  })

  it('reads revision and multiple stores from the same transactional snapshot', async () => {
    const name = `snapshot-${crypto.randomUUID()}`
    const writer = new IndexedDbSavingsRepository(name)
    const reader = new IndexedDbSavingsRepository(name)
    repositories.push(writer, reader)
    await Promise.all([writer.initialize(), reader.initialize()])
    for (let revision = 1; revision <= 10; revision++) {
      const currentRevision = (await writer.readSnapshot([])).revision
      const [, snapshot] = await Promise.all([
        writer.commitIfRevision([
          { type: 'put', store: 'settings', value: {
            id: 'default', theme: revision % 2 ? 'dark' : 'light', fontSize: 'medium',
          } },
          { type: 'put', store: 'expenses', value: {
            id: 'expense', name: 'snapshot', amountWon: revision,
            occurredAt: '2026-12-06T12:00:00+09:00',
            createdAt: '2026-12-06T12:00:00+09:00',
            updatedAt: '2026-12-06T12:00:00+09:00',
          } },
        ], currentRevision),
        reader.readSnapshot(['settings', 'expenses']),
      ])
      expect(snapshot.records.expenses[0]?.amountWon).toBe(snapshot.revision)
      expect(snapshot.records.settings[0]?.theme).toBe(snapshot.revision % 2 ? 'dark' : 'light')
    }
  })

  it('checks empty guards without incrementing and rolls back failed assertions and unique writes', async () => {
    const repository = new IndexedDbSavingsRepository(`rollback-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await repository.commitIfRevision([], 0)
    await repository.commit([])
    await expect(repository.readSnapshot([])).resolves.toEqual({ revision: 0, records: {} })
    const settings = { id: 'default', theme: 'dark' as const, fontSize: 'medium' as const }
    await repository.commit([{ type: 'put', store: 'settings', value: settings }])
    await expect(repository.commitIfRevision([
      { type: 'put', store: 'settings', value: { ...settings, theme: 'light' } },
      { type: 'assert-absent', store: 'settings', id: 'default' },
    ], 1)).rejects.toThrow('Storage precondition failed')
    await expect(repository.commitIfRevision([
      { type: 'put', store: 'settings', value: { ...settings, theme: 'light' } },
      { type: 'add', store: 'settings', value: settings },
    ], 1)).rejects.toThrow()
    await expect(repository.readSnapshot(['settings'])).resolves.toEqual({
      revision: 1, records: { settings: [settings] },
    })
    await expect(repository.commitIfRevision([], 0)).rejects.toBeInstanceOf(RevisionConflictError)
    await expect(repository.readSnapshot([])).resolves.toEqual({ revision: 1, records: {} })
  })

  it('rolls back revision and unrelated writes on a unique index violation', async () => {
    const repository = new IndexedDbSavingsRepository(`unique-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const settlement = {
      id: 'one', date: '2026-12-06', status: 'completed' as const,
      budgetAmountWon: 0, budgetType: 'unconfigured' as const, budgetConfigured: false,
      totalExpensesWon: 0, remainingBudgetWon: 0, overrunAmountWon: 0,
      settledAt: '2026-12-06T12:00:00+09:00', creditedSurplusWon: 0,
    }
    await repository.commitIfRevision(
      [{ type: 'add', store: 'settlements', value: settlement }],
      (await repository.readSnapshot([])).revision,
    )
    await expect(repository.commitIfRevision([
      { type: 'put', store: 'settings', value: { id: 'default', theme: 'dark', fontSize: 'medium' } },
      { type: 'add', store: 'settlements', value: { ...settlement, id: 'two' } },
    ], 1)).rejects.toThrow()
    await expect(repository.readSnapshot(['settings', 'settlements'])).resolves.toEqual({
      revision: 1, records: { settings: [], settlements: [settlement] },
    })
  })

  it('rejects unguarded finance writes before applying any operations', async () => {
    const repository = new IndexedDbSavingsRepository(`unguarded-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const stores = ['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'] as const
    for (const store of stores) {
      await expect(repository.commit([
        { type: 'put', store: 'settings', value: { id: 'default', theme: 'dark', fontSize: 'medium' } },
        { type: 'delete', store, id: 'missing' },
      ])).rejects.toThrow('Finance store writes require commitIfRevision')
    }
    await expect(repository.commit([
      { type: 'add', store: 'expenses', value: {
        id: 'expense', name: 'test', amountWon: 1,
        occurredAt: '2026-12-06T12:00:00+09:00',
        createdAt: '2026-12-06T12:00:00+09:00',
        updatedAt: '2026-12-06T12:00:00+09:00',
      } },
    ])).rejects.toThrow('Finance store writes require commitIfRevision')
    await expect(repository.readSnapshot(['settings', 'expenses'])).resolves.toEqual({
      revision: 0, records: { settings: [], expenses: [] },
    })
    await repository.commit([{ type: 'assert-absent', store: 'expenses', id: 'missing' }])
    await expect(repository.readSnapshot([])).resolves.toEqual({ revision: 1, records: {} })
  })

  it('notifies other handles only after a financial commit succeeds', async () => {
    const name = `changes-${crypto.randomUUID()}`
    const observer = new IndexedDbSavingsRepository(name)
    const writer = new IndexedDbSavingsRepository(name)
    repositories.push(observer, writer)
    await Promise.all([observer.initialize(), writer.initialize()])
    let changes = 0
    const unsubscribe = observer.subscribeFinanceChanges(() => { changes += 1 })
    try {
      await writer.commit([{ type: 'delete', store: 'settings', id: 'missing' }])
      expect(changes).toBe(0)
      await writer.commitIfRevision([{ type: 'delete', store: 'expenses', id: 'missing' }], 1)
      expect(changes).toBe(1)
      await expect(writer.commitIfRevision([
        { type: 'delete', store: 'expenses', id: 'missing' },
      ], 1)).rejects.toBeInstanceOf(RevisionConflictError)
      expect(changes).toBe(1)
    } finally {
      unsubscribe()
    }
  })

  it.skipIf(typeof BroadcastChannel === 'undefined')('receives a cross-context finance change hint', async () => {
    const name = `broadcast-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    repositories.push(repository)
    await repository.initialize()
    let notified!: () => void
    const notification = new Promise<void>((resolve) => { notified = resolve })
    const unsubscribe = repository.subscribeFinanceChanges(notified)
    const channel = new BroadcastChannel(`haru-savings-finance:${name}`)
    try {
      channel.postMessage('another-context')
      await notification
    } finally {
      channel.close()
      unsubscribe()
    }
  })

  it('rejects corrupt and overflowing revisions without writing records', async () => {
    const name = `invalid-revision-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    repositories.push(repository)
    await repository.initialize()
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 8)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const setRevision = (value: unknown) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('__repositoryMetadata', 'readwrite')
      transaction.objectStore('__repositoryMetadata').put({ id: 'revision', value })
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
    })
    try {
      await setRevision(-1)
      await expect(repository.readSnapshot([])).rejects.toThrow('revision is corrupt')
      await expect(repository.commit([{ type: 'delete', store: 'settings', id: 'default' }]))
        .rejects.toThrow('revision is corrupt')
      await setRevision(Number.MAX_SAFE_INTEGER)
      await repository.commitIfRevision([], Number.MAX_SAFE_INTEGER)
      await expect(repository.commit([{ type: 'delete', store: 'settings', id: 'default' }]))
        .rejects.toThrow('cannot be incremented safely')
      await expect(repository.readSnapshot(['settings'])).resolves.toEqual({
        revision: Number.MAX_SAFE_INTEGER, records: { settings: [] },
      })
      await expect(repository.commitIfRevision([], NaN)).rejects.toThrow('non-negative safe integer')
    } finally {
      database.close()
    }
  })

  it('closes its connection on versionchange so another client can upgrade', async () => {
    const name = `versionchange-${crypto.randomUUID()}`
    const repository = new IndexedDbSavingsRepository(name)
    repositories.push(repository)
    await repository.initialize()
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 9)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('Upgrade was blocked'))
    })
    upgraded.close()
    await expect(repository.readSnapshot([])).rejects.toThrow('Initialize the IndexedDB repository')
    await expect(repository.initialize()).rejects.toThrow()
  })
})
