import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createUuid,
  getSavingsBalance,
  type BudgetRuleDraft,
  type FinanceState,
} from './domain/finance'
import type {
  AppSettings,
  DateKey,
  FinanceOperationRecord,
  NotificationRecord,
  NotificationType,
  StorageOperation,
} from './domain/models'
import { applyFinanceCommand, type FinanceCommand } from './domain/finance/commands'
import { currentKstDate, formatWon, nowIsoDateTime } from './lib/format'
import { BudgetScreen } from './screens/BudgetScreen'
import { ExpenseEditor, type ExpenseDraftInput } from './screens/ExpenseEditor'
import { ExpenseScreen } from './screens/ExpenseScreen'
import { HomeScreen } from './screens/HomeScreen'
import { SavingsScreen } from './screens/SavingsScreen'
import { StatisticsScreen } from './screens/StatisticsScreen'
import { BackupScreen } from './screens/BackupScreen'
import { DeletedExpensesScreen } from './screens/DeletedExpensesScreen'
import type { ExpenseRecord } from './domain/models'
import {
  commitFinanceSnapshot,
  MAX_FINANCE_ATTEMPTS,
  readFinanceSnapshot,
  sameFinanceState,
  type FinanceSnapshot,
} from './storage/financeRepository'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'
import { RevisionConflictError } from './storage/repository'
import {
  DEFAULT_WIDGET_PREFERENCES,
  normalizeWidgetPreferences,
} from './domain/widgetPreferences'
import {
  logApplicationError,
  RepositorySettlementScheduler,
} from './storage/settlementScheduler'
import { runAutomaticBackupIfDue } from './storage/backupManager'
import {
  cleanupExpiredRollbackArtifacts,
  markInterruptedRestores,
} from './storage/restoreManager'
import {
  cancelScheduledExpenseDeletions,
  createExpenseDeletionEvent,
  runDeletionMaintenance,
} from './storage/deletionLifecycle'
import { beginFinanceOperation, completeFinanceOperation, FinanceOperationConflictError, operationFromSnapshot } from './storage/financeOperations'
import {
  backupRecommendation,
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_LABELS,
  notificationPreferences,
  notificationsForFinanceChange,
} from './domain/notifications'

type AppPage = 'home' | 'expenses' | 'savings' | 'statistics' | 'settings'
type SettingsPage = 'budget' | 'appearance' | 'notifications' | 'backup' | 'deletions'
type StatisticsSection = 'overview' | 'negative'
type OperationAttemptStatus = 'running' | 'retryable' | 'conflict' | 'unknown'

const navigation: { id: AppPage; label: string; icon: string }[] = [
  { id: 'home', label: '홈', icon: '⌂' },
  { id: 'expenses', label: '지출 내역', icon: '↗' },
  { id: 'savings', label: '저축', icon: '₩' },
  { id: 'statistics', label: '통계', icon: '▥' },
  { id: 'settings', label: '설정', icon: '⚙' },
]

const defaultSettings: AppSettings = {
  id: 'app-settings',
  theme: 'system',
  fontSize: 'medium',
  savingsReasons: ['월급 일부', '용돈', '보너스', '기타'],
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
}

function App() {
  const repository = useMemo(() => new IndexedDbSavingsRepository(), [])
  const settlementScheduler = useMemo(
    () => new RepositorySettlementScheduler(repository),
    [repository],
  )
  const [page, setPage] = useState<AppPage>('home')
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('budget')
  const [statisticsSection, setStatisticsSection] = useState<StatisticsSection>('overview')
  const [finance, setFinance] = useState<FinanceState | null>(null)
  const [settings, setSettings] = useState(defaultSettings)
  const [notifications, setNotifications] = useState<NotificationRecord[]>([])
  const [notificationCenterOpen, setNotificationCenterOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const maintenanceRunning = useRef(false)
  const financeSnapshotRef = useRef<FinanceSnapshot | null>(null)
  const [error, setError] = useState('')
  const [financeOperations, setFinanceOperations] = useState<FinanceOperationRecord[]>([])
  const [retryOperationId, setRetryOperationId] = useState('')
  const [operationAttempts, setOperationAttempts] = useState<Record<string, OperationAttemptStatus>>({})
  const [expenseEditor, setExpenseEditor] = useState<{ expense?: ExpenseRecord } | null>(null)

  const publishFinance = useCallback(async (snapshot: FinanceSnapshot): Promise<void> => {
    const current = financeSnapshotRef.current
    if (current && snapshot.revision < current.revision) return
    if (
      current && snapshot.revision === current.revision &&
      getSavingsBalance(current.state.savingsLedger) !== getSavingsBalance(snapshot.state.savingsLedger)
    ) {
      const reason = new Error(
        `같은 저장소 revision ${snapshot.revision}의 화면 잔액과 장부 잔액이 일치하지 않습니다. 장부 건수: 화면 ${current.state.savingsLedger.length}, 저장소 ${snapshot.state.savingsLedger.length}.`,
      )
      setError(reason.message)
      try {
        await logApplicationError(repository, 'finance-balance-mismatch', reason, nowIsoDateTime())
      } catch (logReason) {
        setError(`${reason.message} 오류 이력도 저장하지 못했어요: ${errorMessage(logReason)}`)
      }
      throw reason
    }
    financeSnapshotRef.current = snapshot
    setFinance(snapshot.state)
    setFinanceOperations(snapshot.financeOperations.map((operation) => operationFromSnapshot(snapshot, operation)))
  }, [repository])

  useEffect(() => {
    let active = true
    async function initialize() {
      try {
        await repository.initialize()
        const interruptedRestores = await markInterruptedRestores(
          repository,
          new Date().toISOString(),
        )
        await cleanupExpiredRollbackArtifacts(repository, new Date().toISOString())
        const [loadedFinance, storedSettings, storedNotifications] = await Promise.all([
          readFinanceSnapshot(repository),
          repository.get('settings', defaultSettings.id),
          repository.list('notifications'),
        ])
        const loadedSettings = storedSettings
          ? {
              ...defaultSettings,
              ...storedSettings,
              notifications: {
                ...DEFAULT_NOTIFICATION_PREFERENCES,
                ...storedSettings.notifications,
              },
              backupPreferences: {
                ...defaultSettings.backupPreferences!,
                ...storedSettings.backupPreferences,
              },
              widgetPreferences: normalizeWidgetPreferences(
                storedSettings.widgetPreferences,
              ),
            }
          : defaultSettings
        let nextNotifications = storedNotifications
        const backupReminder = backupRecommendation(
          loadedSettings,
          nextNotifications,
          new Date(),
          createUuid,
        )
        if (backupReminder) {
          await repository.commit([
            { type: 'put', store: 'notifications', value: backupReminder },
          ])
          nextNotifications = [...nextNotifications, backupReminder]
        }
        if (active) {
          if (interruptedRestores > 0) {
            setError(
              `소유권을 확인할 수 없는 복원 ${interruptedRestores}건이 있습니다. 재실행하기 전에 작업 이력과 데이터를 확인해 주세요.`,
            )
          }
          await publishFinance(loadedFinance)
          setSettings(loadedSettings)
          setNotifications(nextNotifications.sort(compareNotificationsNewestFirst))
          setLoading(false)
        }
      } catch (reason) {
        if (active) {
          setError(errorMessage(reason))
          setLoading(false)
        }
      }
    }
    void initialize()
    return () => {
      active = false
    }
  }, [publishFinance, repository])

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme
  }, [settings.theme])

  useEffect(() => {
    if (loading) return
    let active = true
    const refresh = () => {
      void readFinanceSnapshot(repository)
        .then(async (snapshot) => {
          if (active) await publishFinance(snapshot)
        })
        .catch((reason: unknown) => {
          if (active) setError(`금융 데이터를 새로고침하지 못했어요: ${errorMessage(reason)}`)
        })
    }
    const unsubscribe = repository.subscribeFinanceChanges(refresh)
    refresh()
    return () => {
      active = false
      unsubscribe()
    }
  }, [loading, publishFinance, repository])

  useEffect(() => {
    if (loading) return
    let active = true
    const runCatchUp = async () => {
      if (maintenanceRunning.current) return
      maintenanceRunning.current = true
      const now = new Date().toISOString()
      try {
        try {
          await settlementScheduler.catchUp(now)
        } catch (reason) {
          const message = errorMessage(reason)
          if (active) setError(`누락 정산을 처리하지 못했어요. ${message}`)
          try {
            await logApplicationError(repository, 'settlement-catch-up', reason, now)
          } catch (logReason) {
            if (active) setError(`${message} 오류 이력도 저장하지 못했어요: ${errorMessage(logReason)}`)
          }
        }
        try {
          await runAutomaticBackupIfDue(repository, new Date().toISOString())
        } catch (logReason) {
          const message = errorMessage(logReason)
          if (active) setError(message)
          try {
            await logApplicationError(repository, 'automatic-backup', logReason, new Date().toISOString())
          } catch (recordReason) {
            if (active) setError(`${message} 오류 이력도 저장하지 못했어요: ${errorMessage(recordReason)}`)
          }
        }
        try {
          await cleanupExpiredRollbackArtifacts(repository, new Date().toISOString())
        } catch (reason) {
          const message = errorMessage(reason)
          if (active) setError(message)
          try {
            await logApplicationError(repository, 'rollback-cleanup', reason, new Date().toISOString())
          } catch (recordReason) {
            if (active) setError(`${message} 오류 이력도 저장하지 못했어요: ${errorMessage(recordReason)}`)
          }
        }
        try {
          await runDeletionMaintenance(repository, new Date().toISOString())
        } catch (reason) {
          const message = errorMessage(reason)
          if (active) setError(`삭제 보관 작업을 처리하지 못했어요. ${message}`)
          try {
            await logApplicationError(repository, 'permanent-deletion-maintenance', reason, new Date().toISOString())
          } catch (recordReason) {
            if (active) setError(`${message} 오류 이력도 저장하지 못했어요: ${errorMessage(recordReason)}`)
          }
        }
        if (active) {
          try {
            await publishFinance(await readFinanceSnapshot(repository))
            const currentSettings = await repository.get('settings', defaultSettings.id)
            const currentNotifications = await repository.list('notifications')
            const reminder = backupRecommendation(
              currentSettings ?? defaultSettings,
              currentNotifications,
              new Date(),
              createUuid,
            )
            if (reminder) {
              await repository.commit([
                { type: 'put', store: 'notifications', value: reminder },
              ])
              currentNotifications.push(reminder)
            }
            setNotifications(currentNotifications.sort(compareNotificationsNewestFirst))
            if (currentSettings) {
              setSettings({
                ...defaultSettings,
                ...currentSettings,
                notifications: {
                  ...DEFAULT_NOTIFICATION_PREFERENCES,
                  ...currentSettings.notifications,
                },
                backupPreferences: {
                  ...defaultSettings.backupPreferences!,
                  ...currentSettings.backupPreferences,
                },
              })
            }
          } catch (reason) {
            setError(errorMessage(reason))
          }
        }
      } finally {
        maintenanceRunning.current = false
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void runCatchUp()
    }
    void runCatchUp()
    const intervalId = window.setInterval(() => void runCatchUp(), 30_000)
    window.addEventListener('focus', runCatchUp)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      active = false
      window.clearInterval(intervalId)
      window.removeEventListener('focus', runCatchUp)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [loading, publishFinance, repository, settlementScheduler])

  async function applyFinanceChange(
    label: string,
    command: FinanceCommand,
  ): Promise<boolean> {
    if (!finance) {
      setError('금융 데이터를 불러오지 못해 저장할 수 없습니다.')
      return false
    }
    if (savingRef.current) {
      setError('다른 저장 작업이 진행 중입니다. 완료 후 다시 시도해 주세요.')
      return false
    }
    savingRef.current = true
    setSaving(true)
    setError('')
    const operationId = retryOperationId || createUuid()
    setRetryOperationId(operationId)
    setOperationAttempts((current) => ({ ...current, [operationId]: 'running' }))
    try {
      const now = nowIsoDateTime()
      const operation = await beginFinanceOperation(repository, operationId, command, now)
      let confirmedState = finance
      for (let attempt = 0; attempt < MAX_FINANCE_ATTEMPTS; attempt += 1) {
        const snapshot = await readFinanceSnapshot(repository)
        const currentOperation = operationFromSnapshot(snapshot, operation)
        if (currentOperation.status === 'completed') {
          await publishFinance(snapshot)
          if (currentOperation.resultNeedsReview) {
            throw new Error(`작업 ${operationId}은 완료되었지만 현재 장부에서 결과를 확인해야 합니다. 다시 실행하지 않았습니다.`)
          }
          setRetryOperationId('')
          return true
        }
        const previous = snapshot.state
        const next = applyFinanceCommand(previous, command, now, createUuid)
        const affectedDate = command.kind === 'change-budget' || command.kind === 'delete-date-budget'
          ? command.date : undefined
        if (!sameFinanceState(confirmedState, previous)) {
          const previousIds = new Set(previous.savingsLedger.map(({ id }) => id))
          const ledgerDetails = next.savingsLedger
            .filter(({ id }) => !previousIds.has(id))
            .map((entry) => `${entry.description || entry.kind}: ${formatWon(entry.amountWon)}`)
            .join('\n')
          if (!window.confirm(`${label}\n\n다른 작업으로 금융 데이터가 변경되어 최신 상태로 다시 계산했습니다.\n현재 저축 잔액 ${formatWon(getSavingsBalance(previous.savingsLedger))}\n변경 후 잔액 ${formatWon(getSavingsBalance(next.savingsLedger))}${ledgerDetails ? `\n${ledgerDetails}` : ''}\n\n변경 사항을 반영할까요?`)) {
            await publishFinance(snapshot)
            return false
          }
        }
        confirmedState = previous
        const changedSettlements = previous.settlements
          .filter((settlement) => !affectedDate || settlement.date >= affectedDate)
          .map((settlement) => ({
            before: settlement,
            after: next.settlements.find((item) => item.id === settlement.id),
          }))
          .filter(({ before, after }) => JSON.stringify(before) !== JSON.stringify(after))

        if (changedSettlements.length > 0) {
          const details = changedSettlements
            .slice(0, 5)
            .map(({ before, after }) => {
              if (!after) return `${before.date}: 정산 기록 변경`
              return `${before.date}: 예산 ${formatWon(before.budgetAmountWon)} → ${formatWon(after.budgetAmountWon)}, 지출 ${formatWon(before.totalExpensesWon)} → ${formatWon(after.totalExpensesWon)}, 저축 ${formatWon(before.creditedSurplusWon)} → ${formatWon(after.creditedSurplusWon)}, 초과 ${formatWon(before.overrunAmountWon)} → ${formatWon(after.overrunAmountWon)}`
            })
            .join('\n')
          const balanceDetail =
            `저축 잔액: ${formatWon(getSavingsBalance(previous.savingsLedger))} → ${formatWon(getSavingsBalance(next.savingsLedger))}`
          const more =
            changedSettlements.length > 5
              ? `\n외 ${changedSettlements.length - 5}일`
              : ''
          if (!window.confirm(`${label}\n\n${details}${more}\n${balanceDetail}\n\n변경 사항을 반영할까요?`)) {
            await publishFinance(snapshot)
            return false
          }
        }

        const newNotifications = notificationsForFinanceChange(
          previous,
          next,
          currentKstDate(),
          nowIsoDateTime(),
          createUuid,
          snapshot.settings ?? defaultSettings,
        )
        const deletionEvents: StorageOperation[] = []
        if (command.kind === 'delete-expense' && !previous.expenses.find((item) => item.id === command.expenseId)?.deletedAt) {
          const deleted = next.expenses.find((item) => item.id === command.expenseId)
          if (!deleted?.deletedAt || !deleted.permanentDeletionDueAt || !deleted.deletionCycleId) {
            throw new Error('삭제 거래의 보관 정보를 찾지 못했습니다.')
          }
          deletionEvents.push({ type: 'put', store: 'expenseDeletionEvents', value: createExpenseDeletionEvent(deleted, 'deleted', now) })
        }
        if (command.kind === 'restore-expense') {
          const expense = previous.expenses.find((item) => item.id === command.expenseId)
          if (!expense?.deletedAt || !expense.permanentDeletionDueAt || !expense.deletionCycleId) {
            throw new Error('복원할 삭제 거래의 보관 정보를 찾지 못했습니다.')
          }
          deletionEvents.push({ type: 'put', store: 'expenseDeletionEvents', value: createExpenseDeletionEvent(expense, 'restored', now) })
        }
        try {
          await commitFinanceSnapshot(
            repository,
            snapshot,
            next,
            [
              ...deletionEvents,
              { type: 'put', store: 'financeOperations', value: completeFinanceOperation(snapshot, next, operation) },
              ...newNotifications.map((value) => ({
                type: 'put' as const,
                store: 'notifications' as const,
                value,
              })),
            ],
          )
        } catch (reason) {
          if (reason instanceof RevisionConflictError) {
            if (attempt < MAX_FINANCE_ATTEMPTS - 1) continue
            throw new Error('다른 저장 작업과 충돌하여 금융 저장을 세 번 시도했지만 완료하지 못했습니다.')
          }
          const verified = await readFinanceSnapshot(repository)
          const stored = operationFromSnapshot(verified, operation)
          if (stored.status !== 'completed') throw reason
          await publishFinance(verified)
          if (stored.resultNeedsReview) throw new Error(`작업 ${operationId}의 저장 결과를 확인해 주세요.`)
          setRetryOperationId('')
          return true
        }
        try {
          await publishFinance(await readFinanceSnapshot(repository))
        } catch (reason) {
          setError(`거래는 저장됐지만 최신 잔액을 확인하지 못했어요. 다시 불러와 확인해 주세요: ${errorMessage(reason)}`)
        }
        if (newNotifications.length > 0) {
          setNotifications((current) =>
            [...current, ...newNotifications].sort(compareNotificationsNewestFirst),
          )
        }
        setRetryOperationId('')
        return true
      }
      throw new Error('금융 저장 재시도 한도를 초과했습니다.')
    } catch (reason) {
      try {
        const snapshot = await readFinanceSnapshot(repository)
        await publishFinance(snapshot)
        const operation = snapshot.financeOperations.find(({ id }) => id === operationId)
        setOperationAttempts((current) => ({
          ...current,
          [operationId]: reason instanceof FinanceOperationConflictError ? 'conflict'
            : operation?.status === 'pending' ? 'retryable' : 'unknown',
        }))
      } catch (refreshReason) {
        setOperationAttempts((current) => ({ ...current, [operationId]: 'unknown' }))
        setError(`${errorMessage(reason)} 작업 이력을 불러오지 못했습니다: ${errorMessage(refreshReason)}`)
        return false
      }
      setError(errorMessage(reason))
      return false
    } finally {
      setOperationAttempts((current) => current[operationId] === 'running'
        ? { ...current, [operationId]: 'unknown' } : current)
      savingRef.current = false
      setSaving(false)
    }
  }

  async function reloadAppData(): Promise<void> {
    const [loadedFinance, storedSettings, storedNotifications] = await Promise.all([
      readFinanceSnapshot(repository),
      repository.get('settings', defaultSettings.id),
      repository.list('notifications'),
    ])
    await publishFinance(loadedFinance)
    setSettings(storedSettings
      ? {
          ...defaultSettings,
          ...storedSettings,
          notifications: {
            ...DEFAULT_NOTIFICATION_PREFERENCES,
            ...storedSettings.notifications,
          },
          backupPreferences: {
            ...defaultSettings.backupPreferences!,
            ...storedSettings.backupPreferences,
          },
          widgetPreferences: normalizeWidgetPreferences(storedSettings.widgetPreferences),
        }
      : defaultSettings)
    setNotifications(storedNotifications.sort(compareNotificationsNewestFirst))
  }

  async function saveSettings(next: AppSettings): Promise<boolean> {
    if (savingRef.current) return false
    savingRef.current = true
    setSaving(true)
    setError('')
    try {
      await repository.commit([{ type: 'put', store: 'settings', value: next }])
      setSettings(next)
      return true
    } catch (reason) {
      setError(errorMessage(reason))
      return false
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  async function cancelScheduledDeletion(expenseIds: readonly string[]): Promise<boolean> {
    if (savingRef.current) {
      setError('다른 저장 작업이 진행 중입니다. 완료 후 다시 시도해 주세요.')
      return false
    }
    savingRef.current = true
    setSaving(true)
    setError('')
    const operationId = retryOperationId || createUuid()
    setRetryOperationId(operationId)
    setOperationAttempts((current) => ({ ...current, [operationId]: 'running' }))
    try {
      await cancelScheduledExpenseDeletions(repository, expenseIds, nowIsoDateTime(), operationId)
      await reloadAppData()
      setRetryOperationId('')
      return true
    } catch (reason) {
      try {
        const snapshot = await readFinanceSnapshot(repository)
        await publishFinance(snapshot)
        const operation = snapshot.financeOperations.find(({ id }) => id === operationId)
        setOperationAttempts((current) => ({
          ...current,
          [operationId]: reason instanceof FinanceOperationConflictError ? 'conflict'
            : operation?.status === 'pending' ? 'retryable' : 'unknown',
        }))
      } catch (refreshReason) {
        setOperationAttempts((current) => ({ ...current, [operationId]: 'unknown' }))
        setError(`${errorMessage(reason)} 작업 이력을 불러오지 못했습니다: ${errorMessage(refreshReason)}`)
        return false
      }
      setError(errorMessage(reason))
      return false
    } finally {
      setOperationAttempts((current) => current[operationId] === 'running'
        ? { ...current, [operationId]: 'unknown' } : current)
      savingRef.current = false
      setSaving(false)
    }
  }

  async function restoreDeletedExpense(expenseId: string): Promise<boolean> {
    if (!finance) return false
    return applyFinanceChange(
      '삭제된 지출을 복원합니다. 과거 정산·저축 결과를 다시 계산합니다.',
      { kind: 'restore-expense', expenseId },
    )
  }

  const today = currentKstDate()
  const activePage = navigation.find((item) => item.id === page)
  const navigate = (nextPage: AppPage) => {
    if (nextPage === 'statistics') setStatisticsSection('overview')
    setPage(nextPage)
  }

  return (
    <div className="app-shell">
      <aside className="desktop-sidebar">
        <a className="brand" href="#home" onClick={() => setPage('home')}>
          <span className="brand-mark">하루</span>
          <span>하루저금</span>
        </a>
        <p className="sidebar-caption">매일의 금융 습관</p>
        <Navigation page={page} onNavigate={navigate} />
        <p className="sidebar-footer">오늘도 차곡차곡</p>
      </aside>

      <div className="app-content">
        <header className="mobile-header">
          <a className="brand" href="#home" onClick={() => setPage('home')}>
            <span className="brand-mark">하루</span>
            <span>하루저금</span>
          </a>
        </header>
        <main className="main-content">
          <div className="page-heading">
            <div>
              <p className="eyebrow">HARU SAVINGS</p>
              <h1>{activePage?.label}</h1>
            </div>
            <button
              aria-expanded={notificationCenterOpen}
              aria-label={`알림 이력${notifications.length ? ` ${notifications.length}건` : ''}`}
              className="button button-secondary notification-toggle"
              onClick={() => setNotificationCenterOpen((open) => !open)}
              type="button"
            >
              알림 {notifications.length > 0 && <span className="notification-count">{notifications.length}</span>}
            </button>
          </div>

          {notificationCenterOpen && (
            <NotificationCenter
              notifications={notifications}
              onClear={async () => {
                if (!notifications.length || !window.confirm('알림 이력을 모두 삭제할까요?')) return
                try {
                  await repository.commit(
                    notifications.map(({ id }) => ({
                      type: 'delete' as const,
                      store: 'notifications' as const,
                      id,
                    })),
                  )
                  setNotifications([])
                } catch (reason) {
                  setError(errorMessage(reason))
                }
              }}
              onDelete={async (notification) => {
                try {
                  await repository.commit([
                    { type: 'delete', store: 'notifications', id: notification.id },
                  ])
                  setNotifications((current) =>
                    current.filter(({ id }) => id !== notification.id),
                  )
                } catch (reason) {
                  setError(errorMessage(reason))
                }
              }}
              onNavigate={(target) => {
                if (target.type === 'permanent-deletion') {
                  setSettingsPage('deletions')
                  setPage('settings')
                } else {
                  if (target.route === 'settings') setSettingsPage('backup')
                  setPage(target.route)
                }
                setNotificationCenterOpen(false)
              }}
            />
          )}

          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button aria-label="오류 닫기" onClick={() => setError('')} type="button">×</button>
            </div>
          )}

          {(financeOperations.length > 0 || retryOperationId) && (
            <details className="panel">
              <summary>금융 작업 이력 및 재시도</summary>
              <p>진행 중 또는 결과 확인 필요 작업은 원래 화면에서 같은 내용을 다시 입력해 주세요. 입력 내용은 따로 저장하지 않습니다. 완료된 작업은 재실행되지 않습니다.</p>
              {retryOperationId && (
                <p>선택된 재시도 ID: {retryOperationId} <button type="button" disabled={saving} onClick={() => setRetryOperationId('')}>선택 해제</button></p>
              )}
              <ul>
                {[...financeOperations].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((operation) => (
                  <li key={operation.id}>
                    {operation.id} · {operation.createdAt} · {operationAttempts[operation.id] === 'conflict' ? '입력 충돌' : operation.status === 'completed' ? operation.resultNeedsReview ? '완료 · 장부 확인 필요' : '완료' : operationAttempts[operation.id] === 'running' ? '처리 중' : operationAttempts[operation.id] === 'retryable' ? '실패 · 재시도 가능 (다른 탭 처리 중일 수 있음)' : '결과 확인 필요'}
                    {' '}<button type="button" disabled={saving} onClick={() => setRetryOperationId(operation.id)}>이 ID로 확인·재시도</button>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {loading ? (
            <section aria-busy="true" className="panel loading-panel">
              하루저금 데이터를 불러오고 있어요.
            </section>
          ) : !finance ? (
            <section className="panel error-panel" role="alert">
              저장소를 열지 못했어요. {error || '새로고침 후 다시 시도해 주세요.'}
            </section>
          ) : page === 'settings' ? (
            <SettingsScreen
              finance={finance}
              page={settingsPage}
              repository={repository}
              saving={saving}
              settings={settings}
              today={today}
              onChangeBudget={(draft, date) =>
                applyFinanceChange(
                  '과거 정산 결과가 바뀝니다.',
                  { kind: 'change-budget', draft, date, today },
                )
              }
              onDeleteDateBudget={(date) =>
                applyFinanceChange(
                  '과거 정산 결과가 바뀝니다.',
                  { kind: 'delete-date-budget', date },
                )
              }
              onNavigate={setSettingsPage}
              onSaveSettings={saveSettings}
              onDataRestored={reloadAppData}
              onCancelScheduledDeletion={cancelScheduledDeletion}
              onRestoreDeletedExpense={restoreDeletedExpense}
            />
          ) : page === 'expenses' ? (
            <ExpenseScreen
              finance={finance}
              today={today}
              onAdd={() => setExpenseEditor({})}
              onEdit={(expense) => setExpenseEditor({ expense })}
            />
          ) : page === 'home' ? (
            <HomeScreen
              finance={finance}
              onAddExpense={() => setExpenseEditor({})}
              onViewExpenses={() => setPage('expenses')}
              onViewOverdrafts={() => setPage('savings')}
              today={today}
            />
          ) : page === 'savings' ? (
            <SavingsScreen
              finance={finance}
              onViewStatistics={() => {
                setStatisticsSection('negative')
                setPage('statistics')
              }}
              onChange={(label, command) => applyFinanceChange(label, command)}
              onSaveSettings={saveSettings}
              saving={saving}
              settings={settings}
            />
          ) : page === 'statistics' ? (
            <StatisticsScreen key={statisticsSection} finance={finance} initialSection={statisticsSection} today={today} />
          ) : null}
        </main>
      </div>

      <nav aria-label="주 메뉴" className="mobile-navigation">
        <Navigation page={page} onNavigate={navigate} />
      </nav>

      {expenseEditor && finance && (
        <ExpenseEditor
          expense={expenseEditor.expense}
          onClose={() => setExpenseEditor(null)}
          onDelete={(expense) => {
            return applyFinanceChange(
              '과거 정산 및 저축 결과가 다시 계산됩니다.',
              { kind: 'delete-expense', expenseId: expense.id },
            )
          }}
          onSave={(draft: ExpenseDraftInput) =>
            applyFinanceChange(
              '과거 정산 및 저축 결과가 다시 계산됩니다.',
              { kind: 'save-expense', draft, today },
            )
          }
          saving={saving}
          today={today}
        />
      )}
    </div>
  )
}

function SettingsScreen({
  finance,
  page,
  repository,
  saving,
  settings,
  today,
  onChangeBudget,
  onDeleteDateBudget,
  onNavigate,
  onSaveSettings,
  onDataRestored,
  onCancelScheduledDeletion,
  onRestoreDeletedExpense,
}: {
  finance: FinanceState
  page: SettingsPage
  repository: IndexedDbSavingsRepository
  saving: boolean
  settings: AppSettings
  today: DateKey
  onChangeBudget: (draft: BudgetRuleDraft, date: DateKey) => void
  onDeleteDateBudget: (date: DateKey) => void
  onNavigate: (page: SettingsPage) => void
  onSaveSettings: (settings: AppSettings) => Promise<boolean>
  onDataRestored: () => Promise<void>
  onCancelScheduledDeletion: (expenseIds: readonly string[]) => Promise<boolean>
  onRestoreDeletedExpense: (expenseId: string) => Promise<boolean>
}) {
  const widgetPreferences = normalizeWidgetPreferences(settings.widgetPreferences)
  return (
    <div className="screen-stack">
      <div aria-label="설정 메뉴" className="settings-tabs" role="tablist">
        <button
          aria-selected={page === 'budget'}
          className={page === 'budget' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => onNavigate('budget')}
          role="tab"
          type="button"
        >
          예산 관리
        </button>
        <button
          aria-selected={page === 'appearance'}
          className={page === 'appearance' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => onNavigate('appearance')}
          role="tab"
          type="button"
        >
          화면 설정
        </button>
        <button
          aria-selected={page === 'notifications'}
          className={page === 'notifications' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => onNavigate('notifications')}
          role="tab"
          type="button"
        >
          알림 설정
        </button>
        <button
          aria-selected={page === 'backup'}
          className={page === 'backup' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => onNavigate('backup')}
          role="tab"
          type="button"
        >
          데이터 백업
        </button>
        <button
          aria-selected={page === 'deletions'}
          className={page === 'deletions' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => onNavigate('deletions')}
          role="tab"
          type="button"
        >
          삭제 관리
        </button>
      </div>
      {page === 'budget' ? (
        <BudgetScreen
          finance={finance}
          onDeleteDate={onDeleteDateBudget}
          onSave={onChangeBudget}
          saving={saving}
          today={today}
        />
      ) : page === 'appearance' ? (
        <section className="panel section-panel">
          <div className="section-title">
            <div>
              <h2>화면 테마</h2>
              <p>라이트, 다크 또는 기기 설정을 따라갑니다.</p>
            </div>
          </div>
          <label className="field" htmlFor="theme-select">
            <span>테마</span>
            <select
              id="theme-select"
              onChange={(event) => {
                const theme = event.target.value
                if (theme === 'system' || theme === 'light' || theme === 'dark') {
                  void onSaveSettings({ ...settings, theme })
                }
              }}
              value={settings.theme}
            >
              <option value="system">시스템</option>
              <option value="light">라이트</option>
              <option value="dark">다크</option>
            </select>
          </label>
          <div className="section-title">
            <div>
              <h2>위젯 디자인 설정</h2>
              <p>위젯 표시 설정은 백업에 포함됩니다. 홈 화면 배치와 실제 위젯 크기는 런처가 관리합니다.</p>
            </div>
          </div>
          <div className="backup-settings-grid">
            <label className="field">
              <span>위젯 테마</span>
              <select
                onChange={(event) => {
                  const theme = event.target.value
                  if (theme === 'system' || theme === 'light' || theme === 'dark') {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: { ...widgetPreferences, theme },
                    })
                  }
                }}
                value={widgetPreferences.theme}
              >
                <option value="system">시스템</option>
                <option value="light">라이트</option>
                <option value="dark">다크</option>
              </select>
            </label>
            <label className="field">
              <span>투명도 ({widgetPreferences.transparencyPercent}%)</span>
              <input
                max="100"
                min="0"
                onChange={(event) => {
                  const transparencyPercent = Number(event.target.value)
                  if (Number.isInteger(transparencyPercent)) {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: { ...widgetPreferences, transparencyPercent },
                    })
                  }
                }}
                type="range"
                value={widgetPreferences.transparencyPercent}
              />
            </label>
            <label className="field">
              <span>위젯 글자 크기</span>
              <select
                onChange={(event) => {
                  const fontSize = event.target.value
                  if (fontSize === 'small' || fontSize === 'medium' || fontSize === 'large') {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: { ...widgetPreferences, fontSize },
                    })
                  }
                }}
                value={widgetPreferences.fontSize}
              >
                <option value="small">작게</option>
                <option value="medium">보통</option>
                <option value="large">크게</option>
              </select>
            </label>
            <label className="field">
              <span>작은 위젯 레이아웃</span>
              <select
                onChange={(event) => {
                  const smallLayout = event.target.value
                  if (smallLayout === 'balance' || smallLayout === 'remaining-budget') {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: { ...widgetPreferences, smallLayout },
                    })
                  }
                }}
                value={widgetPreferences.smallLayout}
              >
                <option value="balance">저축 잔액</option>
                <option value="remaining-budget">오늘 잔여 예산</option>
              </select>
            </label>
            <label className="field">
              <span>큰 위젯 레이아웃</span>
              <select
                onChange={(event) => {
                  const largeLayout = event.target.value
                  if (largeLayout === 'summary' || largeLayout === 'detailed') {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: { ...widgetPreferences, largeLayout },
                    })
                  }
                }}
                value={widgetPreferences.largeLayout}
              >
                <option value="summary">요약</option>
                <option value="detailed">상세</option>
              </select>
            </label>
            <label className="notification-preference">
              <span>자동 새로고침</span>
              <input
                checked={widgetPreferences.automaticRefreshEnabled}
                onChange={(event) => void onSaveSettings({
                  ...settings,
                  widgetPreferences: {
                    ...widgetPreferences,
                    automaticRefreshEnabled: event.target.checked,
                  },
                })}
                type="checkbox"
              />
            </label>
            <label className="field">
              <span>자동 새로고침 간격</span>
              <select
                disabled={!widgetPreferences.automaticRefreshEnabled}
                onChange={(event) => {
                  const automaticRefreshMinutes = Number(event.target.value)
                  if ([5, 15, 30, 60].includes(automaticRefreshMinutes)) {
                    void onSaveSettings({
                      ...settings,
                      widgetPreferences: {
                        ...widgetPreferences,
                        automaticRefreshMinutes: automaticRefreshMinutes as 5 | 15 | 30 | 60,
                      },
                    })
                  }
                }}
                value={widgetPreferences.automaticRefreshMinutes}
              >
                {[5, 15, 30, 60].map((minutes) => (
                  <option key={minutes} value={minutes}>{minutes}분</option>
                ))}
              </select>
            </label>
            <label className="notification-preference">
              <span>수동 새로고침 버튼</span>
              <input
                checked={widgetPreferences.manualRefreshEnabled}
                onChange={(event) => void onSaveSettings({
                  ...settings,
                  widgetPreferences: {
                    ...widgetPreferences,
                    manualRefreshEnabled: event.target.checked,
                  },
                })}
                type="checkbox"
              />
            </label>
          </div>
        </section>
      ) : page === 'notifications' ? (
        <NotificationSettings settings={settings} onSaveSettings={onSaveSettings} />
      ) : page === 'deletions' ? (
        <DeletedExpensesScreen
          finance={finance}
          repository={repository}
          saving={saving}
          onCancelScheduledDeletion={onCancelScheduledDeletion}
          onRestoreDeletedExpense={onRestoreDeletedExpense}
        />
      ) : (
        <BackupScreen
          onDataRestored={onDataRestored}
          repository={repository}
          settings={settings}
          onSaveSettings={onSaveSettings}
        />
      )}
    </div>
  )
}

function NotificationSettings({
  settings,
  onSaveSettings,
}: {
  settings: AppSettings
  onSaveSettings: (settings: AppSettings) => Promise<boolean>
}) {
  const preferences = notificationPreferences(settings)
  const notificationTypes = Object.keys(NOTIFICATION_LABELS) as NotificationType[]
  return (
    <section className="panel section-panel">
      <div className="section-title">
        <div>
          <h2>알림 설정</h2>
          <p>알림은 이 기기의 알림 이력에 저장됩니다.</p>
        </div>
      </div>
      <div className="notification-preference-list">
        {notificationTypes.map((type) => (
          <label className="notification-preference" key={type}>
            <span>{NOTIFICATION_LABELS[type]}</span>
            <input
              aria-label={NOTIFICATION_LABELS[type]}
              checked={preferences[type]}
              onChange={(event) => {
                void onSaveSettings({
                  ...settings,
                  notifications: {
                    ...preferences,
                    [type]: event.target.checked,
                  },
                })
              }}
              type="checkbox"
            />
          </label>
        ))}
      </div>
    </section>
  )
}

function NotificationCenter({
  notifications,
  onClear,
  onDelete,
  onNavigate,
}: {
  notifications: NotificationRecord[]
  onClear: () => void
  onDelete: (notification: NotificationRecord) => void
  onNavigate: (notification: NotificationRecord) => void
}) {
  return (
    <section aria-label="알림 이력" className="panel notification-center">
      <div className="section-title">
        <div>
          <h2>알림 이력</h2>
          <p>최신 알림부터 표시합니다.</p>
        </div>
        <button className="button button-secondary" disabled={!notifications.length} onClick={onClear} type="button">
          전체 삭제
        </button>
      </div>
      {notifications.length === 0 ? (
        <p className="muted-copy">저장된 알림이 없어요.</p>
      ) : (
        <ul className="notification-list">
          {notifications.map((notification) => (
            <li className="notification-item" key={notification.id}>
              <button className="notification-open" onClick={() => onNavigate(notification)} type="button">
                <strong>{notification.title}</strong>
                <span>{notification.message}</span>
                <time dateTime={notification.createdAt}>{notification.createdAt}</time>
              </button>
              <details>
                <summary>상세</summary>
                <p>{NOTIFICATION_LABELS[notification.type]}</p>
                {notification.details && (
                  <dl>
                    {Object.entries(notification.details).map(([key, value]) => (
                      <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
                    ))}
                  </dl>
                )}
              </details>
              <button
                aria-label={`${notification.title} 삭제`}
                className="button button-secondary notification-delete"
                onClick={() => onDelete(notification)}
                type="button"
              >
                삭제
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Navigation({
  page,
  onNavigate,
}: {
  page: AppPage
  onNavigate: (page: AppPage) => void
}) {
  return (
    <div className="navigation-list">
      {navigation.map((item) => (
        <button
          aria-current={page === item.id ? 'page' : undefined}
          className={`navigation-item${page === item.id ? ' is-active' : ''}`}
          key={item.id}
          onClick={() => onNavigate(item.id)}
          type="button"
        >
          <span aria-hidden="true" className="navigation-icon">{item.icon}</span>
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  )
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : '저장 중 알 수 없는 오류가 발생했습니다.'
}

function compareNotificationsNewestFirst(
  left: NotificationRecord,
  right: NotificationRecord,
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
}

export default App
