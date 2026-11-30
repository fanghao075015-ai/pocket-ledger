/**
 * 通用列表排序工具
 *
 * 与具体业务解耦：调用方只需提供「排序字段 → 取值函数」的 accessors 映射，
 * 任何列表（交易明细、排行榜、记录列表等）都可以复用同一套排序状态与逻辑。
 */

export type SortDirection = 'asc' | 'desc';

export interface SortState {
  field: string;
  direction: SortDirection;
}

export type SortAccessors<T> = Record<string, (item: T) => number | string>;

/**
 * 按排序状态返回新数组（不修改入参）。
 * 同值元素保持原有相对顺序（依赖 Array.prototype.sort 的稳定性）。
 */
export function sortItems<T>(
  items: T[],
  sort: SortState,
  accessors: SortAccessors<T>
): T[] {
  const getValue = accessors[sort.field];
  if (!getValue) return items;

  const factor = sort.direction === 'asc' ? 1 : -1;

  return [...items].sort((a, b) => {
    const va = getValue(a);
    const vb = getValue(b);

    if (typeof va === 'number' && typeof vb === 'number') {
      // 数值字段：先比大小，再按原始顺序兜底，避免出现无意义的抖动
      return (va - vb) * factor;
    }

    return String(va).localeCompare(String(vb)) * factor;
  });
}

/** 交易列表的默认排序取值器：金额按数值、时间按时间戳 */
export const TRANSACTION_SORT_ACCESSORS: SortAccessors<{
  amount: number | string;
  transaction_time: string;
}> = {
  amount: (item) => Number(item.amount) || 0,
  time: (item) => new Date(item.transaction_time).getTime() || 0,
};
