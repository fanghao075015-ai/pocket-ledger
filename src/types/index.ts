export interface ExpenseType {
  id: number;
  name: string;
  icon: string;
  sort_order: number;
  is_active: boolean;
}

export interface IncomeType {
  id: number;
  name: string;
  icon: string;
  sort_order: number;
  is_active: boolean;
}

/**
 * 内置「消费撤回」类型 —— 系统保留，不属于 income_types / expense_types 任何一行。
 *
 * 【为什么不用一条真实的 income_types 记录】
 * 撤回是删除现金支出后由程序自动生成的派生流水，不是用户可选的业务分类。
 * 若把它做成显性类型，用户可以在设置页改名、停用甚至删除，撤回链路会直接崩；
 * 而且它会出现在记账表单里被手动选中，产生本不该存在的"手动记一笔消费撤回"。
 * 因此这里用一个负数保留 id 作为哨兵值：transactions.category_id 是无外键的裸 INTEGER，
 * 允许写入 -1；而自增序列永远只产出正数，两者不可能撞车。
 */
export const VIRTUAL_WITHDRAWAL_TYPE_ID = -1;
export const VIRTUAL_WITHDRAWAL_TYPE_NAME = '消费撤回';

/** 判断某个 category_id 是否为系统保留的内置类型 id */
export function isBuiltinTypeId(categoryId: number | null | undefined): boolean {
  return categoryId === VIRTUAL_WITHDRAWAL_TYPE_ID;
}

export type TransactionType = 'expense' | 'income';

export interface Transaction {
  id: number;
  transaction_time: string;
  transaction_type: TransactionType;
  amount: number;
  /** DB 生成列 amount::text，numeric(10,2) 恒带两位小数（如 "15.00"）；金额筛选必须以此为准 */
  amount_text?: string;
  category_id: number;
  category_type: TransactionType;
  is_non_cash: boolean;
  is_virtual: boolean;
  source_transaction_id: number | null;
  note: string | null;
  created_at: string;
}

export interface TransactionFormData {
  transaction_time: string;
  transaction_type: TransactionType;
  amount: string;
  category_id: number | null;
  is_non_cash: boolean;
  note: string;
}
