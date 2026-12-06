import { describe, expect, it } from 'vitest'
import { oneKstCalendarYearAfter } from './dates'

describe('KST deletion retention dates', () => {
  it('preserves the KST wall-clock time when adding one calendar year', () => {
    expect(oneKstCalendarYearAfter('2025-03-10T00:15:30+09:00'))
      .toBe('2026-03-09T15:15:30.000Z')
  })

  it('clamps a leap-day deletion to the last day of February next year', () => {
    expect(oneKstCalendarYearAfter('2024-02-29T23:59:00+09:00'))
      .toBe('2025-02-28T14:59:00.000Z')
  })
})
