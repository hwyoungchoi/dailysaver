import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import type { ExpenseRecord } from '../domain/models'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('IndexedDbSavingsRepository', () => {
  it('creates its stores and commits records atomically', async () => {
    const repository = new IndexedDbSavingsRepository(`test-${crypto.randomUUID()}`)
    repositories.push(repository)

    await repository.initialize()
    await repository.commit([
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
    ])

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
      repository.commit([
        {
          type: 'put',
          store: 'settings',
          value: { id: 'default', theme: 'system', fontSize: 'medium' },
        },
        { type: 'put', store: 'expenses', value: invalidExpense },
      ]),
    ).rejects.toThrow()
    await expect(repository.get('settings', 'default')).resolves.toBeUndefined()
  })
})
