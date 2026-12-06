import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'

const gate = vi.hoisted(() => {
  let release!: () => void
  let markStarted!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  return { pending, started, release, markStarted, corruptNextRead: false }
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
      if (!gate.corruptNextRead) return snapshot
      gate.corruptNextRead = false
      return { ...snapshot, state: { ...snapshot.state, savingsLedger: [] } }
    },
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('finance balance verification', () => {
  it('records a same-revision mismatch without replacing the displayed state', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    await screen.findByRole('heading', { name: '저축', level: 1 })
    await gate.started
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe(''))
    gate.corruptNextRead = true
    gate.release()
    await screen.findByText(/화면 잔액과 장부 잔액이 일치하지 않습니다/)
    expect(screen.getByText('20,000원', { selector: '.savings-balance-card strong' })).toBeTruthy()
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    await waitFor(async () => expect(await repository.list('errorLogs')).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'finance-balance-mismatch' }),
    ])))
    await repository.close()
  })
})
