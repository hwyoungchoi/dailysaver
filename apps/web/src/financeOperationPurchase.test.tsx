import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('purchase operation UI', () => {
  it('records purchase, partial refund and cancellation with completed operation records', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    fireEvent.change(await screen.findByLabelText('구매 항목명'), { target: { value: '작업 연결 구매' } })
    fireEvent.change(screen.getByLabelText('구매 금액'), { target: { value: '10000' } })
    fireEvent.change(screen.getByLabelText('외부 결제 금액'), { target: { value: '4000' } })
    fireEvent.click(screen.getByRole('button', { name: '구매 확인' }))
    const confirmation = document.querySelector('.inline-confirm')
    if (!(confirmation instanceof HTMLElement)) throw new Error('구매 확인 화면이 없습니다.')
    fireEvent.click(within(confirmation).getByRole('button', { name: '확인' }))
    fireEvent.click(await screen.findByRole('button', { name: /작업 연결 구매/ }))
    const detail = screen.getByRole('dialog', { name: '거래 상세' })
    fireEvent.change(within(detail).getByLabelText('저축 환불 금액'), { target: { value: '1000' } })
    fireEvent.click(within(detail).getByRole('button', { name: '환불 저장' }))
    await within(detail).findByText(/저축 1,000원, 외부 예정 0원/)
    fireEvent.click(within(detail).getByRole('button', { name: '구매 취소' }))
    const cancel = within(detail).getByRole('region', { name: '구매 취소 확인' })
    fireEvent.click(within(cancel).getByRole('button', { name: '구매 취소 확정' }))
    await waitFor(() => expect(within(detail).getByText('구매 취소', { selector: 'dd' })).toBeTruthy())
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    const entries = await repository.list('savingsLedger')
    const operations = await repository.list('financeOperations')
    const purchaseEntries = entries.filter((entry) =>
      entry.kind === 'direct-purchase' || entry.kind === 'purchase-refund')
    expect(purchaseEntries).toHaveLength(3)
    expect(purchaseEntries.reduce((sum, entry) => sum + entry.amountWon, 0)).toBe(0)
    expect(operations).toHaveLength(3)
    expect(operations.every((operation) => operation.status === 'completed')).toBe(true)
    expect(operations.flatMap((operation) => operation.result?.records ?? [])
      .filter((record) => record.store === 'savingsLedger')).toHaveLength(3)
    await repository.close()
  })
})
