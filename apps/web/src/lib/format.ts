import type { DateKey, IsoDateTime } from '../domain/models'
import { kstDateKeyFromInstant } from '../domain/finance'

const wonFormatter = new Intl.NumberFormat('ko-KR')

export function formatWon(amountWon: number): string {
  return `${wonFormatter.format(amountWon)}원`
}

export function formatNumberInput(value: string): string {
  const digits = value.replace(/\D/g, '')
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function parseWonInput(value: string): number {
  return Number(value.replaceAll(',', ''))
}

export function currentKstDate(): DateKey {
  return kstDateKeyFromInstant(new Date().toISOString())
}

export function nowIsoDateTime(): IsoDateTime {
  return new Date().toISOString()
}

export function dateAtKstNoon(date: DateKey): IsoDateTime {
  return `${date}T12:00:00+09:00`
}

export function formatKoreanDate(date: DateKey): string {
  return new Intl.DateTimeFormat('ko-KR', {
    dateStyle: 'full',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`))
}

export function formatKoreanDateTime(value: IsoDateTime): string {
  return new Intl.DateTimeFormat('ko-KR', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Seoul',
  }).format(new Date(value))
}

export function weekdayLabel(date: DateKey): string {
  return new Intl.DateTimeFormat('ko-KR', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`))
}
