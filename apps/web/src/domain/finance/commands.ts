import type { DateKey, IsoDateTime } from '../models'
import type { BudgetRuleDraft } from './budgets'
import type { IdFactory } from './ids'
import { changeBudgetRule, deleteDateBudgetRule, deleteExpense, restoreExpense, saveExpense, type ExpenseDraft } from './mutations'
import { appendPurchaseRefund, cancelPurchase, previewPurchaseCancellation, reversePurchaseRefund, type PurchaseCancellationPreview, type RefundDraft } from './purchaseRefunds'
import { createSavingsEntry, deleteWishlistItem, purchaseWishlistItem, reorderWishlist, saveWishlistItem } from './savings'
import { settleOverdraft } from './settlements'
import type { FinanceState } from './state'

export type FinanceCommand =
  | { kind: 'save-expense'; draft: ExpenseDraft; today: DateKey }
  | { kind: 'delete-expense' | 'restore-expense'; expenseId: string }
  | { kind: 'change-budget'; draft: BudgetRuleDraft; date: DateKey; today: DateKey }
  | { kind: 'delete-date-budget'; date: DateKey }
  | { kind: 'savings-entry'; entryKind: 'direct-purchase' | 'manual-deposit' | 'manual-withdrawal'; amountWon: number; externalPaymentWon: number; description: string; occurredAt?: IsoDateTime }
  | { kind: 'wishlist-save'; id?: string; name: string; amountWon: number }
  | { kind: 'wishlist-delete'; id: string }
  | { kind: 'wishlist-order'; ids: string[] }
  | { kind: 'wishlist-purchase'; id: string; externalPaymentWon: number }
  | { kind: 'settle-overdraft'; id: string }
  | { kind: 'refund-add'; purchaseId: string; draft: RefundDraft }
  | { kind: 'refund-edit'; purchaseId: string; eventId: string; draft: RefundDraft }
  | { kind: 'refund-delete'; purchaseId: string; eventId: string }
  | { kind: 'purchase-cancel'; purchaseId: string; expected: PurchaseCancellationPreview }

export function applyFinanceCommand(
  state: FinanceState, command: FinanceCommand, now: IsoDateTime, ids: IdFactory,
): FinanceState {
  switch (command.kind) {
    case 'save-expense': return saveExpense(state, command.draft, command.today, now, ids)
    case 'delete-expense': return deleteExpense(state, command.expenseId, now, ids)
    case 'restore-expense': return restoreExpense(state, command.expenseId, now, ids)
    case 'change-budget': return changeBudgetRule(state, command.draft, command.date, command.today, now, ids)
    case 'delete-date-budget': return deleteDateBudgetRule(state, command.date, now, ids)
    case 'savings-entry': return createSavingsEntry(state, {
      kind: command.entryKind, amountWon: command.amountWon, externalPaymentWon: command.externalPaymentWon,
      description: command.description, occurredAt: command.occurredAt ?? now, recordedAt: now,
    }, ids)
    case 'wishlist-save': return saveWishlistItem(state, {
      id: command.id, name: command.name, amountWon: command.amountWon,
    }, now, ids)
    case 'wishlist-delete': return deleteWishlistItem(state, command.id, now)
    case 'wishlist-order': return reorderWishlist(state, command.ids, now)
    case 'wishlist-purchase': return purchaseWishlistItem(state, command.id, now, now, command.externalPaymentWon, ids)
    case 'settle-overdraft': return settleOverdraft(state, command.id, now, ids)
    case 'refund-add': return appendPurchaseRefund(state, command.purchaseId, command.draft, now, ids)
    case 'refund-edit': return reversePurchaseRefund(state, command.purchaseId, command.eventId, now, '환불 수정', ids, command.draft)
    case 'refund-delete': return reversePurchaseRefund(state, command.purchaseId, command.eventId, now, '환불 삭제', ids)
    case 'purchase-cancel':
      if (JSON.stringify(previewPurchaseCancellation(state, command.purchaseId)) !== JSON.stringify(command.expected)) {
        throw new Error('구매 취소 내용이 변경되었습니다. 최신 내용을 다시 확인해 주세요.')
      }
      return cancelPurchase(state, command.purchaseId, now, ids)
  }
}
