import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { createSavingsEntry, createUuid, getSavingsBalance } from './domain/finance'
import { mutateFinanceAtomically } from './storage/financeRepository'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'

const gate = vi.hoisted(() => {
  let release!: () => void
  let markStarted!: () => void
  let markRefreshed!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const refreshed = new Promise<void>((resolve) => { markRefreshed = resolve })
  return {
    pending,
    started,
    refreshed,
    markStarted,
    markRefreshed,
    released: false,
    release() {
      this.released = true
      release()
    },
  }
})

vi.mock('./storage/backupManager', async (importOriginal) => ({
  ...await importOriginal<typeof import('./storage/backupManager')>(),
  runAutomaticBackupIfDue: async () => {
    gate.markStarted()
    await gate.pending
    return { created: false }
  },
}))

vi.mock('./storage/financeRepository', async (importOriginal) => {
  const original = await importOriginal<typeof import('./storage/financeRepository')>()
  return {
    ...original,
    readFinanceSnapshot: async (...args: Parameters<typeof original.readFinanceSnapshot>) => {
      const snapshot = await original.readFinanceSnapshot(...args)
      if (gate.released) gate.markRefreshed()
      return snapshot
    },
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('maintenance and finance state', () => {
  it('keeps the saved deposit visible after delayed maintenance and a wishlist purchase', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    await screen.findByRole('heading', { name: '저축', level: 1 })
    await gate.started

    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    const depositButton = screen.getByRole('button', { name: '저축 거래 등록' })
    fireEvent.click(depositButton)
    fireEvent.click(depositButton)
    await waitFor(() => expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe(''))
    expect(screen.getByText('20,000원', { selector: '.savings-balance-card strong' })).toBeTruthy()

    await act(async () => {
      gate.release()
      await gate.refreshed
    })
    expect(screen.getByText('20,000원', { selector: '.savings-balance-card strong' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /항목 추가/ }))
    fireEvent.change(screen.getByLabelText('항목명'), { target: { value: '테스트 위시' } })
    fireEvent.change(screen.getByLabelText('예상 가격'), { target: { value: '25000' } })
    fireEvent.click(screen.getByRole('button', { name: /^저장$/ }))
    const row = (await screen.findByText('테스트 위시')).closest('.wishlist-row')
    if (!row) throw new Error('wishlist row missing')
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: '구매' }))
    fireEvent.click(screen.getByRole('button', { name: '구매 확정' }))
    await screen.findByText('-5,000원', { selector: '.savings-balance-card strong' })
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    expect(getSavingsBalance(await repository.list('savingsLedger'))).toBe(-5000)
    await mutateFinanceAtomically(repository, (state) => createSavingsEntry(state, {
      kind: 'manual-deposit',
      amountWon: 1000,
      occurredAt: '2026-12-06T12:00:00+09:00',
      recordedAt: '2026-12-06T12:00:00+09:00',
    }, createUuid))
    await screen.findByText('-4,000원', { selector: '.savings-balance-card strong' })
    const ledger = await repository.list('savingsLedger')
    expect(ledger).toHaveLength(3)
    expect(getSavingsBalance(ledger)).toBe(-4000)
    await repository.close()
  })
})
