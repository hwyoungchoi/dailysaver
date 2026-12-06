import { useState } from 'react'
import type { SavingsLedgerEntry } from '../domain/models'
import type { FinanceState } from '../domain/finance'
import {
  previewPurchaseCancellation,
  purchaseFunding,
  purchaseRefundHistory,
  summarizePurchaseRefunds,
  type RefundDraft,
  type PurchaseCancellationPreview,
} from '../domain/finance/purchaseRefunds'
import type { FinanceCommand } from '../domain/finance/commands'
import { formatKoreanDateTime, formatWon, parseWonInput } from '../lib/format'
import { MoneyField } from '../components/MoneyField'

interface Props {
  finance: FinanceState
  purchase: SavingsLedgerEntry
  saving: boolean
  onChange: (label: string, command: FinanceCommand) => Promise<boolean>
}

export function PurchaseRefundDetail({ finance, purchase, saving, onChange }: Props) {
  const [kind, setKind] = useState<'refund' | 'external-receipt'>('refund')
  const [savings, setSavings] = useState('')
  const [external, setExternal] = useState('')
  const [occurredAt, setOccurredAt] = useState(() => localKstDateTime())
  const [editing, setEditing] = useState<string>()
  const [cancellation, setCancellation] = useState<PurchaseCancellationPreview>()
  const [error, setError] = useState('')
  let funding
  try {
    funding = purchaseFunding(finance.savingsLedger, purchase.id)
  } catch (reason) {
    return <p role="alert">{reason instanceof Error ? reason.message : '구매 정보를 확인할 수 없습니다.'}</p>
  }
  const history = purchaseRefundHistory(finance.savingsLedger, purchase.id)
  const summary = summarizePurchaseRefunds(funding, history)
  const effectiveKind = summary.cancelled ? 'external-receipt' : kind
  const reversedIds = new Set(history.filter((event) => event.kind === 'reversal').map((event) =>
    event.kind === 'reversal' ? event.reversesEventId : '',
  ))

  function draft(): RefundDraft {
    const time = `${occurredAt}:00+09:00`
    if (effectiveKind === 'refund') {
      return {
        kind: effectiveKind,
        savingsWon: savings ? parseWonInput(savings) : 0,
        externalExpectedWon: external ? parseWonInput(external) : 0,
        occurredAt: time,
      }
    }
    return {
      kind: effectiveKind,
      externalReceivedWon: external ? parseWonInput(external) : 0,
      occurredAt: time,
    }
  }

  async function save() {
    setError('')
    try {
      const currentDraft = draft()
      const command: FinanceCommand = editing
        ? { kind: 'refund-edit', purchaseId: purchase.id, eventId: editing, draft: currentDraft }
        : { kind: 'refund-add', purchaseId: purchase.id, draft: currentDraft }
      if (await onChange(editing ? '환불을 수정합니다.' : '환불을 기록합니다.', command)) {
        setEditing(undefined)
        setSavings('')
        setExternal('')
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '환불 금액을 확인해 주세요.')
    }
  }

  async function remove(id: string) {
    if (!window.confirm('환불 내역을 역거래로 삭제할까요? 원본 이력은 유지됩니다.')) return
    await onChange('환불을 삭제합니다.', { kind: 'refund-delete', purchaseId: purchase.id, eventId: id })
  }

  function prepareCancellation() {
    setError('')
    try {
      setCancellation(previewPurchaseCancellation(finance, purchase.id))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '구매 취소 정보를 확인할 수 없습니다.')
    }
  }

  async function confirmCancellation() {
    if (!cancellation) return
    const saved = await onChange('구매를 취소합니다.', {
      kind: 'purchase-cancel', purchaseId: purchase.id, expected: cancellation,
    })
    if (saved) {
      setCancellation(undefined)
      setEditing(undefined)
    }
  }

  return (
    <section aria-label="구매 환불 상세" className="form-stack">
      <h3>구매 및 환불</h3>
      <dl className="detail-list">
        <div><dt>원래 구매 금액</dt><dd>{formatWon(funding.savingsWon + funding.externalWon)}</dd></div>
        <div><dt>저축 결제액</dt><dd>{formatWon(funding.savingsWon)}</dd></div>
        <div><dt>외부 결제액</dt><dd>{formatWon(funding.externalWon)}</dd></div>
        <div><dt>저축 환불 누적액</dt><dd>{formatWon(summary.savingsRefundedWon)}</dd></div>
        <div><dt>외부 환불 예정액</dt><dd>{formatWon(summary.externalExpectedWon)}</dd></div>
        <div><dt>외부 환불 실제 수령액</dt><dd>{formatWon(summary.externalReceivedWon)}</dd></div>
        <div><dt>외부 환불 미수령액</dt><dd>{formatWon(summary.externalPendingWon)}</dd></div>
        <div><dt>저축 환불 가능액</dt><dd>{formatWon(summary.savingsUnrefundedWon)}</dd></div>
        <div><dt>외부 추가 예정 가능액</dt><dd>{formatWon(funding.externalWon - summary.externalExpectedWon)}</dd></div>
        <div><dt>구매 상태</dt><dd>{summary.cancelled ? '구매 취소' : '구매 완료'}</dd></div>
        <div><dt>환불 상태</dt><dd>{summary.savingsUnrefundedWon === 0 && summary.externalUnrefundedWon === 0 ? '전체 환불' : summary.savingsRefundedWon > 0 || summary.externalExpectedWon > 0 ? '환불 진행 중' : '환불 없음'}</dd></div>
      </dl>
      <h4>환불 이력</h4>
      {history.length === 0 ? <p>환불 이력이 없습니다.</p> : history.map((event) => (
        <div key={event.id}>
          <span>
            {formatKoreanDateTime(event.occurredAt)} · {event.kind === 'refund'
              ? `저축 ${formatWon(event.savingsWon)}, 외부 예정 ${formatWon(event.externalExpectedWon)}`
              : event.kind === 'external-receipt'
                ? `외부 수령 ${formatWon(event.externalReceivedWon)}`
                : event.kind === 'reversal' ? `역거래: ${event.reason}` : '구매 취소'}
            {reversedIds.has(event.id) ? ' (역거래됨)' : ''}
          </span>
          {(event.kind === 'external-receipt' || (event.kind === 'refund' && !summary.cancelled)) && !reversedIds.has(event.id) && (
            <>
              <button type="button" disabled={saving} onClick={() => {
                setEditing(event.id)
                if (event.kind === 'external-receipt') {
                  setKind('external-receipt')
                  setSavings('')
                  setExternal(String(event.externalReceivedWon))
                } else {
                  setKind('refund')
                  setSavings(String(event.savingsWon))
                  setExternal(String(event.externalExpectedWon))
                }
                setOccurredAt(kstInput(event.occurredAt))
              }}>수정</button>
              <button type="button" disabled={saving} onClick={() => void remove(event.id)}>삭제</button>
            </>
          )}
        </div>
      ))}
      <h4>{editing ? '환불 수정' : '환불 등록'}</h4>
      <label className="field">환불 유형
        <select value={effectiveKind} disabled={saving || Boolean(editing) || summary.cancelled} onChange={(event) => setKind(event.target.value === 'refund' ? 'refund' : 'external-receipt')}>
          {!summary.cancelled && <option value="refund">저축 환불 / 외부 환불 예정</option>}
          <option value="external-receipt">외부 환불 실제 수령</option>
        </select>
      </label>
      {effectiveKind === 'refund' && <MoneyField id="refund-savings" label="저축 환불 금액" value={savings} onChange={setSavings} required={false} disabled={saving} />}
      <MoneyField id="refund-external" label={effectiveKind === 'refund' ? '외부 환불 예정 금액' : '외부 환불 수령 금액'} value={external} onChange={setExternal} required={false} disabled={saving} />
      <label className="field">환불 시각
        <input type="datetime-local" value={occurredAt} onChange={(event) => setOccurredAt(event.target.value)} disabled={saving} />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        {editing && <button type="button" onClick={() => setEditing(undefined)} disabled={saving}>수정 취소</button>}
        <button type="button" className="button button-primary" disabled={saving || !occurredAt} onClick={() => void save()}>{editing ? '환불 수정 저장' : '환불 저장'}</button>
      </div>
      {!summary.cancelled && !cancellation && (
        <button type="button" disabled={saving} onClick={prepareCancellation}>구매 취소</button>
      )}
      {cancellation && !summary.cancelled && (
        <section aria-label="구매 취소 확인" className="form-stack">
          <h4>구매 취소 확인</h4>
          <dl className="detail-list">
            <div><dt>원래 구매 금액</dt><dd>{formatWon(cancellation.purchaseAmountWon)}</dd></div>
            <div><dt>저축 결제액</dt><dd>{formatWon(cancellation.savingsPaymentWon)}</dd></div>
            <div><dt>외부 결제액</dt><dd>{formatWon(cancellation.externalPaymentWon)}</dd></div>
            <div><dt>기존 저축 환불 누적액</dt><dd>{formatWon(cancellation.savingsRefundedWon)}</dd></div>
            <div><dt>외부 환불 예정액</dt><dd>{formatWon(cancellation.externalExpectedWon)}</dd></div>
            <div><dt>외부 실제 환불 수령액</dt><dd>{formatWon(cancellation.externalReceivedWon)}</dd></div>
            <div><dt>외부 미수령 환불 잔액</dt><dd>{formatWon(cancellation.externalPendingWon)}</dd></div>
            <div><dt>취소 후 외부 미수령 예상액</dt><dd>{formatWon(cancellation.externalPaymentWon - cancellation.externalReceivedWon)}</dd></div>
            <div><dt>이번 취소 저축 복구액</dt><dd>{formatWon(cancellation.savingsRecoveryWon)}</dd></div>
            <div><dt>취소 후 예상 저축 잔액</dt><dd>{formatWon(cancellation.balanceAfterWon)}</dd></div>
            <div><dt>위시 항목 복원</dt><dd>{cancellation.wishlistStatus === 'restore' ? '복원 예정' : cancellation.wishlistStatus === 'already-active' ? '이미 목록에 있음' : cancellation.wishlistStatus === 'unlinked' ? '연결 정보 없음, 복원하지 않음' : '해당 없음'}</dd></div>
          </dl>
          <p>외부 결제는 환불 예정으로 기록되며 실제 수령 전에는 저축에 반영되지 않습니다.</p>
          <button type="button" disabled={saving} onClick={() => setCancellation(undefined)}>돌아가기</button>
          <button type="button" disabled={saving} onClick={() => void confirmCancellation()}>구매 취소 확정</button>
        </section>
      )}
    </section>
  )
}

function localKstDateTime(): string {
  return kstInput(new Date().toISOString())
}

function kstInput(value: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value)).replace(' ', 'T')
}
