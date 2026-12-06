import { useMemo, useState } from 'react'
import type {
  DateRange,
  NegativePeriodPreset,
  PeriodPreset,
  SavingsTrendPoint,
  StatisticsMetric,
} from '../domain/finance'
import {
  analyzeNegativeBalances,
  buildDailySavingsFlows,
  buildMonthlySavingsFlows,
  buildSavingsTrend,
  calculatePeriodStatistics,
  comparePeriodStatistics,
  createDateRange,
  dateRangeForPreset,
  kstDateKeyFromInstant,
  minusCauseLabel,
  previousPeriodRange,
} from '../domain/finance'
import type { DateKey } from '../domain/models'
import { formatWon } from '../lib/format'
import {
  createNegativeAnalysisCsv,
  NEGATIVE_CSV_FIELDS,
  negativeCsvFieldLabel,
} from '../domain/finance/negativeCsv'
import type { NegativeCsvField } from '../domain/finance/negativeCsv'
import type { FinanceState } from '../domain/finance'
import { externalRefundsInRange } from '../domain/finance/purchaseRefunds'

interface StatisticsScreenProps {
  finance: FinanceState
  initialSection: 'overview' | 'negative'
  today: DateKey
}

const periodOptions: { value: PeriodPreset; label: string }[] = [
  { value: 'day', label: '일간' },
  { value: 'week', label: '주간' },
  { value: 'month', label: '월간' },
  { value: 'year', label: '연간' },
  { value: 'custom', label: '사용자 지정' },
]
const negativeOptions: { value: NegativePeriodPreset; label: string }[] = [
  { value: 'all', label: '전체 기간' },
  ...periodOptions,
]
const metricLabels: Record<StatisticsMetric, string> = {
  totalExpensesWon: '총지출',
  totalSavingsWon: '총저축',
  averageExpensesWon: '평균 지출',
  withinBudgetDays: '예산 내 사용일',
  overBudgetDays: '예산 초과일',
  closingBalanceWon: '기간 종료 누적 잔액',
}
const allCsvFields: NegativeCsvField[] = [...NEGATIVE_CSV_FIELDS]

export function StatisticsScreen({ finance, initialSection, today }: StatisticsScreenProps) {
  const [section, setSection] = useState<'overview' | 'negative'>(initialSection)
  const [preset, setPreset] = useState<PeriodPreset>('month')
  const initialMonth = dateRangeForPreset('month', today)
  const [customRange, setCustomRange] = useState<DateRange>(initialMonth)
  const [firstCompareRange, setFirstCompareRange] = useState<DateRange>(initialMonth)
  const [secondCompareRange, setSecondCompareRange] = useState<DateRange>(() =>
    previousPeriodRange('month', initialMonth),
  )
  const [compareExpanded, setCompareExpanded] = useState(false)
  const [negativePreset, setNegativePreset] = useState<NegativePeriodPreset>('all')
  const [negativeCustomRange, setNegativeCustomRange] = useState<DateRange>({
    startDate: today,
    endDate: today,
  })
  const [csvScope, setCsvScope] = useState<'selected' | 'all'>('selected')
  const [csvFields, setCsvFields] = useState<NegativeCsvField[]>(allCsvFields)

  const selectedRange = useMemo(
    () => dateRangeForPreset(preset, today, customRange),
    [preset, today, customRange],
  )
  const previousRange = useMemo(
    () => previousPeriodRange(preset, selectedRange),
    [preset, selectedRange],
  )
  const stats = useMemo(
    () => calculatePeriodStatistics(finance, selectedRange),
    [finance, selectedRange],
  )
  const priorStats = useMemo(
    () => calculatePeriodStatistics(finance, previousRange),
    [finance, previousRange],
  )
  const automaticComparison = comparePeriodStatistics(stats, priorStats)
  const firstComparison = useMemo(
    () => calculatePeriodStatistics(finance, firstCompareRange),
    [finance, firstCompareRange],
  )
  const secondComparison = useMemo(
    () => calculatePeriodStatistics(finance, secondCompareRange),
    [finance, secondCompareRange],
  )
  const directComparison = comparePeriodStatistics(firstComparison, secondComparison)
  const negativeRange = useMemo(
    () => getNegativeRange(negativePreset, today, negativeCustomRange, finance),
    [negativePreset, today, negativeCustomRange, finance],
  )
  const negativeAnalysis = useMemo(
    () => analyzeNegativeBalances(finance.savingsLedger, negativeRange, today),
    [finance.savingsLedger, negativeRange, today],
  )
  const trend = useMemo(
    () => buildSavingsTrend(finance.savingsLedger, selectedRange),
    [finance.savingsLedger, selectedRange],
  )
  const negativeTrend = useMemo(
    () => buildSavingsTrend(finance.savingsLedger, negativeRange),
    [finance.savingsLedger, negativeRange],
  )
  const dailyFlows = useMemo(
    () => buildDailySavingsFlows(finance.savingsLedger, selectedRange),
    [finance.savingsLedger, selectedRange],
  )
  const monthlyFlows = useMemo(
    () => buildMonthlySavingsFlows(finance.savingsLedger, selectedRange),
    [finance.savingsLedger, selectedRange],
  )

  function setCustomDate(field: 'startDate' | 'endDate', value: DateKey) {
    setCustomRange((range) => updateDateRange(range, field, value))
  }

  function setNegativeCustomDate(field: 'startDate' | 'endDate', value: DateKey) {
    setNegativeCustomRange((range) => updateDateRange(range, field, value))
  }

  function downloadCsv() {
    const exportRange = csvScope === 'all'
      ? getNegativeRange('all', today, negativeCustomRange, finance)
      : negativeRange
    const exportAnalysis = analyzeNegativeBalances(finance.savingsLedger, exportRange, today)
    const csv = createNegativeAnalysisCsv(exportAnalysis, csvFields)
    const objectUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = `haru-negative-analysis-${exportRange.startDate}-${exportRange.endDate}.csv`
    link.click()
    URL.revokeObjectURL(objectUrl)
  }

  return (
    <div className="screen-stack statistics-screen">
      <div aria-label="통계 보기" className="view-switch" role="tablist">
        <button
          aria-selected={section === 'overview'}
          className={section === 'overview' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => setSection('overview')}
          role="tab"
          type="button"
        >
          기간 통계
        </button>
        <button
          aria-selected={section === 'negative'}
          className={section === 'negative' ? 'tab-button is-active' : 'tab-button'}
          onClick={() => setSection('negative')}
          role="tab"
          type="button"
        >
          마이너스 분석
        </button>
      </div>
      {section === 'overview' ? (
        <div className="screen-stack">
          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>통계 기간</h2>
                <p>한 기간 선택이 아래 요약과 모든 그래프에 적용됩니다.</p>
              </div>
            </div>
            <PeriodSelector
              customRange={customRange}
              onPresetChange={setPreset}
              onRangeChange={setCustomDate}
              preset={preset}
            />
            <p className="statistics-range-label">{selectedRange.startDate} ~ {selectedRange.endDate}</p>
          </section>

          <section className="statistics-metric-grid" aria-label="기간 요약">
            {STAT_METRICS.map((metric) => (
              <MetricCard
                comparison={automaticComparison[metric]}
                key={metric}
                label={metricLabels[metric]}
                metric={metric}
                value={stats[metric]}
              />
            ))}
            <article className="panel statistics-metric-card">
              <span>예산 미설정일</span>
              <strong>{stats.unconfiguredDays}일</strong>
              <small>예산 내 사용일과 초과일에서 제외</small>
            </article>
          </section>

          <section className="panel section-panel" aria-label="외부 환불 통계">
            <h2>외부 환불 실제 수령액</h2>
            <strong>{formatWon(externalRefundsInRange(finance.savingsLedger, selectedRange.startDate, selectedRange.endDate))}</strong>
            <p>수령일 기준이며 미수령 예정액은 포함하지 않습니다.</p>
          </section>

          <ComparisonTable
            comparison={automaticComparison}
            currentLabel={describeRange(selectedRange)}
            previousLabel={describeRange(previousRange)}
            title="이전 기간 자동 비교"
          />

          <section className="panel section-panel chart-panel">
            <div className="section-title">
              <div>
                <h2>누적 저축 잔액 추이</h2>
                <p>기간 시작 전 잔액에서 거래별 잔액을 시간순으로 반영했어요.</p>
              </div>
              <div className="chart-legend">
                <span><i className="legend-dot legend-balance" /> 잔액</span>
                <span><i className="legend-dot legend-negative" /> 마이너스</span>
              </div>
            </div>
            {hasTrendData(trend) ? (
              <BalanceLineChart points={trend} range={selectedRange} />
            ) : <ChartEmpty />}
          </section>

          <section className="panel section-panel chart-panel">
            <div className="section-title">
              <div>
                <h2>일별 저축액</h2>
                <p>하루 잔여 예산 저축, 기타 입금, 차감액을 구분합니다.</p>
              </div>
            </div>
            {dailyFlows.length > 0 && dailyFlows.some((item) =>
              item.dailySurplusWon || item.otherDepositsWon || item.withdrawalsWon,
            ) ? <DailyFlowChart data={dailyFlows} /> : <ChartEmpty />}
          </section>

          <section className="panel section-panel chart-panel">
            <div className="section-title">
              <div>
                <h2>월별 저축액</h2>
                <p>선택 기간의 실제 저축 입금 합계입니다.</p>
              </div>
            </div>
            {monthlyFlows.some((item) => item.depositsWon > 0)
              ? <MonthlyFlowChart data={monthlyFlows} />
              : <ChartEmpty />}
          </section>

          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>두 기간 직접 비교</h2>
                <p>각 기간 길이가 달라도 선택한 실제 기간별로 계산합니다.</p>
              </div>
              <button
                aria-expanded={compareExpanded}
                className="button button-secondary"
                onClick={() => setCompareExpanded((expanded) => !expanded)}
                type="button"
              >
                {compareExpanded ? '비교 접기' : '기간 비교 선택'}
              </button>
            </div>
            {compareExpanded && (
              <div className="direct-comparison">
                <DateRangeFields
                  label="첫 번째 기간"
                  onChange={(field, value) => setFirstCompareRange((range) => updateDateRange(range, field, value))}
                  range={firstCompareRange}
                />
                <DateRangeFields
                  label="두 번째 기간"
                  onChange={(field, value) => setSecondCompareRange((range) => updateDateRange(range, field, value))}
                  range={secondCompareRange}
                />
                <ComparisonTable
                  comparison={directComparison}
                  currentLabel={describeRange(firstCompareRange)}
                  previousLabel={describeRange(secondCompareRange)}
                  title="선택 기간 비교"
                />
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="screen-stack">
          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>마이너스 잔액 분석</h2>
                <p>거래가 기록된 순서로 잔액이 음수가 된 시점과 회복을 분석합니다.</p>
              </div>
            </div>
            <NegativePeriodSelector
              customRange={negativeCustomRange}
              onPresetChange={setNegativePreset}
              onRangeChange={setNegativeCustomDate}
              preset={negativePreset}
            />
            <p className="statistics-range-label">{negativeRange.startDate} ~ {negativeRange.endDate}</p>
          </section>

          <section className="negative-summary-grid" aria-label="마이너스 잔액 요약">
            <NegativeMetric label="현재 저축 잔액" value={formatWon(negativeAnalysis.currentBalanceWon)} negative={negativeAnalysis.currentBalanceWon < 0} />
            <NegativeMetric label="현재 부족 금액" value={formatWon(negativeAnalysis.currentShortageWon)} negative={negativeAnalysis.currentShortageWon > 0} />
            <NegativeMetric label="전체 마이너스 발생" value={`${negativeAnalysis.allTimeOccurrenceCount}회`} />
            <NegativeMetric label="전체 마이너스 일수" value={`${negativeAnalysis.allTimeNegativeDays}일`} />
            <NegativeMetric label="최장 연속 마이너스" value={`${negativeAnalysis.longestNegativeStreakDays}일`} />
            <NegativeMetric label="선택 기간 최저 잔액" value={formatWon(negativeAnalysis.periodLowestBalanceWon)} negative={negativeAnalysis.periodLowestBalanceWon < 0} />
            <NegativeMetric label="역대 최저 잔액" value={formatWon(negativeAnalysis.allTimeLowestBalanceWon)} negative={negativeAnalysis.allTimeLowestBalanceWon < 0} />
          </section>

          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>발생 원인</h2>
                <p>마이너스에 진입하거나 마이너스 잔액을 더 낮춘 차감 거래 기준입니다.</p>
              </div>
            </div>
            {negativeAnalysis.causes.length ? (
              <div className="cause-list">
                {negativeAnalysis.causes.map((item) => (
                  <div className="cause-row" key={item.cause}>
                    <span>{minusCauseLabel(item.cause)}</span>
                    <strong>{item.occurrenceCount}회</strong>
                    <strong>{formatWon(item.debitAmountWon)}</strong>
                    <span>{item.sharePercent.toFixed(1)}%</span>
                  </div>
                ))}
              </div>
            ) : <p className="muted-copy">선택 기간에 마이너스가 발생하지 않았어요.</p>}
          </section>

          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>마이너스 발생 및 회복</h2>
                <p>마이너스 진입과 회복 시점을 누적 잔액 그래프에서 함께 확인해요.</p>
              </div>
            </div>
            {negativeTrend.some((point) => point.balanceWon < 0) ? (
              <BalanceLineChart points={negativeTrend} range={negativeRange} />
            ) : <ChartEmpty />}
            {negativeAnalysis.occurrences.length ? (
              <div className="episode-table-wrap">
                <table className="episode-table">
                  <thead><tr><th>발생일</th><th>원인</th><th>차감액</th><th>회복일</th><th>소요</th><th>회복 입금</th><th>회복 후</th></tr></thead>
                  <tbody>
                    {negativeAnalysis.occurrences.map((episode, index) => (
                      <tr key={`${episode.startAt}-${index}`}>
                        <td>{episode.startDate}</td>
                        <td>{minusCauseLabel(episode.cause)}</td>
                        <td>{formatWon(episode.debitAmountWon)}</td>
                        <td>{episode.recoveryDate ?? '진행 중'}</td>
                        <td>{episode.durationDays}일</td>
                        <td>{episode.isRecovered ? formatWon(episode.recoveryDepositsWon ?? 0) : '—'}</td>
                        <td>{episode.isRecovered ? formatWon(episode.recoveryBalanceWon ?? 0) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="muted-copy">선택 기간에 마이너스 발생 기록이 없어요.</p>}
          </section>

          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>선택 기간 회복 기록</h2>
                <p>선택 기간에 0원 이상으로 돌아온 기록입니다.</p>
              </div>
            </div>
            {negativeAnalysis.recoveries.length > 0 ? (
              <div className="episode-table-wrap">
                <table className="episode-table">
                  <thead><tr><th>마이너스 시작일</th><th>회복 날짜</th><th>소요 기간</th><th>회복 입금액</th><th>회복 직후 잔액</th></tr></thead>
                  <tbody>
                    {negativeAnalysis.recoveries.map((episode, index) => (
                      <tr key={`${episode.startAt}-${index}`}>
                        <td>{episode.startDate}</td>
                        <td>{episode.recoveryDate}</td>
                        <td>{episode.durationDays}일</td>
                        <td>{formatWon(episode.recoveryDepositsWon ?? 0)}</td>
                        <td>{formatWon(episode.recoveryBalanceWon ?? 0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="muted-copy">선택 기간에 잔액 회복 기록이 없어요.</p>}
          </section>

          <section className="panel section-panel">
            <div className="section-title">
              <div>
                <h2>마이너스 분석 CSV 내보내기</h2>
                <p>선택한 항목을 한글 UTF-8 BOM CSV로 저장합니다.</p>
              </div>
            </div>
            <div className="csv-export-controls">
              <label className="field" htmlFor="csv-scope">
                <span>내보내기 기간</span>
                <select id="csv-scope" onChange={(event) => setCsvScope(event.target.value as typeof csvScope)} value={csvScope}>
                  <option value="selected">현재 선택된 기간</option>
                  <option value="all">전체 기간</option>
                </select>
              </label>
              <div className="csv-fields">
                {NEGATIVE_CSV_FIELDS.map((field) => (
                  <label className="checkbox-field" key={field}>
                    <input
                      checked={csvFields.includes(field)}
                      onChange={(event) => setCsvFields((current) =>
                        event.target.checked
                          ? [...current, field]
                          : current.filter((value) => value !== field),
                      )}
                      type="checkbox"
                    />
                    {negativeCsvFieldLabel(field)}
                  </label>
                ))}
              </div>
              <button className="button button-primary" disabled={csvFields.length === 0} onClick={downloadCsv} type="button">
                CSV 다운로드
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}

function PeriodSelector({
  customRange,
  onPresetChange,
  onRangeChange,
  preset,
}: {
  customRange: DateRange
  onPresetChange: (preset: PeriodPreset) => void
  onRangeChange: (field: 'startDate' | 'endDate', value: DateKey) => void
  preset: PeriodPreset
}) {
  return (
    <div className="period-selector">
      <label className="field" htmlFor="statistics-period">
        <span>통계 기간</span>
        <select id="statistics-period" onChange={(event) => onPresetChange(event.target.value as PeriodPreset)} value={preset}>
          {periodOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      {preset === 'custom' && (
        <DateRangeFields label="사용자 지정 기간" onChange={onRangeChange} range={customRange} />
      )}
    </div>
  )
}

function NegativePeriodSelector({
  customRange,
  onPresetChange,
  onRangeChange,
  preset,
}: {
  customRange: DateRange
  onPresetChange: (preset: NegativePeriodPreset) => void
  onRangeChange: (field: 'startDate' | 'endDate', value: DateKey) => void
  preset: NegativePeriodPreset
}) {
  return (
    <div className="period-selector">
      <label className="field" htmlFor="negative-period">
        <span>분석 기간</span>
        <select id="negative-period" onChange={(event) => onPresetChange(event.target.value as NegativePeriodPreset)} value={preset}>
          {negativeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      {preset === 'custom' && <DateRangeFields label="마이너스 분석 사용자 지정 기간" onChange={onRangeChange} range={customRange} />}
    </div>
  )
}

function DateRangeFields({
  label,
  onChange,
  range,
}: {
  label: string
  onChange: (field: 'startDate' | 'endDate', value: DateKey) => void
  range: DateRange
}) {
  return (
    <fieldset className="date-range-fields">
      <legend>{label}</legend>
      <label className="field">
        <span>시작일</span>
        <input aria-label={`${label} 시작일`} onChange={(event) => onChange('startDate', event.target.value)} type="date" value={range.startDate} />
      </label>
      <label className="field">
        <span>종료일</span>
        <input aria-label={`${label} 종료일`} onChange={(event) => onChange('endDate', event.target.value)} type="date" value={range.endDate} />
      </label>
      {range.startDate > range.endDate && <span className="form-error">시작일은 종료일보다 늦을 수 없어요.</span>}
    </fieldset>
  )
}

function MetricCard({
  comparison,
  label,
  metric,
  value,
}: {
  comparison: { difference: number; changeRatePercent: number | null }
  label: string
  metric: StatisticsMetric
  value: number
}) {
  const amountMetric = metric.endsWith('Won')
  const unfavorableWhenPositive = metric === 'totalExpensesWon' || metric === 'averageExpensesWon' || metric === 'overBudgetDays'
  const changeIsGood = comparison.difference === 0
    ? undefined
    : unfavorableWhenPositive
      ? comparison.difference < 0
      : comparison.difference > 0
  return (
    <article className="panel statistics-metric-card">
      <span>{label}</span>
      <strong>{amountMetric ? formatWon(value) : `${value}일`}</strong>
      <small className={changeIsGood === undefined ? '' : changeIsGood ? 'credit-text' : 'negative-amount'}>
        이전 기간 대비 {formatDifference(comparison.difference, amountMetric)}
        {' · '}{formatRate(comparison.changeRatePercent)}
      </small>
    </article>
  )
}

function ComparisonTable({
  comparison,
  currentLabel,
  previousLabel,
  title,
}: {
  comparison: ReturnType<typeof comparePeriodStatistics>
  currentLabel: string
  previousLabel: string
  title: string
}) {
  return (
    <section className="panel section-panel comparison-panel">
      <div className="section-title">
        <div>
          <h2>{title}</h2>
          <p>비교 기준: {currentLabel} · {previousLabel}</p>
        </div>
      </div>
      <div className="comparison-table-wrap">
        <table className="comparison-table">
          <thead><tr><th>항목</th><th>현재 기간</th><th>비교 기간</th><th>차이</th><th>변화율</th></tr></thead>
          <tbody>
            {STAT_METRICS.map((metric) => (
              <tr key={metric}>
                <th scope="row">{metricLabels[metric]}</th>
                <td>{formatMetricValue(metric, comparison[metric].current)}</td>
                <td>{formatMetricValue(metric, comparison[metric].previous)}</td>
                <td className={comparisonTone(metric, comparison[metric].difference)}>
                  {formatDifference(comparison[metric].difference, metric.endsWith('Won'))}
                </td>
                <td className={comparisonTone(metric, comparison[metric].difference)}>
                  {formatRate(comparison[metric].changeRatePercent)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function NegativeMetric({ label, value, negative = false }: { label: string; value: string; negative?: boolean }) {
  return (
    <article className={`panel negative-metric${negative ? ' is-negative' : ''}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </article>
  )
}

function BalanceLineChart({ points, range }: { points: SavingsTrendPoint[]; range: DateRange }) {
  const width = 800
  const height = 270
  const margin = { top: 20, right: 24, bottom: 42, left: 90 }
  const plotWidth = width - margin.left - margin.right
  const plotHeight = height - margin.top - margin.bottom
  const start = Date.parse(`${range.startDate}T00:00:00+09:00`)
  const end = Date.parse(`${shiftEnd(range.endDate)}T00:00:00+09:00`)
  const values = points.map((point) => point.balanceWon)
  const min = Math.min(0, ...values)
  const max = Math.max(0, ...values)
  const spread = Math.max(max - min, 1)
  const lower = min < 0 ? min - spread * 0.08 : 0
  const upper = max > 0 ? max + spread * 0.08 : spread
  const x = (instant: string) => margin.left + ((Date.parse(instant) - start) / Math.max(end - start, 1)) * plotWidth
  const y = (value: number) => margin.top + ((upper - value) / (upper - lower)) * plotHeight
  const linePath = points.map((point, index) => `${index ? 'L' : 'M'}${x(point.instant).toFixed(2)},${y(point.balanceWon).toFixed(2)}`).join(' ')
  const negativeSegments = points.slice(1).map((point, index) => {
    const previous = points[index]
    if (previous.balanceWon < 0 && point.balanceWon < 0) {
      return `M${x(previous.instant)},${y(previous.balanceWon)} L${x(point.instant)},${y(point.balanceWon)}`
    }
    if (previous.balanceWon < 0 && point.balanceWon >= 0) {
      const ratio = -previous.balanceWon / (point.balanceWon - previous.balanceWon)
      const crossX = x(previous.instant) + (x(point.instant) - x(previous.instant)) * ratio
      return `M${x(previous.instant)},${y(previous.balanceWon)} L${crossX},${y(0)}`
    }
    if (previous.balanceWon >= 0 && point.balanceWon < 0) {
      const ratio = previous.balanceWon / (previous.balanceWon - point.balanceWon)
      const crossX = x(previous.instant) + (x(point.instant) - x(previous.instant)) * ratio
      return `M${crossX},${y(0)} L${x(point.instant)},${y(point.balanceWon)}`
    }
    return ''
  }).filter(Boolean)
  const labels = unique([range.startDate, points[Math.floor(points.length / 2)]?.date ?? range.startDate, range.endDate])
  const datePosition = (date: DateKey) => margin.left + ((Date.parse(`${date}T12:00:00+09:00`) - start) / Math.max(end - start, 1)) * plotWidth
  const tickValues = uniqueNumbers([upper, ...(lower < 0 && upper > 0 ? [0] : []), lower])

  return (
    <div className="chart-scroller">
      <svg aria-label="누적 저축 잔액 추이 그래프" className="finance-chart" role="img" viewBox={`0 0 ${width} ${height}`}>
        {tickValues.map((value) => (
          <g key={value}>
            <line className={value === 0 ? 'chart-zero-line' : 'chart-grid-line'} x1={margin.left} x2={width - margin.right} y1={y(value)} y2={y(value)} />
            <text className="chart-axis-label" textAnchor="end" x={margin.left - 10} y={y(value) + 4}>{formatAxisWon(Math.round(value))}</text>
          </g>
        ))}
        <path className="chart-line" d={linePath} />
        {negativeSegments.map((path, index) => <path className="chart-line-negative" d={path} key={`negative-${index}`} />)}
        {points.filter((point) => point.transition).map((point, index) => (
          <circle
            className={point.transition === 'negative-start' ? 'chart-marker-negative' : 'chart-marker-recovery'}
            cx={x(point.instant)}
            cy={y(point.balanceWon)}
            key={`${point.instant}-${index}`}
            r="5"
          >
            <title>{`${point.date} ${point.transition === 'negative-start' ? '마이너스 진입' : '마이너스 회복'} · ${formatWon(point.balanceWon)}`}</title>
          </circle>
        ))}
        {points.filter((point) => point.transaction).map((point, index) => (
          <circle className="chart-transaction-point" cx={x(point.instant)} cy={y(point.balanceWon)} key={`${point.transaction?.id}-${index}`} r="2.5">
            <title>{`${point.date} ${formatWon(point.balanceWon)} · ${point.transaction?.kind}`}</title>
          </circle>
        ))}
        {labels.map((date) => <text className="chart-axis-label" key={date} textAnchor="middle" x={datePosition(date)} y={height - 12}>{date}</text>)}
      </svg>
    </div>
  )
}

function DailyFlowChart({ data }: { data: ReturnType<typeof buildDailySavingsFlows> }) {
  const width = 800
  const height = 250
  const margin = { top: 18, right: 20, bottom: 42, left: 82 }
  const plotWidth = width - margin.left - margin.right
  const plotHeight = height - margin.top - margin.bottom
  const maxPositive = Math.max(1, ...data.map((item) => item.dailySurplusWon + item.otherDepositsWon))
  const maxNegative = Math.max(1, ...data.map((item) => item.withdrawalsWon))
  const zeroY = margin.top + (maxPositive / (maxPositive + maxNegative)) * plotHeight
  const barWidth = Math.max(1, Math.min(18, plotWidth / data.length * 0.55))
  const xStep = plotWidth / data.length
  const scale = plotHeight / (maxPositive + maxNegative)
  const labelIndexes = new Set([0, Math.floor((data.length - 1) / 2), data.length - 1])
  return (
    <div className="chart-scroller">
      <svg aria-label="일별 저축액 그래프" className="finance-chart" role="img" viewBox={`0 0 ${width} ${height}`}>
        <line className="chart-zero-line" x1={margin.left} x2={width - margin.right} y1={zeroY} y2={zeroY} />
        <text className="chart-axis-label" textAnchor="end" x={margin.left - 8} y={margin.top + 5}>+{formatAxisWon(maxPositive)}</text>
        <text className="chart-axis-label" textAnchor="end" x={margin.left - 8} y={height - margin.bottom}>−{formatAxisWon(maxNegative)}</text>
        {data.map((item, index) => {
          const center = margin.left + xStep * (index + 0.5)
          const surplusHeight = item.dailySurplusWon * scale
          const otherHeight = item.otherDepositsWon * scale
          const withdrawalHeight = item.withdrawalsWon * scale
          return (
            <g key={item.date}>
              <rect className="bar-surplus" height={surplusHeight} width={barWidth} x={center - barWidth / 2} y={zeroY - surplusHeight}>
                <title>{`${item.date} 하루 잔여 예산 저축 ${formatWon(item.dailySurplusWon)}`}</title>
              </rect>
              <rect className="bar-deposit" height={otherHeight} width={barWidth} x={center - barWidth / 2} y={zeroY - surplusHeight - otherHeight}>
                <title>{`${item.date} 기타 입금 ${formatWon(item.otherDepositsWon)}`}</title>
              </rect>
              <rect className="bar-withdrawal" height={withdrawalHeight} width={barWidth} x={center - barWidth / 2} y={zeroY}>
                <title>{`${item.date} 차감 ${formatWon(item.withdrawalsWon)}`}</title>
              </rect>
              {labelIndexes.has(index) && <text className="chart-axis-label" textAnchor="middle" x={center} y={height - 12}>{item.date.slice(5)}</text>}
            </g>
          )
        })}
      </svg>
      <ChartLegend entries={[['bar-surplus', '하루 잔여 예산 저축'], ['bar-deposit', '기타 입금'], ['bar-withdrawal', '저축 차감']]} />
    </div>
  )
}

function MonthlyFlowChart({ data }: { data: ReturnType<typeof buildMonthlySavingsFlows> }) {
  const width = 800
  const height = 250
  const margin = { top: 18, right: 20, bottom: 42, left: 82 }
  const plotWidth = width - margin.left - margin.right
  const plotHeight = height - margin.top - margin.bottom
  const maximum = Math.max(1, ...data.map((item) => item.depositsWon))
  const barWidth = Math.max(8, Math.min(40, plotWidth / data.length * 0.55))
  const xStep = plotWidth / data.length
  return (
    <div className="chart-scroller">
      <svg aria-label="월별 저축 입금 그래프" className="finance-chart" role="img" viewBox={`0 0 ${width} ${height}`}>
        <line className="chart-zero-line" x1={margin.left} x2={width - margin.right} y1={height - margin.bottom} y2={height - margin.bottom} />
        <text className="chart-axis-label" textAnchor="end" x={margin.left - 8} y={margin.top + 5}>{formatAxisWon(maximum)}</text>
        {data.map((item, index) => {
          const barHeight = (item.depositsWon / maximum) * plotHeight
          const x = margin.left + xStep * (index + 0.5) - barWidth / 2
          return (
            <g key={item.month}>
              <rect className="bar-deposit" height={barHeight} width={barWidth} x={x} y={height - margin.bottom - barHeight}>
                <title>{`${item.month} 입금 ${formatWon(item.depositsWon)}`}</title>
              </rect>
              <text className="chart-axis-label" textAnchor="middle" x={x + barWidth / 2} y={height - 12}>{item.month}</text>
            </g>
          )
        })}
      </svg>
      <ChartLegend entries={[['bar-deposit', '월별 저축 입금']]} />
    </div>
  )
}

function ChartLegend({ entries }: { entries: [string, string][] }) {
  return (
    <div className="chart-legend">
      {entries.map(([className, label]) => <span key={className}><i className={`legend-dot ${className}`} />{label}</span>)}
    </div>
  )
}

function ChartEmpty() {
  return <div className="chart-empty">선택한 기간에 표시할 저축 거래가 없어요.</div>
}

const STAT_METRICS: StatisticsMetric[] = [
  'totalExpensesWon',
  'totalSavingsWon',
  'averageExpensesWon',
  'withinBudgetDays',
  'overBudgetDays',
  'closingBalanceWon',
]

function getNegativeRange(
  preset: NegativePeriodPreset,
  today: DateKey,
  customRange: DateRange,
  finance: FinanceState,
): DateRange {
  if (preset === 'all') {
    const firstLedgerDate = finance.savingsLedger
      .map((entry) => kstDateKeyFromInstant(entry.occurredAt))
      .sort()[0]
    return createDateRange(
      firstLedgerDate && firstLedgerDate < today ? firstLedgerDate : today,
      today,
    )
  }
  return dateRangeForPreset(preset, today, customRange)
}

function updateDateRange(
  range: DateRange,
  field: 'startDate' | 'endDate',
  value: DateKey,
): DateRange {
  if (field === 'startDate') {
    return { startDate: value, endDate: range.endDate < value ? value : range.endDate }
  }
  return { startDate: range.startDate > value ? value : range.startDate, endDate: value }
}

function describeRange(range: DateRange): string {
  return range.startDate === range.endDate
    ? range.startDate
    : `${range.startDate} ~ ${range.endDate}`
}

function formatMetricValue(metric: StatisticsMetric, value: number): string {
  return metric.endsWith('Won') ? formatWon(value) : `${value}일`
}

function formatDifference(value: number, money: boolean): string {
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  return `${sign}${money ? formatWon(Math.abs(value)) : `${Math.abs(value)}일`}`
}

function formatRate(value: number | null): string {
  return value === null ? '계산 불가' : `${value > 0 ? '+' : ''}${value.toFixed(1)}%`
}

function comparisonTone(metric: StatisticsMetric, difference: number): string {
  if (difference === 0) return ''
  const isUnfavorable =
    metric === 'totalExpensesWon' ||
    metric === 'averageExpensesWon' ||
    metric === 'overBudgetDays'
  return (isUnfavorable ? difference > 0 : difference < 0)
    ? 'negative-amount'
    : 'credit-text'
}

function formatAxisWon(value: number): string {
  const absolute = Math.abs(value)
  if (absolute < 1_000_000) return formatWon(value)
  return `${new Intl.NumberFormat('ko-KR', {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value)}원`
}

function shiftEnd(date: DateKey): DateKey {
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)]
}

function uniqueNumbers(values: number[]): number[] {
  return unique(values.map((value) => Math.round(value)))
}

function hasTrendData(points: SavingsTrendPoint[]): boolean {
  return points[0]?.balanceWon !== 0 || points.some((point) => point.transaction !== undefined)
}
