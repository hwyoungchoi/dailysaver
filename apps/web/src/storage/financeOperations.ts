import { getSavingsBalance } from '../domain/finance/ledger'
import { assertUuid } from '../domain/finance/ids'
import { assertZonedDateTime } from '../domain/finance/dates'
import type { FinanceState } from '../domain/finance/state'
import type { FinanceCommand } from '../domain/finance/commands'
import type { FinanceOperationRecord, StorageOperation } from '../domain/models'
import { commitFinanceSnapshot, MAX_FINANCE_ATTEMPTS, readFinanceSnapshot, type FinanceSnapshot } from './financeRepository'
import { RevisionConflictError, type SavingsRepository } from './repository'
import { BACKUP_SCHEMA_STORES } from './backupMigrations'

export type OperationRequest = null | boolean | number | string | OperationRequest[] | { [key: string]: OperationRequest }

export class FinanceOperationConflictError extends Error {
  constructor() {
    super('같은 작업 ID에 다른 요청 내용이 입력되었습니다.')
    this.name = 'FinanceOperationConflictError'
  }
}

export async function systemFinanceOperationId(kind: string, key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(JSON.stringify(['haru-savings-system-operation-v1', kind, key])),
  ))
  const bytes = digest.slice(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function canonicalRequest(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('작업 요청에 올바르지 않은 숫자가 있습니다.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalRequest).join(',')}]`
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('작업 요청 형식이 올바르지 않습니다.')
  }
  return `{${Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalRequest(item)}`).join(',')}}`
}

async function requestDigest(salt: string, request: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(`${salt}:${canonicalRequest(request)}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function completedSystemFinanceOperation(
  id: string, request: OperationRequest, now: string, balanceWon: number,
): Promise<FinanceOperationRecord> {
  assertUuid(id)
  assertZonedDateTime(now)
  if (!Number.isSafeInteger(balanceWon)) throw new Error('금융 작업 잔액이 올바르지 않습니다.')
  const requestSalt = crypto.randomUUID()
  return {
    id, requestSalt, requestDigest: await requestDigest(requestSalt, request), createdAt: now,
    status: 'completed', result: { balanceWon, records: [] },
  }
}

export async function assertSystemFinanceOperation(
  record: FinanceOperationRecord, request: OperationRequest,
): Promise<void> {
  assertOperationRecord(record)
  if (record.status !== 'completed' ||
      record.requestDigest !== await requestDigest(record.requestSalt, request)) {
    throw new Error(`시스템 금융 작업 ${record.id}의 이력이 요청과 일치하지 않습니다.`)
  }
}

export async function beginFinanceOperation(
  repository: SavingsRepository,
  id: string,
  request: OperationRequest | FinanceCommand,
  now: string,
): Promise<FinanceOperationRecord> {
  assertUuid(id)
  assertZonedDateTime(now)
  for (let attempt = 0; attempt < MAX_FINANCE_ATTEMPTS; attempt++) {
    const snapshot = await repository.readSnapshot(BACKUP_SCHEMA_STORES)
    const existing = snapshot.records.financeOperations.find((record) => record.id === id)
    if (existing) {
      assertOperationRecord(existing)
      if (existing.requestDigest !== await requestDigest(existing.requestSalt, request)) {
        throw new FinanceOperationConflictError()
      }
      return existing
    }
    if (BACKUP_SCHEMA_STORES.some((store) =>
      store !== 'financeOperations' && snapshot.records[store].some((record) => record.id === id),
    )) {
      throw new Error('작업 ID가 기존 백업 데이터의 ID와 충돌합니다.')
    }
    const requestSalt = crypto.randomUUID()
    const record: FinanceOperationRecord = {
      id, requestSalt, requestDigest: await requestDigest(requestSalt, request),
      status: 'pending', createdAt: now,
    }
    try {
      await repository.commitIfRevision([{ type: 'add', store: 'financeOperations', value: record }], snapshot.revision)
      return record
    } catch (error) {
      if (!(error instanceof RevisionConflictError) || attempt === MAX_FINANCE_ATTEMPTS - 1) throw error
    }
  }
  throw new Error('작업 등록 재시도 한도를 초과했습니다.')
}

export async function executeFinanceOperation(
  repository: SavingsRepository,
  id: string,
  request: OperationRequest,
  now: string,
  mutate: (state: FinanceState) => FinanceState,
): Promise<FinanceOperationRecord> {
  await beginFinanceOperation(repository, id, request, now)
  for (let attempt = 0; attempt < MAX_FINANCE_ATTEMPTS; attempt++) {
    const snapshot = await readFinanceSnapshot(repository)
    const operation = snapshot.financeOperations.find((record) => record.id === id)
    if (!operation) {
      throw new Error('작업 이력이 없거나 요청 내용이 일치하지 않습니다.')
    }
    assertOperationRecord(operation)
    if (operation.requestDigest !== await requestDigest(operation.requestSalt, request)) {
      throw new Error('작업 이력이 없거나 요청 내용이 일치하지 않습니다.')
    }
    if (operation.status === 'completed') {
      if (!operation.result) throw new Error('완료된 작업의 결과 이력이 없습니다.')
      const missing = operation.result.records.some(({ store, id: recordId }) =>
        !snapshot.state[store].some((record) => record.id === recordId))
      return missing ? { ...operation, resultNeedsReview: true } : operation
    }
    const next = mutate(snapshot.state)
    const stores = ['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'] as const
    const records = stores.flatMap((store) => {
      const previous = new Map(snapshot.state[store].map((record) => [record.id, JSON.stringify(record)]))
      return next[store].filter((record) => previous.get(record.id) !== JSON.stringify(record))
        .map((record) => ({ store, id: record.id }))
    })
    const completed: FinanceOperationRecord = {
      ...operation, status: 'completed', result: { balanceWon: getSavingsBalance(next.savingsLedger), records },
    }
    const extra: StorageOperation[] = [{ type: 'put', store: 'financeOperations', value: completed }]
    try {
      await commitFinanceSnapshot(repository, snapshot, next, extra)
      return completed
    } catch (error) {
      if (error instanceof RevisionConflictError && attempt < MAX_FINANCE_ATTEMPTS - 1) continue
      let stored: FinanceOperationRecord | undefined
      try {
        stored = await repository.get('financeOperations', id)
      } catch (verificationError) {
        throw new Error(`작업 ${id}의 저장 결과를 확인하지 못했습니다. 같은 ID로 다시 확인해 주세요: ${verificationError instanceof Error ? verificationError.message : String(verificationError)}`)
      }
      if (stored) assertOperationRecord(stored)
      if (stored?.status === 'completed' &&
          stored.requestDigest === await requestDigest(stored.requestSalt, request)) return stored
      throw error
    }

  }
  throw new Error('작업 저장 재시도 한도를 초과했습니다.')
}

export function operationFromSnapshot(
  snapshot: FinanceSnapshot, expected: FinanceOperationRecord,
): FinanceOperationRecord {
  const operation = snapshot.financeOperations.find((record) => record.id === expected.id)
  if (!operation) throw new Error('금융 작업 이력이 없어 재시도할 수 없습니다.')
  assertOperationRecord(operation)
  if (operation.requestSalt !== expected.requestSalt || operation.requestDigest !== expected.requestDigest) {
    throw new Error('금융 작업 요청 이력이 변경되었습니다.')
  }
  if (operation.status !== 'completed') return operation
  const missing = operation.result!.records.some(({ store, id }) =>
    !snapshot.state[store].some((record) => record.id === id))
  return missing ? { ...operation, resultNeedsReview: true } : operation
}

export function completeFinanceOperation(
  snapshot: FinanceSnapshot, next: FinanceState, expected: FinanceOperationRecord,
): FinanceOperationRecord {
  const operation = operationFromSnapshot(snapshot, expected)
  if (operation.status !== 'pending') throw new Error('이미 완료된 금융 작업입니다.')
  const stores = ['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'] as const
  const records = stores.flatMap((store) => {
    const previous = new Map(snapshot.state[store].map((record) => [record.id, JSON.stringify(record)]))
    return next[store].filter((record) => previous.get(record.id) !== JSON.stringify(record))
      .map((record) => ({ store, id: record.id }))
  })
  return { ...operation, status: 'completed', result: { balanceWon: getSavingsBalance(next.savingsLedger), records } }
}

function assertOperationRecord(record: FinanceOperationRecord): void {
  assertUuid(record.id)
  assertUuid(record.requestSalt)
  assertZonedDateTime(record.createdAt)
  if (Object.keys(record).some((key) => !['id', 'requestSalt', 'requestDigest', 'status', 'createdAt', 'result', 'resultNeedsReview'].includes(key)) ||
      typeof record.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(record.requestDigest) ||
      (record.resultNeedsReview !== undefined && typeof record.resultNeedsReview !== 'boolean') ||
      (record.status !== 'pending' && record.status !== 'completed') ||
      (record.status === 'pending' && (record.result !== undefined || record.resultNeedsReview !== undefined)) ||
      (record.status === 'completed' && (!record.result ||
        Object.keys(record.result).some((key) => !['balanceWon', 'records'].includes(key)) ||
        !Number.isSafeInteger(record.result.balanceWon) || !Array.isArray(record.result.records) ||
        record.result.records.some((entry) => !entry || typeof entry !== 'object' ||
          Object.keys(entry).some((key) => !['store', 'id'].includes(key)) ||
          !['budgetRules', 'expenses', 'savingsLedger', 'settlements', 'overdrafts', 'wishlist'].includes(entry.store) ||
          typeof entry.id !== 'string' || entry.id.length === 0)))) {
    throw new Error(`금융 작업 ${record.id}의 이력이 올바르지 않습니다.`)
  }
}
