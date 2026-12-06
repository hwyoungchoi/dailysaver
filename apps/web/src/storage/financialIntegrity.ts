import { calculateDailyBudgetSummary } from '../domain/finance/budgets'
import { calculateLedgerBalances, getSavingsBalance } from '../domain/finance/ledger'
import {
  validateCancellationWishlist,
  validateRefundLedger,
} from '../domain/finance/purchaseRefunds'
import type {
  BackupDataStore,
  BackupOperationRecord,
  FinanceOperationRecord,
  FinancialDeletionAuditRecord,
  SavingsLedgerEntry,
} from '../domain/models'
import {
  BACKUP_DATA_STORES,
  validateBackupSnapshot,
  type BackupSnapshot,
} from './backupArchive'
import type { DurableRestoreOperation, SavingsRepository } from './repository'

export type IntegrityFindingStatus = 'normal' | 'warning' | 'mismatch' | 'unknown'
export type IntegrityCategory =
  | 'snapshot'
  | 'savings-ledger'
  | 'budget-settlement'
  | 'purchase-refund'
  | 'operation'
  | 'permanent-deletion'

export interface IntegrityFinding {
  code: string
  category: IntegrityCategory
  status: IntegrityFindingStatus
  recordIds: string[]
  message: string
  impactWon?: number
  automaticRepairPossible: false
  manualReviewRequired: boolean
}

export interface FinancialIntegrityReport {
  checkedAt: string
  revision: number
  snapshotConsistency: 'consistent' | 'changed-during-check'
  status: IntegrityFindingStatus
  savingsBalanceWon: number
  operationStates: OperationStateObservation[]
  findings: IntegrityFinding[]
  summary: Record<IntegrityFindingStatus, number>
}

export type NormalizedOperationState =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'retryable'
  | 'input-conflict'
  | 'needs-review'
  | 'cancelled'
  | 'unrecoverable'

export interface OperationStateObservation {
  id: string
  kind: string
  source: 'finance' | 'backup-history' | 'durable-restore'
  state: NormalizedOperationState
  startedAt: string
  changedAt?: string
  requestHashStatus: 'format-only' | 'not-recorded'
  retryAllowed: boolean
  retryReason: string
}

const MAX_SNAPSHOT_ATTEMPTS = 3

export async function inspectFinancialIntegrity(
  repository: SavingsRepository,
  checkedAt = new Date().toISOString(),
): Promise<FinancialIntegrityReport> {
  let latest: {
    snapshot: BackupSnapshot
    revision: number
    restoreOperations: DurableRestoreOperation[]
  } | undefined
  let consistent = false
  let restoreOperationReadError: string | undefined

  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const snapshot = await repository.readSnapshot(BACKUP_DATA_STORES)
    let restoreOperations: DurableRestoreOperation[]
    let restoreOperationsAfterRead: DurableRestoreOperation[]
    try {
      restoreOperations = await repository.listRestoreOperations()
      restoreOperationsAfterRead = await repository.listRestoreOperations()
      restoreOperationReadError = undefined
    } catch (error) {
      restoreOperations = []
      restoreOperationsAfterRead = []
      restoreOperationReadError = errorMessage(error)
    }
    const currentRevision = (await repository.readSnapshot([])).revision
    latest = {
      snapshot: snapshot.records as BackupSnapshot,
      revision: snapshot.revision,
      restoreOperations,
    }
    if (restoreOperationReadError === undefined &&
        JSON.stringify(restoreOperations) !== JSON.stringify(restoreOperationsAfterRead)) continue
    if (currentRevision === snapshot.revision) {
      consistent = true
      break
    }
  }

  if (!latest) throw new Error('금융 장부 검사 스냅샷을 읽지 못했습니다.')
  const snapshotHash = await digestBackupSnapshot(latest.snapshot)
  const findings = inspectSnapshot(
    latest.snapshot,
    latest.restoreOperations,
    snapshotHash,
  )
  if (restoreOperationReadError !== undefined) {
    addFinding(findings, {
      code: 'restore-operation-read',
      category: 'operation',
      status: 'unknown',
      recordIds: [],
      message: `복원 멱등성 기록을 읽을 수 없어 관련 작업을 확인하지 못했습니다: ${restoreOperationReadError}`,
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }
  if (!consistent) {
    addFinding(findings, {
      code: 'snapshot-changed',
      category: 'snapshot',
      status: 'unknown',
      recordIds: [],
      message: '검사 중 금융 데이터가 변경되어 결과가 최신 저장소 상태를 대표하지 않을 수 있습니다. 다시 검사해 주세요.',
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }

  const summary: Record<IntegrityFindingStatus, number> = {
    normal: 0,
    warning: 0,
    mismatch: 0,
    unknown: 0,
  }
  for (const finding of findings) summary[finding.status] += 1
  const operationStates = await observeOperationStates(
    repository,
    latest.snapshot,
    latest.restoreOperations,
    latest.revision,
    snapshotHash,
  )
  const finalRevision = (await repository.readSnapshot([])).revision
  const snapshotConsistency = consistent && finalRevision === latest.revision
    ? 'consistent'
    : 'changed-during-check'
  if (snapshotConsistency === 'changed-during-check' &&
      !findings.some(({ code }) => code === 'snapshot-changed')) {
    addFinding(findings, {
      code: 'snapshot-changed',
      category: 'snapshot',
      status: 'unknown',
      recordIds: [],
      message: '검사 중 금융 데이터가 변경되어 결과가 최신 저장소 상태를 대표하지 않을 수 있습니다. 다시 검사해 주세요.',
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
    summary.unknown += 1
  }

  return {
    checkedAt,
    revision: latest.revision,
    snapshotConsistency,
    status: overallStatus(findings),
    savingsBalanceWon: safelyGetSavingsBalance(latest.snapshot.savingsLedger),
    operationStates,
    findings,
    summary,
  }
}

function inspectSnapshot(
  snapshot: BackupSnapshot,
  restoreOperations: readonly DurableRestoreOperation[],
  snapshotHash: string,
): IntegrityFinding[] {
  const findings: IntegrityFinding[] = []

  try {
    validateBackupSnapshot(snapshot)
    addFinding(findings, {
      code: 'backup-schema',
      category: 'snapshot',
      status: 'normal',
      recordIds: [],
      message: '저장된 백업 데이터 구조와 기본 참조 검증을 통과했습니다.',
      automaticRepairPossible: false,
      manualReviewRequired: false,
    })
  } catch (error) {
    addFinding(findings, {
      code: 'backup-schema',
      category: 'snapshot',
      status: 'mismatch',
      recordIds: [],
      message: `저장 데이터의 기본 구조 또는 참조가 일치하지 않습니다: ${errorMessage(error)}`,
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }

  inspectSavingsLedger(snapshot.savingsLedger, findings)
  inspectSettlements(snapshot, findings)
  inspectPurchases(snapshot, findings)
  inspectFinanceOperations(snapshot.financeOperations, snapshot, findings)
  inspectRestoreOperations(restoreOperations, snapshot.backupOperations, snapshotHash, findings)
  inspectPermanentDeletions(snapshot, findings)

  return findings
}

function inspectSavingsLedger(
  entries: readonly SavingsLedgerEntry[],
  findings: IntegrityFinding[],
): void {
  try {
    const lines = calculateLedgerBalances(entries)
    const sequences = new Set<number>()
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const brokenLinks: string[] = []
    let impactWon = 0

    for (const entry of entries) {
      if (sequences.has(entry.sequence)) brokenLinks.push(entry.id)
      sequences.add(entry.sequence)

      const referencedId = entry.reversesEntryId ?? entry.correctsEntryId
      if (referencedId && !byId.has(referencedId)) {
        brokenLinks.push(entry.id, referencedId)
        continue
      }
      if (entry.kind === 'cancellation') {
        const original = entry.reversesEntryId ? byId.get(entry.reversesEntryId) : undefined
        if (!original || entry.amountWon !== -original.amountWon ||
            entry.occurredAt !== original.occurredAt) {
          brokenLinks.push(entry.id, ...(entry.reversesEntryId ? [entry.reversesEntryId] : []))
          if (original) impactWon += Math.abs(entry.amountWon + original.amountWon)
        }
      }
    }

    if (brokenLinks.length) {
      addFinding(findings, {
        code: 'ledger-links',
        category: 'savings-ledger',
        status: 'mismatch',
        recordIds: unique(brokenLinks),
        message: '저축 장부의 정정·취소 참조, 취소 금액 또는 거래 순서가 일치하지 않습니다.',
        ...(impactWon ? { impactWon } : {}),
        automaticRepairPossible: false,
        manualReviewRequired: true,
      })
    } else {
      addFinding(findings, {
        code: 'ledger-links',
        category: 'savings-ledger',
        status: 'normal',
        recordIds: [],
        message: '저축 장부의 거래 순서와 정정·취소 참조가 유효합니다.',
        automaticRepairPossible: false,
        manualReviewRequired: false,
      })
    }

    const balance = lines.at(-1)?.balanceAfterWon ?? 0
    addFinding(findings, {
      code: 'ledger-balance',
      category: 'savings-ledger',
      status: 'normal',
      recordIds: entries.map(({ id }) => id),
      message: `저축 장부 누적 계산을 완료했습니다. 최종 잔액 ${balance}원이며 잔액은 장부 거래의 누적값입니다.`,
      impactWon: balance,
      automaticRepairPossible: false,
      manualReviewRequired: false,
    })
    if (balance < 0) {
      addFinding(findings, {
        code: 'negative-balance-open',
        category: 'savings-ledger',
        status: 'warning',
        recordIds: lines.at(-1) ? [lines.at(-1)!.entry.id] : [],
        message: '현재 저축 잔액이 마이너스입니다. 이는 기록된 금융 상태이며 검사기가 자동 조정하지 않습니다.',
        impactWon: balance,
        automaticRepairPossible: false,
        manualReviewRequired: true,
      })
    }
  } catch (error) {
    addFinding(findings, {
      code: 'ledger-balance',
      category: 'savings-ledger',
      status: 'mismatch',
      recordIds: [],
      message: `저축 장부 누적 잔액을 계산할 수 없습니다: ${errorMessage(error)}`,
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }
}

function inspectSettlements(
  snapshot: BackupSnapshot,
  findings: IntegrityFinding[],
): void {
  const settlements = new Map(snapshot.settlements.map((item) => [item.id, item]))
  const settlementDates = new Map<string, string[]>()
  const overdraftsBySettlement = new Map<string, BackupSnapshot['overdrafts']>()
  const overdraftsById = new Map(snapshot.overdrafts.map((overdraft) => [overdraft.id, overdraft]))
  const ledgerById = new Map(snapshot.savingsLedger.map((entry) => [entry.id, entry]))
  const surplusBySettlement = new Map<string, SavingsLedgerEntry[]>()
  const ledgerByOverdraft = new Map<string, SavingsLedgerEntry[]>()
  const deletionAuditsBySettlement = new Map<string, FinancialDeletionAuditRecord[]>()
  const invalidIds = new Set<string>()
  const unknownIds = new Set<string>()

  for (const settlement of snapshot.settlements) {
    const ids = settlementDates.get(settlement.date) ?? []
    ids.push(settlement.id)
    settlementDates.set(settlement.date, ids)
  }
  for (const overdraft of snapshot.overdrafts) {
    const items = overdraftsBySettlement.get(overdraft.settlementId) ?? []
    items.push(overdraft)
    overdraftsBySettlement.set(overdraft.settlementId, items)
  }
  for (const audit of snapshot.financialDeletionAudits) {
    for (const settlementId of audit.settlementIds) {
      const audits = deletionAuditsBySettlement.get(settlementId) ?? []
      audits.push(audit)
      deletionAuditsBySettlement.set(settlementId, audits)
    }
  }
  for (const entry of snapshot.savingsLedger) {
    if (entry.kind === 'daily-surplus' && entry.settlementId) {
      const entries = surplusBySettlement.get(entry.settlementId) ?? []
      entries.push(entry)
      surplusBySettlement.set(entry.settlementId, entries)
    }
    if (entry.overdraftId) {
      const entries = ledgerByOverdraft.get(entry.overdraftId) ?? []
      entries.push(entry)
      ledgerByOverdraft.set(entry.overdraftId, entries)
    }
  }

  for (const ids of settlementDates.values()) {
    if (ids.length > 1) for (const id of ids) invalidIds.add(id)
  }

  for (const settlement of snapshot.settlements) {
    const linkedAudits = deletionAuditsBySettlement.get(settlement.id) ?? []
    if (linkedAudits.length) {
      addSet(unknownIds, [settlement.id, ...linkedAudits.map(({ id }) => id)])
      continue
    }
    try {
      const current = calculateDailyBudgetSummary(
        settlement.date,
        snapshot.budgetRules,
        snapshot.expenses,
      )
      if (
        settlement.budgetAmountWon !== current.amountWon ||
        settlement.budgetType !== current.type ||
        settlement.budgetConfigured !== current.configured ||
        settlement.totalExpensesWon !== current.totalExpensesWon ||
        settlement.remainingBudgetWon !== current.remainingBudgetWon ||
        settlement.overrunAmountWon !== current.overrunAmountWon
      ) {
        invalidIds.add(settlement.id)
      }
    } catch {
      unknownIds.add(settlement.id)
    }

    const linkedOverdrafts = overdraftsBySettlement.get(settlement.id) ?? []
    if (linkedOverdrafts.length > 1 ||
        (settlement.overrunAmountWon > 0 && linkedOverdrafts.length !== 1) ||
        (settlement.overrunAmountWon === 0 && linkedOverdrafts.some(({ status }) => status !== 'cancelled'))) {
      addSet(invalidIds, [settlement.id, ...linkedOverdrafts.map(({ id }) => id)])
    }
    const overdraft = linkedOverdrafts[0]
    if (overdraft && (
      overdraft.date !== settlement.date ||
      overdraft.amountWon !== settlement.overrunAmountWon ||
      overdraft.settledAmountWon < 0 ||
      overdraft.settledAmountWon > overdraft.amountWon ||
      (overdraft.status === 'pending' && overdraft.settledAmountWon !== 0) ||
      (overdraft.status === 'settled' && overdraft.settledAmountWon !== overdraft.amountWon)
    )) addSet(invalidIds, [settlement.id, overdraft.id])

    if (settlement.surplusEntryId) {
      const surplus = ledgerById.get(settlement.surplusEntryId)
      if (!surplus || surplus.kind !== 'daily-surplus' ||
          surplus.settlementId !== settlement.id ||
          surplus.amountWon !== settlement.creditedSurplusWon) {
        addSet(invalidIds, [settlement.id, settlement.surplusEntryId])
      }
    } else if (settlement.creditedSurplusWon > 0) {
      unknownIds.add(settlement.id)
    }
    const surplusEntries = surplusBySettlement.get(settlement.id) ?? []
    if (surplusEntries.length > 1) addSet(invalidIds, [settlement.id, ...surplusEntries.map(({ id }) => id)])
    if (settlement.creditedSurplusWon === 0 && surplusEntries.some(({ amountWon }) => amountWon !== 0)) {
      addSet(invalidIds, [settlement.id, ...surplusEntries.map(({ id }) => id)])
    }
  }

  for (const entry of snapshot.savingsLedger) {
    if (
      (entry.kind === 'daily-surplus' || entry.kind === 'overdraft-settlement') &&
      (!entry.settlementId || !settlements.has(entry.settlementId))
    ) addSet(invalidIds, [entry.id, ...(entry.settlementId ? [entry.settlementId] : [])])
    if (entry.kind === 'overdraft-settlement') {
      const overdraft = entry.overdraftId ? overdraftsById.get(entry.overdraftId) : undefined
      if (!overdraft || overdraft.settlementId !== entry.settlementId) {
        addSet(invalidIds, [entry.id, ...(entry.overdraftId ? [entry.overdraftId] : [])])
      }
    }
    if (entry.overdraftId) {
      const overdraft = overdraftsById.get(entry.overdraftId)
      if (!overdraft) addSet(invalidIds, [entry.id, entry.overdraftId])
    }
  }

  for (const overdraft of snapshot.overdrafts) {
    const linkedSettlement = settlements.get(overdraft.settlementId)
    if (!linkedSettlement) {
      addSet(invalidIds, [overdraft.id, overdraft.settlementId])
      continue
    }
    const linkedEntry = overdraft.settlementEntryId
      ? ledgerById.get(overdraft.settlementEntryId)
      : undefined
    if (overdraft.settledAmountWon > 0 && (
      !linkedEntry ||
      linkedEntry.kind !== 'overdraft-settlement' ||
      linkedEntry.overdraftId !== overdraft.id
    )) addSet(invalidIds, [overdraft.id, ...(overdraft.settlementEntryId ? [overdraft.settlementEntryId] : [])])

    const linkedEntries = ledgerByOverdraft.get(overdraft.id) ?? []
    const netDebit = linkedEntries
      .reduce((sum, entry) => sum + entry.amountWon, 0)
    if (!Number.isSafeInteger(netDebit) || netDebit !== -overdraft.settledAmountWon) {
      addSet(invalidIds, [overdraft.id, ...linkedEntries.map(({ id }) => id)])
    }
  }

  addFinding(findings, {
    code: 'settlement-reconciliation',
    category: 'budget-settlement',
    status: invalidIds.size ? 'mismatch' : unknownIds.size ? 'unknown' : 'normal',
    recordIds: unique([...invalidIds, ...unknownIds]),
    message: invalidIds.size
      ? '일별 예산, 정산, 초과 지출 또는 저축 연결이 서로 일치하지 않습니다.'
      : unknownIds.size
        ? '영구 삭제 감사 자료가 연결되어 있거나 과거 정산 근거가 부족해 일부 날짜의 예산 결과를 재계산할 수 없습니다.'
        : '정산 날짜 중복, 현재 예산 합계, 잔여/초과 금액 및 저축 연결을 확인했습니다.',
    automaticRepairPossible: false,
    manualReviewRequired: invalidIds.size > 0 || unknownIds.size > 0,
  })
}

function inspectPurchases(
  snapshot: BackupSnapshot,
  findings: IntegrityFinding[],
): void {
  try {
    validateRefundLedger(snapshot.savingsLedger)
    validateCancellationWishlist(snapshot.savingsLedger, snapshot.wishlist)
    const wishlistById = new Map(snapshot.wishlist.map((item) => [item.id, item]))
    const cancelledPurchaseIds = new Set(snapshot.savingsLedger.flatMap((entry) =>
      entry.refundEvent?.kind === 'purchase-cancellation'
        ? [entry.refundEvent.purchaseId]
        : [],
    ))
    const invalidPurchaseIds: string[] = []
    for (const purchase of snapshot.savingsLedger) {
      if (purchase.kind !== 'wishlist-purchase' || !purchase.wishlistPurchase) continue
      const item = wishlistById.get(purchase.wishlistPurchase.itemId)
      if (!item) {
        invalidPurchaseIds.push(purchase.id, purchase.wishlistPurchase.itemId)
        continue
      }
      const cancelled = cancelledPurchaseIds.has(purchase.id)
      if (cancelled ? item.purchasedAt !== undefined : item.purchasedAt !== purchase.recordedAt) {
        invalidPurchaseIds.push(purchase.id, item.id)
      }
    }
    addFinding(findings, {
      code: 'purchase-refund-links',
      category: 'purchase-refund',
      status: invalidPurchaseIds.length ? 'mismatch' : 'normal',
      recordIds: unique(invalidPurchaseIds),
      message: invalidPurchaseIds.length
        ? '구매와 위시 항목의 연결 또는 구매·환불·취소 누적 한도가 일치하지 않습니다.'
        : '구매 재원, 환불 예정/수령액, 역분개, 취소 복구액과 위시 연결을 검증했습니다.',
      automaticRepairPossible: false,
      manualReviewRequired: invalidPurchaseIds.length > 0,
    })
  } catch (error) {
    addFinding(findings, {
      code: 'purchase-refund-links',
      category: 'purchase-refund',
      status: 'mismatch',
      recordIds: [],
      message: `구매·환불 연결을 검증하지 못했습니다: ${errorMessage(error)}`,
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }
}

function inspectFinanceOperations(
  operations: readonly FinanceOperationRecord[],
  snapshot: BackupSnapshot,
  findings: IntegrityFinding[],
): void {
  const records = new Map<BackupDataStore, Set<string>>(
    BACKUP_DATA_STORES.map((store) => [store, new Set(snapshot[store].map(({ id }) => id))]),
  )
  const missingIds: string[] = []
  const pendingIds: string[] = []
  const reviewIds: string[] = []
  const completedIds: string[] = []

  for (const operation of operations) {
    if (operation.status === 'pending') {
      pendingIds.push(operation.id)
      continue
    }
    completedIds.push(operation.id)
    if (operation.resultNeedsReview) reviewIds.push(operation.id)
    for (const result of operation.result?.records ?? []) {
      if (!records.get(result.store)?.has(result.id)) missingIds.push(operation.id, result.id)
    }
  }
  addFinding(findings, {
    code: 'finance-operation-results',
    category: 'operation',
    status: missingIds.length ? (reviewIds.length ? 'unknown' : 'mismatch')
      : pendingIds.length || reviewIds.length || completedIds.length ? 'unknown' : 'normal',
    recordIds: unique([...missingIds, ...pendingIds, ...reviewIds, ...completedIds]),
    message: missingIds.length
      ? reviewIds.length
        ? '완료 작업의 결과 레코드가 없지만 복원 후 확인 필요로 표시된 항목이 포함되어 있습니다.'
        : '완료 작업이 참조하는 금융 데이터 레코드가 누락되었고 복원 이후 상태도 확인 필요로 표시되지 않았습니다.'
      : pendingIds.length || reviewIds.length
        ? '대기 중이거나 결과 대조가 필요한 금융 작업이 있습니다. 실제 장부를 확인하기 전 재실행하지 마세요.'
        : completedIds.length
          ? '완료 작업의 결과 ID는 확인했지만 원래 완료 revision/데이터 지문이 없어 후속 수정까지 포함한 결과를 독립 검증할 수 없습니다.'
        : '완료 금융 작업의 참조 레코드가 현재 스냅샷에서 확인됩니다.',
    automaticRepairPossible: false,
    manualReviewRequired: missingIds.length > 0 || pendingIds.length > 0 ||
      reviewIds.length > 0 || completedIds.length > 0,
  })

  if (operations.length) {
    addFinding(findings, {
      code: 'finance-operation-request-hash',
      category: 'operation',
      status: 'unknown',
      recordIds: operations.map(({ id }) => id),
      message: '요청 원문을 저장하지 않는 정책 때문에 작업 요청 해시와 원래 입력의 일치 여부는 독립적으로 재계산할 수 없습니다. 같은 ID 재입력 시에만 입력 해시를 대조합니다.',
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }
}

function inspectRestoreOperations(
  operations: readonly DurableRestoreOperation[],
  history: readonly BackupOperationRecord[],
  currentSnapshotHash: string,
  findings: IntegrityFinding[],
): void {
  const malformedIds: string[] = []
  const pendingIds: string[] = []
  const hashIds: string[] = []
  const changedAfterCompletionIds: string[] = []
  const historyIds = new Set(history.map(({ id }) => id))
  const historyRestoreIds = new Set(history
    .filter(({ kind }) => kind === 'restore-overwrite' || kind === 'restore-merge' || kind === 'restore-undo')
    .map(({ id }) => id))
  const missingDurableIds = [...historyRestoreIds].filter((id) =>
    !operations.some((operation) => operation.id === id),
  )
  const collidedIds: string[] = []

  for (const operation of operations) {
    if (!/^[0-9a-f]{64}$/.test(operation.requestHash)) malformedIds.push(operation.id)
    else hashIds.push(operation.id)
    if (operation.status !== 'completed') pendingIds.push(operation.id)
    if (operation.status === 'completed' && operation.afterSnapshotHash !== currentSnapshotHash) {
      changedAfterCompletionIds.push(operation.id)
    }
    if (historyIds.has(operation.id) &&
        !history.some(({ id, kind }) => id === operation.id && kind === operation.kind)) {
      collidedIds.push(operation.id)
    }
    if (operation.status === 'completed' && (
      !operation.completedAt || !operation.afterSnapshotHash ||
      (operation.kind === 'restore-undo' && !operation.result?.targetOperationId) ||
      (operation.kind !== 'restore-undo' && !operation.result?.rollbackArtifactId)
    )) malformedIds.push(operation.id)
  }

  const noRestoreWork = operations.length === 0 && historyRestoreIds.size === 0
  addFinding(findings, {
    code: 'restore-operation-records',
    category: 'operation',
    status: malformedIds.length || collidedIds.length
      ? 'mismatch'
      : pendingIds.length || missingDurableIds.length ? 'unknown' : 'normal',
    recordIds: unique([...malformedIds, ...collidedIds, ...pendingIds, ...missingDurableIds]),
    message: malformedIds.length || collidedIds.length
      ? '복원 영구 기록의 해시 형식, 완료 결과 또는 백업 이력 연결이 올바르지 않습니다.'
      : pendingIds.length
        ? '완료되지 않았거나 결과 확인이 필요한 복원 작업이 있습니다. 결과 확인 전 재실행하지 마세요.'
        : missingDurableIds.length
          ? '과거 복원 이력은 있으나 영구 멱등성 기록이 없어 중복 실행 방지를 확인할 수 없습니다.'
          : operations.length
          ? '복원 및 복원 취소의 영구 완료 기록 구조를 확인했습니다.'
          : '복원 작업 이력이 없어 확인 대상이 없습니다.',
    automaticRepairPossible: false,
    manualReviewRequired: malformedIds.length > 0 || collidedIds.length > 0 ||
      pendingIds.length > 0 || missingDurableIds.length > 0 || (!noRestoreWork && operations.length === 0),
  })

  if (hashIds.length) {
    addFinding(findings, {
      code: 'restore-request-hash-verification',
      category: 'operation',
      status: 'unknown',
      recordIds: hashIds,
      message: '요청 원문은 보관하지 않으므로 해시 형식만 확인할 수 있습니다. 원래 입력과의 일치 여부는 재입력 시 검증해야 합니다.',
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  }
  if (changedAfterCompletionIds.length) {
    addFinding(findings, {
      code: 'restore-completed-snapshot',
      category: 'operation',
      status: 'warning',
      recordIds: changedAfterCompletionIds,
      message: '완료 당시 복원 스냅샷과 현재 스냅샷이 다릅니다. 후속 거래·정정 또는 이력 정리일 수 있어 복원 실패나 금융 오류로 단정할 수 없습니다.',
      automaticRepairPossible: false,
      manualReviewRequired: true,
    })
  } else if (operations.some(({ status }) => status === 'completed')) {
    addFinding(findings, {
      code: 'restore-completed-snapshot',
      category: 'operation',
      status: 'normal',
      recordIds: [],
      message: '완료된 복원 작업의 저장 스냅샷 지문과 현재 백업 데이터 지문이 일치합니다.',
      automaticRepairPossible: false,
      manualReviewRequired: false,
    })
  }
}

function inspectPermanentDeletions(
  snapshot: BackupSnapshot,
  findings: IntegrityFinding[],
): void {
  const recordsByStore = new Map<BackupDataStore, Set<string>>(
    BACKUP_DATA_STORES.map((store) => [store, new Set(snapshot[store].map(({ id }) => id))]),
  )
  const tombstoneKeys = new Set<string>()
  const invalidIds: string[] = []
  const unknownIds: string[] = []
  const auditsByTarget = new Map(snapshot.financialDeletionAudits.map((audit) => [audit.targetId, audit]))
  const eventsByTarget = new Map<string, BackupSnapshot['expenseDeletionEvents']>()
  for (const event of snapshot.expenseDeletionEvents) {
    const events = eventsByTarget.get(event.targetId) ?? []
    events.push(event)
    eventsByTarget.set(event.targetId, events)
  }

  for (const tombstone of snapshot.permanentDeletionIds) {
    const key = `${tombstone.store}:${tombstone.targetId}`
    if (tombstoneKeys.has(key)) invalidIds.push(tombstone.id, tombstone.targetId)
    tombstoneKeys.add(key)
    if (recordsByStore.get(tombstone.store)?.has(tombstone.targetId)) {
      invalidIds.push(tombstone.id, tombstone.targetId)
    }
    if (tombstone.store !== 'expenses') continue
    const audit = auditsByTarget.get(tombstone.targetId)
    if (!audit) {
      unknownIds.push(tombstone.id, tombstone.targetId)
    } else {
      const missingLinks = audit.linkedLedgerEntryIds.filter((id) =>
        !recordsByStore.get('savingsLedger')?.has(id),
      )
      if (missingLinks.length) invalidIds.push(audit.id, ...missingLinks)
      const permanentEvents = (eventsByTarget.get(tombstone.targetId) ?? [])
        .filter(({ type }) => type === 'permanently-deleted')
      if (permanentEvents.length > 1 ||
          permanentEvents.some((event) => !eventsByTarget.get(tombstone.targetId)?.some(
            (candidate) => candidate.deletionCycleId === event.deletionCycleId && candidate.id !== event.id,
          ))) invalidIds.push(audit.id, ...permanentEvents.map(({ id }) => id))
    }
  }

  const permanentlyDeletedExpenseIds = new Set(snapshot.permanentDeletionIds
    .filter(({ store }) => store === 'expenses')
    .map(({ targetId }) => targetId))
  const deletionEvents = snapshot.expenseDeletionEvents.filter(({ targetId }) =>
    permanentlyDeletedExpenseIds.has(targetId),
  )
  const linkedEventIds = new Set(deletionEvents.map(({ id }) => id))
  const cycleNoticeIds = new Set(deletionEvents.flatMap(({ deletionCycleId }) => [
    `deletion-notice:${deletionCycleId}:30`,
    `deletion-notice:${deletionCycleId}:7`,
  ]))
  for (const notification of snapshot.notifications) {
    const targetId = String(notification.details?.expenseId ?? '')
    const isRelated = notification.type === 'permanent-deletion' &&
      (permanentlyDeletedExpenseIds.has(targetId) ||
        linkedEventIds.has(notification.sourceId) ||
        cycleNoticeIds.has(notification.id))
    if (!isRelated) continue
    if (
      notification.title !== '영구 삭제된 지출' ||
      notification.message !== '영구 삭제된 지출의 상세 정보는 복원되지 않습니다.' ||
      notification.details !== undefined
    ) invalidIds.push(notification.id, ...(targetId ? [targetId] : []))
  }

  addFinding(findings, {
    code: 'permanent-deletion-protection',
    category: 'permanent-deletion',
    status: invalidIds.length ? 'mismatch' : unknownIds.length ? 'unknown' : 'normal',
    recordIds: unique([...invalidIds, ...unknownIds]),
    message: invalidIds.length
      ? '영구 삭제 ID, 삭제 상세, 감사/장부 연결 또는 관련 알림 익명화가 일치하지 않습니다.'
      : unknownIds.length
        ? '일부 영구 삭제 지출에 감사 근거가 없어 과거 상세 제거와 연결을 완전히 증명할 수 없습니다.'
        : '영구 삭제 대상 상세 제거, 감사 장부 연결, 삭제 ID 보존 및 연결된 알림 익명화를 확인했습니다.',
    automaticRepairPossible: false,
    manualReviewRequired: invalidIds.length > 0 || unknownIds.length > 0,
  })
}

async function observeOperationStates(
  repository: SavingsRepository,
  snapshot: BackupSnapshot,
  restoreOperations: readonly DurableRestoreOperation[],
  revision: number,
  currentSnapshotHash: string,
): Promise<OperationStateObservation[]> {
  const result: OperationStateObservation[] = []
  for (const operation of snapshot.financeOperations) {
    result.push({
      id: operation.id,
      kind: 'finance-operation',
      source: 'finance',
      state: operation.status === 'completed'
        ? operation.resultNeedsReview ? 'needs-review' : 'completed'
        : 'needs-review',
      startedAt: operation.createdAt,
      requestHashStatus: 'format-only',
      retryAllowed: false,
      retryReason: operation.status === 'pending'
        ? '저장 결과와 다른 탭의 실행 여부를 확정할 수 없습니다. 같은 ID/입력을 사용하고 작업 해시를 검증하는 기존 UI 흐름에서만 재요청하세요.'
        : operation.resultNeedsReview
          ? '완료 결과의 데이터 연결에 확인이 필요합니다.'
          : '완료 기록은 재실행하지 않습니다.',
    })
  }

  for (const operation of snapshot.backupOperations) {
    const active = operation.status === 'in-progress' &&
      (operation.kind === 'restore-overwrite' ||
        operation.kind === 'restore-merge' ||
        operation.kind === 'restore-undo')
      ? await repository.isOperationLeaseActive(operation.id)
      : false
    const state: NormalizedOperationState = operation.status === 'success'
      ? 'completed'
      : operation.status === 'failed'
        ? 'retryable'
        : operation.status === 'needs-review'
          ? 'needs-review'
          : active ? 'processing' : 'needs-review'
    result.push({
      id: operation.id,
      kind: operation.kind,
      source: 'backup-history',
      state,
      startedAt: operation.occurredAt,
      changedAt: operation.statusChangedAt,
      requestHashStatus: 'not-recorded',
      retryAllowed: false,
      retryReason: operation.status === 'failed'
        ? '이력 상태만으로 중복 실행 안전성을 증명할 수 없습니다. 다시 미리보기·검사하고 기존 재시도 경로를 사용하세요.'
        : active
          ? '유효한 Lease가 확인되어 작업 중입니다.'
          : operation.status === 'success'
            ? '완료 이력은 재실행하지 않습니다.'
            : '저장된 소유권이나 완료 결과가 불확실하여 자동 재실행하지 않습니다.',
    })
  }

  for (const operation of restoreOperations) {
    const active = await repository.isOperationLeaseActive(operation.id)
    const hasCompletionHistory = snapshot.backupOperations.some(({ id, kind, status }) =>
      id === operation.id && kind === operation.kind && status === 'success',
    )
    const retryAllowed = operation.status === 'pending' &&
      operation.beforeRevision === revision &&
      operation.beforeSnapshotHash === currentSnapshotHash &&
      !active && !hasCompletionHistory
    result.push({
      id: operation.id,
      kind: operation.kind,
      source: 'durable-restore',
      state: operation.status === 'completed'
        ? 'completed'
        : operation.status === 'needs-review'
          ? 'needs-review'
          : active ? 'processing' : retryAllowed ? 'retryable' : 'needs-review',
      startedAt: operation.createdAt,
      changedAt: operation.statusChangedAt,
      requestHashStatus: 'format-only',
      retryAllowed,
      retryReason: retryAllowed
        ? '요청 hash는 재입력 시 대조하며, 예약 revision/스냅샷 지문이 유지되고 Lease가 비활성입니다.'
        : operation.status === 'completed'
          ? '완료 작업은 재실행하지 않습니다.'
          : operation.status === 'needs-review'
            ? '결과 확인 필요로 고정된 작업은 자동 실행할 수 없습니다.'
            : active
              ? '유효한 Lease가 확인되어 작업 중입니다.'
              : '예약 당시 revision/스냅샷 지문과 일치하지 않거나 완료 여부를 확정할 수 없습니다.',
    })
  }
  return result
}

async function digestBackupSnapshot(snapshot: BackupSnapshot): Promise<string> {
  const stores = [...BACKUP_DATA_STORES]
    .sort()
    .map((store) => [store, [...snapshot[store]].sort((left, right) => left.id.localeCompare(right.id))])
  const bytes = new TextEncoder().encode(canonicalJson(Object.fromEntries(stores)))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const sorted = Object.keys(value).sort()
    return `{${sorted.map((key) =>
      `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    ).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

function safelyGetSavingsBalance(entries: readonly SavingsLedgerEntry[]): number {
  try {
    return getSavingsBalance(entries)
  } catch {
    return 0
  }
}

function addFinding(
  findings: IntegrityFinding[],
  finding: Omit<IntegrityFinding, 'automaticRepairPossible' | 'manualReviewRequired'> & {
    automaticRepairPossible: false
    manualReviewRequired: boolean
  },
): void {
  findings.push({ ...finding, recordIds: unique(finding.recordIds) })
}

function overallStatus(findings: readonly IntegrityFinding[]): IntegrityFindingStatus {
  if (findings.some(({ status }) => status === 'mismatch')) return 'mismatch'
  if (findings.some(({ status }) => status === 'unknown')) return 'unknown'
  if (findings.some(({ status }) => status === 'warning')) return 'warning'
  return 'normal'
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function addSet(target: Set<string>, values: readonly string[]): void {
  for (const value of values) target.add(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
