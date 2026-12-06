import type { DateKey, IsoDateTime, Weekday } from '../models'

const KST_OFFSET_MILLISECONDS = 9 * 60 * 60 * 1000
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const ZONED_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

export function assertDateKey(value: string): asserts value is DateKey {
  if (!DATE_KEY_PATTERN.test(value) || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value) {
    throw new RangeError(`Invalid calendar date: ${value}`)
  }
}

export function assertZonedDateTime(value: string): asserts value is IsoDateTime {
  if (!ZONED_DATETIME_PATTERN.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new RangeError(`Expected an ISO date-time with a timezone: ${value}`)
  }
}

export function kstDateKeyFromInstant(value: IsoDateTime): DateKey {
  assertZonedDateTime(value)
  return new Date(Date.parse(value) + KST_OFFSET_MILLISECONDS)
    .toISOString()
    .slice(0, 10)
}

export function kstMidnight(date: DateKey): IsoDateTime {
  assertDateKey(date)
  return `${date}T00:00:00+09:00`
}

export function oneKstCalendarYearAfter(value: IsoDateTime): IsoDateTime {
  assertZonedDateTime(value)
  const kst = new Date(Date.parse(value) + KST_OFFSET_MILLISECONDS)
  const year = kst.getUTCFullYear() + 1
  const month = kst.getUTCMonth()
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const day = Math.min(kst.getUTCDate(), lastDay)
  const nextKst = Date.UTC(
    year,
    month,
    day,
    kst.getUTCHours(),
    kst.getUTCMinutes(),
    kst.getUTCSeconds(),
    kst.getUTCMilliseconds(),
  )
  return new Date(nextKst - KST_OFFSET_MILLISECONDS).toISOString()
}

export function nextDateKey(date: DateKey): DateKey {
  assertDateKey(date)
  const next = new Date(`${date}T00:00:00.000Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

export function previousDateKey(date: DateKey): DateKey {
  assertDateKey(date)
  const previous = new Date(`${date}T00:00:00.000Z`)
  previous.setUTCDate(previous.getUTCDate() - 1)
  return previous.toISOString().slice(0, 10)
}

export function weekdayForDate(date: DateKey): Weekday {
  assertDateKey(date)
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay()
  return (day === 0 ? 7 : day) as Weekday
}
