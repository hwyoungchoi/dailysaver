import { useMemo, useState } from 'react'
import type { BudgetRule, DateKey, Weekday } from '../domain/models'
import {
  resolveBudgetForDate,
  type BudgetRuleDraft,
  type FinanceState,
} from '../domain/finance'
import { formatWon } from '../lib/format'
import { MoneyField } from '../components/MoneyField'

const weekdays: { value: Weekday; label: string }[] = [
  { value: 1, label: '월요일' },
  { value: 2, label: '화요일' },
  { value: 3, label: '수요일' },
  { value: 4, label: '목요일' },
  { value: 5, label: '금요일' },
  { value: 6, label: '토요일' },
  { value: 7, label: '일요일' },
]

interface BudgetScreenProps {
  finance: FinanceState
  today: DateKey
  saving: boolean
  onSave: (draft: BudgetRuleDraft, selectedDate: DateKey) => void
  onDeleteDate: (date: DateKey) => void
}

export function BudgetScreen({
  finance,
  today,
  saving,
  onSave,
  onDeleteDate,
}: BudgetScreenProps) {
  const [baseValue, setBaseValue] = useState(
    latestAmount(finance.budgetRules, 'base')?.toLocaleString('ko-KR') ?? '',
  )
  const [weekdayValues, setWeekdayValues] = useState<Record<number, string>>(() =>
    Object.fromEntries(
      weekdays.map(({ value }) => [
        value,
        latestAmount(finance.budgetRules, 'weekday', value)?.toLocaleString('ko-KR') ?? '',
      ]),
    ),
  )
  const [selectedDate, setSelectedDate] = useState(today)
  const [dateValue, setDateValue] = useState(() => {
    const rule = latestDateRule(finance.budgetRules, today)
    return rule?.amountWon.toLocaleString('ko-KR') ?? ''
  })
  const [month, setMonth] = useState(monthDate(today))
  const days = useMemo(() => monthGrid(month), [month])
  const selectedBudget = resolveBudgetForDate(finance.budgetRules, selectedDate)
  const hasSelectedOverride = finance.budgetRules.some(
    (rule) => rule.kind === 'date' && rule.date === selectedDate && !rule.deletedAt,
  )

  function chooseDate(date: DateKey) {
    setSelectedDate(date)
    setDateValue(latestDateRule(finance.budgetRules, date)?.amountWon.toLocaleString('ko-KR') ?? '')
  }

  return (
    <div className="screen-stack">
      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>기본 예산</h2>
            <p>요일별·특정 날짜 예산이 없을 때 적용돼요.</p>
          </div>
        </div>
        <div className="budget-edit-row">
          <MoneyField
            id="base-budget"
            label="하루 기본 예산"
            disabled={saving}
            onChange={setBaseValue}
            value={baseValue}
          />
          <button
            className="button button-primary"
            disabled={saving || !baseValue}
            onClick={() =>
              onSave({ kind: 'base', amountWon: Number(baseValue.replaceAll(',', '')) }, today)
            }
            type="button"
          >
            기본 예산 저장
          </button>
        </div>
        <p className="field-hint">오늘 변경한 예산은 내일부터 적용됩니다.</p>
      </section>

      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>요일별 예산</h2>
            <p>설정하지 않은 요일은 기본 예산을 사용해요.</p>
          </div>
        </div>
        <div className="weekday-budget-list">
          {weekdays.map(({ value, label }) => (
            <div className="weekday-budget-row" key={value}>
              <span className="weekday-name">{label}</span>
              <MoneyField
                id={`weekday-budget-${value}`}
                label={`${label} 예산`}
                disabled={saving}
                onChange={(amount) =>
                  setWeekdayValues((current) => ({ ...current, [value]: amount }))
                }
                value={weekdayValues[value] ?? ''}
              />
              <button
                className="button button-secondary"
                disabled={saving || !weekdayValues[value]}
                onClick={() =>
                  onSave(
                    {
                      kind: 'weekday',
                      weekday: value,
                      amountWon: Number(weekdayValues[value].replaceAll(',', '')),
                    },
                    today,
                  )
                }
                type="button"
              >
                저장
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="panel section-panel">
        <div className="section-title calendar-header">
          <div>
            <h2>특정 날짜 예산</h2>
            <p>선택한 날짜에만 적용되는 예산을 설정할 수 있어요.</p>
          </div>
          <div className="month-controls">
            <button
              aria-label="이전 달"
              className="icon-button"
              onClick={() => setMonth(shiftMonth(month, -1))}
              type="button"
            >
              ‹
            </button>
            <strong>{monthLabel(month)}</strong>
            <button
              aria-label="다음 달"
              className="icon-button"
              onClick={() => setMonth(shiftMonth(month, 1))}
              type="button"
            >
              ›
            </button>
          </div>
        </div>
        <div aria-label={`${monthLabel(month)} 예산 달력`} className="calendar-grid budget-calendar">
          {['월', '화', '수', '목', '금', '토', '일'].map((day) => (
            <span className="calendar-weekday" key={day}>{day}</span>
          ))}
          {days.map((date, index) => {
            if (!date) return <span aria-hidden="true" className="calendar-blank" key={`blank-${index}`} />
            const budget = resolveBudgetForDate(finance.budgetRules, date)
            const exactRule = budget.type === 'date'
            return (
              <button
                aria-label={`${date}, ${budget.configured ? formatWon(budget.amountWon) : '예산 미설정'}`}
                aria-pressed={selectedDate === date}
                className={`calendar-day${selectedDate === date ? ' is-selected' : ''}${exactRule ? ' has-override' : ''}${date === today ? ' is-today' : ''}`}
                key={date}
                onClick={() => chooseDate(date)}
                type="button"
              >
                <span>{Number(date.slice(-2))}</span>
                <small>{budget.configured ? formatWon(budget.amountWon) : '미설정'}</small>
              </button>
            )
          })}
        </div>
        <div className="date-budget-editor">
          <div className="date-budget-summary">
            <strong>{selectedDate}</strong>
            <span>
              적용 예산: {selectedBudget.configured ? formatWon(selectedBudget.amountWon) : '예산 미설정'}
              {selectedBudget.configured && ` · ${budgetTypeLabel(selectedBudget.type)}`}
            </span>
          </div>
          <div className="budget-edit-row">
            <MoneyField
              id="date-budget"
              label="선택 날짜 예산"
              disabled={saving}
              onChange={setDateValue}
              value={dateValue}
            />
            <button
              className="button button-primary"
              disabled={saving || !dateValue}
              onClick={() =>
                onSave(
                  { kind: 'date', amountWon: Number(dateValue.replaceAll(',', '')) },
                  selectedDate,
                )
              }
              type="button"
            >
              날짜 예산 저장
            </button>
            {hasSelectedOverride && (
              <button
                className="button button-danger-quiet"
                disabled={saving}
                onClick={() => onDeleteDate(selectedDate)}
                type="button"
              >
                날짜 예산 삭제
              </button>
            )}
          </div>
          <p className="field-hint">
            오늘 날짜를 선택해 변경해도 오늘 정산에는 소급되지 않고 내일부터 적용됩니다.
          </p>
        </div>
      </section>
    </div>
  )
}

function latestAmount(
  rules: readonly BudgetRule[],
  kind: 'base' | 'weekday',
  weekday?: Weekday,
): number | undefined {
  return rules
    .filter(
      (rule): rule is Extract<BudgetRule, { kind: 'base' | 'weekday' }> => {
        if (rule.deletedAt || rule.kind !== kind) return false
        if (kind === 'weekday' && (rule.kind !== 'weekday' || rule.weekday !== weekday)) {
          return false
        }
        return true
      },
    )
    .sort((left, right) => right.effectiveFrom.localeCompare(left.effectiveFrom) || right.sequence - left.sequence)[0]
    ?.amountWon
}

function latestDateRule(rules: readonly BudgetRule[], date: DateKey): Extract<BudgetRule, { kind: 'date' }> | undefined {
  return rules
    .filter((rule): rule is Extract<BudgetRule, { kind: 'date' }> =>
      rule.kind === 'date' && rule.date === date && !rule.deletedAt,
    )
    .sort((left, right) => right.sequence - left.sequence)[0]
}

function monthDate(date: DateKey): string {
  return date.slice(0, 7)
}

function shiftMonth(month: string, offset: number): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const value = new Date(Date.UTC(year, monthNumber - 1 + offset, 1))
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}`
}

function monthGrid(month: string): (DateKey | null)[] {
  const [year, monthNumber] = month.split('-').map(Number)
  const firstDay = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay()
  const offset = (firstDay + 6) % 7
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  return [
    ...Array.from({ length: offset }, () => null),
    ...Array.from({ length }, (_, index) =>
      `${month}-${String(index + 1).padStart(2, '0')}`,
    ),
  ]
}

function monthLabel(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number)
  return `${year}년 ${monthNumber}월`
}

function budgetTypeLabel(type: string): string {
  return type === 'date' ? '특정 날짜' : type === 'weekday' ? '요일별' : '기본'
}
