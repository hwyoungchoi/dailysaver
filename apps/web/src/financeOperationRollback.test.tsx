import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('finance operation atomic UI save', () => {
  it('rolls back both the ledger and completion record when the IndexedDB transaction aborts', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const original = IndexedDbSavingsRepository.prototype.commitIfRevision
    vi.spyOn(IndexedDbSavingsRepository.prototype, 'commitIfRevision').mockImplementation(
      async function (this: IndexedDbSavingsRepository, operations, revision) {
        if (operations.some((operation) =>
          operation.store === 'financeOperations' && operation.type === 'put' && operation.value.status === 'completed')) {
          await original.call(this, [...operations, {
            type: 'put', store: 'expenses', value: new Proxy({
              id: crypto.randomUUID(), name: 'invalid', amountWon: 1,
              occurredAt: '2020-01-02T12:00:00+09:00',
              createdAt: '2020-01-02T12:00:00+09:00',
              updatedAt: '2020-01-02T12:00:00+09:00',
            }, {}),
          }], revision)
        } else {
          await original.call(this, operations, revision)
        }
      },
    )
    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    fireEvent.change(await screen.findByLabelText('금액'), { target: { value: '9000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await screen.findByRole('alert')
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    expect(await repository.list('savingsLedger')).toEqual([])
    expect(await repository.list('financeOperations')).toMatchObject([{ status: 'pending' }])
    expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe('9,000')
    expect(screen.getByText('0원', { selector: '.savings-balance-card strong' })).toBeTruthy()
    await repository.close()
  })
})
