import type {
  BudgetRule,
  DailySettlement,
  ExpenseRecord,
  OverdraftRecord,
  SavingsLedgerEntry,
  WishlistItem,
} from '../models'

export interface FinanceState {
  budgetRules: BudgetRule[]
  expenses: ExpenseRecord[]
  savingsLedger: SavingsLedgerEntry[]
  settlements: DailySettlement[]
  overdrafts: OverdraftRecord[]
  wishlist: WishlistItem[]
}

export function createEmptyFinanceState(): FinanceState {
  return {
    budgetRules: [],
    expenses: [],
    savingsLedger: [],
    settlements: [],
    overdrafts: [],
    wishlist: [],
  }
}
