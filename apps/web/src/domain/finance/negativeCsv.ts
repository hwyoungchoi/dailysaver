import type { NegativeBalanceAnalysis } from './analytics'
import { minusCauseLabel } from './analytics'

export type NegativeCsvField =
  | 'period'
  | 'occurrence-count'
  | 'negative-days'
  | 'longest-streak'
  | 'lowest-balance'
  | 'occurrence-date'
  | 'cause'
  | 'debit-amount'
  | 'recovery-date'
  | 'recovery-duration'
  | 'recovery-deposits'
  | 'recovery-balance'

const FIELD_LABELS: Record<NegativeCsvField, string> = {
  period: '분석 기간',
  'occurrence-count': '마이너스 발생 횟수',
  'negative-days': '마이너스 일수',
  'longest-streak': '최장 연속 마이너스 기간',
  'lowest-balance': '최저 잔액',
  'occurrence-date': '마이너스 발생 날짜',
  cause: '발생 원인',
  'debit-amount': '차감 금액',
  'recovery-date': '회복 날짜',
  'recovery-duration': '회복까지 걸린 기간',
  'recovery-deposits': '회복 입금액',
  'recovery-balance': '회복 후 잔액',
}

export const NEGATIVE_CSV_FIELDS = Object.keys(FIELD_LABELS) as NegativeCsvField[]

export function negativeCsvFieldLabel(field: NegativeCsvField): string {
  return FIELD_LABELS[field]
}

export function createNegativeAnalysisCsv(
  analysis: NegativeBalanceAnalysis,
  selectedFields: readonly NegativeCsvField[],
): string {
  const fields = new Set(selectedFields)
  const rows: string[][] = [['전체 분석 요약'], ['항목', '값']]
  const summary: [NegativeCsvField, string][] = [
    ['period', `${analysis.range.startDate} ~ ${analysis.range.endDate}`],
    ['occurrence-count', String(analysis.periodOccurrenceCount)],
    ['negative-days', String(analysis.periodNegativeDays)],
    ['longest-streak', String(analysis.periodLongestNegativeStreakDays)],
    ['lowest-balance', String(analysis.periodLowestBalanceWon)],
  ]
  for (const [field, value] of summary) {
    if (fields.has(field)) rows.push([FIELD_LABELS[field], value])
  }

  rows.push([], ['마이너스 발생 원인별 기록'])
  const occurrenceColumns: [NegativeCsvField, string][] = [
    ['occurrence-date', '마이너스 발생 날짜'],
    ['cause', '발생 원인'],
    ['debit-amount', '차감 금액'],
  ]
  const occurrenceHeaders = occurrenceColumns
    .filter(([field]) => fields.has(field))
    .map(([, label]) => label)
  if (fields.has('cause')) occurrenceHeaders.push('원인별 발생 횟수', '원인별 차감 합계', '전체 비중(%)')
  rows.push(occurrenceHeaders)
  for (const event of analysis.causeEvents) {
    const causeSummary = analysis.causes.find((item) => item.cause === event.cause)
    const values: string[] = []
    for (const [field] of occurrenceColumns) {
      if (!fields.has(field)) continue
      values.push(
        field === 'occurrence-date'
          ? event.date
          : field === 'cause'
            ? minusCauseLabel(event.cause)
            : String(event.debitAmountWon),
      )
    }
    if (fields.has('cause')) {
      values.push(
        String(causeSummary?.occurrenceCount ?? 0),
        String(causeSummary?.debitAmountWon ?? 0),
        String(causeSummary?.sharePercent ?? 0),
      )
    }
    rows.push(values)
  }

  rows.push([], ['마이너스 회복 기록'])
  const recoveryColumns: [NegativeCsvField, string][] = [
    ['occurrence-date', '마이너스 발생 날짜'],
    ['recovery-date', '회복 날짜'],
    ['recovery-duration', '회복까지 걸린 기간(일)'],
    ['recovery-deposits', '회복 입금액'],
    ['recovery-balance', '회복 후 잔액'],
  ]
  rows.push(
    recoveryColumns
      .filter(([field]) => fields.has(field))
      .map(([, label]) => label),
  )
  for (const episode of analysis.recoveries) {
    rows.push(
      recoveryColumns
        .filter(([field]) => fields.has(field))
        .map(([field]) => {
          if (field === 'occurrence-date') return episode.startDate
          if (field === 'recovery-date') return episode.recoveryDate ?? ''
          if (field === 'recovery-duration') return String(episode.durationDays)
          if (field === 'recovery-deposits') return String(episode.recoveryDepositsWon ?? 0)
          return String(episode.recoveryBalanceWon ?? 0)
        }),
    )
  }
  return `\uFEFF${rows.map((row) => row.map(escapeCsv).join(',')).join('\r\n')}\r\n`
}

function escapeCsv(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}
