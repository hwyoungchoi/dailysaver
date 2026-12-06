import { useState } from 'react'
import type { FormEvent } from 'react'
import type { ExpenseRecord } from '../domain/models'
import { kstDateKeyFromInstant } from '../domain/finance'
import { formatWon, parseWonInput } from '../lib/format'
import { MoneyField } from '../components/MoneyField'

export interface ExpenseDraftInput {
  id?: string
  name: string
  amountWon: number
  occurredAt: string
}

interface ExpenseEditorProps {
  expense?: ExpenseRecord
  today: string
  saving: boolean
  onSave: (draft: ExpenseDraftInput) => Promise<boolean>
  onDelete: (expense: ExpenseRecord) => Promise<boolean>
  onClose: () => void
}

export function ExpenseEditor({
  expense,
  today,
  saving,
  onSave,
  onDelete,
  onClose,
}: ExpenseEditorProps) {
  const [name, setName] = useState(expense?.name ?? '')
  const [amount, setAmount] = useState(expense?.amountWon.toLocaleString('ko-KR') ?? '')
  const [date, setDate] = useState(expense ? kstDateKeyFromInstant(expense.occurredAt) : today)
  const [continuous, setContinuous] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [formError, setFormError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError('')
    const amountWon = parseWonInput(amount)
    if (!name.trim()) {
      setFormError('지출 항목명을 입력해 주세요.')
      return
    }
    if (!Number.isSafeInteger(amountWon) || amountWon < 1) {
      setFormError('금액은 1원 이상의 정수로 입력해 주세요.')
      return
    }
    if (date > today) {
      setFormError('미래 날짜의 지출은 등록할 수 없어요.')
      return
    }

    const saved = await onSave({
      id: expense?.id,
      name: name.trim(),
      amountWon,
      occurredAt: `${date}T12:00:00+09:00`,
    })
    if (!saved) return
    if (continuous && !expense) {
      setName('')
      setAmount('')
      setDate(today)
    } else {
      onClose()
    }
  }

  async function remove() {
    if (!expense) return
    if (await onDelete(expense)) onClose()
  }

  return (
    <div className="dialog-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !saving) onClose()
    }}>
      <section
        aria-labelledby="expense-dialog-title"
        aria-modal="true"
        className="dialog-panel"
        role="dialog"
      >
        <div className="dialog-heading">
          <div>
            <p className="eyebrow">EXPENSE</p>
            <h2 id="expense-dialog-title">{expense ? '지출 수정' : '지출 등록'}</h2>
          </div>
          <button aria-label="입력 창 닫기" className="icon-button" disabled={saving} onClick={onClose} type="button">×</button>
        </div>
        <form className="form-stack" onSubmit={(event) => void submit(event)}>
          <label className="field" htmlFor="expense-name">
            <span>지출 항목명</span>
            <input
              autoFocus
              disabled={saving}
              id="expense-name"
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              placeholder="예: 점심 식사"
              required
              value={name}
            />
          </label>
          <MoneyField
            disabled={saving}
            id="expense-amount"
            label="지출 금액"
            min={1}
            onChange={setAmount}
            value={amount}
          />
          <label className="field" htmlFor="expense-date">
            <span>지출 날짜</span>
            <input
              id="expense-date"
              disabled={saving}
              max={today}
              onChange={(event) => setDate(event.target.value)}
              required
              type="date"
              value={date}
            />
          </label>
          {!expense && (
            <label className="checkbox-field">
              <input
                checked={continuous}
                disabled={saving}
                onChange={(event) => setContinuous(event.target.checked)}
                type="checkbox"
              />
              저장 후 계속 입력하기
            </label>
          )}
          {formError && <p className="form-error" role="alert">{formError}</p>}
          <div className="dialog-actions">
            {expense && (
              <button
                className="button button-danger-quiet"
                disabled={saving}
                onClick={() => setDeleteConfirm(true)}
                type="button"
              >
                삭제
              </button>
            )}
            <span className="action-spacer" />
            <button className="button button-plain" disabled={saving} onClick={onClose} type="button">취소</button>
            <button className="button button-primary" disabled={saving} type="submit">
              {saving ? '저장 중…' : '저장'}
            </button>
          </div>
        </form>
      </section>

      {deleteConfirm && expense && (
        <div className="dialog-backdrop confirm-backdrop">
          <section aria-labelledby="delete-expense-title" aria-modal="true" className="dialog-panel confirm-panel" role="alertdialog">
            <h2 id="delete-expense-title">지출을 삭제할까요?</h2>
            <p><strong>{expense.name}</strong> · {formatWon(expense.amountWon)}</p>
            <p className="muted-copy">삭제 후에는 정산된 날짜의 저축 금액도 다시 계산될 수 있어요.</p>
            <div className="dialog-actions">
              <button className="button button-plain" disabled={saving} onClick={() => setDeleteConfirm(false)} type="button">돌아가기</button>
              <button className="button button-danger-quiet" disabled={saving} onClick={() => void remove()} type="button">
                {saving ? '삭제 중…' : '삭제 확인'}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
