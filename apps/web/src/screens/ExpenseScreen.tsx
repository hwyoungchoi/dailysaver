import { useMemo, useState } from 'react'
import type { DateKey, ExpenseRecord } from '../domain/models'
import {
  addWon,
  calculateDailyBudgetSummary,
  kstDateKeyFromInstant,
  type FinanceState,
} from '../domain/finance'
import { formatWon } from '../lib/format'
import { MoneyField } from '../components/MoneyField'

type ViewMode = 'list' | 'calendar'
type SortMode = 'newest' | 'oldest' | 'amount-high' | 'amount-low'

interface ExpenseScreenProps {
  finance: FinanceState
  today: DateKey
  onAdd: () => void
  onEdit: (expense: ExpenseRecord) => void
}

export function ExpenseScreen({ finance, today, onAdd, onEdit }: ExpenseScreenProps) {
  const [view, setView] = useState<ViewMode>('list')
  const [selectedDate, setSelectedDate] = useState(today)
  const [month, setMonth] = useState(today.slice(0, 7))
  const [query, setQuery] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [minAmount, setMinAmount] = useState('')
  const [maxAmount, setMaxAmount] = useState('')
  const [sort, setSort] = useState<SortMode>('newest')

  const filtered = useMemo(() => {
    const minWon = minAmount ? Number(minAmount.replaceAll(',', '')) : undefined
    const maxWon = maxAmount ? Number(maxAmount.replaceAll(',', '')) : undefined
    return finance.expenses
      .filter((expense) => !expense.deletedAt)
      .filter((expense) => {
        const date = kstDateKeyFromInstant(expense.occurredAt)
        return (
          expense.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
          (!fromDate || date >= fromDate) &&
          (!toDate || date <= toDate) &&
          (minWon === undefined || expense.amountWon >= minWon) &&
          (maxWon === undefined || expense.amountWon <= maxWon)
        )
      })
      .sort(expenseComparator(sort))
  }, [finance.expenses, fromDate, maxAmount, minAmount, query, sort, toDate])

  const grouped = useMemo(() => {
    const byDate = new Map<DateKey, ExpenseRecord[]>()
    for (const expense of filtered) {
      const date = kstDateKeyFromInstant(expense.occurredAt)
      const current = byDate.get(date) ?? []
      current.push(expense)
      byDate.set(date, current)
    }
    return [...byDate.entries()]
  }, [filtered])

  const dayExpenses = finance.expenses
    .filter((expense) => !expense.deletedAt && kstDateKeyFromInstant(expense.occurredAt) === selectedDate)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  const days = monthGrid(month)

  function resetFilters() {
    setQuery('')
    setFromDate('')
    setToDate('')
    setMinAmount('')
    setMaxAmount('')
    setSort('newest')
  }

  return (
    <div className="screen-stack">
      <div className="screen-toolbar">
        <p>지출을 기록하고 날짜별 예산과 함께 확인해요.</p>
        <button className="button button-primary" onClick={onAdd} type="button">＋ 지출 등록</button>
      </div>

      <section className="panel section-panel filter-panel">
        <div className="filters-grid">
          <label className="field" htmlFor="expense-search">
            <span>항목명 검색</span>
            <input id="expense-search" onChange={(event) => setQuery(event.target.value)} placeholder="지출 항목명" value={query} />
          </label>
          <label className="field" htmlFor="expense-from">
            <span>시작 날짜</span>
            <input id="expense-from" onChange={(event) => setFromDate(event.target.value)} type="date" value={fromDate} />
          </label>
          <label className="field" htmlFor="expense-to">
            <span>종료 날짜</span>
            <input id="expense-to" onChange={(event) => setToDate(event.target.value)} type="date" value={toDate} />
          </label>
          <MoneyField id="expense-min-filter" label="최소 금액" onChange={setMinAmount} required={false} value={minAmount} />
          <MoneyField id="expense-max-filter" label="최대 금액" onChange={setMaxAmount} required={false} value={maxAmount} />
          <label className="field" htmlFor="expense-sort">
            <span>정렬</span>
            <select id="expense-sort" onChange={(event) => setSort(event.target.value as SortMode)} value={sort}>
              <option value="newest">최신순</option>
              <option value="oldest">오래된 순</option>
              <option value="amount-high">금액 높은 순</option>
              <option value="amount-low">금액 낮은 순</option>
            </select>
          </label>
        </div>
        <div className="filter-actions">
          <span>{filtered.length}건</span>
          <button className="button button-plain" onClick={resetFilters} type="button">조건 초기화</button>
        </div>
      </section>

      <section className="panel section-panel">
        <div className="view-switch" role="tablist" aria-label="지출 보기 방식">
          <button aria-selected={view === 'list'} className={view === 'list' ? 'tab-button is-active' : 'tab-button'} onClick={() => setView('list')} role="tab" type="button">목록형</button>
          <button aria-selected={view === 'calendar'} className={view === 'calendar' ? 'tab-button is-active' : 'tab-button'} onClick={() => setView('calendar')} role="tab" type="button">달력형</button>
        </div>

        {view === 'list' ? (
          grouped.length === 0 ? (
            <EmptyExpenses onAdd={onAdd} />
          ) : (
            <div className="expense-groups">
              {grouped.map(([date, items]) => (
                <ExpenseGroup key={date} date={date} expenses={items} onEdit={onEdit} />
              ))}
            </div>
          )
        ) : (
          <div className="calendar-view">
            <div className="month-controls">
              <button aria-label="이전 달" className="icon-button" onClick={() => setMonth(shiftMonth(month, -1))} type="button">‹</button>
              <strong>{monthLabel(month)}</strong>
              <button aria-label="다음 달" className="icon-button" onClick={() => setMonth(shiftMonth(month, 1))} type="button">›</button>
            </div>
            <div aria-label={`${monthLabel(month)} 지출 달력`} className="calendar-grid expense-calendar">
              {['월', '화', '수', '목', '금', '토', '일'].map((day) => <span className="calendar-weekday" key={day}>{day}</span>)}
              {days.map((date, index) => {
                if (!date) return <span aria-hidden="true" className="calendar-blank" key={`blank-${index}`} />
                const summary = calculateDailyBudgetSummary(date, finance.budgetRules, finance.expenses)
                return (
                  <button
                    aria-label={`${date}, 지출 ${formatWon(summary.totalExpensesWon)}, 예산 ${summary.configured ? formatWon(summary.amountWon) : '미설정'}`}
                    aria-pressed={selectedDate === date}
                    className={`calendar-day${selectedDate === date ? ' is-selected' : ''}${!summary.configured ? ' is-unconfigured' : ''}${summary.overrunAmountWon > 0 ? ' is-over-budget' : ''}`}
                    key={date}
                    onClick={() => setSelectedDate(date)}
                    type="button"
                  >
                    <span>{Number(date.slice(-2))}</span>
                    <small>{formatWon(summary.totalExpensesWon)}</small>
                    <small>{summary.configured ? `예산 ${formatWon(summary.amountWon)}` : '예산 미설정'}</small>
                    {summary.overrunAmountWon > 0 && <small className="calendar-overrun">{formatWon(summary.overrunAmountWon)} 초과</small>}
                  </button>
                )
              })}
            </div>
            <div className="selected-day-expenses">
              <div className="section-title">
                <div>
                  <h2>{selectedDate} 지출</h2>
                  <p>
                    {(() => {
                      const summary = calculateDailyBudgetSummary(selectedDate, finance.budgetRules, finance.expenses)
                      return summary.configured
                        ? `지출 ${formatWon(summary.totalExpensesWon)} · 예산 ${formatWon(summary.amountWon)}${summary.overrunAmountWon > 0 ? ` · 초과 ${formatWon(summary.overrunAmountWon)}` : ''}`
                        : `지출 ${formatWon(summary.totalExpensesWon)} · 예산 미설정`
                    })()}
                  </p>
                </div>
                <button className="button button-plain" onClick={onAdd} type="button">＋ 지출 등록</button>
              </div>
              {dayExpenses.length > 0 ? dayExpenses.map((expense) => <ExpenseRow expense={expense} key={expense.id} onEdit={onEdit} />) : <p className="muted-copy">이 날짜에 등록된 지출이 없어요.</p>}
            </div>
          </div>
        )}
      </section>
    </div>
  )
}

function ExpenseGroup({ date, expenses, onEdit }: { date: DateKey; expenses: ExpenseRecord[]; onEdit: (expense: ExpenseRecord) => void }) {
  const total = expenses.reduce((sum, expense) => addWon(sum, expense.amountWon), 0)
  return (
    <section className="expense-group">
      <div className="expense-group-heading">
        <strong>{date}</strong>
        <span>합계 {formatWon(total)}</span>
      </div>
      {expenses.map((expense) => <ExpenseRow expense={expense} key={expense.id} onEdit={onEdit} />)}
    </section>
  )
}

function ExpenseRow({ expense, onEdit }: { expense: ExpenseRecord; onEdit: (expense: ExpenseRecord) => void }) {
  return (
    <button className="expense-row" onClick={() => onEdit(expense)} type="button">
      <span className="expense-row-icon" aria-hidden="true">₩</span>
      <span className="expense-row-name">
        <strong>{expense.name}</strong>
        <small>{new Intl.DateTimeFormat('ko-KR', { timeStyle: 'short', timeZone: 'Asia/Seoul' }).format(new Date(expense.occurredAt))}</small>
      </span>
      <strong className="expense-row-amount">−{formatWon(expense.amountWon)}</strong>
      <span aria-hidden="true" className="row-chevron">›</span>
    </button>
  )
}

function EmptyExpenses({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="empty-state">
      <span aria-hidden="true" className="empty-state-mark">₩</span>
      <h2>등록된 지출이 없어요</h2>
      <p>첫 지출을 기록해 보세요.</p>
      <button className="button button-primary" onClick={onAdd} type="button">지출 등록</button>
    </div>
  )
}

function expenseComparator(sort: SortMode) {
  return (left: ExpenseRecord, right: ExpenseRecord): number => {
    if (sort === 'newest') {
      const byDate = kstDateKeyFromInstant(right.occurredAt).localeCompare(kstDateKeyFromInstant(left.occurredAt))
      return byDate || right.createdAt.localeCompare(left.createdAt)
    }
    if (sort === 'oldest') {
      const byDate = kstDateKeyFromInstant(left.occurredAt).localeCompare(kstDateKeyFromInstant(right.occurredAt))
      return byDate || left.createdAt.localeCompare(right.createdAt)
    }
    if (sort === 'amount-high') return right.amountWon - left.amountWon || right.createdAt.localeCompare(left.createdAt)
    return left.amountWon - right.amountWon || right.createdAt.localeCompare(left.createdAt)
  }
}

function monthGrid(month: string): (DateKey | null)[] {
  const [year, monthNumber] = month.split('-').map(Number)
  const firstDay = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay()
  const offset = (firstDay + 6) % 7
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  return [...Array.from({ length: offset }, () => null), ...Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`)]
}

function shiftMonth(month: string, offset: number): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const value = new Date(Date.UTC(year, monthNumber - 1 + offset, 1))
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}`
}

function monthLabel(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number)
  return `${year}년 ${monthNumber}월`
}
