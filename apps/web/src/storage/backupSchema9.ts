import type {
  BackupDataStore, FinanceOperationLegacyV8, FinanceOperationRecord,
  FinanceOperationRecordV9, FinanceOperationStateV8,
} from '../domain/models'
import { assertUuid } from '../domain/finance/ids'

export const PREVIEW_ONLY_SCHEMA_VERSION = 9
export const SCHEMA_9_RESTORE_BLOCKED =
  '현재 앱에서는 schema 9 작업 이력과 금융 효과를 안전하게 처리할 수 없어 아직 복원할 수 없습니다. schema 8도 미리보기만 가능합니다.'

export type FinanceOperationRecordV8 = FinanceOperationLegacyV8 & {
  id: string
  requestSalt: string
  requestDigest: string
  status: 'pending' | 'completed'
  createdAt: string
  resultNeedsReview?: boolean
}

export function migrateSchema7OperationForPreview(operation: FinanceOperationRecord): FinanceOperationRecordV9 {
  const state = operation.status === 'completed' ? 'completed' : 'needs-review'
  const converted: FinanceOperationRecordV9 = {
    ...operation,
    kind: 'legacy-unknown',
    hashVersion: 1,
    state,
    changedAt: operation.createdAt,
    attempt: 0,
    effects: [],
    effectsComplete: false,
    history: [{ from: null, to: state, changedAt: operation.createdAt, attempt: 0, source: 'migration' }],
    evidenceVersion: 1,
    verification: 'legacy-unverified',
    origin: 'unknown-origin',
  }
  validateSchema9Operations([converted])
  return converted
}

const states = ['queued', 'processing', 'retryable', 'completed', 'failed', 'cancelled', 'needs-review']
const transitions: Record<string, readonly string[]> = {
  queued: ['processing', 'cancelled', 'needs-review', 'failed'],
  processing: ['completed', 'retryable', 'failed', 'needs-review'],
  retryable: ['processing', 'cancelled', 'needs-review', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  'needs-review': ['retryable', 'completed'],
}
const stores: readonly BackupDataStore[] = [
  'settings', 'budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts',
  'wishlist', 'notifications', 'backupOperations', 'errorLogs', 'permanentDeletionIds',
  'expenseDeletionEvents', 'financialDeletionAudits',
]
const statesV8: readonly FinanceOperationStateV8[] = [
  'queued', 'processing', 'completed', 'retryable', 'input-conflict',
  'needs-review', 'cancelled', 'unrecoverable',
]
const legacyFinanceStores = ['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function date(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function revisions(before: unknown, after: unknown): boolean {
  return (before === undefined && after === undefined) ||
    (natural(before) && natural(after) && before < Number.MAX_SAFE_INTEGER && after === before + 1)
}

export function validateSchema8Operations(value: unknown): asserts value is FinanceOperationRecordV8[] {
  if (!Array.isArray(value)) throw new Error('schema 8 금융 작업 목록이 올바르지 않습니다.')
  const ids = new Set<string>()
  for (const op of value) {
    if (!isRecord(op) || !onlyKeys(op, [
      'id', 'requestSalt', 'requestDigest', 'status', 'createdAt', 'result', 'resultNeedsReview',
      'operationKind', 'operationState', 'stateHistory', 'retryCount', 'lastErrorCode', 'startedRevision',
    ]) || typeof op.id !== 'string' || typeof op.requestSalt !== 'string') {
      throw new Error('schema 8 금융 작업 형식이 올바르지 않습니다.')
    }
    assertUuid(op.id)
    assertUuid(op.requestSalt)
    if (ids.has(op.id)) throw new Error('schema 8 작업 ID가 중복되었습니다.')
    ids.add(op.id)
    if (typeof op.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(op.requestDigest) ||
        !date(op.createdAt) || (op.status !== 'pending' && op.status !== 'completed') ||
        (op.operationKind !== undefined && typeof op.operationKind !== 'string') ||
        (op.operationState !== undefined && !statesV8.includes(op.operationState as FinanceOperationStateV8)) ||
        (op.operationState !== undefined && ((op.status === 'completed') !== (op.operationState === 'completed'))) ||
        (op.retryCount !== undefined && !natural(op.retryCount)) ||
        (op.startedRevision !== undefined && !natural(op.startedRevision)) ||
        (op.lastErrorCode !== undefined && typeof op.lastErrorCode !== 'string') ||
        (op.resultNeedsReview !== undefined && typeof op.resultNeedsReview !== 'boolean') ||
        (op.status === 'pending' && (op.result !== undefined || op.resultNeedsReview !== undefined))) {
      throw new Error(`schema 8 금융 작업 ${op.id}가 올바르지 않습니다.`)
    }
    if (op.stateHistory !== undefined) {
      if (!Array.isArray(op.stateHistory) || op.stateHistory.length === 0) {
        throw new Error(`schema 8 금융 작업 ${op.id}의 이력이 올바르지 않습니다.`)
      }
      let previous: unknown = null
      for (const event of op.stateHistory) {
        if (!isRecord(event) || !onlyKeys(event, ['from', 'to', 'changedAt', 'errorCode']) ||
            event.from !== previous || !statesV8.includes(event.to as FinanceOperationStateV8) ||
            !date(event.changedAt) || (event.errorCode !== undefined && typeof event.errorCode !== 'string')) {
          throw new Error(`schema 8 금융 작업 ${op.id}의 이력이 올바르지 않습니다.`)
        }
        previous = event.to
      }
      if (previous !== op.operationState) throw new Error(`schema 8 금융 작업 ${op.id}의 상태가 일치하지 않습니다.`)
    }
    if (op.status === 'completed') {
      if (!isRecord(op.result) || !onlyKeys(op.result, [
        'balanceWon', 'beforeBalanceWon', 'beforeRevision', 'afterRevision', 'effectVerification', 'records',
      ]) || !Number.isSafeInteger(op.result.balanceWon) ||
          (op.result.beforeBalanceWon !== undefined && !Number.isSafeInteger(op.result.beforeBalanceWon)) ||
          !revisions(op.result.beforeRevision, op.result.afterRevision) ||
          (op.result.effectVerification !== undefined && !['atomic', 'unknown'].includes(String(op.result.effectVerification))) ||
          !Array.isArray(op.result.records)) {
        throw new Error(`schema 8 금융 작업 ${op.id}의 결과가 올바르지 않습니다.`)
      }
      for (const entry of op.result.records) {
        if (!isRecord(entry) || !onlyKeys(entry, ['store', 'id', 'change']) ||
            typeof entry.store !== 'string' || !stores.includes(entry.store as BackupDataStore) ||
            typeof entry.id !== 'string' || !entry.id ||
            (entry.change !== undefined && !['created', 'updated', 'deleted'].includes(String(entry.change)))) {
          throw new Error(`schema 8 금융 작업 ${op.id}의 효과 참조가 올바르지 않습니다.`)
        }
      }
    }
  }
}

export function migrateSchema8OperationForPreview(operation: FinanceOperationRecordV8): FinanceOperationRecordV9 {
  validateSchema8Operations([operation])
  const { operationKind, operationState, stateHistory, retryCount, lastErrorCode, startedRevision, result, ...base } = operation
  const legacySchema8: FinanceOperationLegacyV8 = {
    ...(operationKind === undefined ? {} : { operationKind }),
    ...(operationState === undefined ? {} : { operationState }),
    ...(stateHistory === undefined ? {} : { stateHistory }),
    ...(retryCount === undefined ? {} : { retryCount }),
    ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
    ...(startedRevision === undefined ? {} : { startedRevision }),
    ...(result === undefined ? {} : { result }),
  }
  const records = result?.records.filter(
    (record): record is typeof record & { store: (typeof legacyFinanceStores)[number] } =>
      legacyFinanceStores.some((store) => store === record.store),
  ).map(({ store, id }) => ({ store, id }))
  const legacy: FinanceOperationRecord = {
    ...base,
    ...(result === undefined ? {} : { result: { balanceWon: result.balanceWon, records: records ?? [] } }),
  }
  return { ...migrateSchema7OperationForPreview(legacy), legacySchema8 }
}

export function validateSchema9Operations(value: unknown): asserts value is FinanceOperationRecordV9[] {
  if (!Array.isArray(value)) throw new Error('schema 9 금융 작업 목록이 올바르지 않습니다.')
  const operationIds = new Set<string>()
  const effectIds = new Set<string>()
  for (const op of value) {
    if (!isRecord(op) || !onlyKeys(op, [
      'id', 'requestSalt', 'requestDigest', 'status', 'createdAt', 'result', 'resultNeedsReview',
      'kind', 'hashVersion', 'state', 'changedAt', 'attempt', 'lastErrorCode', 'beforeRevision',
      'afterRevision', 'effects', 'effectsComplete', 'history', 'evidenceVersion', 'verification',
      'origin', 'sourceDeviceId', 'legacySchema8',
    ])) throw new Error('schema 9 금융 작업 형식이 올바르지 않습니다.')
    if (typeof op.id !== 'string' || typeof op.requestSalt !== 'string') {
      throw new Error('schema 9 작업 ID 또는 요청 salt가 없습니다.')
    }
    assertUuid(op.id)
    assertUuid(op.requestSalt)
    if (operationIds.has(op.id)) throw new Error('schema 9 작업 ID가 중복되었습니다.')
    operationIds.add(op.id)
    if (typeof op.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(op.requestDigest) ||
        typeof op.kind !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(op.kind) ||
        op.hashVersion !== 1 || typeof op.state !== 'string' || !states.includes(op.state) ||
        !date(op.createdAt) || !date(op.changedAt) || !natural(op.attempt) ||
        (op.lastErrorCode !== undefined && (typeof op.lastErrorCode !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,80}$/.test(op.lastErrorCode))) ||
        !revisions(op.beforeRevision, op.afterRevision) ||
        op.evidenceVersion !== 1 ||
        !['legacy-unverified', 'unverified', 'verified'].includes(String(op.verification)) ||
        (op.origin !== 'unknown-origin' && op.origin !== 'identified') ||
        (op.origin === 'unknown-origin' && op.sourceDeviceId !== undefined) ||
        (op.origin === 'identified' && typeof op.sourceDeviceId !== 'string') ||
        typeof op.effectsComplete !== 'boolean' || !Array.isArray(op.effects) ||
        !Array.isArray(op.history) || op.history.length === 0 ||
        (op.resultNeedsReview !== undefined && typeof op.resultNeedsReview !== 'boolean') ||
        (op.status !== 'pending' && op.status !== 'completed') ||
        ((op.state === 'completed') !== (op.status === 'completed'))) {
      throw new Error(`schema 9 금융 작업 ${op.id}의 필수 정보가 올바르지 않습니다.`)
    }
    if (typeof op.sourceDeviceId === 'string') assertUuid(op.sourceDeviceId)
    if (op.legacySchema8 !== undefined) {
      if (!isRecord(op.legacySchema8) || !onlyKeys(op.legacySchema8, [
        'operationKind', 'operationState', 'stateHistory', 'retryCount', 'lastErrorCode', 'startedRevision', 'result',
      ])) throw new Error('schema 8 원본 이력이 올바르지 않습니다.')
      if (op.verification !== 'legacy-unverified' || op.effectsComplete || op.effects.length !== 0 ||
          op.origin !== 'unknown-origin' || (op.status === 'pending' && op.state !== 'needs-review')) {
        throw new Error('schema 8 원본은 검증된 완료 증거로 승격할 수 없습니다.')
      }
      const { result: _result, ...legacyBase } = op
      void _result
      validateSchema8Operations([{
        id: legacyBase.id, requestSalt: legacyBase.requestSalt, requestDigest: legacyBase.requestDigest,
        status: legacyBase.status, createdAt: legacyBase.createdAt,
        ...(legacyBase.resultNeedsReview === undefined ? {} : { resultNeedsReview: legacyBase.resultNeedsReview }),
        ...op.legacySchema8,
      }])
    }
    if ((op.status === 'pending' && op.result !== undefined) ||
        (op.status === 'completed' && (!isRecord(op.result) ||
          !onlyKeys(op.result, ['balanceWon', 'records']) || !Number.isSafeInteger(op.result.balanceWon) ||
          !Array.isArray(op.result.records) || op.result.records.some((entry: unknown) =>
            !isRecord(entry) || !onlyKeys(entry, ['store', 'id']) ||
            typeof entry.store !== 'string' || !stores.includes(entry.store as BackupDataStore) ||
            typeof entry.id !== 'string' || !entry.id)))) {
      throw new Error(`schema 9 금융 작업 ${op.id}의 결과가 올바르지 않습니다.`)
    }
    if (isRecord(op.legacySchema8) && isRecord(op.legacySchema8.result) && isRecord(op.result)) {
      const sourceRecords = op.legacySchema8.result.records
      if (!Array.isArray(sourceRecords) || !Array.isArray(op.result.records) ||
          op.result.balanceWon !== op.legacySchema8.result.balanceWon ||
          JSON.stringify(op.result.records) !== JSON.stringify(sourceRecords
            .filter((record: { store: string }) => legacyFinanceStores.some((store) => store === record.store))
            .map(({ store, id }: { store: string; id: string }) => ({ store, id })))) {
        throw new Error(`schema 9 금융 작업 ${op.id}의 원본 결과가 일치하지 않습니다.`)
      }
    }
    let previous: string | null = null
    let previousAttempt = 0
    let previousTime = -Infinity
    for (const event of op.history) {
      if (!isRecord(event) || !onlyKeys(event, ['from', 'to', 'changedAt', 'attempt', 'source', 'reasonCode']) ||
          event.from !== previous || typeof event.to !== 'string' || !states.includes(event.to) ||
          !date(event.changedAt) || !natural(event.attempt) || event.attempt < previousAttempt ||
          event.attempt > op.attempt || !['migration', 'execution'].includes(String(event.source)) ||
          (previous !== null && !transitions[previous].includes(event.to)) ||
          Date.parse(String(event.changedAt)) < previousTime ||
          (event.reasonCode !== undefined && (typeof event.reasonCode !== 'string' ||
            !/^[A-Za-z0-9_.-]{1,80}$/.test(event.reasonCode)))) {
        throw new Error(`schema 9 금융 작업 ${op.id}의 상태 이력이 올바르지 않습니다.`)
      }
      previous = event.to
      previousAttempt = event.attempt
      previousTime = Date.parse(String(event.changedAt))
    }
    if (previous !== op.state || previousTime !== Date.parse(String(op.changedAt))) {
      throw new Error(`schema 9 금융 작업 ${op.id}의 최종 상태가 일치하지 않습니다.`)
    }
    for (const effect of op.effects) {
      if (!isRecord(effect) || !onlyKeys(effect, [
        'effectId', 'operationId', 'store', 'recordId', 'change', 'beforeExists', 'afterExists',
        'beforeRevision', 'afterRevision', 'atomic', 'evidence',
      ]) || typeof effect.effectId !== 'string' || effect.operationId !== op.id ||
          typeof effect.store !== 'string' || !stores.includes(effect.store as BackupDataStore) ||
          typeof effect.recordId !== 'string' || !effect.recordId ||
          typeof effect.change !== 'string' || !['create', 'update', 'delete', 'cancel', 'restore'].includes(effect.change) ||
          typeof effect.beforeExists !== 'boolean' || typeof effect.afterExists !== 'boolean' ||
          (effect.change === 'create' && (effect.beforeExists || !effect.afterExists)) ||
          (effect.change === 'update' && (!effect.beforeExists || !effect.afterExists)) ||
          (effect.change === 'delete' && (!effect.beforeExists || effect.afterExists)) ||
          !revisions(effect.beforeRevision, effect.afterRevision) ||
          (effect.beforeRevision !== undefined &&
            (effect.beforeRevision !== op.beforeRevision || effect.afterRevision !== op.afterRevision)) ||
          typeof effect.atomic !== 'boolean' || !['unverified', 'verified'].includes(String(effect.evidence))) {
        throw new Error(`schema 9 금융 작업 ${op.id}의 효과가 올바르지 않습니다.`)
      }
      assertUuid(effect.effectId)
      if (effectIds.has(effect.effectId)) throw new Error('schema 9 효과 ID가 중복되었습니다.')
      effectIds.add(effect.effectId)
    }
  }
}
