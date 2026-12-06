import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from './App'
import { nextDateKey } from './domain/finance'
import { currentKstDate } from './lib/format'

describe('App', () => {
  it('navigates, saves a real expense to IndexedDB, and keeps it after remount', async () => {
    const confirmation = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const firstRender = render(<App />)

    const navigation = screen.getByRole('navigation', { name: '주 메뉴' })
    expect(navigation.querySelectorAll('button')).toHaveLength(5)
    expect(await screen.findByRole('heading', { level: 1, name: '홈' })).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '설정' })[0])
    expect(await screen.findByRole('heading', { level: 1, name: '설정' })).toBeTruthy()
    expect(await screen.findByRole('heading', { name: '기본 예산' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '요일별 예산' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '특정 날짜 예산' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('하루 기본 예산'), { target: { value: '30000' } })
    fireEvent.click(screen.getByRole('button', { name: '기본 예산 저장' }))
    expect(await screen.findByRole('button', { name: `${nextDateKey(currentKstDate())}, 30,000원` })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('선택 날짜 예산'), { target: { value: '50000' } })
    fireEvent.click(screen.getByRole('button', { name: '날짜 예산 저장' }))
    expect(await screen.findByRole('button', { name: `${nextDateKey(currentKstDate())}, 50,000원` })).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '지출 내역' })[0])
    fireEvent.click((await screen.findAllByRole('button', { name: /지출 등록/ }))[0])
    fireEvent.change(screen.getByLabelText('지출 항목명'), { target: { value: '테스트 점심' } })
    fireEvent.change(screen.getByLabelText('지출 금액'), { target: { value: '12300' } })
    fireEvent.click(screen.getByRole('button', { name: /^저장$/ }))

    expect(await screen.findByText('테스트 점심')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getAllByRole('button', { name: '홈' })[0])
    expect(await screen.findByText('오늘의 잔여 예산')).toBeTruthy()
    expect(screen.getAllByText('예산 미설정').length).toBeGreaterThan(0)
    expect(screen.queryByText('예산 초과')).toBeNull()

    firstRender.unmount()
    render(<App />)
    fireEvent.click(await screen.findAllByRole('button', { name: '지출 내역' }).then((buttons) => buttons[0]))
    expect(await screen.findByText('테스트 점심')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    expect(await screen.findByRole('heading', { level: 1, name: '저축' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    expect((await screen.findAllByText('20,000원')).length).toBeGreaterThan(0)
    await waitFor(() => expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe(''))

    fireEvent.click(screen.getByRole('button', { name: /항목 추가/ }))
    fireEvent.change(screen.getByLabelText('항목명'), { target: { value: '테스트 위시' } })
    fireEvent.change(screen.getByLabelText('예상 가격'), { target: { value: '25000' } })
    fireEvent.click(screen.getByRole('button', { name: /^저장$/ }))
    expect(await screen.findByText('테스트 위시')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: /항목 추가/ }))
    fireEvent.change(screen.getByLabelText('항목명'), { target: { value: '다른 위시' } })
    fireEvent.change(screen.getByLabelText('예상 가격'), { target: { value: '1000' } })
    fireEvent.click(screen.getByRole('button', { name: /^저장$/ }))
    expect(await screen.findByText('다른 위시')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '다른 위시 위로' }))
    await waitFor(() => {
      expect(document.querySelector('.wishlist-list')?.firstElementChild?.textContent).toContain('다른 위시')
    })
    const wishlistRow = screen.getByText('테스트 위시').closest('.wishlist-row')
    expect(wishlistRow).not.toBeNull()
    fireEvent.click(within(wishlistRow as HTMLElement).getByRole('button', { name: '구매' }))
    fireEvent.click(screen.getByRole('button', { name: '구매 확정' }))
    expect((await screen.findAllByText('-5,000원')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: '마이너스 잔액 분석 보기' }))
    expect(await screen.findByRole('heading', { name: '마이너스 잔액 분석' })).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '통계' })[0])
    expect(await screen.findByRole('heading', { name: '통계 기간' })).toBeTruthy()
    confirmation.mockRestore()
  })
})
