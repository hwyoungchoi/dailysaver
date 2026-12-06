import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  AppSettings,
  BackupArtifact,
  BackupOperationRecord,
  BackupPreferences,
  BackupDataStore,
} from '../domain/models'
import type { DurableRestoreOperation } from '../storage/repository'
import { createUuid } from '../domain/finance'
import { formatWon } from '../lib/format'
import { RevisionConflictError, type SavingsRepository } from '../storage/repository'
import {
  BrowserBackupFileGateway,
  backupFileName,
  backupPreferencesWithDefaults,
  getOrCreateDeviceBackupKey,
  previewBackupContent,
  readBackupSnapshot,
  type BackupPreview,
} from '../storage/backupArchive'
import { SCHEMA_9_RESTORE_BLOCKED } from '../storage/backupSchema9'
import {
  browserStorageEstimate,
  createManualBackup,
  deleteBackupArtifacts,
} from '../storage/backupManager'
import {
  inspectFinancialIntegrity,
  type FinancialIntegrityReport,
  type IntegrityFindingStatus,
  type NormalizedOperationState,
} from '../storage/financialIntegrity'
import {
  inspectRestore,
  markInterruptedRestores,
  planBackupMerge,
  prepareOverwriteConfirmation,
  prepareUndoConfirmation,
  resolveBackupMerge,
  restoreBackupMerge,
  restoreBackupOverwrite,
  undoLatestRestore,
  type BackupMergePlan,
  type RestoreInspection,
} from '../storage/restoreManager'

type BackupTab = 'files' | 'restore' | 'history'

const DATA_LABELS: Record<BackupDataStore, string> = {
  settings: '앱·위젯 설정',
  budgetRules: '예산 규칙',
  expenses: '지출',
  savingsLedger: '저축 거래',
  settlements: '정산',
  overdrafts: '미정산 초과',
  wishlist: '위시리스트',
  notifications: '알림 이력',
  backupOperations: '백업/복원 이력',
  errorLogs: '오류 이력',
  permanentDeletionIds: '영구 삭제 ID',
  expenseDeletionEvents: '거래 삭제 이력',
  financialDeletionAudits: '금융 삭제 감사 기록',
  financeOperations: '금융 작업 이력',
}

const OPERATION_LABELS: Record<BackupOperationRecord['kind'], string> = {
  'automatic-backup': '자동 백업',
  'manual-backup': '수동 백업',
  'restore-overwrite': '덮어쓰기 복원',
  'restore-merge': '병합 복원',
  'restore-undo': '복원 취소',
}

interface BackupScreenProps {
  repository: SavingsRepository
  settings: AppSettings
  onSaveSettings: (settings: AppSettings) => Promise<boolean>
  onDataRestored: () => Promise<void>
}

export function BackupScreen({
  repository,
  settings,
  onSaveSettings,
  onDataRestored,
}: BackupScreenProps) {
  const fileGateway = useMemo(() => new BrowserBackupFileGateway(), [])
  const [tab, setTab] = useState<BackupTab>('files')
  const [artifacts, setArtifacts] = useState<BackupArtifact[]>([])
  const [operations, setOperations] = useState<BackupOperationRecord[]>([])
  const [durableRestoreOperations, setDurableRestoreOperations] = useState<DurableRestoreOperation[]>([])
  const [retryRestoreOperationId, setRetryRestoreOperationId] = useState('')
  const [errorLogs, setErrorLogs] = useState<Array<{ id: string; message: string; occurredAt: string; operation: string }>>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [compressed, setCompressed] = useState(
    backupPreferencesWithDefaults(settings.backupPreferences).preferredCompressed,
  )
  const [encrypted, setEncrypted] = useState(
    backupPreferencesWithDefaults(settings.backupPreferences).preferredEncrypted,
  )
  const [fileName, setFileName] = useState(() =>
    backupFileName(new Date(), compressed, encrypted),
  )
  const [password, setPassword] = useState('')
  const [passwordConfirmation, setPasswordConfirmation] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [fileSearch, setFileSearch] = useState('')
  const [fileKind, setFileKind] = useState<'all' | 'automatic' | 'manual'>('all')
  const [fileSort, setFileSort] = useState<'newest' | 'oldest'>('newest')
  const [operationKind, setOperationKind] = useState<'all' | BackupOperationRecord['kind']>('all')
  const [operationStatus, setOperationStatus] = useState<'all' | BackupOperationRecord['status']>('all')
  const [operationStart, setOperationStart] = useState('')
  const [operationEnd, setOperationEnd] = useState('')
  const [storageUsage, setStorageUsage] = useState<{ usageBytes?: number; quotaBytes?: number }>({})
  const [backupContent, setBackupContent] = useState('')
  const [sourceFileName, setSourceFileName] = useState('')
  const [preview, setPreview] = useState<BackupPreview>()
  const [deletedRestoreCandidates, setDeletedRestoreCandidates] = useState<string[]>([])
  const [restoreMode, setRestoreMode] = useState<'overwrite' | 'merge'>('overwrite')
  const [inspection, setInspection] = useState<{
    id: string
    result: RestoreInspection
    audit: FinancialIntegrityReport
  }>()
  const [integrityReport, setIntegrityReport] = useState<FinancialIntegrityReport>()
  const [integrityBusy, setIntegrityBusy] = useState(false)
  const [integrityStale, setIntegrityStale] = useState(false)
  const [mergePlan, setMergePlan] = useState<BackupMergePlan>()
  const [conflictChoices, setConflictChoices] = useState<Record<string, 'local' | 'imported'>>({})
  const [restoreResult, setRestoreResult] = useState<{
    operationId: string
    addedCount: number
    changedCount: number
    conflictResolvedCount: number
    duplicateCount: number
    finalBalanceWon: number
    undoUntil: string
    rollbackArtifactId: string
  }>()

  const preferences = backupPreferencesWithDefaults(settings.backupPreferences)

  const reload = useCallback(async () => {
    try {
      const [storedArtifacts, storedOperations, storedErrors, durableRestoreOperations, estimate] = await Promise.all([
        repository.list('backupArtifacts'),
        repository.list('backupOperations'),
        repository.list('errorLogs'),
        repository.listRestoreOperations(),
        browserStorageEstimate(),
      ])
      setArtifacts(storedArtifacts.sort((left, right) => right.createdAt.localeCompare(left.createdAt)))
      setOperations(storedOperations.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)))
      setErrorLogs(storedErrors.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)))
      setDurableRestoreOperations(durableRestoreOperations)
      setStorageUsage(estimate)
      const interrupted = await markInterruptedRestores(repository, new Date().toISOString())
      if (interrupted > 0) {
        setNotice(`소유권을 확인할 수 없는 복원 ${interrupted}건이 있습니다. 재실행하기 전에 작업 이력과 데이터를 확인해 주세요.`)
        const [updatedOperations, updatedErrors] = await Promise.all([
          repository.list('backupOperations'),
          repository.list('errorLogs'),
        ])
        setOperations(updatedOperations.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)))
        setErrorLogs(updatedErrors.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)))
      }
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }, [repository])

  useEffect(() => {
    let active = true
    async function initialize() {
      await Promise.resolve()
      if (active) await reload()
    }
    void initialize()
    return () => {
      active = false
    }
  }, [reload])

  useEffect(() => repository.subscribeFinanceChanges(() => {
    setIntegrityStale(true)
  }), [repository])

  const filteredArtifacts = useMemo(() => {
    return artifacts
      .filter((artifact) => artifact.kind === 'automatic' || artifact.kind === 'manual')
      .filter((artifact) => fileKind === 'all' || artifact.kind === fileKind)
      .filter((artifact) => artifact.fileName.toLocaleLowerCase().includes(fileSearch.toLocaleLowerCase()))
      .sort((left, right) =>
        fileSort === 'newest'
          ? right.createdAt.localeCompare(left.createdAt)
          : left.createdAt.localeCompare(right.createdAt),
      )
  }, [artifacts, fileKind, fileSearch, fileSort])

  const filteredOperations = useMemo(
    () => operations
      .filter((operation) => operationKind === 'all' || operation.kind === operationKind)
      .filter((operation) => operationStatus === 'all' || operation.status === operationStatus)
      .filter((operation) => !operationStart || operation.occurredAt.slice(0, 10) >= operationStart)
      .filter((operation) => !operationEnd || operation.occurredAt.slice(0, 10) <= operationEnd)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)),
    [operationEnd, operationKind, operationStart, operationStatus, operations],
  )

  const storageRemaining = storageUsage.quotaBytes !== undefined && storageUsage.usageBytes !== undefined
    ? Math.max(storageUsage.quotaBytes - storageUsage.usageBytes, 0)
    : undefined
  const lowStorage = storageRemaining !== undefined &&
    (storageRemaining < 1024 ** 3 || storageRemaining < (storageUsage.quotaBytes ?? 0) * 0.1)

  async function saveAutoPreferences(next: BackupPreferences) {
    if (!await onSaveSettings({ ...settings, backupPreferences: next })) {
      setError('백업 설정을 저장하지 못했습니다.')
      return
    }
    setNotice('백업 설정을 저장했습니다.')
  }

  async function createBackup() {
    if (busy) return
    if (encrypted && password !== passwordConfirmation) {
      setError('비밀번호 확인이 일치하지 않습니다.')
      return
    }
    if (encrypted && password.length < 8) {
      setError('암호화 비밀번호는 8자 이상이어야 합니다.')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    const now = new Date().toISOString()
    try {
      const artifact = await createManualBackup(
        repository,
        {
          fileName,
          compressed,
          password: encrypted ? password : undefined,
        },
        now,
      )
      await fileGateway.save(
        artifact.fileName,
        artifact.content,
        'application/json;charset=utf-8',
      )
      await onSaveSettings({
        ...settings,
        backupPreferences: {
          ...preferences,
          lastManualBackupAt: now,
          preferredCompressed: compressed,
          preferredEncrypted: encrypted,
        },
      })
      setPassword('')
      setPasswordConfirmation('')
      setNotice('백업 파일을 만들고 다운로드를 시작했습니다.')
      await reload()
    } catch (reason) {
      setError(errorMessage(reason))
      await reload()
    } finally {
      setBusy(false)
    }
  }

  async function deleteFiles(ids: readonly string[]) {
    const records = artifacts.filter((artifact) => ids.includes(artifact.id))
    if (!records.length) return
    const description = records
      .map((artifact) => `${artifact.fileName} (${artifact.createdAt.slice(0, 10)})`)
      .join('\n')
    if (!window.confirm(`다음 백업 파일을 삭제할까요?\n\n${description}`)) return
    setBusy(true)
    try {
      await deleteBackupArtifacts(repository, ids)
      setSelectedIds((current) => current.filter((id) => !ids.includes(id)))
      setNotice(`${records.length}개 백업 파일을 삭제했습니다.`)
      await reload()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  async function selectBackup(content: string, name: string) {
    setBackupContent(content)
    setSourceFileName(name)
    setPreview(undefined)
    setMergePlan(undefined)
    setConflictChoices({})
    setRestoreResult(undefined)
    setDeletedRestoreCandidates([])
    setRestoreMode('overwrite')
    setError('')
    await createPreview(content, name)
  }

  async function createPreview(content = backupContent, name = sourceFileName) {
    if (!content) return
    setBusy(true)
    setError('')
    try {
      const deviceKey = await repository.get('deviceKeys', 'automatic-backup-key')
      const decoded = await previewBackupContent(content, password || undefined, deviceKey?.key)
      setSourceFileName(name)
      const currentTombstones = await repository.list('permanentDeletionIds')
      const tombstonedExpenseIds = new Set(
        [...currentTombstones, ...decoded.snapshot.permanentDeletionIds]
          .filter((record) => record.store === 'expenses')
          .map(({ targetId }) => targetId),
      )
      setDeletedRestoreCandidates(
        decoded.snapshot.expenses.filter(({ id }) => tombstonedExpenseIds.has(id)).map(({ id }) => id),
      )
      setPreview(decoded)
      setNotice('무결성 검사를 통과했습니다. 미리보기는 읽기 전용입니다.')
    } catch (reason) {
      setPreview(undefined)
      const message = errorMessage(reason)
      try {
        await repository.commit([{
          type: 'put',
          store: 'errorLogs',
          value: {
            id: createUuid(),
            occurredAt: new Date().toISOString(),
            operation: 'backup-preview-migration',
            message,
          },
        }])
        setError(message)
      } catch (recordingError) {
        setError(
          `${message} 오류 이력을 저장하지 못했습니다: ${errorMessage(recordingError)}`,
        )
      }
    } finally {
      setBusy(false)
    }
  }

  async function prepareMerge() {
    if (!preview) return
    if (preview.sourceSchemaVersion >= 8) {
      setError(SCHEMA_9_RESTORE_BLOCKED)
      return
    }
    setBusy(true)
    try {
      await getOrCreateDeviceBackupKey(repository, new Date().toISOString())
      const local = await readBackupSnapshot(repository)
      const plan = await planBackupMerge(local, preview.snapshot)
      setMergePlan(plan)
      setConflictChoices({})
      setNotice(`병합 미리보기: 추가 ${plan.addedCount}건, 중복 제외 ${plan.duplicateCount}건, 영구 삭제로 제외 ${plan.tombstoneExcludedCount}건, 충돌 ${plan.conflicts.length}건`)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  async function restore() {
    if (!preview || busy) return
    if (preview.sourceSchemaVersion >= 8) {
      setError(SCHEMA_9_RESTORE_BLOCKED)
      return
    }
    setError('')
    let result: Awaited<ReturnType<typeof restoreBackupOverwrite>>
    if (restoreMode === 'merge') {
      if (!mergePlan) {
        await prepareMerge()
        return
      }
      const decisions = new Map(Object.entries(conflictChoices))
      if (decisions.size !== mergePlan.conflicts.length) {
        setError('모든 충돌에 대해 유지할 데이터를 선택해 주세요.')
        return
      }
      if (deletedRestoreCandidates.length > 0) {
        if (!window.confirm(
          `영구 삭제된 지출 ${deletedRestoreCandidates.length}건은 원본 상세를 복원할 수 없으며 제외됩니다. 삭제 ID와 최소 감사 기록은 유지됩니다.\n\n${deletedRestoreCandidates.join('\n')}\n\n나머지 복원을 진행할까요?`,
        )) return
      }
      const resolved = resolveBackupMerge(mergePlan, decisions)
      const description = `병합 전 임시 백업을 먼저 만듭니다.\n추가 ${mergePlan.addedCount}건 · 중복 ${mergePlan.duplicateCount}건 · 충돌 해결 ${resolved.resolvedCount}건`
      if (!window.confirm(`${sourceFileName}을 병합할까요?\n\n${description}`)) return
      setBusy(true)
      try {
        result = await restoreBackupMerge(
          repository,
          resolved.snapshot,
          resolved.resolvedCount,
          mergePlan.duplicateCount,
          new Date().toISOString(),
          { expenseIds: new Set<string>() },
          retryRestoreOperationId || undefined,
        )
      } catch (reason) {
        if (reason instanceof RevisionConflictError) {
          setMergePlan(undefined)
          setConflictChoices({})
        }
        setError(restoreErrorMessage(reason))
        await reload()
        setBusy(false)
        return
      }
    } else {
      setBusy(true)
      try {
        const exceptions = { expenseIds: new Set<string>() }
        const { confirmation, resurrectionCount } = await prepareOverwriteConfirmation(
          repository, preview, new Date().toISOString(), exceptions,
        )
        const warning = resurrectionCount
          ? `\n영구 삭제된 거래 ${resurrectionCount}건의 상세는 복원할 수 없습니다.`
          : ''
        if (!window.confirm(`${sourceFileName}으로 현재 데이터를 덮어쓸까요?\n현재 데이터의 임시 백업을 먼저 만들고, 복원 실패 시 기존 데이터를 보호합니다.${warning}`)) {
          setBusy(false)
          return
        }
        if (deletedRestoreCandidates.length > 0) {
          if (!window.confirm(
            `영구 삭제된 지출 ${deletedRestoreCandidates.length}건은 원본 상세를 복원할 수 없으며 제외됩니다. 삭제 ID와 최소 감사 기록은 유지됩니다.\n\n${deletedRestoreCandidates.join('\n')}\n\n나머지 복원을 진행할까요?`,
          )) {
            setBusy(false)
            return
          }
        }
        result = await restoreBackupOverwrite(
          repository,
          preview,
          new Date().toISOString(),
          exceptions,
          confirmation,
          retryRestoreOperationId || undefined,
        )
      } catch (reason) {
        setError(restoreErrorMessage(reason))
        await reload()
        setBusy(false)
        return
      }
    }
    setRestoreResult({
      operationId: result.operationId,
      addedCount: result.addedCount,
      changedCount: result.changedCount,
      conflictResolvedCount: result.conflictResolvedCount,
      duplicateCount: result.duplicateCount,
      finalBalanceWon: result.finalBalanceWon,
      undoUntil: result.undoUntil,
      rollbackArtifactId: result.rollbackArtifactId,
    })
    setNotice('복원과 데이터 기본 검증을 완료했습니다. 24시간 이내에 취소할 수 있습니다.')
    await reload()
    try {
      await onDataRestored()
    } catch (reason) {
      setError(`복원은 완료했지만 앱 화면 데이터를 다시 불러오지 못했습니다: ${errorMessage(reason)}`)
    }
    setBusy(false)
    setRetryRestoreOperationId('')
  }

  async function undo(operationId: string, undoId?: string) {
    setBusy(true)
    setError('')
    try {
      const { confirmation, changes } = await prepareUndoConfirmation(
        repository, operationId, new Date().toISOString(),
      )
      const detail = changes === 'changed'
        ? '\n복원 이후 변경된 데이터가 있습니다.'
        : changes === 'unknown'
          ? '\n이전 복원 작업은 이후 변경 여부를 확인할 수 없습니다.'
          : ''
      if (!window.confirm(`복원 전 상태로 되돌릴까요? 현재 데이터와 이후 변경 사항이 복원 전 상태로 교체됩니다.${detail}`)) return
      await undoLatestRestore(repository, operationId, new Date().toISOString(), confirmation, undoId)
      setRestoreResult(undefined)
      setNotice('복원 전 데이터로 되돌렸습니다.')
      await reload()
      try {
        await onDataRestored()
      } catch (reason) {
        setError(`복원 취소는 완료했지만 앱 화면 데이터를 다시 불러오지 못했습니다: ${errorMessage(reason)}`)
      }
    } catch (reason) {
      setError(restoreErrorMessage(reason))
      await reload()
    } finally {
      setBusy(false)
    }
  }

  async function inspectOperation(operationId: string) {
    setError('')
    setInspection(undefined)
    try {
      const [result, audit] = await Promise.all([
        inspectRestore(repository, operationId),
        inspectFinancialIntegrity(repository),
      ])
      setInspection({ id: operationId, result, audit })
    } catch (reason) {
      setError(`복원 결과를 확인하지 못했습니다: ${errorMessage(reason)}`)
    }
  }

  async function runIntegrityInspection() {
    setError('')
    setIntegrityBusy(true)
    try {
      setIntegrityReport(await inspectFinancialIntegrity(repository))
      setIntegrityStale(false)
    } catch (reason) {
      setError(`금융 장부 검사를 완료하지 못했습니다: ${errorMessage(reason)}`)
    } finally {
      setIntegrityBusy(false)
    }
  }

  async function deleteOperation(operation: BackupOperationRecord) {
    if (!window.confirm(`${OPERATION_LABELS[operation.kind]} 이력을 삭제할까요?`)) return
    try {
      await repository.commit([
        { type: 'delete', store: 'backupOperations', id: operation.id },
      ])
      await reload()
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }

  async function clearOperations() {
    if (!operations.length || !window.confirm('백업 및 복원 작업 이력을 모두 삭제할까요?')) return
    try {
      await repository.commit(operations.map(({ id }) => ({
        type: 'delete' as const,
        store: 'backupOperations' as const,
        id,
      })))
      await reload()
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }

  async function exportOperationsCsv() {
    const rows = [
      ['작업 날짜', '작업 종류', '파일명', '파일 크기(bytes)', '상태', '앱 버전', '처리 건수', '오류'],
      ...filteredOperations.map((operation) => [
        operation.occurredAt.slice(0, 10),
        OPERATION_LABELS[operation.kind],
        operation.fileName ?? '',
        String(operation.sizeBytes ?? ''),
        operation.status,
        operation.appVersion,
        String(Object.values(operation.processedCounts ?? {}).reduce((sum, count) => sum + count, 0)),
        operation.error ?? '',
      ]),
    ]
    const csv = `\uFEFF${rows.map((row) => row.map(csvEscape).join(',')).join('\r\n')}\r\n`
    await fileGateway.save(
      `하루저금_작업이력_${new Date().toISOString().slice(0, 10)}.csv`,
      csv,
      'text/csv;charset=utf-8',
    )
  }

  const unresolvedConflictCount = mergePlan
    ? mergePlan.conflicts.filter((conflict) => !conflictChoices[conflict.key]).length
    : 0

  return (
    <div className="screen-stack backup-screen">
      <div aria-label="데이터 백업 메뉴" className="settings-tabs" role="tablist">
        <button aria-selected={tab === 'files'} className={tab === 'files' ? 'tab-button is-active' : 'tab-button'} onClick={() => setTab('files')} role="tab" type="button">백업 파일</button>
        <button aria-selected={tab === 'restore'} className={tab === 'restore' ? 'tab-button is-active' : 'tab-button'} onClick={() => setTab('restore')} role="tab" type="button">복원</button>
        <button aria-selected={tab === 'history'} className={tab === 'history' ? 'tab-button is-active' : 'tab-button'} onClick={() => setTab('history')} role="tab" type="button">작업 이력</button>
      </div>
      {error && <div className="error-banner" role="alert">{error}<button aria-label="오류 닫기" onClick={() => setError('')} type="button">×</button></div>}
      {notice && <div className="success-banner" role="status">{notice}</div>}

      {tab === 'files' ? (
        <div className="screen-stack">
          <section className="panel section-panel">
            <div className="section-title">
              <div><h2>자동 백업</h2><p>매일 03:00 KST 이후 앱이 실행 중일 때 암호화해 기기 내부에 저장합니다.</p></div>
            </div>
            <p className="backup-platform-note">브라우저가 종료되면 백그라운드 실행은 보장되지 않습니다. 다시 앱을 열면 누락된 백업을 보충합니다. 자동 백업은 이 기기 전용 키로 보호되므로 다른 기기로 옮길 수 있는 백업이 아닙니다.</p>
            <label className="notification-preference">
              <span>자동 백업 사용</span>
              <input
                aria-label="자동 백업 사용"
                checked={preferences.automaticEnabled}
                onChange={(event) => void saveAutoPreferences({ ...preferences, automaticEnabled: event.target.checked })}
                type="checkbox"
              />
            </label>
            <div className="backup-settings-grid">
              <label className="field">
                <span>자동 백업 보관 개수</span>
                <select
                  onChange={(event) => void saveAutoPreferences({
                    ...preferences,
                    retentionCount: Number(event.target.value) as BackupPreferences['retentionCount'],
                  })}
                  value={preferences.retentionCount}
                >
                  {[10, 30, 50, 100].map((count) => <option key={count} value={count}>{count}개</option>)}
                </select>
              </label>
              <label className="field">
                <span>자동 백업 보관 기간(일)</span>
                <input
                  max="365"
                  min="1"
                  onChange={(event) => {
                    const days = Number(event.target.value)
                    if (Number.isInteger(days) && days > 0 && days <= 365) {
                      void saveAutoPreferences({ ...preferences, retentionDays: days })
                    }
                  }}
                  type="number"
                  value={preferences.retentionDays}
                />
              </label>
              <label className="field">
                <span>자동 재시도 간격</span>
                <select
                  onChange={(event) => void saveAutoPreferences({
                    ...preferences,
                    retryIntervalMinutes: Number(event.target.value),
                  })}
                  value={preferences.retryIntervalMinutes}
                >
                  {[15, 30, 60, 180].map((minutes) => <option key={minutes} value={minutes}>{minutes}분</option>)}
                </select>
              </label>
            </div>
            <p className="muted-copy">마지막 자동 백업: {preferences.lastAutomaticBackupDate ?? '아직 없음'} · 실패 횟수: {preferences.automaticBackupFailures}/4</p>
            <StorageUsage usageBytes={storageUsage.usageBytes} quotaBytes={storageUsage.quotaBytes} lowStorage={lowStorage} />
          </section>

          <section className="panel section-panel">
            <div className="section-title"><div><h2>수동 JSON 백업</h2><p>파일은 기기 밖에 보관할 수 있는 이식 가능한 백업입니다.</p></div></div>
            <div className="backup-settings-grid">
              <label className="field">
                <span>파일명</span>
                <input onChange={(event) => setFileName(event.target.value)} value={fileName} />
              </label>
              <label className="notification-preference">
                <span>gzip 압축</span>
                <input checked={compressed} onChange={(event) => setCompressed(event.target.checked)} type="checkbox" />
              </label>
              <label className="notification-preference">
                <span>비밀번호 암호화(AES-GCM)</span>
                <input checked={encrypted} onChange={(event) => setEncrypted(event.target.checked)} type="checkbox" />
              </label>
            </div>
            {encrypted && (
              <div className="backup-settings-grid">
                <label className="field"><span>암호화 비밀번호(8자 이상)</span><input autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} type="password" value={password} /></label>
                <label className="field"><span>비밀번호 확인</span><input autoComplete="new-password" onChange={(event) => setPasswordConfirmation(event.target.value)} type="password" value={passwordConfirmation} /></label>
                <p className="backup-warning">비밀번호를 잊으면 복원할 수 없습니다. 비밀번호를 안전한 곳에 따로 보관하세요.</p>
              </div>
            )}
            <p className="muted-copy">암호화: PBKDF2-SHA-256 키 유도 + AES-256-GCM 인증 암호화. 압축은 표준 gzip을 사용합니다.</p>
            <button className="button button-primary" disabled={busy} onClick={() => void createBackup()} type="button">
              {busy ? '백업 중…' : '백업 만들기 및 다운로드'}
            </button>
          </section>

          <section className="panel section-panel">
            <div className="section-title"><div><h2>백업 파일 관리</h2><p>수동 백업은 자동 보관 정책으로 삭제되지 않습니다.</p></div></div>
            <div className="backup-filter-grid">
              <label className="field"><span>파일명 검색</span><input onChange={(event) => setFileSearch(event.target.value)} value={fileSearch} /></label>
              <label className="field"><span>종류</span><select onChange={(event) => setFileKind(event.target.value as typeof fileKind)} value={fileKind}><option value="all">전체</option><option value="automatic">자동</option><option value="manual">수동</option></select></label>
              <label className="field"><span>정렬</span><select onChange={(event) => setFileSort(event.target.value as typeof fileSort)} value={fileSort}><option value="newest">최신순</option><option value="oldest">오래된 순</option></select></label>
            </div>
            <div className="backup-selection-actions">
              <label className="checkbox-field"><input checked={filteredArtifacts.length > 0 && filteredArtifacts.every(({ id }) => selectedIds.includes(id))} onChange={(event) => setSelectedIds(event.target.checked ? filteredArtifacts.map(({ id }) => id) : [])} type="checkbox" />현재 결과 전체 선택</label>
              <button className="button button-secondary" disabled={!selectedIds.length || busy} onClick={() => void deleteFiles(selectedIds)} type="button">선택 삭제 ({selectedIds.length})</button>
            </div>
            <BackupGroup
              artifacts={filteredArtifacts.filter(({ kind }) => kind === 'automatic')}
              kind="automatic"
              onDelete={(artifact) => void deleteFiles([artifact.id])}
              onRestore={(artifact) => {
                setTab('restore')
                void selectBackup(artifact.content, artifact.fileName)
              }}
              selectedIds={selectedIds}
              onSelect={(id, selected) => setSelectedIds((current) =>
                selected ? [...new Set([...current, id])] : current.filter((value) => value !== id),
              )}
            />
            <BackupGroup
              artifacts={filteredArtifacts.filter(({ kind }) => kind === 'manual')}
              kind="manual"
              onDelete={(artifact) => void deleteFiles([artifact.id])}
              onRestore={(artifact) => {
                setTab('restore')
                void selectBackup(artifact.content, artifact.fileName)
              }}
              selectedIds={selectedIds}
              onSelect={(id, selected) => setSelectedIds((current) =>
                selected ? [...new Set([...current, id])] : current.filter((value) => value !== id),
              )}
            />
          </section>
        </div>
      ) : tab === 'restore' ? (
        <div className="screen-stack">
          <section className="panel section-panel">
            <div className="section-title"><div><h2>백업 미리보기 및 복원</h2><p>파일을 검사한 뒤 사용자가 선택하고 확인해야 복원이 시작됩니다.</p></div></div>
            <label className="field">
              <span>JSON 백업 파일 선택</span>
              <input
                accept=".json,.gz,.enc,application/json"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) {
                    void fileGateway.read(file)
                      .then((content) => selectBackup(content, file.name))
                      .catch((reason: unknown) => setError(errorMessage(reason)))
                  }
                }}
                type="file"
              />
            </label>
            <label className="field">
              <span>복원 비밀번호(암호화 백업인 경우)</span>
              <input autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} type="password" value={password} />
            </label>
            <label className="field">
              <span>재시도할 영구 복원 ID (처음 복원은 비워 두세요)</span>
              <select onChange={(event) => setRetryRestoreOperationId(event.target.value)} value={retryRestoreOperationId}>
                <option value="">새 복원 요청</option>
                {durableRestoreOperations.filter((item) =>
                  item.kind !== 'restore-undo' && item.status === 'pending',
                ).map((item) => <option key={item.id} value={item.id}>{item.id} · 재시도 전 요청 해시와 원본 상태를 확인</option>)}
              </select>
              {retryRestoreOperationId && <p>선택한 ID는 재입력 백업의 요청 해시 및 예약 당시 revision·데이터 지문과 대조합니다. 불일치하면 실행을 거부합니다.</p>}
            </label>
            {backupContent && !preview && (
              <button className="button button-secondary" disabled={busy} onClick={() => void createPreview()} type="button">미리보기 검사</button>
            )}
            {preview && (
              <BackupPreviewPanel
                fileName={sourceFileName}
                preview={preview}
                onModeChange={(mode) => {
                  setRestoreMode(mode)
                  setMergePlan(undefined)
                  setConflictChoices({})
                }}
                restoreMode={restoreMode}
                onPrepareMerge={() => void prepareMerge()}
                onRestore={() => void restore()}
                busy={busy}
                mergePlan={mergePlan}
                conflictChoices={conflictChoices}
                setConflictChoices={setConflictChoices}
                unresolvedConflictCount={unresolvedConflictCount}
                deletedRestoreCandidates={deletedRestoreCandidates}
              />
            )}
          </section>
          {restoreResult && (
            <section aria-live="polite" className="panel section-panel">
              <h2>복원 완료</h2>
              <p>추가 {restoreResult.addedCount}건 · 변경 {restoreResult.changedCount}건 · 충돌 해결 {restoreResult.conflictResolvedCount}건 · 중복 제외 {restoreResult.duplicateCount}건</p>
              <p>최종 저축 잔액: {formatWon(restoreResult.finalBalanceWon)} · 검증: 통과</p>
              <p>취소 가능 시각: {restoreResult.undoUntil}</p>
              <button className="button button-secondary" disabled={busy} onClick={() => void undo(restoreResult.operationId)} type="button">복원 취소</button>
            </section>
          )}
        </div>
      ) : (
        <section className="panel section-panel">
          <div className="section-title"><div><h2>백업 및 복원 작업 이력</h2><p>오류 상세는 로컬 기기에만 저장됩니다.</p></div><div className="backup-history-actions"><button className="button button-secondary" onClick={() => void exportOperationsCsv().catch((reason: unknown) => setError(errorMessage(reason)))} type="button">CSV 내보내기</button><button className="button button-secondary" disabled={!operations.length} onClick={() => void clearOperations()} type="button">전체 삭제</button></div></div>
          <section aria-label="금융 장부 정합성 검사">
            <h3>금융 장부 정합성 검사</h3>
            <p>읽기 전용 검사입니다. 잔액, 정산, 구매·환불, 작업 기록 및 영구 삭제 연결을 대조하며 데이터를 자동 수정하지 않습니다.</p>
            <button className="button button-secondary" disabled={integrityBusy} onClick={() => void runIntegrityInspection()} type="button">
              {integrityBusy ? '검사 중…' : '전체 금융 장부 검사'}
            </button>
            {integrityReport && (
              <div aria-live="polite">
                <p>
                  결과: {integrityStatusLabel(integrityReport.status)} · 검사 시각: {integrityReport.checkedAt} · revision {integrityReport.revision}
                  {integrityReport.snapshotConsistency === 'changed-during-check' ? ' · 검사 중 데이터 변경 감지' : ''}
                  {integrityStale ? ' · 이후 데이터 변경 감지, 재검사 필요' : ''}
                </p>
                <p>현재 저축 장부 잔액: {formatWon(integrityReport.savingsBalanceWon)}</p>
                <ul>
                  {integrityReport.findings.map((finding) => (
                    <li key={finding.code}>
                      <strong>{integrityStatusLabel(finding.status)} · {finding.code}</strong>
                      <p>{finding.message}</p>
                      {finding.recordIds.length > 0 && <p>관련 ID: {finding.recordIds.join(', ')}</p>}
                      {finding.impactWon !== undefined && <p>영향 금액: {formatWon(finding.impactWon)}</p>}
                      <p>{finding.automaticRepairPossible ? '자동 수정 가능' : '자동 수정하지 않음'} · {finding.manualReviewRequired ? '수동 확인 필요' : '추가 확인 불필요'}</p>
                    </li>
                  ))}
                </ul>
                <h4>작업 상태 및 안전 재시도 판정</h4>
                {integrityReport.operationStates.length ? (
                  <ul>
                    {integrityReport.operationStates.map((operation) => (
                      <li key={`${operation.source}:${operation.id}`}>
                        <strong>{operationStateLabel(operation.state)} · {operation.kind}</strong>
                        <p>작업 ID: {operation.id} · 요청 해시: {operation.requestHashStatus === 'format-only' ? '형식만 확인 가능' : '기록 없음'}</p>
                        <p>최초 요청: {operation.startedAt}{operation.changedAt ? ` · 마지막 변경: ${operation.changedAt}` : ''}</p>
                        <p>{operation.retryAllowed ? '저장 근거상 재시도 조건이 충족됐습니다. 재입력 요청 해시는 실행 시 다시 확인됩니다.' : '안전한 재시도가 확인되지 않았습니다.'} {operation.retryReason}</p>
                      </li>
                    ))}
                  </ul>
                ) : <p className="muted-copy">확인할 작업이 없습니다.</p>}
              </div>
            )}
          </section>
          <section aria-label="영구 복원 멱등성 기록">
            <h3>영구 복원 멱등성 기록</h3>
            <p>백업 작업 이력을 삭제하거나 오래된 백업을 복원해도 이 ID와 요청 해시는 유지됩니다.</p>
            <div className="backup-history-list">
              {durableRestoreOperations.length ? durableRestoreOperations.map((item) => (
                <article className="backup-history-item" key={item.id}>
                  <strong>{OPERATION_LABELS[item.kind]}</strong>
                  <span>{item.id}</span>
                  <span>{item.createdAt}</span>
                  <span>{item.status === 'completed' ? '완료' : item.status === 'needs-review' ? '결과 확인 필요' : '대기·재시도 확인 필요'}</span>
                  <span>요청 해시: {item.requestHash}</span>
                  <button className="button button-secondary" onClick={() => void inspectOperation(item.id)} type="button">결과 확인</button>
                  {inspection?.id === item.id && (
                    <div aria-live="polite">
                      {inspection.audit.operationStates.filter((operation) => operation.id === item.id).map((operation) => (
                        <p key={`${operation.source}:${operation.id}`}>작업 상태: {operationStateLabel(operation.state)} · {operation.kind}</p>
                      ))}
                      <p>revision: {inspection.result.revision} · 완료 이력: {inspection.result.completionRecordPresent ? '있음' : '없음'}</p>
                      <p>시작 revision: {inspection.result.beforeRevision ?? '기록 없음'} · 요청 해시: {inspection.result.requestHashValidation === 'format-valid-payload-unavailable' ? '형식 확인, 원문 미보존으로 재계산 불가' : inspection.result.requestHashValidation === 'invalid' ? '형식 오류' : '영구 해시 기록 없음'}</p>
                      <p>현재 저장 지문과 완료 지문: {inspection.result.completedSnapshotMatches === undefined ? '확인 불가' : inspection.result.completedSnapshotMatches ? '일치' : '불일치'}</p>
                      <p>현재 잔액: {formatWon(inspection.result.savingsBalanceWon)} · 장부 검증: {inspection.result.semanticValidation === 'passed' ? '통과' : `실패 · ${inspection.result.semanticValidationError}`}</p>
                      <p>재시도 가능: {inspection.result.safeToRetry ? '가능 (해시 일치 여부는 입력 후 재검증)' : `불가 · ${inspection.result.retryReason}`}</p>
                      <p>전체 장부 검사: {integrityStatusLabel(inspection.audit.status)} · revision {inspection.audit.revision} · {integrityStale ? '이후 변경 감지, 재검사 필요' : '검사 스냅샷 일관성 ' + (inspection.audit.snapshotConsistency === 'consistent' ? '확인' : '불확실')}</p>
                      <p>구매·환불·초과 지출의 전체 의미 정합성은 별도 보증하지 않습니다. 확인 불가 항목을 정상으로 간주하지 마세요.</p>
                    </div>
                  )}
                  {item.status === 'pending' && inspection?.id === item.id &&
                    !integrityStale &&
                    inspection.result.safeToRetry &&
                    inspection.audit.snapshotConsistency === 'consistent' &&
                    inspection.audit.revision === inspection.result.revision &&
                    !blocksRestoreRetry(inspection.audit) &&
                    item.kind !== 'restore-undo' && (
                    <button className="button button-secondary" onClick={() => { setRetryRestoreOperationId(item.id); setTab('restore') }} type="button">이 ID로 백업 재입력</button>
                  )}
                  {item.status === 'pending' && inspection?.id === item.id &&
                    !integrityStale &&
                    inspection.result.safeToRetry &&
                    inspection.audit.snapshotConsistency === 'consistent' &&
                    inspection.audit.revision === inspection.result.revision &&
                    !blocksRestoreRetry(inspection.audit) &&
                    item.kind === 'restore-undo' && item.targetOperationId && (
                    <button className="button button-secondary" onClick={() => void undo(item.targetOperationId!, item.id)} type="button">이 ID로 복원 취소 확인</button>
                  )}
                  {item.status === 'pending' && inspection?.id === item.id &&
                    !(inspection.result.safeToRetry &&
                      !integrityStale &&
                      inspection.audit.snapshotConsistency === 'consistent' &&
                      inspection.audit.revision === inspection.result.revision &&
                      !blocksRestoreRetry(inspection.audit)) && (
                    <p role="status">저장 결과 또는 장부 정합성을 확정할 수 없어 자동 재시도할 수 없습니다. 데이터 변경이 없는지 확인한 뒤 다시 검사하세요.</p>
                  )}
                </article>
              )) : <p className="muted-copy">영구 복원 작업이 없습니다.</p>}
            </div>
          </section>
          <div className="backup-filter-grid">
            <label className="field"><span>시작일</span><input onChange={(event) => setOperationStart(event.target.value)} type="date" value={operationStart} /></label>
            <label className="field"><span>종료일</span><input onChange={(event) => setOperationEnd(event.target.value)} type="date" value={operationEnd} /></label>
            <label className="field"><span>작업 종류</span><select onChange={(event) => setOperationKind(event.target.value as typeof operationKind)} value={operationKind}><option value="all">전체</option>{Object.entries(OPERATION_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</select></label>
            <label className="field"><span>결과</span><select onChange={(event) => setOperationStatus(event.target.value as typeof operationStatus)} value={operationStatus}><option value="all">전체</option><option value="in-progress">진행 중</option><option value="needs-review">결과 확인 필요</option><option value="success">성공</option><option value="failed">실패</option></select></label>
          </div>
          <div className="backup-history-list">
            {filteredOperations.length ? filteredOperations.map((operation) => (
              <article className="backup-history-item" key={operation.id}>
                <div><strong>{OPERATION_LABELS[operation.kind]}</strong><span>{operation.occurredAt}</span><span>{operation.fileName ?? '—'}</span></div>
                <span className={operation.status === 'success' ? 'credit-text' : 'negative-amount'}>{operation.status === 'success' ? '성공' : operation.status === 'failed' ? '실패' : operation.status === 'needs-review' ? '결과 확인 필요' : '진행 중'}</span>
                {operation.sizeBytes !== undefined && <span>{formatBytes(operation.sizeBytes)}</span>}
                {operation.error && <ErrorDetails message={operation.error} />}
                {(operation.kind === 'restore-overwrite' || operation.kind === 'restore-merge' || operation.kind === 'restore-undo') && (
                  <>
                    <button className="button button-secondary" onClick={() => void inspectOperation(operation.id)} type="button">결과 확인</button>
                    {inspection?.id === operation.id && (
                      <div aria-live="polite">
                        {inspection.audit.operationStates.filter((observed) => observed.id === operation.id).map((observed) => (
                          <p key={`${observed.source}:${observed.id}`}>작업 상태: {operationStateLabel(observed.state)} · {observed.kind}</p>
                        ))}
                        <p>작업 ID: {operation.id} · 시작: {inspection.result.startedAt} · 마지막 상태 변경: {inspection.result.statusChangedAt ?? '기록 없음'}</p>
                        <p>저장 이력: {inspection.result.status} · 소유권: {inspection.result.leaseActive ? '조회 시 활성' : '조회 시 비활성'} · revision: {inspection.result.revision}</p>
                        <p>취소 백업: {inspection.result.rollbackArtifactPresent ? '있음' : '없음'} · 현재 저축 잔액: {formatWon(inspection.result.savingsBalanceWon)}</p>
                        <p>영구 삭제 상세: {inspection.result.tombstonedExpenseDetailsPresent ? '남아 있음 — 재실행하지 마세요' : '삭제 ID와 일치하는 지출 없음'}</p>
                        <p>저장 당시 전체 스냅샷 지문: {inspection.result.savedFingerprintMatches === undefined ? '확인 불가' : inspection.result.savedFingerprintMatches ? '일치' : '다름'}</p>
                        <p>구매·환불·초과 지출과 완료 이력의 전체 정합성 및 미반영 여부는 이 화면에서 확정할 수 없습니다. 불확실한 작업은 재실행하지 마세요.</p>
                      </div>
                    )}
                  </>
                )}
                {operation.status === 'success' &&
                  (operation.kind === 'restore-overwrite' || operation.kind === 'restore-merge') &&
                  operation.undoAvailableUntil &&
                  !operation.undoCompletedAt &&
                  Date.parse(operation.undoAvailableUntil) > Date.now() &&
                  operation.rollbackArtifactId && (
                    <button className="button button-secondary" onClick={() => void undo(operation.id)} type="button">복원 취소</button>
                  )}
                <button aria-label={`${OPERATION_LABELS[operation.kind]} 이력 삭제`} className="button button-secondary" onClick={() => void deleteOperation(operation)} type="button">삭제</button>
              </article>
            )) : <p className="muted-copy">조건에 맞는 작업 이력이 없습니다.</p>}
          </div>
          {errorLogs.length > 0 && (
            <details className="error-log-section">
              <summary>기록된 오류 ({errorLogs.length})</summary>
              {errorLogs.map((entry) => <ErrorDetails key={entry.id} message={`${entry.occurredAt} · ${entry.operation} · ${entry.message}`} />)}
            </details>
          )}
        </section>
      )}
    </div>
  )
}

function BackupGroup({
  artifacts,
  kind,
  onDelete,
  onRestore,
  onSelect,
  selectedIds,
}: {
  artifacts: BackupArtifact[]
  kind: 'automatic' | 'manual'
  onDelete: (artifact: BackupArtifact) => void
  onRestore: (artifact: BackupArtifact) => void
  onSelect: (id: string, selected: boolean) => void
  selectedIds: string[]
}) {
  return (
    <details className="backup-group" open>
      <summary>{kind === 'automatic' ? '자동 백업' : '수동 백업'} ({artifacts.length})</summary>
      {artifacts.length ? artifacts.map((artifact) => (
        <article className="backup-file-item" key={artifact.id}>
          <label aria-label={`${artifact.fileName} 선택`} className="checkbox-field">
            <input checked={selectedIds.includes(artifact.id)} onChange={(event) => onSelect(artifact.id, event.target.checked)} type="checkbox" />
          </label>
          <div className="backup-file-main">
            <strong>{artifact.fileName}</strong>
            <span>{artifact.createdAt} · {formatBytes(artifact.sizeBytes)} · 앱 {artifact.appVersion} · 스키마 v{artifact.schemaVersion ?? '미기록'}</span>
            <span>{artifact.encrypted ? '암호화' : '일반'} · {artifact.compressed ? '압축' : '압축 안 함'}</span>
            <span>{Object.entries(artifact.includedCounts).map(([store, count]) => `${DATA_LABELS[store as BackupDataStore]} ${count}`).join(' · ')}</span>
          </div>
          <button className="button button-secondary" onClick={() => onRestore(artifact)} type="button">미리보기/복원</button>
          <button className="button button-secondary" onClick={() => onDelete(artifact)} type="button">삭제</button>
        </article>
      )) : <p className="muted-copy">저장된 파일이 없습니다.</p>}
    </details>
  )
}

function BackupPreviewPanel({
  fileName,
  preview,
  onModeChange,
  restoreMode,
  onPrepareMerge,
  onRestore,
  busy,
  mergePlan,
  conflictChoices,
  setConflictChoices,
  unresolvedConflictCount,
  deletedRestoreCandidates,
}: {
  fileName: string
  preview: BackupPreview
  onModeChange: (mode: 'overwrite' | 'merge') => void
  restoreMode: 'overwrite' | 'merge'
  onPrepareMerge: () => void
  onRestore: () => void
  busy: boolean
  mergePlan?: BackupMergePlan
  conflictChoices: Record<string, 'local' | 'imported'>
  setConflictChoices: (choices: Record<string, 'local' | 'imported'>) => void
  unresolvedConflictCount: number
  deletedRestoreCandidates: string[]
}) {
  return (
    <div className="backup-preview">
      <h3>읽기 전용 미리보기</h3>
      <dl className="backup-preview-meta">
        <div><dt>파일</dt><dd>{fileName}</dd></div>
        <div><dt>생성 날짜</dt><dd>{preview.createdAt}</dd></div>
        <div><dt>백업 앱 버전</dt><dd>{preview.appVersion}</dd></div>
        <div><dt>현재 앱 버전</dt><dd>{preview.currentAppVersion}{preview.appVersion === preview.currentAppVersion ? ' (동일)' : ' (차이 있음)'}</dd></div>
        <div><dt>백업 포맷</dt><dd>v{preview.formatVersion}</dd></div>
        <div><dt>백업 스키마</dt><dd>v{preview.sourceSchemaVersion}{preview.migrationRequired ? ` → v${preview.schemaVersion}` : ''}</dd></div>
        <div><dt>마이그레이션</dt><dd>{preview.migrationRequired ? preview.migrationSteps.join(' · ') : '필요 없음'}</dd></div>
        <div><dt>데이터 스키마</dt><dd>v{preview.sourceSchemaVersion} → v{preview.schemaVersion}</dd></div>
        <div><dt>데이터 구조</dt><dd>{preview.dataStructureId}</dd></div>
        <div><dt>크기</dt><dd>{formatBytes(preview.sizeBytes)}</dd></div>
        <div><dt>암호화/압축</dt><dd>{preview.encrypted ? '암호화' : '일반'} · {preview.compressed ? '압축' : '압축 안 함'}</dd></div>
        <div><dt>무결성</dt><dd className="credit-text">SHA-256 검증 통과</dd></div>
        <div><dt>작업 증거</dt><dd>가져온 이력 · 로컬 원자 완료 증거 아님</dd></div>
      </dl>
      {deletedRestoreCandidates.length > 0 && (
        <section aria-label="영구 삭제 기록과 일치하는 거래" className="backup-warning">
          <h4>영구 삭제 기록과 일치하는 거래 {deletedRestoreCandidates.length}건</h4>
          <p>이 거래의 상세 정보는 추가 승인으로도 복원할 수 없습니다. 다른 거래는 복원할 수 있으며, 삭제 ID와 최소 감사 기록은 유지됩니다.</p>
          {deletedRestoreCandidates.map((id) => <p key={id}>복원 불가 · {id}</p>)}
        </section>
      )}
      {preview.sourceSchemaVersion >= 8 ? (
        <section className="backup-warning" role="status">
          <p>{SCHEMA_9_RESTORE_BLOCKED}</p>
          {preview.schema9MigrationSteps.length > 0 && <p>{preview.schema9MigrationSteps.join(' · ')}</p>}
        </section>
      ) : preview.migrationRequired ? (
        <section className="backup-migration-summary" aria-label="백업 마이그레이션 결과">
          <strong>과거 백업을 현재 스키마로 변환했습니다.</strong>
          <p>변환은 원본 파일을 수정하지 않고 임시 데이터에서 수행했습니다. 변환과 무결성 검증이 끝나야 복원할 수 있습니다.</p>
          <p>변환 가능: 예 · 구조 검증: 통과</p>
          <h4>적용 단계</h4>
          <ul>{preview.migrationSteps.map((step) => <li key={step}>{step}</li>)}</ul>
          <h4>변환 전후 항목 수</h4>
          <ul>
            {preview.includedData.map((store) => (
              <li key={store}>
                {DATA_LABELS[store]}: {preview.countsBefore[store] ?? 0} → {preview.countsAfter[store] ?? 0}
              </li>
            ))}
          </ul>
          <h4>누락된 선택 필드 기본값</h4>
          {preview.defaultsApplied.length ? (
            <ul>{preview.defaultsApplied.map((field) => <li key={field}>{field}</li>)}</ul>
          ) : <p>적용된 기본값 없음</p>}
        </section>
      ) : (
        <p className="backup-migration-summary">마이그레이션 불필요 · 현재 스키마입니다.</p>
      )}
      {preview.sourceSchemaVersion < 8 && (
        <details className="backup-migration-summary">
          <summary>별도 schema 9 읽기 전용 변환</summary>
          <p>복원에는 기존 schema 7 데이터가 사용됩니다. schema 9 변환 결과는 복원할 수 없습니다.</p>
          <ul>{preview.schema9MigrationSteps.map((step) => <li key={step}>{step}</li>)}</ul>
        </details>
      )}
      <p className="muted-copy">
        포함 데이터: {preview.includedData.map((store) => DATA_LABELS[store]).join(' · ')}
      </p>
      {preview.referenceWarnings.length > 0 && (
        <section className="backup-warning" aria-label="확인할 작업 참조">
          <strong>확인할 작업 참조</strong>
          {preview.referenceWarnings.map((warning) => <p key={warning}>{warning}</p>)}
        </section>
      )}
      <div className="backup-count-grid">
        {Object.entries(preview.includedCounts).map(([store, count]) => (
          <span key={store}>{DATA_LABELS[store as BackupDataStore]}: {count}</span>
        ))}
      </div>
      <div className="backup-sample-grid">
        <div><h4>지출 샘플</h4>{preview.expenseSamples.filter((expense) => !deletedRestoreCandidates.includes(expense.id)).map((expense) => <p key={expense.id}>{expense.name} · {formatWon(expense.amountWon)} · {expense.occurredAt.slice(0, 10)}</p>)}{preview.expenseSamples.every((expense) => deletedRestoreCandidates.includes(expense.id)) && <p>표시 가능한 지출 기록 없음</p>}</div>
        <div><h4>저축 거래 샘플</h4>{preview.savingsSamples.length ? preview.savingsSamples.map((entry) => <p key={entry.id}>{entry.kind} · {formatWon(entry.amountWon)} · {entry.occurredAt.slice(0, 10)}</p>) : <p>저축 거래 없음</p>}</div>
      </div>
      <fieldset className="restore-mode" disabled={preview.sourceSchemaVersion >= 8}>
        <legend>복원 방식</legend>
        <label><input checked={restoreMode === 'overwrite'} onChange={() => onModeChange('overwrite')} type="radio" />기존 데이터 덮어쓰기</label>
        <label><input checked={restoreMode === 'merge'} onChange={() => onModeChange('merge')} type="radio" />기존 데이터와 병합</label>
      </fieldset>
      {restoreMode === 'merge' && (
        <div className="merge-plan">
          {mergePlan ? (
            <>
              <p>추가 {mergePlan.addedCount}건 · 완전 중복 {mergePlan.duplicateCount}건 제외 · 충돌 {mergePlan.conflicts.length}건 · 영구 삭제 ID로 제외 {mergePlan.tombstoneExcludedCount}건</p>
              {mergePlan.possibleDuplicates.length > 0 && (
                <details>
                  <summary>UUID가 다른 유사 데이터 {mergePlan.possibleDuplicates.length}건 (자동 제외하지 않음)</summary>
                  {mergePlan.possibleDuplicates.map((item) => <p key={`${item.store}:${item.localId}:${item.importedId}`}>{DATA_LABELS[item.store]} · {item.summary} · {item.localId} ↔ {item.importedId}</p>)}
                </details>
              )}
              {mergePlan.conflicts.map((conflict) => (
                <article className="merge-conflict" key={conflict.key}>
                  <div className="merge-conflict-heading">
                    <strong>{DATA_LABELS[conflict.store]} · {conflict.id}</strong>
                    <span>변경 필드: {conflict.changedFields.join(', ')}</span>
                  </div>
                  <div className="merge-conflict-compare">
                    <pre><strong>현재 데이터</strong>{'\n'}{JSON.stringify(conflict.local, null, 2)}</pre>
                    <pre><strong>백업 데이터</strong>{'\n'}{JSON.stringify(conflict.imported, null, 2)}</pre>
                  </div>
                  <label className="field">
                    <span>이 충돌에 적용할 데이터</span>
                    <select onChange={(event) => {
                      const choice = event.target.value
                      setConflictChoices({
                        ...conflictChoices,
                        ...(choice === 'local' || choice === 'imported' ? { [conflict.key]: choice } : {}),
                      })
                    }} value={conflictChoices[conflict.key] ?? ''}>
                      <option value="">선택 필요</option>
                      <option value="local">현재 데이터 유지</option>
                      <option value="imported">백업 데이터 적용</option>
                    </select>
                  </label>
                </article>
              ))}
              {mergePlan.conflicts.length > 0 && (
                <div className="merge-batch-actions">
                  <button className="button button-secondary" onClick={() => setConflictChoices(Object.fromEntries(mergePlan.conflicts.map(({ key }) => [key, 'local'])))} type="button">모두 현재 데이터 유지</button>
                  <button className="button button-secondary" onClick={() => setConflictChoices(Object.fromEntries(mergePlan.conflicts.map(({ key }) => [key, 'imported'])))} type="button">모두 백업 데이터 적용</button>
                </div>
              )}
            </>
          ) : <button className="button button-secondary" disabled={busy || preview.sourceSchemaVersion >= 8} onClick={onPrepareMerge} type="button">병합 비교 미리보기</button>}
        </div>
      )}
      <button
        className="button button-primary"
        disabled={busy || preview.sourceSchemaVersion >= 8 || (restoreMode === 'merge' && (!mergePlan || unresolvedConflictCount > 0))}
        onClick={onRestore}
        type="button"
      >
        {busy ? '검증/복원 중…' : restoreMode === 'merge' ? `병합 복원 (${unresolvedConflictCount}개 충돌 미해결)` : '이 백업으로 덮어쓰기'}
      </button>
    </div>
  )
}

function StorageUsage({
  usageBytes,
  quotaBytes,
  lowStorage,
}: {
  usageBytes?: number
  quotaBytes?: number
  lowStorage: boolean
}) {
  if (usageBytes === undefined || quotaBytes === undefined) {
    return <p className="muted-copy">이 브라우저는 저장소 용량 정보를 제공하지 않습니다.</p>
  }
  const remaining = Math.max(quotaBytes - usageBytes, 0)
  return (
    <p className={lowStorage ? 'backup-warning' : 'muted-copy'}>
      브라우저 저장소 사용/할당: {formatBytes(usageBytes)} / {formatBytes(quotaBytes)} · 남은 할당: {formatBytes(remaining)}
      {lowStorage ? ' · 저장 공간이 부족할 수 있습니다.' : ''}
    </p>
  )
}

function ErrorDetails({ message }: { message: string }) {
  return (
    <details className="error-details">
      <summary>오류 상세</summary>
      <pre>{message}</pre>
      <button className="button button-secondary" onClick={() => void navigator.clipboard?.writeText(message)} type="button">오류 복사</button>
    </details>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kilobytes = bytes / 1024
  if (kilobytes < 1024) return `${kilobytes.toFixed(1)} KB`
  return `${(kilobytes / 1024).toFixed(2)} MB`
}

function csvEscape(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : '작업 중 알 수 없는 오류가 발생했습니다.'
}

function integrityStatusLabel(status: IntegrityFindingStatus): string {
  const labels: Record<IntegrityFindingStatus, string> = {
    normal: '정상',
    warning: '경고',
    mismatch: '불일치',
    unknown: '확인 불가',
  }
  return labels[status]
}

function operationStateLabel(state: NormalizedOperationState): string {
  const labels: Record<NormalizedOperationState, string> = {
    queued: '대기',
    processing: '처리 중',
    completed: '완료',
    retryable: '재시도 가능성 있음',
    'input-conflict': '입력값 충돌',
    'needs-review': '결과 확인 필요',
    cancelled: '취소',
    unrecoverable: '복구 불가능',
  }
  return labels[state]
}

function blocksRestoreRetry(report: FinancialIntegrityReport): boolean {
  return report.findings.some((finding) =>
    finding.status === 'mismatch' ||
    (finding.status === 'unknown' && (
      finding.category !== 'operation' || finding.code === 'finance-operation-results'
    )),
  )
}

function restoreErrorMessage(reason: unknown): string {
  return reason instanceof RevisionConflictError
    ? '확인 후 데이터가 변경되었습니다. 다시 확인해 주세요.'
    : errorMessage(reason)
}
