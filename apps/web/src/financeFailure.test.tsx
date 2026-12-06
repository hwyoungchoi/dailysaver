import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('finance save failure', () => {
  it('keeps the form and ledger unchanged when a deposit commit fails', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const original = IndexedDbSavingsRepository.prototype.commitIfRevision
    const commit = vi.spyOn(IndexedDbSavingsRepository.prototype, 'commitIfRevision')
      .mockImplementation(function (this: IndexedDbSavingsRepository, operations, revision) {
        if (operations.some((operation) => operation.store === 'savingsLedger')) {
          return Promise.reject(new Error('테스트 저장 실패'))
        }
        return original.call(this, operations, revision)
      })
    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    await screen.findByRole('heading', { name: '저축', level: 1 })
    fireEvent.change(await screen.findByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await screen.findByText('테스트 저장 실패')
    expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe('20,000')
    expect(screen.getByText('0원', { selector: '.savings-balance-card strong' })).toBeTruthy()
    expect(commit.mock.calls.filter(([operations]) =>
      operations.some((operation) => operation.store === 'savingsLedger'),
    )).toHaveLength(1)
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    expect(await repository.list('savingsLedger')).toEqual([])
    const [pending] = await repository.list('financeOperations')
    expect(pending.status).toBe('pending')
    expect(pending).not.toHaveProperty('request')
    expect(screen.getByText(/실패 · 재시도 가능/)).toBeTruthy()

    commit.mockRestore()
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '21000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await screen.findByText(/같은 작업 ID에 다른 요청/)
    expect(screen.getByText(/입력 충돌/)).toBeTruthy()
    expect(await repository.list('savingsLedger')).toEqual([])

    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect(screen.getByText('20,000원', { selector: '.savings-balance-card strong' })).toBeTruthy())
    expect((await repository.get('financeOperations', pending.id))?.status).toBe('completed')
    expect(await repository.list('savingsLedger')).toHaveLength(1)

    fireEvent.click(screen.getByText('금융 작업 이력 및 재시도'))
    fireEvent.click(screen.getByRole('button', { name: '이 ID로 확인·재시도' }))
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe(''))
    expect(await repository.list('savingsLedger')).toHaveLength(1)
    expect(screen.getByText('20,000원', { selector: '.savings-balance-card strong' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect(screen.getByText('40,000원', { selector: '.savings-balance-card strong' })).toBeTruthy())
    expect(await repository.list('savingsLedger')).toHaveLength(2)
    expect(await repository.list('financeOperations')).toHaveLength(2)
    await repository.close()
  })
})
