import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createEmptyFinanceState } from '../domain/finance'
import type { BudgetRule, ExpenseRecord, SavingsLedgerEntry } from '../domain/models'
import { StatisticsScreen } from './StatisticsScreen'

describe('StatisticsScreen', () => {
  it('updates summary, comparisons, and charts from a single weekly/custom period selector', () => {
    const finance = createEmptyFinanceState()
    const budget: BudgetRule = {
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'base',
      amountWon: 10000,
      effectiveFrom: '2026-01-01',
      sequence: 0,
    }
    const occurredAt = '2026-03-03T12:00:00+09:00'
    const expense: ExpenseRecord = {
      id: '00000000-0000-4000-8000-000000000002',
      name: '테스트 점심',
      amountWon: 4000,
      occurredAt,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    }
    finance.budgetRules = [budget]
    finance.expenses = [expense]
    const deposit: SavingsLedgerEntry = {
      id: '00000000-0000-4000-8000-000000000003',
      kind: 'manual-deposit',
      amountWon: 1000,
      occurredAt,
      recordedAt: occurredAt,
      sequence: 0,
    }
    finance.savingsLedger = [deposit]
    render(<StatisticsScreen finance={finance} initialSection="overview" today="2026-03-04" />)

    expect(screen.getByText('2026-03-01 ~ 2026-03-31')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('통계 기간'), { target: { value: 'week' } })
    expect(screen.getByText('2026-03-02 ~ 2026-03-08')).toBeTruthy()
    expect(screen.getAllByText('4,000원').length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { name: '누적 저축 잔액 추이' })).toBeTruthy()
    expect(screen.getByRole('img', { name: '누적 저축 잔액 추이 그래프' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('통계 기간'), { target: { value: 'custom' } })
    fireEvent.change(screen.getByLabelText('사용자 지정 기간 시작일'), { target: { value: '2026-03-03' } })
    fireEvent.change(screen.getByLabelText('사용자 지정 기간 종료일'), { target: { value: '2026-03-03' } })
    expect(screen.getAllByText('2026-03-03').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '기간 비교 선택' }))
    expect(screen.getByLabelText('첫 번째 기간 시작일')).toBeTruthy()
    expect(screen.getByLabelText('두 번째 기간 종료일')).toBeTruthy()
  })

  it('opens the negative-balance analysis view with its own all-time filter', () => {
    render(<StatisticsScreen finance={createEmptyFinanceState()} initialSection="negative" today="2026-03-04" />)
    expect(screen.getByRole('heading', { name: '마이너스 잔액 분석' })).toBeTruthy()
    expect((screen.getByRole('combobox', { name: '분석 기간' }) as HTMLSelectElement).value).toBe('all')
    expect(screen.getByRole('heading', { name: '마이너스 분석 CSV 내보내기' })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'CSV 다운로드' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(screen.getByRole('combobox', { name: '분석 기간' }), { target: { value: 'week' } })
    expect(screen.getByText('2026-03-02 ~ 2026-03-08')).toBeTruthy()
  })
})
