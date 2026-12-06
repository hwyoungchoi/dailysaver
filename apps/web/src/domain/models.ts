import type { PurchaseRefundEvent } from './finance/purchaseRefunds'

export type DateKey = string
export type IsoDateTime = string

export interface StoredRecord {
  id: string
}

export interface AppSettings extends StoredRecord {
  theme: 'system' | 'light' | 'dark'
  fontSize: 'small' | 'medium' | 'large'
  savingsReasons?: string[]
  notifications?: NotificationPreferences
  backupPreferences?: BackupPreferences
  widgetPreferences?: WidgetPreferences
}

export interface WidgetPreferences {
  theme: 'system' | 'light' | 'dark'
  transparencyPercent: number
  fontSize: 'small' | 'medium' | 'large'
  smallLayout: 'balance' | 'remaining-budget'
  largeLayout: 'summary' | 'detailed'
  automaticRefreshEnabled: boolean
  automaticRefreshMinutes: 5 | 15 | 30 | 60
  manualRefreshEnabled: boolean
}

export type NotificationType =
  | 'settlement-complete'
  | 'budget-overrun'
  | 'negative-balance'
  | 'negative-recovery'
  | 'backup-recommended'
  | 'permanent-deletion'

export type NotificationPreferences = Record<NotificationType, boolean>

export interface NotificationRecord extends StoredRecord {
  type: NotificationType
  title: string
  message: string
  createdAt: IsoDateTime
  route: 'home' | 'savings' | 'settings'
  sourceId: string
  details?: Record<string, string | number>
  readAt?: IsoDateTime
}

export interface BackupPreferences {
  automaticEnabled: boolean
  retentionCount: 10 | 30 | 50 | 100
  retentionDays: number
  retryIntervalMinutes: number
  lastManualBackupAt?: IsoDateTime
  lastAutomaticBackupDate?: DateKey
  lastAutomaticBackupScheduledDate?: DateKey
  lastAutomaticBackupAttemptAt?: IsoDateTime
  automaticBackupFailures: number
  preferredCompressed: boolean
  preferredEncrypted: boolean
}

export type BackupDataStore =
  | 'settings'
  | 'budgetRules'
  | 'expenses'
  | 'savingsLedger'
  | 'settlements'
  | 'overdrafts'
  | 'wishlist'
  | 'notifications'
  | 'backupOperations'
  | 'errorLogs'
  | 'permanentDeletionIds'
  | 'expenseDeletionEvents'
  | 'financialDeletionAudits'
  | 'financeOperations'

export interface BackupArtifact extends StoredRecord {
  kind: 'automatic' | 'manual' | 'rollback'
  fileName: string
  createdAt: IsoDateTime
  appVersion: string
  compressed: boolean
  encrypted: boolean
  sizeBytes: number
  includedCounts: Partial<Record<BackupDataStore, number>>
  content: string
  formatVersion: number
  schemaVersion?: number
  status: 'ready' | 'failed'
  scheduledDate?: DateKey
  expiresAt?: IsoDateTime
  restoreOperationId?: string
}

export interface BackupOperationRecord extends StoredRecord {
  kind: 'automatic-backup' | 'manual-backup' | 'restore-overwrite' | 'restore-merge' | 'restore-undo'
  fileName?: string
  occurredAt: IsoDateTime
  statusChangedAt?: IsoDateTime
  appVersion: string
  status: 'in-progress' | 'success' | 'failed' | 'needs-review'
  sizeBytes?: number
  processedCounts?: Partial<Record<BackupDataStore, number>>
  error?: string
  rollbackArtifactId?: string
  undoAvailableUntil?: IsoDateTime
  undoCompletedAt?: IsoDateTime
}

export interface ErrorLogRecord extends StoredRecord {
  occurredAt: IsoDateTime
  operation: string
  message: string
}

export interface PermanentDeletionRecord extends StoredRecord {
  store: Exclude<
    BackupDataStore,
    | 'settings'
    | 'notifications'
    | 'backupOperations'
    | 'errorLogs'
    | 'permanentDeletionIds'
    | 'expenseDeletionEvents'
    | 'financialDeletionAudits'
    | 'financeOperations'
  >
  targetId: string
  deletedAt: IsoDateTime
  restorationExceptionAt?: IsoDateTime
}

export type ExpenseDeletionEventType =
  | 'deleted'
  | 'reminder-30-day'
  | 'reminder-7-day'
  | 'permanent-deletion-cancelled'
  | 'restored'
  | 'permanently-deleted'
  | 'restored-from-backup'

export interface ExpenseDeletionEvent extends StoredRecord {
  targetId: string
  deletionCycleId: string
  type: ExpenseDeletionEventType
  occurredAt: IsoDateTime
  dueAt?: IsoDateTime
  reason?: string
}

export interface FinancialDeletionAuditRecord extends StoredRecord {
  targetId: string
  amountWon: number
  occurredAt: IsoDateTime
  deletedAt: IsoDateTime
  dueAt: IsoDateTime
  reason: string
  settlementIds: string[]
  linkedLedgerEntryIds: string[]
}

export interface FinanceOperationRecord extends StoredRecord {
  requestSalt: string
  requestDigest: string
  status: 'pending' | 'completed'
  createdAt: IsoDateTime
  result?: {
    balanceWon: number
    records: { store: 'budgetRules' | 'expenses' | 'savingsLedger' | 'settlements' | 'overdrafts' | 'wishlist'; id: string }[]
  }
  resultNeedsReview?: boolean
}

export type FinanceOperationStateV9 =
  | 'queued' | 'processing' | 'retryable' | 'completed'
  | 'failed' | 'cancelled' | 'needs-review'

export type FinanceStorageTrustV9 = 'local-atomic' | 'portable-imported'
export type FinanceVerificationV9 = 'legacy-unverified' | 'unverified' | 'verified'

export interface FinanceOperationTransitionV9 {
  from: FinanceOperationStateV9 | null
  to: FinanceOperationStateV9
  changedAt: IsoDateTime
  attempt: number
  source: 'migration' | 'execution'
  reasonCode?: string
}

export interface FinanceEffectV9 {
  effectId: string
  operationId: string
  store: Exclude<BackupDataStore, 'financeOperations'>
  recordId: string
  change: 'create' | 'update' | 'delete' | 'cancel' | 'restore'
  beforeExists: boolean
  afterExists: boolean
  beforeRevision?: number
  afterRevision?: number
  atomic: boolean
  evidence: 'unverified' | 'verified'
}

export type FinanceOperationStateV8 =
  | 'queued' | 'processing' | 'completed' | 'retryable' | 'input-conflict'
  | 'needs-review' | 'cancelled' | 'unrecoverable'

export interface FinanceOperationLegacyV8 {
  operationKind?: string
  operationState?: FinanceOperationStateV8
  stateHistory?: { from: FinanceOperationStateV8 | null; to: FinanceOperationStateV8; changedAt: IsoDateTime; errorCode?: string }[]
  retryCount?: number
  lastErrorCode?: string
  startedRevision?: number
  result?: {
    balanceWon: number
    beforeBalanceWon?: number
    beforeRevision?: number
    afterRevision?: number
    effectVerification?: 'atomic' | 'unknown'
    records: { store: Exclude<BackupDataStore, 'financeOperations'>; id: string; change?: 'created' | 'updated' | 'deleted' }[]
  }
}

export interface FinanceOperationRecordV9 extends FinanceOperationRecord {
  kind: string
  hashVersion: 1
  state: FinanceOperationStateV9
  changedAt: IsoDateTime
  attempt: number
  lastErrorCode?: string
  beforeRevision?: number
  afterRevision?: number
  effects: FinanceEffectV9[]
  effectsComplete: boolean
  history: FinanceOperationTransitionV9[]
  evidenceVersion: 1
  verification: FinanceVerificationV9
  origin: 'unknown-origin' | 'identified'
  sourceDeviceId?: string
  legacySchema8?: FinanceOperationLegacyV8
}

export interface BackupDeviceKey extends StoredRecord {
  key: CryptoKey
  createdAt: IsoDateTime
}

interface BudgetRuleBase extends StoredRecord {
  amountWon: number
  sequence: number
  deletedAt?: IsoDateTime
}

export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7

export type BudgetRule =
  | (BudgetRuleBase & { kind: 'base'; effectiveFrom: DateKey })
  | (BudgetRuleBase & {
      kind: 'weekday'
      weekday: Weekday
      effectiveFrom: DateKey
    })
  | (BudgetRuleBase & { kind: 'date'; date: DateKey })

export interface ExpenseRecord extends StoredRecord {
  name: string
  amountWon: number
  occurredAt: IsoDateTime
  createdAt: IsoDateTime
  updatedAt: IsoDateTime
  deletedAt?: IsoDateTime
  permanentDeletionDueAt?: IsoDateTime
  deletionCycleId?: string
  deletionReason?: string
  permanentDeletionCancelledAt?: IsoDateTime
}

export type SavingsTransactionKind =
  | 'daily-surplus'
  | 'overdraft-settlement'
  | 'direct-purchase'
  | 'wishlist-purchase'
  | 'manual-deposit'
  | 'manual-withdrawal'
  | 'purchase-refund'
  | 'cancellation'
  | 'correction'

export interface SavingsLedgerEntry extends StoredRecord {
  kind: SavingsTransactionKind
  /** Signed integer in KRW: credits are positive and debits are negative. */
  amountWon: number
  occurredAt: IsoDateTime
  recordedAt: IsoDateTime
  sequence: number
  settlementId?: string
  overdraftId?: string
  reversesEntryId?: string
  correctsEntryId?: string
  description?: string
  externalPaymentWon?: number
  refundEvent?: PurchaseRefundEvent
  wishlistPurchase?: {
    itemId: string
    sequence: number
    previousItemId?: string
    nextItemId?: string
  }
}

export interface WishlistItem extends StoredRecord {
  name: string
  amountWon: number
  sequence: number
  createdAt: IsoDateTime
  updatedAt: IsoDateTime
  deletedAt?: IsoDateTime
  purchasedAt?: IsoDateTime
}

export interface DailySettlement extends StoredRecord {
  date: DateKey
  status: 'completed'
  budgetAmountWon: number
  budgetType: 'date' | 'weekday' | 'base' | 'unconfigured'
  budgetConfigured: boolean
  totalExpensesWon: number
  remainingBudgetWon: number
  overrunAmountWon: number
  settledAt: IsoDateTime
  creditedSurplusWon: number
  surplusEntryId?: string
}

export interface OverdraftRecord extends StoredRecord {
  date: DateKey
  settlementId: string
  amountWon: number
  status: 'pending' | 'settled' | 'cancelled'
  settledAmountWon: number
  settlementEntryId?: string
}

export interface RepositoryRecordMap {
  settings: AppSettings
  budgetRules: BudgetRule
  expenses: ExpenseRecord
  savingsLedger: SavingsLedgerEntry
  settlements: DailySettlement
  overdrafts: OverdraftRecord
  wishlist: WishlistItem
  notifications: NotificationRecord
  backupArtifacts: BackupArtifact
  backupOperations: BackupOperationRecord
  errorLogs: ErrorLogRecord
  permanentDeletionIds: PermanentDeletionRecord
  expenseDeletionEvents: ExpenseDeletionEvent
  financialDeletionAudits: FinancialDeletionAuditRecord
  financeOperations: FinanceOperationRecord
  deviceKeys: BackupDeviceKey
}

export type StoreName = keyof RepositoryRecordMap

export type PutOperation<K extends StoreName = StoreName> = {
  [P in K]: { type: 'put'; store: P; value: RepositoryRecordMap[P] }
}[K]

export type AddOperation<K extends StoreName = StoreName> = {
  [P in K]: { type: 'add'; store: P; value: RepositoryRecordMap[P] }
}[K]

export type AssertAbsentOperation<K extends StoreName = StoreName> = {
  [P in K]: { type: 'assert-absent'; store: P; id: string }
}[K]

export type AssertMatchesOperation<K extends StoreName = StoreName> = {
  [P in K]: {
    type: 'assert-matches'
    store: P
    id: string
    expected: Partial<RepositoryRecordMap[P]>
  }
}[K]

export type DeleteOperation<K extends StoreName = StoreName> = {
  [P in K]: { type: 'delete'; store: P; id: string }
}[K]

export type StorageOperation =
  | PutOperation
  | AddOperation
  | AssertAbsentOperation
  | AssertMatchesOperation
  | DeleteOperation
