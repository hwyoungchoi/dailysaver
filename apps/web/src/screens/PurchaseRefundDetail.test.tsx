import 'fake-indexeddb/auto'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createSavingsEntry, getSavingsBalance, purchaseWishlistItem, saveWishlistItem } from '../domain/finance'
import { applyFinanceCommand, type FinanceCommand } from '../domain/finance/commands'
import { nowIsoDateTime } from '../lib/format'
import { IndexedDbSavingsRepository } from '../storage/indexedDbRepository'
import { mutateFinanceAtomically } from '../storage/financeRepository'
import { SavingsScreen } from './SavingsScreen'

afterEach(cleanup)

describe('purchase refund detail', () => {
  it('previews cancellation before atomically restoring the wishlist and balance', async () => {
    const repository = new IndexedDbSavingsRepository(`cancel-ui-${crypto.randomUUID()}`)
    await repository.initialize()
    const time = '2026-01-01T12:00:00+09:00'
    const initial = await mutateFinanceAtomically(repository, (state) => {
      const withItem = saveWishlistItem(state, { name: '취소할 위시', amountWon: 5000 }, time, () => crypto.randomUUID())
      return purchaseWishlistItem(withItem, withItem.wishlist[0].id, time, time, 2000, () => crypto.randomUUID())
    })
    function Screen() {
      const [finance, setFinance] = useState(initial)
      async function change(_label: string, command: FinanceCommand) {
        setFinance(await mutateFinanceAtomically(repository, (state) => applyFinanceCommand(state, command, nowIsoDateTime(), () => crypto.randomUUID())))
        return true
      }
      return <SavingsScreen finance={finance} settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
        saving={false} onChange={change} onSaveSettings={async () => true} onViewStatistics={() => {}} />
    }
    try {
      render(<Screen />)
      fireEvent.click(screen.getByRole('button', { name: /취소할 위시/ }))
      fireEvent.click(screen.getByRole('button', { name: '구매 취소' }))
      const confirmation = screen.getByRole('region', { name: '구매 취소 확인' })
      expect(within(confirmation).getByText('복원 예정')).toBeTruthy()
      expect(within(confirmation).getByText('이번 취소 저축 복구액').nextElementSibling?.textContent).toBe('3,000원')
      expect(await repository.list('savingsLedger')).toHaveLength(1)
      fireEvent.click(within(confirmation).getByRole('button', { name: '구매 취소 확정' }))
      await waitFor(async () => expect(await repository.list('savingsLedger')).toHaveLength(2))
      expect(await repository.get('wishlist', initial.wishlist[0].id)).toMatchObject({ purchasedAt: undefined })
      expect(getSavingsBalance(await repository.list('savingsLedger'))).toBe(0)
      expect(screen.getByText('구매 취소', { selector: 'dd' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: '구매 취소' })).toBeNull()
    } finally {
      await repository.close()
    }
  })

  it('saves and shows refund totals from the persisted savings ledger', async () => {
    const repository = new IndexedDbSavingsRepository(`refund-ui-${crypto.randomUUID()}`)
    await repository.initialize()
    const time = '2026-01-01T12:00:00+09:00'
    const initial = await mutateFinanceAtomically(repository, (state) => createSavingsEntry(state, {
      kind: 'direct-purchase', amountWon: 10000, externalPaymentWon: 4000,
      description: '테스트 구매', occurredAt: time, recordedAt: time,
    }, () => crypto.randomUUID()))
    function Screen() {
      const [finance, setFinance] = useState(initial)
      async function change(_label: string, command: FinanceCommand) {
        setFinance(await mutateFinanceAtomically(repository, (state) => applyFinanceCommand(state, command, nowIsoDateTime(), () => crypto.randomUUID())))
        return true
      }
      return <SavingsScreen finance={finance} settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
        saving={false} onChange={change} onSaveSettings={async () => true} onViewStatistics={() => {}} />
    }
    try {
      render(<Screen />)
      fireEvent.click(screen.getByRole('button', { name: /테스트 구매/ }))
      fireEvent.change(screen.getByLabelText('저축 환불 금액'), { target: { value: '2000' } })
      fireEvent.change(screen.getByLabelText('외부 환불 예정 금액'), { target: { value: '1000' } })
      fireEvent.click(screen.getByRole('button', { name: '환불 저장' }))
      await waitFor(async () => expect(await repository.list('savingsLedger')).toHaveLength(2))
      const details = screen.getByRole('region', { name: '구매 환불 상세' })
      expect(within(details).getAllByText('2,000원').length).toBeGreaterThan(0)
      expect(getSavingsBalance(await repository.list('savingsLedger'))).toBe(-4000)

      fireEvent.change(screen.getByLabelText('환불 유형'), { target: { value: 'external-receipt' } })
      fireEvent.change(screen.getByLabelText('외부 환불 수령 금액'), { target: { value: '500' } })
      fireEvent.change(screen.getByLabelText('환불 시각'), { target: { value: '2026-01-02T12:00' } })
      fireEvent.click(screen.getByRole('button', { name: '환불 저장' }))
      await waitFor(async () => expect(await repository.list('savingsLedger')).toHaveLength(3))
      expect(within(details).getAllByText('500원').length).toBeGreaterThan(0)
      expect(getSavingsBalance(await repository.list('savingsLedger'))).toBe(-4000)
    } finally {
      await repository.close()
    }
  })
})
