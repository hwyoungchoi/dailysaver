import { useMemo, useState } from 'react'
import type { AppSettings, DateKey, SavingsLedgerEntry, WishlistItem } from '../domain/models'
import {
  addWon,
  calculateLedgerBalances,
  createSavingsEntry,
  createUuid,
  deleteWishlistItem,
  getSavingsBalance,
  kstDateKeyFromInstant,
  purchaseWishlistItem,
  reorderWishlist,
  saveWishlistItem,
  savingsEntryKindLabel,
  settleOverdraft,
  type FinanceState,
} from '../domain/finance'
import { formatKoreanDateTime, formatWon, nowIsoDateTime, parseWonInput } from '../lib/format'
import { MoneyField } from '../components/MoneyField'

interface SavingsScreenProps {
  finance: FinanceState
  settings: AppSettings
  saving: boolean
  onChange: (label: string, change: (state: FinanceState) => FinanceState) => Promise<boolean>
  onSaveSettings: (settings: AppSettings) => Promise<boolean>
  onViewStatistics: () => void
}

export function SavingsScreen({ finance, settings, saving, onChange, onSaveSettings, onViewStatistics }: SavingsScreenProps) {
  const [purchaseName, setPurchaseName] = useState('')
  const [purchaseAmount, setPurchaseAmount] = useState('')
  const [purchaseExternal, setPurchaseExternal] = useState('')
  const [purchaseConfirm, setPurchaseConfirm] = useState(false)
  const [manualType, setManualType] = useState<'manual-deposit' | 'manual-withdrawal'>('manual-deposit')
  const [manualAmount, setManualAmount] = useState('')
  const [manualTime, setManualTime] = useState(localKstDateTime())
  const [manualReason, setManualReason] = useState('')
  const [customReason, setCustomReason] = useState('')
  const [newReason, setNewReason] = useState('')
  const [reasonEdits, setReasonEdits] = useState<Record<string, string>>({})
  const [wishlistEditor, setWishlistEditor] = useState<WishlistItem | null | undefined>(undefined)
  const [wishlistName, setWishlistName] = useState('')
  const [wishlistAmount, setWishlistAmount] = useState('')
  const [wishlistBuy, setWishlistBuy] = useState<WishlistItem | null>(null)
  const [wishlistExternal, setWishlistExternal] = useState('')
  const [activeTransaction, setActiveTransaction] = useState<SavingsLedgerEntry | null>(null)

  const balance = getSavingsBalance(finance.savingsLedger)
  const pending = finance.overdrafts
    .filter((record) => record.status === 'pending')
    .sort((left, right) => right.date.localeCompare(left.date))
  const activeWishlist = finance.wishlist
    .filter((item) => !item.deletedAt && !item.purchasedAt)
    .sort((left, right) => left.sequence - right.sequence)
  const ledgerLines = useMemo(
    () => calculateLedgerBalances(finance.savingsLedger),
    [finance.savingsLedger],
  )
  const lineById = new Map(ledgerLines.map((line) => [line.entry.id, line]))
  const groupedTransactions = groupLedger(finance.savingsLedger)
  const reasons = settings.savingsReasons ?? ['월급 일부', '용돈', '보너스', '기타']
  const purchaseWon = purchaseAmount ? parseWonInput(purchaseAmount) : 0
  const purchaseExternalWon = purchaseExternal ? parseWonInput(purchaseExternal) : 0
  const manualWon = manualAmount ? parseWonInput(manualAmount) : 0
  const purchaseAfter = safeAdd(balance, -(purchaseWon - purchaseExternalWon))
  const manualDelta = manualType === 'manual-deposit' ? manualWon : -manualWon
  const manualAfter = safeAdd(balance, manualDelta)
  const wishlistExternalWon = wishlistExternal ? parseWonInput(wishlistExternal) : 0
  const wishlistAfter = wishlistBuy
    ? safeAdd(balance, -(wishlistBuy.amountWon - wishlistExternalWon))
    : undefined

  async function savePurchase() {
    if (!purchaseName.trim() || !Number.isSafeInteger(purchaseWon) || purchaseWon < 1) return
    if (!Number.isSafeInteger(purchaseExternalWon) || purchaseExternalWon > purchaseWon) return
    const saved = await onChange('직접 구매를 등록합니다.', (state) =>
      createSavingsEntry(
        state,
        {
          kind: 'direct-purchase',
          amountWon: purchaseWon,
          externalPaymentWon: purchaseExternalWon,
          description: purchaseName,
          occurredAt: nowIsoDateTime(),
          recordedAt: nowIsoDateTime(),
        },
        createUuid,
      ),
    )
    if (saved) {
      setPurchaseName('')
      setPurchaseAmount('')
      setPurchaseExternal('')
      setPurchaseConfirm(false)
    }
  }

  async function saveManualEntry() {
    if (!Number.isSafeInteger(manualWon) || manualWon < 1 || !manualTime) return
    const reason = manualReason === '직접 입력' ? customReason.trim() : manualReason
    const occurredAt = `${manualTime}:00+09:00`
    const changeAmount = manualType === 'manual-deposit' ? manualWon : -manualWon
    const expected = safeAdd(balance, changeAmount)
    if (expected === undefined) return
    if (!window.confirm(`저축 거래를 등록할까요?\n\n현재 잔액 ${formatWon(balance)}\n${manualType === 'manual-deposit' ? '입금' : '차감'} ${formatWon(manualWon)}\n예상 잔액 ${formatWon(expected)}`)) return
    const saved = await onChange('저축 거래를 등록합니다.', (state) =>
      createSavingsEntry(
        state,
        {
          kind: manualType,
          amountWon: manualWon,
          description: reason || undefined,
          occurredAt,
          recordedAt: nowIsoDateTime(),
        },
        createUuid,
      ),
    )
    if (saved) {
      setManualAmount('')
      setManualReason('')
      setCustomReason('')
    }
  }

  async function saveWishlist() {
    if (!wishlistName.trim() || !wishlistAmount) return
    const amountWon = parseWonInput(wishlistAmount)
    const saved = await onChange('위시리스트를 저장합니다.', (state) =>
      saveWishlistItem(
        state,
        { id: wishlistEditor?.id, name: wishlistName, amountWon },
        nowIsoDateTime(),
        createUuid,
      ),
    )
    if (saved) closeWishlistEditor()
  }

  function openWishlistEditor(item?: WishlistItem) {
    setWishlistEditor(item ?? null)
    setWishlistName(item?.name ?? '')
    setWishlistAmount(item?.amountWon.toLocaleString('ko-KR') ?? '')
  }

  function closeWishlistEditor() {
    setWishlistEditor(undefined)
    setWishlistName('')
    setWishlistAmount('')
  }

  async function buyWishlistItem() {
    if (!wishlistBuy) return
    const external = wishlistExternal ? parseWonInput(wishlistExternal) : 0
    if (!Number.isSafeInteger(external) || external > wishlistBuy.amountWon) return
    const debit = wishlistBuy.amountWon - external
    if (!window.confirm(`${wishlistBuy.name}을(를) 구매할까요?\n\n현재 잔액 ${formatWon(balance)}\n저축 사용 ${formatWon(debit)}\n외부 결제 ${formatWon(external)}\n구매 후 잔액 ${formatWon(balance - debit)}`)) return
    const bought = await onChange('위시리스트 구매를 기록합니다.', (state) =>
      purchaseWishlistItem(
        state,
        wishlistBuy.id,
        nowIsoDateTime(),
        nowIsoDateTime(),
        external,
        createUuid,
      ),
    )
    if (bought) {
      setWishlistBuy(null)
      setWishlistExternal('')
    }
  }

  async function removeWishlistItem(item: WishlistItem) {
    if (!window.confirm(`${item.name} · ${formatWon(item.amountWon)} 항목을 위시리스트에서 삭제할까요?`)) return
    await onChange('위시리스트 항목을 삭제합니다.', (state) =>
      deleteWishlistItem(state, item.id, nowIsoDateTime()),
    )
  }

  function moveWishlistItem(id: string, offset: -1 | 1) {
    const currentIndex = activeWishlist.findIndex((item) => item.id === id)
    const targetIndex = currentIndex + offset
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= activeWishlist.length) return
    const nextIds = activeWishlist.map((item) => item.id)
    ;[nextIds[currentIndex], nextIds[targetIndex]] = [nextIds[targetIndex], nextIds[currentIndex]]
    void onChange('위시리스트 순서를 저장합니다.', (state) =>
      reorderWishlist(state, nextIds, nowIsoDateTime()),
    )
  }

  async function settleOverdraftRecord(id: string) {
    const record = finance.overdrafts.find((item) => item.id === id)
    if (!record) return
    const after = balance - record.amountWon
    if (!window.confirm(`예산 초과를 정산할까요?\n\n현재 저축 잔액 ${formatWon(balance)}\n차감 금액 ${formatWon(record.amountWon)}\n정산 후 잔액 ${formatWon(after)}`)) return
    await onChange('미정산 초과 금액을 저축에서 차감합니다.', (state) =>
      settleOverdraft(state, id, nowIsoDateTime(), createUuid),
    )
  }

  async function updateReasons(next: string[]): Promise<boolean> {
    return onSaveSettings({ ...settings, savingsReasons: next })
  }

  function reorderReasons(index: number, offset: -1 | 1) {
    const target = index + offset
    if (target < 0 || target >= reasons.length) return
    const next = [...reasons]
    ;[next[index], next[target]] = [next[target], next[index]]
    void updateReasons(next)
  }

  async function renameReason(reason: string) {
    const nextName = (reasonEdits[reason] ?? reason).trim()
    if (!nextName || nextName === reason) return
    if (reasons.includes(nextName)) {
      setReasonEdits((current) => ({ ...current, [reason]: reason }))
      return
    }
    if (await updateReasons(reasons.map((item) => item === reason ? nextName : item))) {
      setReasonEdits((current) => {
        const next = { ...current }
        delete next[reason]
        return next
      })
    }
  }

  return (
    <div className="screen-stack savings-screen">
      <section className={`panel savings-balance-card${balance < 0 ? ' is-negative' : ''}`}>
        <span>현재 저축 잔액</span>
        <strong>{formatWon(balance)}</strong>
        {balance < 0 ? (
          <p>저축 잔액이 {formatWon(Math.abs(balance))} 부족해요. 입금으로 회복할 수 있어요.</p>
        ) : (
          <p>모든 저축 거래 내역을 기준으로 계산했어요.</p>
        )}
        <button className="button button-secondary savings-analysis-link" onClick={onViewStatistics} type="button">
          마이너스 잔액 분석 보기
        </button>
      </section>

      <section className="panel section-panel" id="overdraft-settlements">
        <div className="section-title">
          <div>
            <h2>미정산 초과</h2>
            <p>정산을 선택하기 전까지 저축 잔액에는 반영되지 않아요.</p>
          </div>
          <strong className="section-total">{formatWon(pending.reduce((sum, item) => addWon(sum, item.amountWon), 0))}</strong>
        </div>
        {pending.length > 0 ? (
          <div className="overdraft-list">
            {pending.map((record) => {
              const settlement = finance.settlements.find((item) => item.id === record.settlementId)
              return (
                <article className="overdraft-row" key={record.id}>
                  <div className="overdraft-row-main">
                    <strong>{record.date}</strong>
                    <small>
                      예산 {settlement?.budgetConfigured ? formatWon(settlement.budgetAmountWon) : '미설정'}
                      {' · '}총지출 {formatWon(settlement?.totalExpensesWon ?? 0)}
                    </small>
                  </div>
                  <strong className="negative-amount">{formatWon(record.amountWon)}</strong>
                  <button className="button button-secondary" disabled={saving} onClick={() => void settleOverdraftRecord(record.id)} type="button">정산</button>
                </article>
              )
            })}
          </div>
        ) : <p className="muted-copy">정산할 미정산 초과 금액이 없어요.</p>}
      </section>

      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>직접 구매</h2>
            <p>저축과 외부 결제를 함께 사용할 수 있어요.</p>
          </div>
        </div>
        <div className="purchase-form">
          <label className="field" htmlFor="purchase-name">
            <span>구매 항목명</span>
            <input disabled={saving} id="purchase-name" onChange={(event) => setPurchaseName(event.target.value)} placeholder="예: 책" value={purchaseName} />
          </label>
          <MoneyField disabled={saving} id="purchase-amount" label="구매 금액" min={1} onChange={setPurchaseAmount} value={purchaseAmount} />
          <MoneyField disabled={saving} id="purchase-external" label="외부 결제 금액" onChange={setPurchaseExternal} required={false} value={purchaseExternal} />
          <div className="purchase-preview">
            <span>저축에서 차감</span>
            <strong>{formatWon(Math.max(purchaseWon - purchaseExternalWon, 0))}</strong>
          </div>
          <button
            className="button button-primary"
            disabled={saving || !purchaseName.trim() || !Number.isSafeInteger(purchaseWon) || purchaseWon < 1 || !Number.isSafeInteger(purchaseExternalWon) || purchaseExternalWon > purchaseWon || purchaseAfter === undefined}
            onClick={() => setPurchaseConfirm(true)}
            type="button"
          >
            구매 확인
          </button>
        </div>
        {purchaseConfirm && (
          <ConfirmationBox
            message={`${purchaseName} · ${formatWon(purchaseWon)} 구매를 확정할까요? 저축 차감 ${formatWon(Math.max(purchaseWon - purchaseExternalWon, 0))}, 외부 결제 ${formatWon(purchaseExternalWon)}, 예상 잔액 ${formatWon(purchaseAfter ?? balance)}.`}
            onCancel={() => setPurchaseConfirm(false)}
            onConfirm={() => void savePurchase()}
          />
        )}
      </section>

      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>위시리스트</h2>
            <p>현재 잔액과 구매에 필요한 추가 금액을 확인해요.</p>
          </div>
          <button className="button button-secondary" disabled={saving} onClick={() => openWishlistEditor()} type="button">＋ 항목 추가</button>
        </div>
        {activeWishlist.length > 0 ? (
          <div className="wishlist-list">
            {activeWishlist.map((item) => {
              const difference = safeAdd(item.amountWon, -balance)
              const needed = difference === undefined ? undefined : Math.max(difference, 0)
              return (
                <article
                  className="wishlist-row"
                  draggable
                  key={item.id}
                  onDragOver={(event) => event.preventDefault()}
                  onDragStart={(event) => event.dataTransfer.setData('text/plain', item.id)}
                  onDrop={(event) => {
                    event.preventDefault()
                    const sourceId = event.dataTransfer.getData('text/plain')
                    if (!sourceId || sourceId === item.id) return
                    const nextIds = activeWishlist.map((entry) => entry.id)
                    const from = nextIds.indexOf(sourceId)
                    const to = nextIds.indexOf(item.id)
                    if (from < 0 || to < 0) return
                    nextIds.splice(to, 0, ...nextIds.splice(from, 1))
                    void onChange('위시리스트 순서를 저장합니다.', (state) =>
                      reorderWishlist(state, nextIds, nowIsoDateTime()),
                    )
                  }}
                >
                  <span className="drag-handle" aria-label="끌어서 순서 변경">⠿</span>
                  <span className="wishlist-info">
                    <strong>{item.name}</strong>
                    <small>가격 {formatWon(item.amountWon)} · 추가 필요 {needed === undefined ? '계산 범위 초과' : formatWon(needed)}</small>
                  </span>
                  <button aria-label={`${item.name} 위로`} className="button button-plain compact-button" disabled={saving || activeWishlist[0]?.id === item.id} onClick={() => moveWishlistItem(item.id, -1)} type="button">↑</button>
                  <button aria-label={`${item.name} 아래로`} className="button button-plain compact-button" disabled={saving || activeWishlist.at(-1)?.id === item.id} onClick={() => moveWishlistItem(item.id, 1)} type="button">↓</button>
                  <button className="button button-plain compact-button" disabled={saving} onClick={() => openWishlistEditor(item)} type="button">수정</button>
                  <button aria-label={`${item.name} 삭제`} className="button button-plain compact-button" disabled={saving} onClick={() => void removeWishlistItem(item)} type="button">삭제</button>
                  <button
                    className="button button-primary compact-button"
                    disabled={saving || balance < 0}
                    onClick={() => {
                      setWishlistBuy(item)
                      setWishlistExternal('')
                    }}
                    type="button"
                  >
                    구매
                  </button>
                </article>
              )
            })}
          </div>
        ) : <p className="muted-copy">위시리스트가 비어 있어요.</p>}
        {wishlistEditor !== undefined && (
          <div className="dialog-backdrop">
            <section aria-labelledby="wishlist-dialog-title" aria-modal="true" className="dialog-panel" role="dialog">
              <div className="dialog-heading">
                <h2 id="wishlist-dialog-title">{wishlistEditor ? '위시리스트 수정' : '위시리스트 추가'}</h2>
                <button aria-label="닫기" className="icon-button" onClick={closeWishlistEditor} type="button">×</button>
              </div>
              <div className="form-stack">
              <label className="field" htmlFor="wishlist-name"><span>항목명</span><input disabled={saving} id="wishlist-name" onChange={(event) => setWishlistName(event.target.value)} value={wishlistName} /></label>
                <MoneyField disabled={saving} id="wishlist-price" label="예상 가격" min={1} onChange={setWishlistAmount} value={wishlistAmount} />
                <div className="dialog-actions">
                  <button className="button button-plain" disabled={saving} onClick={closeWishlistEditor} type="button">취소</button>
                  <button className="button button-primary" disabled={saving || !wishlistName.trim() || !Number.isSafeInteger(parseWonInput(wishlistAmount)) || parseWonInput(wishlistAmount) < 1} onClick={() => void saveWishlist()} type="button">저장</button>
                </div>
              </div>
            </section>
          </div>
        )}
        {wishlistBuy && (
          <div className="dialog-backdrop">
            <section aria-labelledby="wishlist-buy-title" aria-modal="true" className="dialog-panel" role="dialog">
              <div className="dialog-heading"><h2 id="wishlist-buy-title">구매 최종 확인</h2><button aria-label="닫기" className="icon-button" onClick={() => setWishlistBuy(null)} type="button">×</button></div>
              <div className="form-stack">
                <p>{wishlistBuy.name} · {formatWon(wishlistBuy.amountWon)}</p>
                <p className="muted-copy">현재 잔액 {formatWon(balance)} · 구매 후 예상 잔액 {wishlistAfter === undefined ? '계산 범위 초과' : formatWon(wishlistAfter)}</p>
                <MoneyField disabled={saving} id="wishlist-external" label="외부 결제 금액 (선택)" onChange={setWishlistExternal} required={false} value={wishlistExternal} />
                <div className="dialog-actions">
                  <button className="button button-plain" onClick={() => setWishlistBuy(null)} type="button">취소</button>
                  <button className="button button-primary" disabled={saving || !Number.isSafeInteger(wishlistExternalWon) || wishlistExternalWon > wishlistBuy.amountWon || wishlistAfter === undefined} onClick={() => void buyWishlistItem()} type="button">구매 확정</button>
                </div>
              </div>
            </section>
          </div>
        )}
      </section>

      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>수동 저축 입금 및 차감</h2>
            <p>변경 전후 잔액을 확인한 다음 거래를 등록해요.</p>
          </div>
        </div>
        <div className="manual-form">
          <label className="field" htmlFor="manual-type">
            <span>거래 유형</span>
            <select disabled={saving} id="manual-type" onChange={(event) => setManualType(event.target.value as typeof manualType)} value={manualType}>
              <option value="manual-deposit">저축 입금</option>
              <option value="manual-withdrawal">저축 차감</option>
            </select>
          </label>
          <MoneyField disabled={saving} id="manual-amount" label="금액" min={1} onChange={setManualAmount} value={manualAmount} />
          <label className="field" htmlFor="manual-time">
            <span>날짜와 시간 (KST)</span>
            <input disabled={saving} id="manual-time" onChange={(event) => setManualTime(event.target.value)} type="datetime-local" value={manualTime} />
          </label>
          <label className="field" htmlFor="manual-reason">
            <span>사유 (선택)</span>
            <select disabled={saving} id="manual-reason" onChange={(event) => setManualReason(event.target.value)} value={manualReason}>
              <option value="">선택 안 함</option>
              {reasons.map((reason) => <option key={reason} value={reason}>{reason}</option>)}
              <option value="직접 입력">직접 입력</option>
            </select>
          </label>
          {manualReason === '직접 입력' && <label className="field" htmlFor="manual-custom-reason"><span>사유 입력</span><input disabled={saving} id="manual-custom-reason" onChange={(event) => setCustomReason(event.target.value)} value={customReason} /></label>}
          <div className="manual-preview">
            <span>현재 잔액 <strong>{formatWon(balance)}</strong></span>
            <span>{manualType === 'manual-deposit' ? '입금' : '차감'} <strong>{formatWon(manualWon)}</strong></span>
            <span>예상 잔액 <strong className={manualAfter !== undefined && manualAfter < 0 ? 'negative-amount' : ''}>{manualAfter === undefined ? '계산 범위 초과' : formatWon(manualAfter)}</strong></span>
          </div>
          <button className="button button-primary" disabled={saving || !Number.isSafeInteger(manualWon) || manualWon < 1 || !manualTime || manualAfter === undefined} onClick={() => void saveManualEntry()} type="button">저축 거래 등록</button>
        </div>

        <details className="reason-settings">
          <summary>저축 사유 항목 관리</summary>
          <div className="reason-list">
            {reasons.map((reason, index) => (
              <div className="reason-row" key={reason}>
                <input
                  aria-label={`${reason} 사유 이름`}
                  disabled={saving}
                  onBlur={() => void renameReason(reason)}
                  onChange={(event) => setReasonEdits((current) => ({ ...current, [reason]: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                  value={reasonEdits[reason] ?? reason}
                />
                <button aria-label={`${reason} 위로`} className="button button-plain compact-button" disabled={saving || index === 0} onClick={() => reorderReasons(index, -1)} type="button">↑</button>
                <button aria-label={`${reason} 아래로`} className="button button-plain compact-button" disabled={saving || index === reasons.length - 1} onClick={() => reorderReasons(index, 1)} type="button">↓</button>
                <button aria-label={`${reason} 삭제`} className="button button-plain compact-button" disabled={saving} onClick={() => void updateReasons(reasons.filter((item) => item !== reason))} type="button">삭제</button>
              </div>
            ))}
            <div className="reason-add">
              <input aria-label="새 사유" disabled={saving} onChange={(event) => setNewReason(event.target.value)} value={newReason} />
              <button className="button button-secondary" disabled={saving || !newReason.trim() || reasons.includes(newReason.trim())} onClick={async () => {
                if (await updateReasons([...reasons, newReason.trim()])) setNewReason('')
              }} type="button">사유 추가</button>
            </div>
          </div>
        </details>
      </section>

      <section className="panel section-panel">
        <div className="section-title">
          <div>
            <h2>저축 거래 내역</h2>
            <p>발생 시각을 기준으로 잔액 전후를 계산합니다.</p>
          </div>
        </div>
        {groupedTransactions.length > 0 ? (
          <div className="transaction-groups">
            {groupedTransactions.map(({ date, entries, credit, debit }) => (
              <section className="transaction-group" key={date}>
                <div className="transaction-date-heading">
                  <strong>{date}</strong>
                  <span className="credit-text">+{formatWon(credit)}</span>
                  <span className="negative-amount">−{formatWon(debit)}</span>
                </div>
                {entries.map((entry) => {
                  return (
                    <button className="transaction-row" key={entry.id} onClick={() => setActiveTransaction(entry)} type="button">
                      <span className={`transaction-kind-icon${entry.amountWon < 0 ? ' is-debit' : ''}`}>{entry.amountWon < 0 ? '−' : '+'}</span>
                      <span className="transaction-copy">
                        <strong>{entry.description || savingsEntryKindLabel(entry.kind)}</strong>
                        <small>{savingsEntryKindLabel(entry.kind)} · {formatKoreanDateTime(entry.occurredAt)}</small>
                      </span>
                      <strong className={entry.amountWon < 0 ? 'negative-amount' : 'credit-text'}>{entry.amountWon < 0 ? '−' : '+'}{formatWon(Math.abs(entry.amountWon))}</strong>
                    </button>
                  )
                })}
              </section>
            ))}
          </div>
        ) : <p className="muted-copy">아직 저축 거래가 없어요.</p>}
        {activeTransaction && (
          <div className="dialog-backdrop">
            <section aria-labelledby="transaction-detail-title" aria-modal="true" className="dialog-panel" role="dialog">
              <div className="dialog-heading"><h2 id="transaction-detail-title">거래 상세</h2><button aria-label="닫기" className="icon-button" onClick={() => setActiveTransaction(null)} type="button">×</button></div>
              <dl className="detail-list">
                <div><dt>유형</dt><dd>{savingsEntryKindLabel(activeTransaction.kind)}</dd></div>
                <div><dt>항목/사유</dt><dd>{activeTransaction.description || '—'}</dd></div>
                <div><dt>거래 금액</dt><dd>{activeTransaction.amountWon < 0 ? '−' : '+'}{formatWon(Math.abs(activeTransaction.amountWon))}</dd></div>
                <div><dt>거래 시각</dt><dd>{formatKoreanDateTime(activeTransaction.occurredAt)}</dd></div>
                <div><dt>거래 전 잔액</dt><dd>{formatWon(lineById.get(activeTransaction.id)?.balanceBeforeWon ?? 0)}</dd></div>
                <div><dt>거래 후 잔액</dt><dd>{formatWon(lineById.get(activeTransaction.id)?.balanceAfterWon ?? 0)}</dd></div>
                <div><dt>거래 ID</dt><dd className="id-value">{activeTransaction.id}</dd></div>
                {activeTransaction.externalPaymentWon !== undefined && <div><dt>외부 결제</dt><dd>{formatWon(activeTransaction.externalPaymentWon)}</dd></div>}
              </dl>
            </section>
          </div>
        )}
      </section>
    </div>
  )
}

function groupLedger(entries: SavingsLedgerEntry[]) {
  const sorted = calculateLedgerBalances(entries).map(({ entry }) => entry).reverse()
  const groups = new Map<DateKey, SavingsLedgerEntry[]>()
  for (const entry of sorted) {
    const date = kstDateKeyFromInstant(entry.occurredAt)
    const current = groups.get(date) ?? []
    current.push(entry)
    groups.set(date, current)
  }
  return [...groups.entries()].map(([date, items]) => ({
    date,
    entries: items,
    credit: items.reduce((total, entry) => entry.amountWon > 0 ? addWon(total, entry.amountWon) : total, 0),
    debit: items.reduce((total, entry) => entry.amountWon < 0 ? addWon(total, Math.abs(entry.amountWon)) : total, 0),
  }))
}

function localKstDateTime(): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date())
  return parts.replace(' ', 'T')
}

function safeAdd(left: number, right: number): number | undefined {
  const result = left + right
  return Number.isSafeInteger(left) && Number.isSafeInteger(right) && Number.isSafeInteger(result)
    ? result
    : undefined
}

function ConfirmationBox({ message, onCancel, onConfirm }: { message: string; onCancel: () => void; onConfirm: () => void }) {
  return (
    <div className="inline-confirm" role="status">
      <span>{message}</span>
      <button className="button button-plain compact-button" onClick={onCancel} type="button">취소</button>
      <button className="button button-primary compact-button" onClick={onConfirm} type="button">확인</button>
    </div>
  )
}
