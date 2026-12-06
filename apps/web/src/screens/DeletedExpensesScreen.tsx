import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  createUuid,
  getSavingsBalance,
  kstDateKeyFromInstant,
  kstMidnight,
  nextDateKey,
} from '../domain/finance'
import type { ExpenseDeletionEvent, ExpenseRecord } from '../domain/models'
import type { FinanceState } from '../domain/finance'
import { formatKoreanDateTime, formatWon } from '../lib/format'
import { restoreExpenseState } from '../storage/deletionLifecycle'
import type { SavingsRepository } from '../storage/repository'

type DeletionFilter = 'all' | 'cancellable' | 'scheduled'
type DeletionSort = 'newest' | 'oldest' | 'due'

interface DeletedExpensesScreenProps {
  finance: FinanceState
  repository: SavingsRepository
  saving: boolean
  onCancelScheduledDeletion: (expenseIds: readonly string[]) => Promise<boolean>
  onRestoreDeletedExpense: (expenseId: string) => Promise<boolean>
}

interface RestorePreview {
  expense: ExpenseRecord
  currentBalanceWon: number
  expectedBalanceWon: number
  affectedLaterTransactions: number
}

const DAY_MS = 24 * 60 * 60 * 1000

export function DeletedExpensesScreen({
  finance,
  repository,
  saving,
  onCancelScheduledDeletion,
  onRestoreDeletedExpense,
}: DeletedExpensesScreenProps) {
  const [events, setEvents] = useState<ExpenseDeletionEvent[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [filter, setFilter] = useState<DeletionFilter>('all')
  const [sort, setSort] = useState<DeletionSort>('newest')
  const [restorePreview, setRestorePreview] = useState<RestorePreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [nowMs, setNowMs] = useState(0)

  const reloadEvents = useCallback(async () => {
    try {
      setEvents(await repository.list('expenseDeletionEvents'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '삭제 이력을 불러오지 못했습니다.')
    }
  }, [repository])

  useEffect(() => {
    let active = true
    void repository.list('expenseDeletionEvents')
      .then((storedEvents) => {
        if (active) setEvents(storedEvents)
      })
      .catch((reason: unknown) => {
        if (active) {
          setError(reason instanceof Error ? reason.message : '삭제 이력을 불러오지 못했습니다.')
        }
      })
    const timerId = window.setTimeout(() => setNowMs(Date.now()), 0)
    const intervalId = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => {
      active = false
      window.clearTimeout(timerId)
      window.clearInterval(intervalId)
    }
  }, [repository])

  const deletedExpenses = useMemo(() => {
    const records = finance.expenses.filter(({ deletedAt }) => Boolean(deletedAt))
    return records
      .filter((expense) => {
        if (filter === 'cancellable') {
          return !expense.permanentDeletionCancelledAt &&
            Date.parse(expense.permanentDeletionDueAt ?? '') > nowMs
        }
        if (filter === 'scheduled') {
          return !expense.permanentDeletionCancelledAt &&
            Date.parse(expense.permanentDeletionDueAt ?? '') <= nowMs
        }
        return true
      })
      .sort((left, right) => {
        if (sort === 'due') {
          return (left.permanentDeletionDueAt ?? '').localeCompare(right.permanentDeletionDueAt ?? '')
        }
        return sort === 'newest'
          ? (right.deletedAt ?? '').localeCompare(left.deletedAt ?? '')
          : (left.deletedAt ?? '').localeCompare(right.deletedAt ?? '')
      })
  }, [finance.expenses, filter, sort, nowMs])

  const cancellableIds = deletedExpenses
    .filter((expense) => !expense.permanentDeletionCancelledAt)
    .map(({ id }) => id)
  const selectedCancellableIds = selectedIds.filter((id) => cancellableIds.includes(id))

  async function cancelScheduled(ids: readonly string[]) {
    const targets = deletedExpenses.filter((expense) => ids.includes(expense.id))
    if (!targets.length) return
    const names = targets.map(({ name }) => name).join(', ')
    if (!window.confirm(`${names}의 영구 삭제 예정만 취소할까요?\n거래는 삭제 상태로 유지되며, 다시 사용하려면 별도로 복원해야 합니다.`)) return
    setBusy(true)
    setError('')
    try {
      if (await onCancelScheduledDeletion(ids)) {
        setSelectedIds((current) => current.filter((id) => !ids.includes(id)))
        await reloadEvents()
      }
    } finally {
      setBusy(false)
    }
  }

  function prepareRestore(expense: ExpenseRecord) {
    const next = restoreExpenseState(finance, expense.id, new Date().toISOString(), createUuid)
    const expenseDate = kstDateKeyFromInstant(expense.occurredAt)
    const settlementBoundary = finance.settlements.find(({ date }) => date === expenseDate)?.settledAt
      ?? kstMidnight(nextDateKey(expenseDate))
    const affectedLaterTransactions = next.savingsLedger.filter(
      (entry) => Date.parse(entry.occurredAt) >= Date.parse(settlementBoundary),
    ).length
    setRestorePreview({
      expense,
      currentBalanceWon: getSavingsBalance(finance.savingsLedger),
      expectedBalanceWon: getSavingsBalance(next.savingsLedger),
      affectedLaterTransactions,
    })
  }

  async function confirmRestore() {
    if (!restorePreview) return
    const { expense, currentBalanceWon, expectedBalanceWon, affectedLaterTransactions } = restorePreview
    const confirmed = window.confirm(
      `${expense.name} · ${formatWon(expense.amountWon)}을 복원할까요?\n원래 거래일: ${kstDateKeyFromInstant(expense.occurredAt)}\n삭제일: ${expense.deletedAt ? formatKoreanDateTime(expense.deletedAt) : '-'}\n저축 잔액: ${formatWon(currentBalanceWon)} → ${formatWon(expectedBalanceWon)}\n영향 범위: 후속 장부 ${affectedLaterTransactions}건과 관련 통계·정산을 재계산합니다.`,
    )
    if (!confirmed) return
    setBusy(true)
    setError('')
    try {
      if (await onRestoreDeletedExpense(expense.id)) {
        setRestorePreview(undefined)
        await reloadEvents()
      }
    } finally {
      setBusy(false)
    }
  }

  function reminderState(expense: ExpenseRecord, type: 'reminder-30-day' | 'reminder-7-day') {
    return events.some(
      (event) => event.targetId === expense.id &&
        event.deletionCycleId === expense.deletionCycleId &&
        event.type === type,
    )
  }

  function daysRemaining(expense: ExpenseRecord): number | undefined {
    if (!expense.permanentDeletionDueAt) return undefined
    return Math.max(0, Math.ceil((Date.parse(expense.permanentDeletionDueAt) - nowMs) / DAY_MS))
  }

  return (
    <div className="screen-stack">
      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>삭제된 거래 관리</h2>
            <p>삭제된 지출은 1년 동안 보관됩니다. 영구 삭제 취소와 거래 복원은 서로 다른 작업입니다.</p>
          </div>
        </div>
        <div className="filters-grid">
          <label className="field">
            <span>목록</span>
            <select onChange={(event) => setFilter(event.target.value as DeletionFilter)} value={filter}>
              <option value="all">전체 삭제 거래</option>
              <option value="cancellable">영구 삭제 취소 가능</option>
              <option value="scheduled">영구 삭제 기한이 지난 거래</option>
            </select>
          </label>
          <label className="field">
            <span>정렬</span>
            <select onChange={(event) => setSort(event.target.value as DeletionSort)} value={sort}>
              <option value="newest">최신 삭제순</option>
              <option value="oldest">오래된 삭제순</option>
              <option value="due">영구 삭제 예정일순</option>
            </select>
          </label>
        </div>
        <div className="filter-actions">
          <span>{deletedExpenses.length}건</span>
          <button
            className="button button-secondary"
            disabled={busy || saving || selectedCancellableIds.length === 0}
            onClick={() => void cancelScheduled(selectedCancellableIds)}
            type="button"
          >
            선택 항목 영구 삭제 취소
          </button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {deletedExpenses.length === 0 ? (
          <p className="muted-copy">삭제된 지출이 없습니다.</p>
        ) : (
          <div className="deleted-expense-list">
            {deletedExpenses.map((expense) => {
              const due = expense.permanentDeletionDueAt
              const cancelled = Boolean(expense.permanentDeletionCancelledAt)
              return (
                <article className="deleted-expense-card" key={expense.id}>
                  <label className="deleted-expense-select">
                    <input
                      aria-label={`${expense.name} 선택`}
                      checked={selectedCancellableIds.includes(expense.id)}
                      disabled={cancelled}
                      onChange={(event) => setSelectedIds((current) =>
                        event.target.checked
                          ? [...current, expense.id]
                          : current.filter((id) => id !== expense.id),
                      )}
                      type="checkbox"
                    />
                    <span>
                      <strong>{expense.name}</strong>
                      <small>{formatWon(expense.amountWon)} · 거래일 {kstDateKeyFromInstant(expense.occurredAt)}</small>
                    </span>
                  </label>
                  <dl className="deleted-expense-meta">
                    <div><dt>삭제 처리</dt><dd>{expense.deletedAt ? formatKoreanDateTime(expense.deletedAt) : '-'}</dd></div>
                    <div><dt>영구 삭제 예정</dt><dd>{due ? formatKoreanDateTime(due) : '기한 확인 필요'}</dd></div>
                    <div><dt>남은 보관</dt><dd>{daysRemaining(expense) ?? '확인 필요'}일</dd></div>
                    <div><dt>30일 전 알림</dt><dd>{reminderState(expense, 'reminder-30-day') ? '기록됨' : '미발송'}</dd></div>
                    <div><dt>7일 전 알림</dt><dd>{reminderState(expense, 'reminder-7-day') ? '기록됨' : '미발송'}</dd></div>
                    <div><dt>예정 취소</dt><dd>{cancelled ? '취소됨' : '예정 중'}</dd></div>
                  </dl>
                  <div className="filter-actions">
                    {!cancelled && (
                      <button
                        className="button button-secondary"
                        disabled={busy || saving}
                        onClick={() => void cancelScheduled([expense.id])}
                        type="button"
                      >
                        영구 삭제 예정 취소
                      </button>
                    )}
                    <button
                      className="button button-primary"
                      disabled={busy || saving}
                      onClick={() => prepareRestore(expense)}
                      type="button"
                    >
                      거래 복원
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      {restorePreview && (
        <div className="dialog-backdrop">
          <section aria-labelledby="restore-deleted-expense-title" aria-modal="true" className="dialog-panel" role="dialog">
            <h2 id="restore-deleted-expense-title">거래 복원 영향 확인</h2>
            <dl className="deleted-expense-meta">
              <div><dt>거래</dt><dd>{restorePreview.expense.name} · {formatWon(restorePreview.expense.amountWon)}</dd></div>
              <div><dt>원래 거래 날짜</dt><dd>{kstDateKeyFromInstant(restorePreview.expense.occurredAt)}</dd></div>
              <div><dt>삭제 처리 날짜</dt><dd>{restorePreview.expense.deletedAt ? formatKoreanDateTime(restorePreview.expense.deletedAt) : '-'}</dd></div>
              <div><dt>저축 잔액</dt><dd>{formatWon(restorePreview.currentBalanceWon)} → {formatWon(restorePreview.expectedBalanceWon)}</dd></div>
              <div><dt>후속 장부 영향</dt><dd>{restorePreview.affectedLaterTransactions}건</dd></div>
              <div><dt>통계·그래프</dt><dd>원래 거래일 기준으로 다시 계산됩니다.</dd></div>
            </dl>
            <p className="muted-copy">복원하면 삭제 상태와 만료 예정이 해제되고 거래가 일반 지출로 다시 집계됩니다. 변경 이력은 유지됩니다.</p>
            <div className="dialog-actions">
              <button className="button button-plain" disabled={busy || saving} onClick={() => setRestorePreview(undefined)} type="button">취소</button>
              <button className="button button-primary" disabled={busy || saving} onClick={() => void confirmRestore()} type="button">복원 확인</button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
