import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import type { BackupPreview, BackupSnapshot } from './backupArchive'
import {
  BACKUP_DATA_STORES,
  CURRENT_BACKUP_SCHEMA_VERSION,
  createBackupContent,
  getOrCreateDeviceBackupKey,
  previewBackupContent,
  readBackupSnapshot,
} from './backupArchive'
import { PREVIEW_ONLY_SCHEMA_VERSION } from './backupSchema9'
import { DEFAULT_WIDGET_PREFERENCES } from '../domain/widgetPreferences'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../domain/notifications'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { mutateFinanceAtomically } from './financeRepository'
import { executeFinanceOperation } from './financeOperations'
import { purchaseWishlistItem, saveWishlistItem } from '../domain/finance'
import { createSavingsEntry, getSavingsBalance } from '../domain/finance'
import { appendPurchaseRefund, cancelPurchase, purchaseRefundHistory, purchaseFunding, summarizePurchaseRefunds } from '../domain/finance/purchaseRefunds'
import {
  planBackupMerge,
  prepareOverwriteConfirmation,
  resolveBackupMerge,
  restoreBackupMerge,
  restoreBackupOverwrite as executeOverwrite,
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
    financeOperations: [],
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

async function restoreBackupOverwrite(
  repository: IndexedDbSavingsRepository, preview: BackupPreview, now: string,
) {
  const exceptions = { expenseIds: new Set<string>() }
  const { confirmation } = await prepareOverwriteConfirmation(repository, preview, now, exceptions)
  return executeOverwrite(repository, preview, now, exceptions, confirmation)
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

  it('retains completed operation IDs when an older backup replaces their effects', async () => {
    const repository = await createRepository('operation-overwrite')
    const old = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })
    const id = crypto.randomUUID()
    const request = { kind: 'deposit', amount: 1000 }
    const deposit = (state: import('../domain/finance').FinanceState) => createSavingsEntry(state, {
      kind: 'manual-deposit', amountWon: 1000, occurredAt: createdAt, recordedAt: createdAt,
    }, () => crypto.randomUUID())
    await executeFinanceOperation(repository, id, request, createdAt, deposit)
    await restoreBackupOverwrite(repository, await previewBackupContent(old), createdAt)
    const record = await repository.get('financeOperations', id)
    expect(record).toMatchObject({ status: 'completed', resultNeedsReview: true })
    expect((await repository.list('savingsLedger'))).toHaveLength(0)
    const retried = await executeFinanceOperation(repository, id, request, createdAt, deposit)
    expect(retried).toEqual(record)
    expect(await repository.list('savingsLedger')).toHaveLength(0)
  })

  it('rejects conflicting operation IDs during backup merge', async () => {
    const local = snapshot()
    const imported = snapshot()
    const id = crypto.randomUUID()
    const common = { id, requestSalt: crypto.randomUUID(), status: 'pending' as const, createdAt }
    local.financeOperations.push({ ...common, requestDigest: 'a'.repeat(64) })
    imported.financeOperations.push({ ...common, requestDigest: 'b'.repeat(64) })
    await expect(planBackupMerge(local, imported)).rejects.toThrow(/충돌/)
  })

  it('restores operation records and does not replay them after repeated merges', async () => {
    const source = await createRepository('operation-backup-source')
    const id = crypto.randomUUID()
    const request = { kind: 'deposit', amount: 1000 }
    const deposit = (state: import('../domain/finance').FinanceState) => createSavingsEntry(state, {
      kind: 'manual-deposit', amountWon: 1000, occurredAt: createdAt, recordedAt: createdAt,
    }, () => crypto.randomUUID())
    const completed = await executeFinanceOperation(source, id, request, createdAt, deposit)
    const archive = await createBackupContent(await readBackupSnapshot(source), {
      compressed: true, encryption: { kind: 'password', password: 'test-password' }, createdAt,
    })
    const preview = await previewBackupContent(archive, 'test-password')
    const target = await createRepository('operation-backup-target')
    await restoreBackupOverwrite(target, preview, createdAt)
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = await planBackupMerge(await readBackupSnapshot(target), preview.snapshot)
      expect(plan.conflicts).toEqual([])
      const resolved = resolveBackupMerge(plan, new Map())
      await restoreBackupMerge(target, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, createdAt)
    }
    expect(await executeFinanceOperation(target, id, request, createdAt, deposit)).toEqual(completed)
    expect(await target.list('financeOperations')).toHaveLength(1)
    expect(getSavingsBalance(await target.list('savingsLedger'))).toBe(1000)
  })

  it('migrates schema 6 archives without losing existing financial records', async () => {
    const archive = await createBackupContent(snapshot(), {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })
    const { envelope, payload } = decodePayload(archive)
    envelope['schemaVersion'] = 6
    payload['schemaVersion'] = 6
    delete (payload['data'] as Record<string, unknown>)['financeOperations']
    const included = (payload['includedData'] as string[]).filter((store) => store !== 'financeOperations')
    payload['includedData'] = included
    envelope['includedData'] = included
    payload['sha256'] = await hashData({
      schemaVersion: 6, dataStructureId: payload['dataStructureId'],
      includedData: included, data: payload['data'],
    })
    envelope['content'] = toBase64(JSON.stringify(payload))
    const preview = await previewBackupContent(JSON.stringify(envelope))
    expect(preview.sourceSchemaVersion).toBe(6)
    expect(preview.snapshot.financeOperations).toEqual([])
  })

  it('restores cancelled wishlist purchases and repeated merges without duplicate cancellation', async () => {
    const source = await createRepository('cancel-source')
    const ids = () => crypto.randomUUID()
    const initial = await mutateFinanceAtomically(source, (state) => {
      let next = state
      for (const name of ['앞', '가운데', '뒤']) {
        next = saveWishlistItem(next, { name, amountWon: 10000 }, createdAt, ids)
      }
      return next
    })
    const purchased = await mutateFinanceAtomically(source, (state) =>
      purchaseWishlistItem(state, initial.wishlist[1].id, createdAt, createdAt, 4000, ids))
    const id = purchased.savingsLedger[0].id
    await mutateFinanceAtomically(source, (state) => cancelPurchase(state, id, createdAt, ids))
    const archive = await createBackupContent(await readBackupSnapshot(source), {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })
    const preview = await previewBackupContent(archive)
    const target = await createRepository('cancel-target')
    await restoreBackupOverwrite(target, preview, createdAt)
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = await planBackupMerge(await readBackupSnapshot(target), preview.snapshot)
      expect(plan.conflicts).toEqual([])
      const resolved = resolveBackupMerge(plan, new Map())
      await restoreBackupMerge(target, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, createdAt)
    }
    const restored = await readBackupSnapshot(target)
    expect(restored.savingsLedger).toHaveLength(2)
    expect(getSavingsBalance(restored.savingsLedger)).toBe(0)
    expect(summarizePurchaseRefunds(purchaseFunding(restored.savingsLedger, id),
      purchaseRefundHistory(restored.savingsLedger, id))).toMatchObject({
      cancelled: true, externalExpectedWon: 4000, externalPendingWon: 4000,
    })
    expect(restored.wishlist.filter((item) => !item.purchasedAt && !item.deletedAt)
      .sort((a, b) => a.sequence - b.sequence).map((item) => item.name)).toEqual(['앞', '가운데', '뒤'])
  })

  it('accepts a schema 5 archive with its original metadata-protected checksum', async () => {
    const repository = await createRepository('schema-5-refund')
    const ids = () => crypto.randomUUID()
    const purchase = await mutateFinanceAtomically(repository, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 1000, externalPaymentWon: 200,
      occurredAt: createdAt, recordedAt: createdAt,
    }, ids))
    const purchaseId = purchase.savingsLedger[0].id
    await mutateFinanceAtomically(repository, (state) => appendPurchaseRefund(state, purchaseId, {
      kind: 'refund', savingsWon: 300, externalExpectedWon: 200, occurredAt: createdAt,
    }, createdAt, ids))
    const archive = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })
    const { envelope, payload } = decodePayload(archive)
    envelope['schemaVersion'] = 5
    payload['schemaVersion'] = 5
    const data = payload['data'] as Record<string, unknown>
    delete data['financeOperations']
    const included = (payload['includedData'] as string[]).filter((store) => store !== 'financeOperations')
    payload['includedData'] = included
    envelope['includedData'] = included
    payload['sha256'] = await hashData({
      schemaVersion: payload['schemaVersion'],
      dataStructureId: payload['dataStructureId'],
      includedData: payload['includedData'],
      data: payload['data'],
    })
    envelope['content'] = toBase64(JSON.stringify(payload))
    const preview = await previewBackupContent(JSON.stringify(envelope))
    expect(preview.sourceSchemaVersion).toBe(5)
    expect(preview.schemaVersion).toBe(7)
    expect(preview.migrationSteps).toContain('v5 → v6: 기존 구매에 취소 이력이 없으면 그대로 유지')
    expect(getSavingsBalance(preview.snapshot.savingsLedger)).toBe(-500)
    expect(purchaseRefundHistory(preview.snapshot.savingsLedger, purchaseId)).toHaveLength(1)
  })

  it('round-trips refunds and avoids duplicates after repeated merge', async () => {
    const source = await createRepository('refund-source')
    const purchased = await mutateFinanceAtomically(source, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
      occurredAt: createdAt, recordedAt: createdAt,
    }, () => crypto.randomUUID()))
    const purchaseId = purchased.savingsLedger[0].id
    await mutateFinanceAtomically(source, (state) => appendPurchaseRefund(state, purchaseId, {
      kind: 'refund', savingsWon: 2000, externalExpectedWon: 1000, occurredAt: createdAt,
    }, createdAt, () => crypto.randomUUID()))
    await mutateFinanceAtomically(source, (state) => appendPurchaseRefund(state, purchaseId, {
      kind: 'external-receipt', externalReceivedWon: 500, occurredAt: createdAt,
    }, createdAt, () => crypto.randomUUID()))
    const archive = await createBackupContent(await readBackupSnapshot(source), {
      compressed: true, encryption: { kind: 'password', password: 'test-password' }, createdAt,
    })
    const preview = await previewBackupContent(archive, 'test-password')
    const target = await createRepository('refund-target')
    await restoreBackupOverwrite(target, preview, createdAt)
    const plan = await planBackupMerge(await readBackupSnapshot(target), preview.snapshot)
    expect(plan.conflicts).toEqual([])
    const resolved = resolveBackupMerge(plan, new Map())
    await restoreBackupMerge(target, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, createdAt)
    const saved = await target.list('savingsLedger')
    expect(saved).toHaveLength(3)
    expect(getSavingsBalance(saved)).toBe(-4000)
    expect(summarizePurchaseRefunds(purchaseFunding(saved, purchaseId), purchaseRefundHistory(saved, purchaseId)))
      .toMatchObject({ savingsRefundedWon: 2000, externalExpectedWon: 1000, externalReceivedWon: 500 })
  })

  it('migrates schema 4 without inferring refunds or changing purchases', async () => {
    const data = snapshot()
    data.settings = []
    data.savingsLedger.push({
      id: crypto.randomUUID(), kind: 'direct-purchase', amountWon: -400,
      externalPaymentWon: 100, occurredAt: createdAt, recordedAt: createdAt, sequence: 0,
    })
    const preview = await previewBackupContent(await legacyArchive(data, 4))
    expect(preview.sourceSchemaVersion).toBe(4)
    expect(preview.schemaVersion).toBe(7)
    expect(preview.snapshot.savingsLedger).toEqual(data.savingsLedger)
  })

  it('refuses backup when refund history and ledger amount do not match', async () => {
    const source = await createRepository('refund-invalid')
    const purchased = await mutateFinanceAtomically(source, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 1000, occurredAt: createdAt, recordedAt: createdAt,
    }, () => crypto.randomUUID()))
    await mutateFinanceAtomically(source, (state) => appendPurchaseRefund(state, purchased.savingsLedger[0].id, {
      kind: 'refund', savingsWon: 500, externalExpectedWon: 0, occurredAt: createdAt,
    }, createdAt, () => crypto.randomUUID()))
    const snapshot = await readBackupSnapshot(source)
    snapshot.savingsLedger = snapshot.savingsLedger.map((entry) =>
      entry.kind === 'purchase-refund' ? { ...entry, amountWon: 501 } : entry,
    )
    await expect(createBackupContent(snapshot, {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })).rejects.toThrow(/환불 이력과 저축 장부/)
  })

  it('round-trips the new wishlist purchase linkage through IndexedDB and backup restore', async () => {
    const repository = await createRepository('wishlist-link-source')
    const ids = () => crypto.randomUUID()
    const initial = await mutateFinanceAtomically(repository, (state) => {
      let next = state
      for (const name of ['앞', '가운데', '뒤']) {
        next = saveWishlistItem(next, { name, amountWon: 2000 }, createdAt, ids)
      }
      return next
    })
    const [before, target, after] = initial.wishlist
    const purchased = await mutateFinanceAtomically(repository, (state) =>
      purchaseWishlistItem(state, target.id, createdAt, createdAt, 500, ids),
    )
    const purchaseId = purchased.savingsLedger.at(-1)!.id
    const link = {
      itemId: target.id, sequence: target.sequence,
      previousItemId: before.id, nextItemId: after.id,
    }
    expect((await repository.get('savingsLedger', purchaseId))?.wishlistPurchase).toEqual(link)

    const archive = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })
    const preview = await previewBackupContent(archive)
    expect(preview.snapshot.savingsLedger.find(({ id }) => id === purchaseId)?.wishlistPurchase).toEqual(link)
    const restored = await createRepository('wishlist-link-target')
    await restoreBackupOverwrite(restored, preview, createdAt)
    expect((await restored.get('savingsLedger', purchaseId))?.wishlistPurchase).toEqual(link)
    expect((await restored.get('wishlist', target.id))?.purchasedAt).toBe(createdAt)
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = await planBackupMerge(await readBackupSnapshot(restored), preview.snapshot)
      expect(plan.conflicts).toEqual([])
      const resolved = resolveBackupMerge(plan, new Map())
      await restoreBackupMerge(restored, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, createdAt)
    }
    expect(await restored.list('savingsLedger')).toHaveLength(1)
    expect((await restored.get('savingsLedger', purchaseId))?.wishlistPurchase).toEqual(link)
  })

  it('rejects malformed wishlist purchase linkage instead of restoring it', async () => {
    const data = snapshot()
    data.savingsLedger.push({
      id: crypto.randomUUID(),
      kind: 'wishlist-purchase',
      amountWon: -100,
      occurredAt: createdAt,
      recordedAt: createdAt,
      sequence: 0,
      wishlistPurchase: { itemId: '', sequence: 0 },
    })
    await expect(createBackupContent(data, {
      compressed: false, encryption: { kind: 'none' }, createdAt,
    })).rejects.toThrow(/위시 구매/)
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
        'v4 → v5: 기존 장부에 환불 이력이 없으면 빈 이력으로 유지',
        'v5 → v6: 기존 구매에 취소 이력이 없으면 그대로 유지',
        'v6 → v7: 기존 백업에 금융 작업 이력 기본값 추가',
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
        'v4 → v5: 기존 장부에 환불 이력이 없으면 빈 이력으로 유지',
        'v5 → v6: 기존 구매에 취소 이력이 없으면 그대로 유지',
        'v6 → v7: 기존 백업에 금융 작업 이력 기본값 추가',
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
    envelope['schemaVersion'] = PREVIEW_ONLY_SCHEMA_VERSION + 1
    payload['schemaVersion'] = PREVIEW_ONLY_SCHEMA_VERSION + 1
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
    await repository.commitIfRevision([
      { type: 'put', store: 'expenses', value: currentExpense },
    ], (await repository.readSnapshot([])).revision)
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
    await getOrCreateDeviceBackupKey(repository, createdAt)
    const local = await readBackupSnapshot(repository)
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
