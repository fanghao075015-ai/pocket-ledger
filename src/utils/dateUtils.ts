export function formatDateTime(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function formatDateTimeForInput(date: Date): {
  year: string;
  month: string;
  day: string;
  hours: string;
  minutes: string;
} {
  return {
    year: String(date.getFullYear()),
    month: String(date.getMonth() + 1).padStart(2, '0'),
    day: String(date.getDate()).padStart(2, '0'),
    hours: String(date.getHours()).padStart(2, '0'),
    minutes: String(date.getMinutes()).padStart(2, '0'),
  };
}

export function parseDateTime(
  year: string,
  month: string,
  day: string,
  hours: string,
  minutes: string
): Date {
  return new Date(
    parseInt(year),
    parseInt(month) - 1,
    parseInt(day),
    parseInt(hours),
    parseInt(minutes)
  );
}

export function getCurrentDateTime(): Date {
  return new Date();
}

/**
 * 将本地时间转换为本地时间字符串格式（用于 Supabase 查询和写入）
 * 数据库存储的是北京时间（UTC+8）的本地时间字符串，如 "2026-08-09T18:44:15"
 * 不需要做时区转换，直接返回本地时间字符串即可
 */
export function toUTCISOString(localDate: Date): string {
  const year = localDate.getFullYear();
  const month = String(localDate.getMonth() + 1).padStart(2, '0');
  const day = String(localDate.getDate()).padStart(2, '0');
  const hours = String(localDate.getHours()).padStart(2, '0');
  const minutes = String(localDate.getMinutes()).padStart(2, '0');
  const seconds = String(localDate.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
}

/**
 * 获取某天的起始时间（00:00:00）并转为 ISO 字符串
 * 避免重复 new Date() + setHours + toUTCISOString 的组合调用
 */
export function getDayStartISO(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return toUTCISOString(d);
}

/**
 * 获取某天的结束时间（23:59:59）并转为 ISO 字符串
 */
export function getDayEndISO(dateStr: string): string {
  const d = new Date(dateStr + 'T23:59:59');
  return toUTCISOString(d);
}

/**
 * 获取本月起始时间并转为 ISO 字符串
 */
export function getMonthStartISO(): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  return toUTCISOString(start);
}

/**
 * 获取本月结束时间并转为 ISO 字符串
 */
export function getMonthEndISO(): string {
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
  return toUTCISOString(end);
}

/**
 * 获取今日起始时间并转为 ISO 字符串
 */
export function getTodayStartISO(): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return toUTCISOString(start);
}

/**
 * 获取今日结束时间并转为 ISO 字符串
 */
export function getTodayEndISO(): string {
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return toUTCISOString(end);
}

/**
 * 格式化日期为 YYYY-MM-DD 格式（本地时间）
 */
export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 格式化日期为 YYYY-MM-DDTHH:mm:ss 格式（本地时间字符串，非 ISO）
 * 用于传给 handleShowDetail 等需要本地时间格式的场景
 */
export function formatLocalDateTime(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
}

/**
 * 排行榜排序工具函数
 * @param items 待排序的排行数据数组
 * @param sortBy 排序方式：'cash' | 'nonCash' | 'total'(默认)
 * @returns 排序后的新数组
 */
export function sortRanking<T extends { cash: number; nonCash: number; total: number }>(
  items: T[],
  sortBy: 'cash' | 'nonCash' | 'total' = 'total'
): T[] {
  return [...items].sort((a, b) => {
    if (sortBy === 'cash') return b.cash - a.cash;
    if (sortBy === 'nonCash') return b.nonCash - a.nonCash;
    return b.total - a.total;
  });
}

/**
 * 过滤掉虚拟交易（消费撤回）
 */
export function excludeVirtual<T extends { is_virtual?: boolean | null }>(items: T[]): T[] {
  return items.filter(t => !t.is_virtual);
}

/**
 * 计算每日支出统计（现金/非现金）
 * 用于柱状图数据生成，避免重复计算
 */
export function calculateDailyStats(
  transactions: Array<{ transaction_time: string; amount: number; is_non_cash: boolean }>,
  startDate: string,
  endDate: string
): Array<{ date: string; cash: number; nonCash: number }> {
  const dailyStats: Record<string, { cash: number; nonCash: number }> = {};

  // 初始化日期范围
  const start = new Date(startDate);
  const end = new Date(endDate);
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const dateStr = `${year}-${month}-${day}`;
    dailyStats[dateStr] = { cash: 0, nonCash: 0 };
  }

  // 聚合交易数据
  transactions.forEach(t => {
    const localDate = new Date(t.transaction_time);
    const year = localDate.getFullYear();
    const month = String(localDate.getMonth() + 1).padStart(2, '0');
    const day = String(localDate.getDate()).padStart(2, '0');
    const dateStr = `${year}-${month}-${day}`;

    if (dailyStats[dateStr]) {
      if (t.is_non_cash) {
        dailyStats[dateStr].nonCash += Number(t.amount);
      } else {
        dailyStats[dateStr].cash += Number(t.amount);
      }
    }
  });

  // 转换为数组并排序
  return Object.entries(dailyStats)
    .map(([date, stats]) => ({ date, ...stats }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 计算预计剩余金额的纯函数
 * @param budgetAmount 剩余金额登记值
 * @param expenses 支出记录数组
 * @param incomes 收入记录数组
 * @param submitTime 剩余金额登记时间（用于判断消费撤回是否计入）
 * @returns 预计剩余金额
 */
export function calcEstimatedRemaining(
  budgetAmount: number,
  expenses: Array<{ is_non_cash?: boolean | null; amount: number | string }>,
  incomes: Array<{ is_virtual?: boolean | null; amount: number | string; note?: string | null }>,
  submitTime: string
): number {
  const cashExpense = expenses
    .filter(t => !t.is_non_cash)
    .reduce((sum, t) => sum + Number(t.amount), 0);

  const submitTimestamp = new Date(submitTime).getTime();
  const totalIncome = incomes.reduce((sum, t) => {
    if (t.is_virtual) {
      // 兼容中英文冒号：原支出数据: 或 原支出数据：
      const noteMatch = t.note?.match(/原支出数据[:：]([^、]+)/);
      console.log('[calcEstimatedRemaining] 虚拟收入检查:', {
        amount: t.amount,
        note: t.note,
        noteMatch: noteMatch ? noteMatch[1] : null,
        originalTime: noteMatch ? new Date(noteMatch[1]).getTime() : null,
        submitTimestamp,
        shouldInclude: noteMatch ? new Date(noteMatch[1]).getTime() < submitTimestamp : false
      });
      if (noteMatch) {
        const originalTime = new Date(noteMatch[1]).getTime();
        if (originalTime < submitTimestamp) {
          return sum + Number(t.amount);
        }
      }
      return sum;
    }
    return sum + Number(t.amount);
  }, 0);

  return budgetAmount - cashExpense + totalIncome;
}
