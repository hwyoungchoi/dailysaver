import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackupContent, previewBackupContent, readBackupSnapshot } from './backupArchive'
import { migrateSchema7OperationForPreview, SCHEMA_9_RESTORE_BLOCKED, validateSchema9Operations } from './backupSchema9'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { planBackupMerge, prepareOverwriteConfirmation, restoreBackupMerge, restoreBackupOverwrite } from './restoreManager'

const now = '2026-12-06T03:00:00+09:00'
const repositories: IndexedDbSavingsRepository[] = []

async function repository() {
  const instance = new IndexedDbSavingsRepository(`schema9-${crypto.randomUUID()}`)
  repositories.push(instance)
  await instance.initialize()
  return instance
}

function operation() {
  const id = crypto.randomUUID()
  return {
    id, requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64), status: 'completed',
    createdAt: now, kind: 'deposit', hashVersion: 1, state: 'completed', changedAt: now,
    attempt: 1, effectsComplete: false, evidenceVersion: 1, verification: 'unverified',
    origin: 'unknown-origin',
    history: [{ from: null, to: 'completed', changedAt: now, attempt: 1, source: 'migration' }],
    result: { balanceWon: 0, records: [] },
    effects: ['create', 'update', 'delete', 'cancel', 'restore'].map((change) => ({
      effectId: crypto.randomUUID(), operationId: id, store: 'expenses', recordId: crypto.randomUUID(),
      change, beforeExists: change !== 'create', afterExists: change !== 'delete',
      atomic: false, evidence: 'unverified',
    })),
  }
}

async function archive(operations: unknown[], schemaVersion = 9, ledger: unknown[] = []) {
  const repo = await repository()
  const content = await createBackupContent(await readBackupSnapshot(repo), {
    compressed: false, encryption: { kind: 'none' }, createdAt: now,
  })
  const envelope = JSON.parse(content) as { schemaVersion: number; content: string }
  const payload = JSON.parse(atob(envelope.content)) as {
    schemaVersion: number; dataStructureId: string; includedData: string[]
    data: Record<string, unknown>; sha256: string
  }
  envelope.schemaVersion = schemaVersion
  payload.schemaVersion = schemaVersion
  payload.data.financeOperations = operations
  payload.data.savingsLedger = ledger
  if (schemaVersion < 7) delete payload.data.financeOperations
  if (schemaVersion < 4) {
    delete payload.data.expenseDeletionEvents
    delete payload.data.financialDeletionAudits
  }
  payload.includedData = payload.includedData.filter((store) => Object.hasOwn(payload.data, store))
  Object.assign(envelope, { includedData: payload.includedData })
  const metadata = {
    schemaVersion: payload.schemaVersion, dataStructureId: payload.dataStructureId,
    includedData: payload.includedData, data: payload.data,
  }
  const hashInput = schemaVersion < 5 ? payload.data : metadata
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(hashInput))))
  payload.sha256 = [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  envelope.content = btoa(JSON.stringify(payload))
  return JSON.stringify(envelope)
}

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((instance) => instance.close()))
})

describe('schema 9 preview-only backup', () => {
  it('converts whole schema 1 through 7 backups for separate read-only schema 9 inspection', async () => {
    const op = {
      id: crypto.randomUUID(), requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64),
      status: 'pending', createdAt: now,
    }
    for (let version = 1; version <= 7; version++) {
      const preview = await previewBackupContent(await archive(version === 7 ? [op] : [], version))
      expect(preview.sourceSchemaVersion).toBe(version)
      expect(preview.schemaVersion).toBe(7)
      expect(preview.schema9MigrationSteps.slice(-2)).toEqual([
        'v7 → v8: 기존 금융 작업 필드 보존', 'v8 → v9: 금융 작업을 확인 필요 증거로 변환',
      ])
      expect(preview.storageTrust).toBe('portable-imported')
      for (const store of preview.includedData) {
        if (store !== 'financeOperations') expect(preview.schema9Snapshot[store]).toEqual(preview.snapshot[store])
      }
      if (version === 7) {
        expect(preview.snapshot.financeOperations).toEqual([op])
        expect(preview.schema9Snapshot.financeOperations[0]).toMatchObject({
          id: op.id, state: 'needs-review', verification: 'legacy-unverified',
          history: [{ source: 'migration' }], effectsComplete: false,
        })
      }
    }
  })

  it('keeps the original schema 7 preview usable while rejecting its schema 9 projection', async () => {
    const preview = await previewBackupContent(await archive([], 7))
    const target = await repository()
    const local = await readBackupSnapshot(target)
    await expect(planBackupMerge(local, preview.snapshot)).resolves.toBeDefined()
    await expect(planBackupMerge(local, preview.schema9Snapshot)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(prepareOverwriteConfirmation(target, preview, now, { expenseIds: new Set() }))
      .resolves.toBeDefined()
    await expect(prepareOverwriteConfirmation(target, { ...preview, snapshot: preview.schema9Snapshot }, now, { expenseIds: new Set() }))
      .rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
  })

  it.each([12, 13])('preserves task %i schema 8 fields without trusting atomic claims', async (task) => {
    const id = crypto.randomUUID()
    const ledgerId = crypto.randomUUID()
    const op = {
      id, requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64), status: 'completed', createdAt: now,
      operationKind: 'manual-deposit', operationState: 'completed', retryCount: 1,
      stateHistory: [{ from: null, to: 'completed', changedAt: now }],
      ...(task === 13 ? { startedRevision: 3 } : {}),
      result: {
        balanceWon: 100, beforeRevision: 3, afterRevision: 4, effectVerification: 'atomic',
        ...(task === 13 ? { beforeBalanceWon: 0 } : {}),
        records: [{ store: 'savingsLedger', id: ledgerId, change: 'created' }],
      },
    }
    const ledger = [{ id: ledgerId, kind: 'manual-deposit', amountWon: 100, occurredAt: now, recordedAt: now, sequence: 1, operationId: id }]
    const preview = await previewBackupContent(await archive([op], 8, ledger))
    expect(preview).toMatchObject({ sourceSchemaVersion: 8, schemaVersion: 9, storageTrust: 'portable-imported' })
    expect(preview.snapshot.savingsLedger).toEqual(ledger)
    expect(preview.snapshot.financeOperations[0]).toMatchObject({
      id, state: 'completed', verification: 'legacy-unverified', effectsComplete: false,
      origin: 'unknown-origin', effects: [], history: [{ source: 'migration' }],
      legacySchema8: {
        operationKind: op.operationKind, operationState: op.operationState, stateHistory: op.stateHistory,
        retryCount: 1, result: op.result,
      },
    })
    const converted = preview.snapshot.financeOperations[0] as typeof preview.snapshot.financeOperations[0] & {
      legacySchema8: { startedRevision?: number; result: { beforeBalanceWon?: number } }
    }
    expect(converted.legacySchema8.startedRevision).toBe(task === 13 ? 3 : undefined)
    expect(converted.legacySchema8.result.beforeBalanceWon).toBe(task === 13 ? 0 : undefined)
    const roundTrip = await previewBackupContent(await archive(preview.schema9Snapshot.financeOperations, 9, ledger))
    expect(roundTrip.schema9Snapshot.financeOperations).toEqual(preview.schema9Snapshot.financeOperations)
    expect(roundTrip.storageTrust).toBe('portable-imported')
    await expect(previewBackupContent(await archive([{
      ...preview.schema9Snapshot.financeOperations[0], verification: 'verified',
    }], 9, ledger))).rejects.toThrow(/승격할 수 없습니다/)
    const migrated = preview.schema9Snapshot.financeOperations[0]
    await expect(previewBackupContent(await archive([{
      ...migrated, result: { ...migrated.result, balanceWon: 999 },
    }], 9, ledger))).rejects.toThrow(/원본 결과가 일치하지 않습니다/)
    const target = await repository()
    const before = await target.readSnapshot(['expenses', 'financeOperations', 'savingsLedger'])
    const exceptions = { expenseIds: new Set<string>() }
    await expect(prepareOverwriteConfirmation(target, preview, now, { expenseIds: new Set() }))
      .rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(planBackupMerge(await readBackupSnapshot(target), preview.snapshot)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(restoreBackupOverwrite(target, preview, now, exceptions, undefined)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(restoreBackupMerge(target, preview.snapshot, 0, 0, now)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    expect(await target.readSnapshot(['expenses', 'financeOperations', 'savingsLedger'])).toEqual(before)
  })

  it('accepts schema 8 records with absent optional fields and rejects malformed records', async () => {
    const op = {
      id: crypto.randomUUID(), requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64),
      status: 'pending', createdAt: now,
    }
    const preview = await previewBackupContent(await archive([op], 8))
    expect(preview.snapshot.financeOperations[0]).toMatchObject({
      id: op.id, state: 'needs-review', verification: 'legacy-unverified', legacySchema8: {},
    })
    await expect(previewBackupContent(await archive([{ ...op, operationState: 'not-a-state' }], 8))).rejects.toThrow(/schema 8/)
    await expect(previewBackupContent(await archive([op, op], 8))).rejects.toThrow(/중복/)
    await expect(previewBackupContent(await archive([{
      ...op, status: 'completed', result: { balanceWon: 1, records: [{ store: 'expenses', id: 'x', change: 'bad' }] },
    }], 8))).rejects.toThrow(/효과 참조/)
  })

  it('reports an unverifiable ledger operation link without guessing its history', async () => {
    const operationId = crypto.randomUUID()
    const entry = {
      id: crypto.randomUUID(), kind: 'manual-deposit', amountWon: 100,
      occurredAt: now, recordedAt: now, sequence: 1, operationId,
    }
    const preview = await previewBackupContent(await archive([], 8, [entry]))
    expect(preview.snapshot.savingsLedger).toEqual([entry])
    expect(preview.referenceWarnings).toEqual([expect.stringContaining(operationId)])
    await expect(previewBackupContent(await archive([], 8, [{ ...entry, operationId: 'invalid' }]))).rejects.toThrow()
  })

  it('reports missing historical result references without discarding the backup', async () => {
    const op = {
      id: crypto.randomUUID(), requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64),
      status: 'completed', createdAt: now,
      result: { balanceWon: 0, records: [{ store: 'expenses', id: crypto.randomUUID(), change: 'created' }] },
    }
    const preview = await previewBackupContent(await archive([op], 8))
    expect(preview.referenceWarnings).toEqual([expect.stringContaining(op.result.records[0].id)])
    expect(preview.schema9Snapshot.financeOperations[0]).toMatchObject({
      verification: 'legacy-unverified', legacySchema8: { result: op.result },
    })
  })

  it('converts legacy operation records without inventing evidence or an execution history', () => {
    const id = crypto.randomUUID()
    const pending = { id, requestSalt: crypto.randomUUID(), requestDigest: 'a'.repeat(64), status: 'pending' as const, createdAt: now }
    const completed = {
      ...pending, id: crypto.randomUUID(), status: 'completed' as const, result: { balanceWon: 100, records: [] },
    }
    for (const [source, state] of [[pending, 'needs-review'], [completed, 'completed']] as const) {
      const converted = migrateSchema7OperationForPreview(source)
      expect(converted).toMatchObject({
        ...source, state, effects: [], effectsComplete: false, verification: 'legacy-unverified',
        origin: 'unknown-origin', history: [{ source: 'migration' }],
      })
      expect(converted.beforeRevision).toBeUndefined()
      expect(converted.afterRevision).toBeUndefined()
      expect(migrateSchema7OperationForPreview(source)).toEqual(converted)
    }
  })

  it('validates and preserves all five kinds of effects without treating them as local evidence', async () => {
    const record = operation()
    const preview = await previewBackupContent(await archive([record]))
    expect(preview.sourceSchemaVersion).toBe(9)
    expect(preview.snapshot.financeOperations).toEqual([record])
    expect(record.effects.map(({ change }) => change)).toEqual(['create', 'update', 'delete', 'cancel', 'restore'])
    expect(record.verification).toBe('unverified')
    expect(record.origin).toBe('unknown-origin')
  })

  it('blocks overwrite, merge and direct restore even when there are no operation records', async () => {
    const preview = await previewBackupContent(await archive([]))
    const target = await repository()
    const before = await target.readSnapshot(['expenses', 'financeOperations'])
    const exceptions = { expenseIds: new Set<string>() }
    await expect(prepareOverwriteConfirmation(target, preview, now, exceptions)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(restoreBackupOverwrite(target, preview, now, exceptions, undefined)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(planBackupMerge(await readBackupSnapshot(target), preview.snapshot)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    await expect(restoreBackupMerge(target, preview.snapshot, 0, 0, now)).rejects.toThrow(SCHEMA_9_RESTORE_BLOCKED)
    expect(await target.readSnapshot(['expenses', 'financeOperations'])).toEqual(before)
  })

  it('rejects missing fields, invalid state, IDs, revisions, origin and sensitive effect data', () => {
    const original = operation()
    const invalid: unknown[] = [
      { ...original, hashVersion: undefined },
      { ...original, state: 'processing' },
      { ...original, verification: 'local-atomic' },
      { ...original, storageTrust: 'local-atomic' },
      { ...original, origin: 'identified' },
      { ...original, beforeRevision: 4, afterRevision: 6 },
      { ...original, effects: [{ ...original.effects[0], operationId: crypto.randomUUID() }] },
      { ...original, effects: [original.effects[0], original.effects[0]] },
      { ...original, effects: [{ ...original.effects[2], name: 'private' }] },
    ]
    for (const record of invalid) expect(() => validateSchema9Operations([record])).toThrow()
    expect(() => validateSchema9Operations([original, original])).toThrow()
  })

  it('rejects a structurally invalid schema 9 archive even when its checksum is valid', async () => {
    const record = operation()
    const invalid = { ...record, effects: [{ ...record.effects[0], operationId: crypto.randomUUID() }] }
    await expect(previewBackupContent(await archive([invalid]))).rejects.toThrow(/효과가 올바르지 않습니다/)
  })
})
