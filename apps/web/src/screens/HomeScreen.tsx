import type { DateKey, ExpenseRecord } from '../domain/models'
import {
  addWon,
  calculateDailyBudgetSummary,
  getSavingsBalance,
  kstDateKeyFromInstant,
  weekdayForDate,
  type FinanceState,
} from '../domain/finance'
import { formatWon, weekdayLabel } from '../lib/format'

interface HomeScreenProps {
  finance: FinanceState
  today: DateKey
  onAddExpense: () => void
  onViewExpenses: () => void
  onViewOverdrafts: () => void
}

const weekdayNames = ['월요일', '화요일', '수요일', '목요일', '금요일', '토요일', '일요일']

export function HomeScreen({
  finance,
  today,
  onAddExpense,
  onViewExpenses,
  onViewOverdrafts,
}: HomeScreenProps) {
  const summary = calculateDailyBudgetSummary(today, finance.budgetRules, finance.expenses)
  const balance = getSavingsBalance(finance.savingsLedger)
  const pending = finance.overdrafts.filter((item) => item.status === 'pending')
  const pendingWon = pending.reduce((total, item) => addWon(total, item.amountWon), 0)
  const recent = finance.expenses
    .filter((expense) => !expense.deletedAt)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, 3)
  const progress =
    summary.configured && summary.amountWon > 0
      ? Math.min((summary.totalExpensesWon / summary.amountWon) * 100, 100)
      : summary.configured && summary.totalExpensesWon > 0
        ? 100
        : 0
  const date = new Date(`${today}T12:00:00Z`)
  const dateLabel = new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(date)

  return (
    <div className="screen-stack home-screen">
      <div className="screen-toolbar home-date-toolbar">
        <div>
          <p className="today-date">{dateLabel} · {weekdayNames[weekdayForDate(today) - 1]}</p>
          <span className="applied-budget-type">
            {summary.configured ? `적용 예산 · ${budgetTypeLabel(summary.type)}` : '오늘은 예산 미설정'}
          </span>
        </div>
        <button className="button button-primary desktop-expense-button" onClick={onAddExpense} type="button">＋ 지출 등록</button>
      </div>

      <section className={`panel remaining-card${summary.configured && summary.overrunAmountWon > 0 ? ' has-overrun' : ''}`}>
        <div className="remaining-card-top">
          <span>오늘의 잔여 예산</span>
          <span className={`status-chip${summary.configured ? ' is-configured' : ' is-unconfigured'}`}>
            {summary.configured ? budgetTypeLabel(summary.type) : '예산 미설정'}
          </span>
        </div>
        <strong className="remaining-amount">
          {summary.configured ? formatWon(summary.remainingBudgetWon) : '예산 미설정'}
        </strong>
        <div className="budget-progress" aria-label="예산 사용 진행률">
          <span style={{ width: `${progress}%` }} />
        </div>
        {summary.configured ? (
          <p className="remaining-caption">
            예산 {formatWon(summary.amountWon)} 중 {formatWon(summary.totalExpensesWon)} 사용
          </p>
        ) : (
          <p className="remaining-caption">예산을 설정하면 하루 잔여 금액을 확인할 수 있어요.</p>
        )}
        {summary.configured && summary.overrunAmountWon > 0 && (
          <div className="overrun-inline">
            <span>예산 초과</span>
            <strong>{formatWon(summary.overrunAmountWon)}</strong>
          </div>
        )}
      </section>

      <div className="home-summary-grid">
        <section className="panel metric-card">
          <span>오늘 총지출</span>
          <strong>{formatWon(summary.totalExpensesWon)}</strong>
          <small>{summary.configured ? `예산 ${formatWon(summary.amountWon)}` : '예산 미설정 날짜'}</small>
        </section>
        <section className={`panel metric-card savings-metric${balance < 0 ? ' is-negative' : ''}`}>
          <span>누적 저축 잔액</span>
          <strong>{formatWon(balance)}</strong>
          {balance < 0 ? (
            <small>부족 {formatWon(Math.abs(balance))} · 잔액을 확인해 주세요.</small>
          ) : (
            <small>전체 저축 거래 기준</small>
          )}
        </section>
      </div>

      <button
        className={`panel pending-card${pendingWon > 0 ? ' has-pending' : ''}`}
        disabled={pending.length === 0}
        onClick={onViewOverdrafts}
        type="button"
      >
        <span className="pending-icon" aria-hidden="true">!</span>
        <span className="pending-copy">
          <strong>미정산 초과 금액</strong>
          <small>{pending.length > 0 ? `${pending.length}건의 초과 금액이 정산을 기다리고 있어요.` : '정산할 초과 금액이 없어요.'}</small>
        </span>
        <strong className="pending-total">{formatWon(pendingWon)}</strong>
        <span aria-hidden="true" className="row-chevron">›</span>
      </button>

      <section className="panel section-panel recent-panel">
        <div className="section-title">
          <div>
            <h2>최근 지출</h2>
            <p>최근 등록한 지출을 확인해요.</p>
          </div>
          <button className="text-button" onClick={onViewExpenses} type="button">전체 보기 <span aria-hidden="true">›</span></button>
        </div>
        {recent.length > 0 ? recent.map((expense) => <RecentExpense expense={expense} key={expense.id} />) : (
          <div className="recent-empty">
            <p>아직 등록된 지출이 없어요.</p>
            <button className="button button-secondary" onClick={onAddExpense} type="button">첫 지출 등록</button>
          </div>
        )}
      </section>

      <button className="mobile-expense-fab" onClick={onAddExpense} type="button">＋ 지출 등록</button>
    </div>
  )
}

function RecentExpense({ expense }: { expense: ExpenseRecord }) {
  const date = kstDateKeyFromInstant(expense.occurredAt)
  return (
    <div className="recent-expense-row">
      <span className="expense-row-icon" aria-hidden="true">₩</span>
      <span className="expense-row-name">
        <strong>{expense.name}</strong>
        <small>{date} · {weekdayLabel(date)}</small>
      </span>
      <strong className="expense-row-amount">−{formatWon(expense.amountWon)}</strong>
    </div>
  )
}

function budgetTypeLabel(type: string): string {
  if (type === 'date') return '특정 날짜 예산'
  if (type === 'weekday') return '요일별 예산'
  return '기본 예산'
}
