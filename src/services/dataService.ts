/**
 * 数据服务层
 * 
 * 封装所有 Supabase 查询，组件不直接调用 supabase
 * 所有请求通过 requestQueue 调度
 */

import { supabase } from '../supabase/client';
import type { Database } from '../supabase/types';
import { requestQueue, cachedRequest, CacheKeys } from './requestQueue';
import { toUTCISOString, getDayStartISO, getDayEndISO, getTodayStartISO, getTodayEndISO, getMonthStartISO, getMonthEndISO, calcEstimatedRemaining } from '../utils/dateUtils';
import { VIRTUAL_WITHDRAWAL_TYPE_ID, VIRTUAL_WITHDRAWAL_TYPE_NAME } from '../types';
// IndexedDB 本地数据层（local-first 架构：本地权威 + 云端后台静默同步）。
// 铁律：IDB 可用时，写操作先落本地、成功即返回；读路径只查本地。
// IDB 不可用（无痕等）时 isLocalStoreAvailable()=false，本文件自动降级走纯云端链路。
import * as local from './localStore';
import {
  localUpsert,
  localDelete,
  liveRows,
  stripLocalFields,
  subscribeSyncState,
  getPendingSyncCount,
  flushSyncNow,
} from './syncService';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];
type RemainingMoney = Database['public']['Tables']['remaining_money']['Row'];

// ==================== localStorage 持久化缓存 ====================

// IndexedDB 首屏快照的 localStorage 影子键（同步可读，供冷启动首帧出数）。
// 每次 IDB 镜像覆盖后由 writeTxIdbSnapshot / bootstrapLocalMirror 刷新；
// 写操作作废时由 invalidateTransactionCache 一并清除。
const TX_IDB_SNAPSHOT_KEY = 'cache:tx_idb_firstpage';

/**
 * 云端写成功后的本地镜像落库（仅用于「IDB 不可用 → 纯云端降级」链路的 LS 影子键刷新）。
 * @deprecated local-first 主链路不再使用；保留给降级分支的日志一致性。
 */
function mirror(_task: () => Promise<boolean>, _tag: string): void {
  // no-op：本地权威模式下不存在「云端→本地」单向镜像
}

/** 把带内部字段的本地行还原成对外契约形状（剥离下划线字段） */
function toPublicRow<T>(row: any): T {
  return stripLocalFields(row) as T;
}

// ==================== local-first 读路径公共件 ====================

/** 从 IDB 读全表并过滤墓碑；null = store 不可用/读取失败（调用方降级云端） */
async function readLiveRows<T>(store: local.LocalStoreName): Promise<T[] | null> {
  if (!local.isLocalStoreAvailable()) return null;
  const rows = await local.getAllRows<any>(store);
  if (rows === null) return null;
  return liveRows(rows).map((r) => toPublicRow<T>(r));
}

/**
 * 【云端数据库退役】CLOUD_DB_DISABLED 下所有「IDB 不可用 → 纯云端降级」分支
 * 统一走这里抛错短路，Supabase 不再承接任何业务读写；异地备份仅 GitHub 快照。
 */
function cloudRetired(): never {
  throw new Error('云端数据库已停用，数据仅存本机（异地恢复请用 GitHub 备份还原）');
}

/** 流水按 transaction_time 倒序（与 DetailPage / 冷启动快照同口径） */
function sortTxDesc(rows: Transaction[]): Transaction[] {
  return [...rows].sort(
    (a, b) => new Date(b.transaction_time).getTime() - new Date(a.transaction_time).getTime()
  );
}

/**
 * 【云端退役后组件层唯一取数入口】读本地全量流水（排除墓碑）。
 * IDB 不可用时抛错（不再有云端兜底），调用方 catch 保持原值不被零覆盖。
 */
export async function getLocalTransactions(): Promise<Transaction[]> {
  const rows = await readLiveRows<Transaction>('transactions');
  if (rows === null) cloudRetired();
  return rows;
}

/**
 * 客户端交易筛选 —— 与服务端 fetchTransactionsFromDB 完全同口径。
 * local-first 模式下所有列表查询在本地行上执行，不再出网。
 */
function filterTransactionsLocal(all: Transaction[], params: TransactionQueryParams): Transaction[] {
  let rows = all;
  if (params.startTime) {
    rows = rows.filter((t) => new Date(t.transaction_time).getTime() >= new Date(params.startTime!).getTime());
  }
  if (params.endTime) {
    rows = rows.filter((t) => new Date(t.transaction_time).getTime() < new Date(params.endTime!).getTime());
  }
  if (params.typeFilter === 'expense') {
    rows = rows.filter((t) => t.transaction_type === 'expense' && !t.is_virtual);
  } else if (params.typeFilter === 'income') {
    rows = rows.filter((t) => t.transaction_type === 'income' && !t.is_virtual);
  } else if (params.typeFilter === 'virtual') {
    rows = rows.filter((t) => t.is_virtual === true);
  } else if (typeof params.typeFilter === 'number') {
    rows = rows.filter(
      (t) =>
        t.category_id === params.typeFilter &&
        !t.is_virtual &&
        (!params.categoryType || t.transaction_type === params.categoryType)
    );
  }
  if (params.paymentFilter === 'cash') {
    rows = rows.filter((t) => !t.is_non_cash);
  } else if (params.paymentFilter === 'nonCash') {
    rows = rows.filter((t) => t.is_non_cash);
  }
  if (params.searchKeyword) {
    const kw = params.searchKeyword.toLowerCase();
    rows = rows.filter((t) => (t.note ?? '').toLowerCase().includes(kw));
  }
  if (params.amountFilterMode === 'eq') {
    const amountKeyword = normalizeAmountKeyword(params.amountFilterMin);
    if (amountKeyword) {
      rows = rows.filter((t) => matchAmountKeyword(t, amountKeyword));
    }
  }
  return rows;
}

/**
 * 本地统计聚合 —— 替代 get-stats Edge Function 的前端调用。
 * 口径与 fetchSummaryFallback 一致：排除 is_virtual；dailyRanking 按「今天」过滤。
 */
function aggregateStatsLocal(
  txs: Transaction[],
  expenseTypes: ExpenseType[],
  params: StatsAggregateParams
): StatsAggregateResult {
  let startTime: string;
  let endTime: string;
  if (params.startTime) {
    // 精确区间视图（预计剩余金额 → 本期）
    startTime = params.startTime;
    endTime = params.endTime ?? new Date().toISOString();
  } else if (params.viewMode === 'daily' && params.selectedDate) {
    startTime = `${params.selectedDate}T00:00:00`;
    endTime = `${params.selectedDate}T23:59:59`;
  } else if (params.viewMode === 'daily') {
    startTime = getTodayStartISO();
    endTime = getTodayEndISO();
  } else if (params.startDate && params.endDate) {
    startTime = `${params.startDate}T00:00:00`;
    endTime = `${params.endDate}T23:59:59`;
  } else {
    startTime = getMonthStartISO();
    endTime = getMonthEndISO();
  }

  const startMs = new Date(startTime).getTime();
  const endMs = new Date(endTime).getTime();
  const inRange = txs.filter((t) => {
    const ms = new Date(t.transaction_time).getTime();
    return ms >= startMs && ms <= endMs;
  });

  let income = 0;
  let cashExpense = 0;
  let nonCashExpense = 0;
  const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
  const dailyStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
  const todayStr = new Date().toISOString().slice(0, 10);

  inRange.forEach((t) => {
    if (t.is_virtual) return;
    if (t.transaction_type === 'income') {
      income += Number(t.amount);
    } else if (t.transaction_type === 'expense') {
      if (t.is_non_cash) nonCashExpense += Number(t.amount);
      else cashExpense += Number(t.amount);
      if (!typeStats[t.category_id]) typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
      if (t.is_non_cash) typeStats[t.category_id].nonCash += Number(t.amount);
      else typeStats[t.category_id].cash += Number(t.amount);
      typeStats[t.category_id].total += Number(t.amount);
      // dailyRanking：仅统计「今天」的支出（与 get-stats 日粒度口径一致）
      if (String(t.transaction_time).slice(0, 10) === todayStr) {
        if (!dailyStats[t.category_id]) dailyStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
        if (t.is_non_cash) dailyStats[t.category_id].nonCash += Number(t.amount);
        else dailyStats[t.category_id].cash += Number(t.amount);
        dailyStats[t.category_id].total += Number(t.amount);
      }
    }
  });

  const toRanking = (stats: Record<number, { cash: number; nonCash: number; total: number }>) =>
    Object.entries(stats)
      .map(([id, s]) => ({ category_id: parseInt(id), ...s }))
      .sort((a, b) => b.total - a.total);

  return {
    income,
    cashExpense,
    nonCashExpense,
    ranking: toRanking(typeStats),
    dailyRanking: toRanking(dailyStats),
    expenseTypes,
    startTime,
    endTime,
  };
}

/** 备注候选本地聚合 —— 替代 get-note-suggestions Edge Function。 */
function aggregateNoteSuggestionsLocal(txs: Transaction[], transactionType: 'expense' | 'income', categoryId: number): NoteSuggestion[] {
  const pool = txs.filter(
    (t) => t.transaction_type === transactionType && t.category_id === categoryId && !t.is_virtual && (t.note ?? '').trim()
  );
  const map = new Map<string, NoteSuggestion>();
  pool.forEach((t) => {
    const note = (t.note ?? '').trim();
    const hit = map.get(note);
    if (hit) {
      hit.count += 1;
      if (String(t.transaction_time) > String(hit.last_used ?? '')) hit.last_used = t.transaction_time;
    } else {
      map.set(note, { note, count: 1, last_used: t.transaction_time });
    }
  });
  return rankNoteSuggestions(Array.from(map.values()));
}

const LS_KEYS = {
  expenseTypes: 'cache:expense_types',
  incomeTypes: 'cache:income_types',
  lastExpense: 'cache:last_expense',
  remainingMoney: 'cache:remaining_money',
  statsAggregate: 'cache:stats_aggregate',
  transactionsList: 'cache:transactions_list',
  postSalary: 'cache:post_salary',
  estimatedRemaining: 'cache:estimated_remaining',
};

// 多键化缓存前缀：真实键名 = 前缀 + paramsKey，切视图/翻月时各参数组合互不覆盖
const LS_PREFIX = {
  statsAggregate: 'cache:stats_aggregate:',
  transactionsList: 'cache:transactions_list:',
  noteSuggestions: 'cache:note_suggestions:',
  /** 「本期精确区间」排行榜落盘快照前缀（按区间分键，见 fetchExactPeriodRanking） */
  exactPeriodStats: 'cache:exact_period_stats:',
};

function lsGet<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * 按前缀清除 localStorage 缓存（多键化缓存的整体失效出口）
 */
function lsRemoveByPrefix(prefix: string) {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) doomed.push(k);
    }
    doomed.forEach(k => {
      localStorage.removeItem(k);
      lsWriteQueue.delete(k);
    });
  } catch { /* ignore */ }
}

// ==================== localStorage 防抖写入 ====================

let lsWriteTimer: NodeJS.Timeout | null = null;
const lsWriteQueue = new Map<string, any>();

/**
 * 防抖写入 localStorage（批量合并多次写入）
 */
function lsSet(key: string, value: any) {
  lsWriteQueue.set(key, value);

  if (lsWriteTimer) {
    clearTimeout(lsWriteTimer);
  }

  lsWriteTimer = setTimeout(() => {
    try {
      for (const [k, v] of lsWriteQueue.entries()) {
        localStorage.setItem(k, JSON.stringify(v));
      }
      lsWriteQueue.clear();
    } catch { /* quota exceeded, ignore */ }
    lsWriteTimer = null;
  }, 100); // 100ms 防抖窗口
}

/**
 * 立即刷新待写入队列（用于关键操作前确保数据已落盘）
 */
export function flushLocalStorageWrites() {
  if (lsWriteTimer) {
    clearTimeout(lsWriteTimer);
    try {
      for (const [k, v] of lsWriteQueue.entries()) {
        localStorage.setItem(k, JSON.stringify(v));
      }
      lsWriteQueue.clear();
    } catch { /* quota exceeded, ignore */ }
    lsWriteTimer = null;
  }
}

/**
 * 强制刷新指定 localStorage 缓存（设置页修改后调用）
 */
export function invalidateLocalStorage(key: keyof typeof LS_KEYS | 'all') {
  if (key === 'all') {
    Object.values(LS_KEYS).forEach(k => localStorage.removeItem(k));
    lsRemoveByPrefix(LS_PREFIX.statsAggregate);
    lsRemoveByPrefix(LS_PREFIX.transactionsList);
  } else if (key === 'statsAggregate') {
    // 多键化后单删基础键无效，必须按前缀清除所有参数组合
    lsRemoveByPrefix(LS_PREFIX.statsAggregate);
  } else if (key === 'transactionsList') {
    lsRemoveByPrefix(LS_PREFIX.transactionsList);
  } else {
    localStorage.removeItem(LS_KEYS[key]);
  }
}

// ==================== 类型数据（localStorage 优先）====================

/**
 * 获取支出类型列表（纯 localStorage 缓存，不走请求队列）
 * 仅在 localStorage 为空时直接查数据库（首次加载或设置页修改后缓存被清除）
 */
export async function fetchExpenseTypes(): Promise<ExpenseType[]> {
  // local-first：IDB 可用时本地即真相源（含 is_active/sort_order 的过滤在本地做）
  const localRows = await readLiveRows<ExpenseType & { is_active?: boolean; sort_order?: number }>('expense_types');
  if (localRows !== null) {
    const active = localRows.filter((t) => t.is_active !== false).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
    lsSet(LS_KEYS.expenseTypes, active);
    return active as ExpenseType[];
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const cached = lsGet<ExpenseType[]>(LS_KEYS.expenseTypes);
  if (cached && cached.length > 0) return cached;

  const { data, error } = await supabase
    .from('expense_types')
    .select('*')
    .eq('is_active', true)
    .order('sort_order');
  if (error) throw error;
  const result = data || [];
  lsSet(LS_KEYS.expenseTypes, result);
  return result;
}

/**
 * 获取收入类型列表（纯 localStorage 缓存，不走请求队列）
 * 仅在 localStorage 为空时直接查数据库（首次加载或设置页修改后缓存被清除）
 */
export async function fetchIncomeTypes(): Promise<IncomeType[]> {
  const localRows = await readLiveRows<IncomeType & { is_active?: boolean; sort_order?: number }>('income_types');
  if (localRows !== null) {
    const active = localRows.filter((t) => t.is_active !== false).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
    lsSet(LS_KEYS.incomeTypes, active);
    return active as IncomeType[];
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const cached = lsGet<IncomeType[]>(LS_KEYS.incomeTypes);
  if (cached && cached.length > 0) return cached;

  const { data, error } = await supabase
    .from('income_types')
    .select('*')
    .eq('is_active', true)
    .order('sort_order');
  if (error) throw error;
  const result = data || [];
  lsSet(LS_KEYS.incomeTypes, result);
  return result;
}

/**
 * 并行获取所有类型数据（纯 localStorage 读取，不走请求队列）
 */
export async function fetchAllTypesParallel() {
  const [expenseTypes, incomeTypes] = await Promise.all([
    fetchExpenseTypes(),
    fetchIncomeTypes(),
  ]);
  return { expenseTypes, incomeTypes };
}


// ==================== 交易数据（短缓存）====================

/**
 * 获取最近一笔真实支出（排除收入与虚拟记录）
 * 用于记账页金额输入框占位符；localStorage 优先，空时通过 requestQueue 拉取
 */
export async function fetchLastExpense(): Promise<Transaction | null> {
  // local-first：从本地流水取最近一笔真实支出
  const localRows = await readLiveRows<Transaction>('transactions');
  if (localRows !== null) {
    const hit = sortTxDesc(
      localRows.filter((t) => t.transaction_type === 'expense' && !t.is_virtual)
    )[0] ?? null;
    if (hit) lsSet(LS_KEYS.lastExpense, hit);
    return hit;
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const cached = lsGet<Transaction>(LS_KEYS.lastExpense);
  if (cached) return cached;

  return cachedRequest(CacheKeys.lastExpense, async () => {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('transaction_type', 'expense')
      .eq('is_virtual', false)
      .order('transaction_time', { ascending: false })
      .limit(1);
    if (error) throw error;
    const result = data?.[0] ?? null;
    // 仅在查到记录时落盘：lsGet 无法区分「缓存了 null」与「无缓存」
    if (result) lsSet(LS_KEYS.lastExpense, result);
    return result;
  }, { ttl: 3000, priority: 1 });
}

// ==================== 「最近支出」的模块级派生状态（记账页占位符）====================
// 【为什么不能只活在 App.tsx 的 useState 里】
// Tab 常驻显隐下记账页组件不会重挂载，其 useEffect([]) 只在首挂跑一次；
// 在明细页删除/编辑掉最新一笔支出后，没有任何机制把新值推给它 → 占位符永远停在旧记录。
// 解法同 estimatedRemaining：数据收口到本模块，写操作后由 refreshLastExpenseState 回源，
// 计算成功即广播，已挂载的记账页组件订阅并 setState、卸载退订。
let lastExpenseRecord: Transaction | null = null;
let lastExpenseLoaded = false;
let lastExpensePending: Promise<Transaction | null> | null = null;
const lastExpenseListeners = new Set<(record: Transaction | null) => void>();

/** 订阅「最近支出」变化（含首次同步回调），返回退订函数 */
export function subscribeLastExpense(
  listener: (record: Transaction | null) => void
): () => void {
  lastExpenseListeners.add(listener);
  // 已有缓存时立即同步推一次，避免组件首帧空窗
  if (lastExpenseLoaded) listener(lastExpenseRecord);
  return () => {
    lastExpenseListeners.delete(listener);
  };
}

/** 同步读取当前缓存的最近支出记录（未加载过时返回 null） */
export function getCachedLastExpense(): Transaction | null {
  return lastExpenseLoaded ? lastExpenseRecord : null;
}

/**
 * 写操作后刷新「最近支出」模块级状态并广播。
 * @param justSaved 刚写入数据库的记录；若它本身是真实支出且比当前缓存更新，可直接乐观采用，省一次回源请求
 * @param force     是否穿透两级读缓存强制回源（写后校准必须为 true）
 */
export async function refreshLastExpenseState(
  justSaved?: Transaction | null,
  force = false
): Promise<Transaction | null> {
  if (force) {
    requestQueue.invalidate([CacheKeys.lastExpense]);
    localStorage.removeItem(LS_KEYS.lastExpense);
  }

  // 乐观路径：刚保存的就是真实支出，且不比缓存记录更旧 → 直接采用，不发请求。
  // force=true（编辑/删除后校准）时禁用此捷径：被改的那笔可能正是当前缓存记录，
  // 其金额/类型已变或它已被删除，必须回源查库拿真值。
  if (!force && justSaved && justSaved.transaction_type === 'expense' && justSaved.is_virtual !== true) {
    const curTime = lastExpenseRecord ? new Date(lastExpenseRecord.transaction_time).getTime() : 0;
    const newTime = new Date(justSaved.transaction_time).getTime();
    if (!lastExpenseLoaded || newTime >= curTime) {
      console.log('[lastExpense] 乐观采用刚保存的记录', { id: justSaved.id, amount: justSaved.amount });
      lastExpenseRecord = justSaved;
      lastExpenseLoaded = true;
      primeLastExpenseCache(justSaved);
      lastExpenseListeners.forEach((l) => l(justSaved));
      return justSaved;
    }
  }

  if (lastExpensePending) return lastExpensePending;

  lastExpensePending = (async () => {
    try {
      const record = await fetchLastExpense();
      console.log('[lastExpense] 回源完成并广播', { id: record?.id ?? null, force });
      lastExpenseRecord = record;
      lastExpenseLoaded = true;
      lastExpenseListeners.forEach((l) => l(record));
      return record;
    } catch (e) {
      console.error('[lastExpense] 回源失败，保留旧值:', e);
      return lastExpenseLoaded ? lastExpenseRecord : null;
    } finally {
      lastExpensePending = null;
    }
  })();

  return lastExpensePending;
}

/**
 * 用刚写入数据库的记录直接更新「最近支出」缓存（记账成功后的乐观收尾）
 * 避免再发一次 fetchLastExpense 请求，也不受队列 minInterval 250ms 影响。
 * 仅接受可作占位符的记录（真实支出、非虚拟），否则清缓存交由下次查库纠正。
 */
export function primeLastExpenseCache(record: Transaction | null | undefined): boolean {
  const usable = !!record
    && record.transaction_type === 'expense'
    && record.is_virtual !== true;
  if (!usable) {
    localStorage.removeItem(LS_KEYS.lastExpense);
    requestQueue.invalidate([CacheKeys.lastExpense]);
    return false;
  }
  lsSet(LS_KEYS.lastExpense, record!);
  return true;
}

/**
 * 获取交易列表（带筛选）
 */
export interface TransactionQueryParams {
  startTime?: string;
  endTime?: string;
  typeFilter?: 'all' | 'expense' | 'income' | 'virtual' | number;
  categoryType?: 'expense' | 'income'; // 当 typeFilter 为数字时，指定该类型属于支出还是收入
  paymentFilter?: 'all' | 'cash' | 'nonCash';
  searchKeyword?: string;
  amountFilterMode?: 'none' | 'eq';
  amountFilterMin?: string;
  amountFilterMax?: string;
  page?: number;
  pageSize?: number;
}

/**
 * 同步读「默认视图第一页」的 localStorage 列表快照（冷启动首帧出数用）。
 *
 * 【键从哪来】DetailPage / App.tsx 预热传给 appStore.loadTransactions 的切片键，
 * 现在统一由 buildTransactionParamsKey(serviceParams) 生成（见该函数注释），
 * 因此这里同样用它生成精确键即可天然对齐 —— 不再需要手写复刻字段顺序，
 * 也不存在「两处同步漏改 → 静默永不命中」的风险。
 */
export function getFirstPageTransactionsSnapshot(): { data: Transaction[]; count: number } | null {
  // IndexedDB 首屏影子快照优先：bootstrapLocalMirror 每次冷启动都按「云端全表镜像
  // → 倒序第一页」重建，比 localStorage 里可能陈年的落盘键更新鲜、口径更准。
  try {
    const raw = localStorage.getItem(TX_IDB_SNAPSHOT_KEY);
    if (raw) {
      const snap = JSON.parse(raw) as { data?: Transaction[]; count?: number };
      if (Array.isArray(snap.data) && snap.data.length > 0) {
        console.log('[snapshot] 命中 IndexedDB 镜像首屏快照, 条数:', snap.data.length);
        return { data: snap.data, count: typeof snap.count === 'number' ? snap.count : snap.data.length };
      }
    }
  } catch { /* ignore */ }

  // 精确键：直接复用 buildTransactionParamsKey，与 fetchTransactions / DetailPage /
  // App.tsx 预热同源。原先此处手写一份字面量 JSON.stringify，任何调用方多传一个
  // 默认态字段（如 amountFilterMode:'none'）就会分叉成两个键 → 缓存互相打不中。
  const exactKey = LS_PREFIX.transactionsList + buildTransactionParamsKey({ page: 0, pageSize: 5 });
  const exact = lsGet<{ data: Transaction[]; count: number }>(exactKey);
  if (exact && Array.isArray(exact.data) && exact.data.length > 0) {
    console.log('[snapshot] 精确键命中列表快照, 条数:', exact.data.length, 'count:', exact.count);
    return exact;
  }

  // 兜底扫描：历史版本曾把 amountFilterMode:'none' / paymentFilter:'all' 等显式值
  // 写进落盘键（isDefaultQuery 对 'none' 判 false 导致精确键从未落过盘），
  // 且 DetailPage 传入的 pageSize 未必是字面量 5。按前缀扫全部列表快照，
  // 取「第一页」中写入时间最新的一份——冷启动首帧出数优先于键洁癖。
  let best: { data: Transaction[]; count: number } | null = null;
  let bestTs = -1;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(LS_PREFIX.transactionsList)) continue;
      let parsed: { data?: Transaction[]; count?: number; _ts?: number } | null;
      try {
        parsed = JSON.parse(localStorage.getItem(key) || 'null');
      } catch {
        continue;
      }
      if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) continue;
      // 仅接受第一页快照（page:0），避免把翻页结果当首屏灌进去
      let paramsPart: Record<string, unknown> | null = null;
      try {
        paramsPart = JSON.parse(key.slice(LS_PREFIX.transactionsList.length));
      } catch {
        continue;
      }
      if (!paramsPart || paramsPart.page !== 0) continue;
      const ts = typeof parsed._ts === 'number' ? parsed._ts : 0;
      if (ts >= bestTs) {
        bestTs = ts;
        best = { data: parsed.data, count: typeof parsed.count === 'number' ? parsed.count : parsed.data.length };
      }
    }
  } catch { /* ignore */ }
  if (best) console.log('[snapshot] 兜底命中列表快照, 条数:', best.data.length, 'count:', best.count);
  return best;
}

/**
 * 交易查询参数的**唯一规范序列化**。所有 paramsKey（localStorage 落盘键、
 * requestQueue 内存键、appStore 切片键、预取键）都必须经本函数产出。
 *
 * 【为什么必须收口】JSON.stringify 的结果同时取决于「调用方是否显式传该字段」
 * 和「对象字面量的键序」—— 实测同一份默认查询出现过两种键：
 *   {"amountFilterMode":"none","amountFilterMin":"","amountFilterMax":"","pageSize":5,"page":0}
 *   {"page":0,"pageSize":5}
 * 后果有两层：
 * 1) 两层读缓存各落一份、各自触发一次「命中 + 后台补刷」→ 同一次进页面对同一
 *    份数据打两次 REST；
 * 2) 更致命 —— appStore 的 transactions 切片只有**一个** _paramsKey 槽位，两个
 *    键来回切换会让每次 loadTransactions 都判为 keyChanged → 缓存彻底失效 →
 *    请求量持续增长（预览日志实测 transactions REST 累计 26 次仍在涨）。
 * 归一规则：默认态字段（undefined / null / 空串 / 'none' / 'all'）一律剔除，
 * 再按固定字段顺序输出 page/pageSize，使任意调用方写法收敛成同一个字符串。
 */
const TX_PARAM_FIELD_ORDER: (keyof TransactionQueryParams)[] = [
  'startTime',
  'endTime',
  'typeFilter',
  'categoryType',
  'paymentFilter',
  'searchKeyword',
  'amountFilterMode',
  'amountFilterMin',
  'amountFilterMax',
];

/** 该字段取值是否等价于「未设置」（默认态），等价则不参与 paramsKey */
function isDefaultTxValue(k: keyof TransactionQueryParams, v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (k === 'amountFilterMode') return v === 'none';
  if (k === 'typeFilter' || k === 'paymentFilter') return v === 'all';
  return false;
}

export function buildTransactionParamsKey(params: TransactionQueryParams = {}): string {
  const out: Record<string, unknown> = {};
  TX_PARAM_FIELD_ORDER.forEach((k) => {
    const v = (params as Record<string, unknown>)[k];
    if (!isDefaultTxValue(k, v)) out[k] = v;
  });
  // page 恒显式输出（含默认页 0），保证与冷启动快照精确键对齐
  out.page = params.page ?? 0;
  if (params.pageSize !== undefined) out.pageSize = params.pageSize;
  return JSON.stringify(out);
}

/**
 * 列表持久缓存的「后台静默刷新」冷却（与 get-stats 同一缺陷模式）。
 * 写操作由 invalidateTransactionCache() 清空本表，记账后仍能立刻回源。
 */
const TX_LIST_REFRESH_COOLDOWN_MS = 15_000;
const txListLastFetchAt = new Map<string, number>();
/**
 * 「后台补刷」的同步去重表。
 * 【为什么冷却不够】requestQueue 只在**出队执行时**才把 key 写进 pendingRequests，
 * 而入队是同步返回 Promise 的 —— 同一 tick 内的两个调用（首挂 effect + Tab 激活
 * effect）都先完成入队、都看不到对方的 in-flight，于是同参数被塞进队列两次、
 * 打两次 REST。冷却时间戳同样在第二次调用之后才登记，拦不住这一对。
 * 这里用一张同步登记的 Set 把「同参数正在补刷」这件事即时告知后续调用，
 * 属于纯并发去重：不改变任何请求参数、数据范围与返回结果。
 */
const txListRefreshInFlight = new Set<string>();

/**
 * 列表补刷的跨实例去重锁（localStorage）。
 * 【为什么需要落盘】预览环境里同一份逻辑可能被多个采集/执行上下文各自实例化，
 * 纯内存 Set / Map 会变成互不可见的副本 → 去重与冷却双双失效、同参数照样各打一次。
 * 值为 { [paramsKey]: 加锁时间戳 }；刷新结束即释放，写操作由 invalidateTransactionCache 整体清除。
 */
const TX_INFLIGHT_LS_KEY = 'cache:tx_refresh_inflight';
/** 锁的兜底过期时间：万一某次刷新链路异常未走到 finally，也不会永久卡死补刷 */
const TX_INFLIGHT_LOCK_TTL_MS = 30_000;

function readTxInflight(): Record<string, number> {
  try {
    const raw = localStorage.getItem(TX_INFLIGHT_LS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** 尝试占用该 paramsKey 的补刷锁；已被其他实例持有则返回 false（本次跳过补刷） */
function tryLockTxRefresh(paramsKey: string): boolean {
  const map = readTxInflight();
  const held = map[paramsKey] ?? 0;
  if (held && Date.now() - held < TX_INFLIGHT_LOCK_TTL_MS) return false;
  try {
    map[paramsKey] = Date.now();
    localStorage.setItem(TX_INFLIGHT_LS_KEY, JSON.stringify(map));
  } catch {
    /* quota exceeded, ignore */
  }
  return true;
}

function unlockTxRefresh(paramsKey: string) {
  try {
    const map = readTxInflight();
    if (map[paramsKey] !== undefined) {
      delete map[paramsKey];
      localStorage.setItem(TX_INFLIGHT_LS_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore */
  }
}

/**
 * 冷却时间戳的**跨实例**存储（localStorage）。
 * 【为什么不能只用内存 Map】预览环境里同一个 bundle 会被多个上下文各自实例化
 * （日志同源出现两份 `[fetchTransactions] isDefaultQuery` 即为证据），此时模块级
 * Map / Set 是两份互不可见的副本 → 冷却与去重全部失效、同参数照样各打一次。
 * 落盘后任意实例都能读到同一条「最近出网时间」，冷却真正生效。
 * 值为 { [paramsKey]: 时间戳 }；invalidateTransactionCache() 整体清除。
 */
const TX_COOLDOWN_LS_KEY = 'cache:tx_refresh_at';

function readTxCooldown(): Record<string, number> {
  try {
    const raw = localStorage.getItem(TX_COOLDOWN_LS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function writeTxCooldown(map: Record<string, number>) {
  try {
    localStorage.setItem(TX_COOLDOWN_LS_KEY, JSON.stringify(map));
  } catch {
    /* quota exceeded, ignore */
  }
}

function markTxFetched(paramsKey: string) {
  const map = readTxCooldown();
  map[paramsKey] = Date.now();
  writeTxCooldown(map);
}

function getTxFetchedAt(paramsKey: string): number {
  return readTxCooldown()[paramsKey] ?? 0;
}

function clearTxFetched(paramsKey: string) {
  const map = readTxCooldown();
  if (map[paramsKey] !== undefined) {
    delete map[paramsKey];
    writeTxCooldown(map);
  }
}

export async function fetchTransactions(params: TransactionQueryParams = {}) {
  const paramsKey = buildTransactionParamsKey(params);

  // local-first：IDB 可用时全部在本地行上筛选/排序/分页，零网络请求
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const sorted = sortTxDesc(allLocal);
    const filtered = filterTransactionsLocal(sorted, params);
    const count = filtered.length;
    let pageRows = filtered;
    if (params.page !== undefined && params.pageSize) {
      const from = params.page * params.pageSize;
      pageRows = filtered.slice(from, from + params.pageSize);
    }
    const result = { data: pageRows, count };
    // 默认视图第一页同步落 LS 影子键，供冷启动首帧与既有快照链路使用
    const isDefaultQuery =
      !params.startTime &&
      !params.endTime &&
      (!params.typeFilter || params.typeFilter === 'all') &&
      (!params.paymentFilter || params.paymentFilter === 'all') &&
      !params.searchKeyword &&
      (!params.amountFilterMode || params.amountFilterMode === 'none') &&
      !params.amountFilterMin &&
      !params.amountFilterMax &&
      (params.page ?? 0) === 0;
    if (isDefaultQuery) {
      lsSet(LS_PREFIX.transactionsList + paramsKey, result);
      writeTxIdbSnapshot(result.data, result.count);
    }
    return result;
  }

  // ==================== IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）====================
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const isDefaultQuery =
    !params.startTime &&
    !params.endTime &&
    (!params.typeFilter || params.typeFilter === 'all') &&
    (!params.paymentFilter || params.paymentFilter === 'all') &&
    !params.searchKeyword &&
    (!params.amountFilterMode || params.amountFilterMode === 'none') &&
    !params.amountFilterMin &&
    !params.amountFilterMax &&
    (params.page ?? 0) === 0;
  const lsKey = LS_PREFIX.transactionsList + paramsKey;

  console.log('[fetchTransactions] 降级云端链路 isDefaultQuery:', isDefaultQuery, 'paramsKey:', paramsKey);

  if (isDefaultQuery) {
    const cached = lsGet<{ data: Transaction[]; count: number }>(lsKey);
    if (cached) {
      const lastAt = Math.max(txListLastFetchAt.get(paramsKey) ?? 0, getTxFetchedAt(paramsKey));
      if (
        (lastAt && Date.now() - lastAt < TX_LIST_REFRESH_COOLDOWN_MS) ||
        txListRefreshInFlight.has(paramsKey) ||
        !tryLockTxRefresh(paramsKey)
      ) {
        return cached;
      }
      txListLastFetchAt.set(paramsKey, Date.now());
      markTxFetched(paramsKey);
      txListRefreshInFlight.add(paramsKey);
      cachedRequest(
        CacheKeys.transactions(paramsKey),
        async () => {
          const refreshed = await fetchTransactionsFromDB(params);
          lsSet(lsKey, refreshed);
          if (isDefaultQuery) writeTxIdbSnapshot(refreshed.data ?? [], refreshed.count ?? 0);
          return refreshed;
        },
        { ttl: 15000, staleWhileRevalidate: true }
      )
        .catch(() => {
          txListLastFetchAt.delete(paramsKey);
          clearTxFetched(paramsKey);
        })
        .finally(() => {
          txListRefreshInFlight.delete(paramsKey);
          unlockTxRefresh(paramsKey);
        });
      return cached;
    }
  }

  return cachedRequest(
    CacheKeys.transactions(paramsKey),
    async () => {
      const result = await fetchTransactionsFromDB(params);
      if (isDefaultQuery) {
        lsSet(lsKey, result);
        txListLastFetchAt.set(paramsKey, Date.now());
        markTxFetched(paramsKey);
      }
      if (isDefaultQuery) writeTxIdbSnapshot(result.data ?? [], result.count ?? 0);
      return result;
    },
    { ttl: 15000, staleWhileRevalidate: true, priority: 3 }
  );
}

/**
 * 预取相邻页：把目标页塞进 requestQueue 内存缓存（ttl 15s），不写 localStorage。
 *
 * 【为什么安全】
 * - 键与 fetchTransactions 的 cachedRequest(CacheKeys.transactions(paramsKey)) 完全同源，
 *   真实翻页命中同一 ttl/失效规则，不存在第二套生命周期；
 *   写操作后 invalidateTransactionCache() 的 /^transactions:/ 前缀作废照样清得掉它。
 * - isDefaultQuery 对 page≥1 恒 false → 天然不落盘，不会把非默认视图快照喂给冷启动首帧。
 * - staleWhileRevalidate 保持默认 true：翻页时若预取结果仍在 ttl 内但已过期，
 *   先秒回旧值、后台再校准 —— 观感即"翻页零等待"。
 * 【为什么要 pending 去重】requestQueue.execute 在入队阶段就返回 Promise，
 *   同 key 连发两次会往队列里插两个任务、白占一次 250ms 出队额度。
 */
const adjacentPreflight = new Set<string>();

export function prefetchAdjacentTransactions(params: TransactionQueryParams): void {
  // local-first：列表查询走本地行，翻页零网络 —— 预取退化为 no-op（保留导出签名兼容调用方）
  if (local.isLocalStoreAvailable()) return;
  const paramsKey = buildTransactionParamsKey(params);
  const cacheKey = CacheKeys.transactions(paramsKey);
  if (adjacentPreflight.has(cacheKey)) return;
  adjacentPreflight.add(cacheKey);
  console.log('[prefetch] 降级云端链路：预取相邻页', { page: params.page, pageSize: params.pageSize });
  cachedRequest(
    cacheKey,
    async () => await fetchTransactionsFromDB(params),
    { ttl: 15000, staleWhileRevalidate: true, priority: 3 }
  )
    .then(() => {
      console.log('[prefetch] 预取完成', { page: params.page });
    })
    .catch(() => { /* 预取失败静默：真实翻页会自己重试 */ })
    .finally(() => { adjacentPreflight.delete(cacheKey); });
}

/**
 * 金额模糊匹配的关键词归一化 —— 服务端 ilike 与客户端二次过滤必须共用本函数。
 *
 * 【为什么会失效】DB 的 amount 是 numeric(10,2)，生成列 amount_text 恒带两位小数
 * （"15.00"、"3.00"）；而 JS 里 String(15.00) 会丢成 "15"。原先服务端按 amount_text
 * 匹配、客户端按 String(t.amount) 匹配，两套字符串对同一笔记录结论不同，
 * 观感即「输 15 明明有记录却查不到 / 列表被滤空」。
 *
 * 【口径】按用户输入的形态分流，兼顾「模糊包含」与「两端一致」：
 * - 不含小数点（如 "15"）：直接用裸数字子串，保留模糊语义 —— 命中 15.00 / 15.50 / 115.00；
 * - 小数部分末位为 0（如 "15." / "15.0" / "15.50"）：补齐成两位小数定长文本再比较，
 *   使 "15." 等价于 "15.00"、"15.50" 等价于自身，避免小数点被当字面量导致漏匹配；
 * - 小数部分末位非 0（如 "15.5" / "1." ）：保持原样作子串匹配，
 *   这样 "15.5" 仍能命中 15.50/115.50，符合 placeholder 承诺的「16 → 16/16.5/165」。
 * ⚠️ 不能无条件补零："15"→"15.00" 会把模糊筛选退化成精确等于（实测输入 3 时
 *    命中数从 154 个值骤降到 9 个），也不能去尾零："15."→"15" 会连 15.50 一起命中。
 */
export function normalizeAmountKeyword(value: unknown): string {
  const raw = (typeof value === 'string' ? value : String(value ?? '')).replace(/[^0-9.]/g, '');
  if (!raw || raw === '.' || raw === '..') return '';
  if (!raw.includes('.')) return raw;
  const [intPart, decPart = ''] = raw.split('.');
  // 仅当小数部分以 0 结尾（含空小数）时才补齐对齐，否则保持用户输入的模糊子串语义
  if (decPart.endsWith('0') || decPart === '') {
    return `${intPart || '0'}.${decPart.padEnd(2, '0').slice(0, 2)}`;
  }
  return raw;
}

/** 单条记录是否命中金额模糊关键词（空关键词视为命中，交由上层短路） */
export function matchAmountKeyword(record: Pick<Transaction, 'amount' | 'amount_text'>, keyword: string): boolean {
  if (!keyword) return true;
  // 优先用 DB 返回的 amount_text；历史缓存快照缺该列时回退 number 并补齐同口径
  const text = record.amount_text ?? (Number.isFinite(Number(record.amount)) ? String(record.amount) : '');
  return text.includes(keyword);
}

/**
 * 从数据库查询交易记录（内部函数）
 */
async function fetchTransactionsFromDB(params: TransactionQueryParams): Promise<{ data: Transaction[]; count: number }> {
  // 云端数据库已退役：本函数仅在降级链路内被调用，入口处兜底短路
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  let query = supabase.from('transactions').select('*', { count: 'exact' });

  // 时间范围
  if (params.startTime) {
    query = query.gte('transaction_time', params.startTime);
  }
  if (params.endTime) {
    query = query.lt('transaction_time', params.endTime);
  }

  // 类型筛选
  if (params.typeFilter === 'expense') {
    query = query.eq('transaction_type', 'expense').eq('is_virtual', false);
  } else if (params.typeFilter === 'income') {
    query = query.eq('transaction_type', 'income').eq('is_virtual', false);
  } else if (params.typeFilter === 'virtual') {
    query = query.eq('is_virtual', true);
  } else if (typeof params.typeFilter === 'number') {
    query = query.eq('category_id', params.typeFilter).eq('is_virtual', false);
    // 同时限定 transaction_type，避免支出/收入类型 id 重复导致数据混淆
    if (params.categoryType) {
      query = query.eq('transaction_type', params.categoryType);
    }
  }

  // 支付方式筛选
  if (params.paymentFilter === 'cash') {
    query = query.eq('is_non_cash', false);
  } else if (params.paymentFilter === 'nonCash') {
    query = query.eq('is_non_cash', true);
  }

  // 备注搜索
  if (params.searchKeyword) {
    query = query.ilike('note', `%${params.searchKeyword}%`);
  }

  // 金额筛选：仅保留「等于（模糊）」一种模式
  if (params.amountFilterMode === 'eq') {
    const amountKeyword = normalizeAmountKeyword(params.amountFilterMin);

    console.log('[fetchTransactionsFromDB] 金额筛选参数:', {
      mode: params.amountFilterMode,
      rawMin: params.amountFilterMin,
      amountKeyword
    });

    if (amountKeyword) {
      query = query.ilike('amount_text', `%${amountKeyword}%`);
      console.log('[fetchTransactionsFromDB] 金额模糊匹配(ilike):', amountKeyword);
    }
  }

  // 排序和分页
  query = query.order('transaction_time', { ascending: false });

  if (params.page !== undefined && params.pageSize) {
    const from = params.page * params.pageSize;
    const to = from + params.pageSize - 1;
    query = query.range(from, to);
  }

  const { data, error, count } = await query;

  if (error) throw error;
  return { data: data || [], count: count || 0 };
}

// ==================== 统计数据 ====================

/**
 * 统计汇总参数
 */
export interface SummaryParams {
  viewMode: 'monthly' | 'daily' | 'postSalary';
  selectedDate?: string;
  startDate?: string;
  endDate?: string;
}

/**
 * 获取统计汇总数据
 */
export async function fetchSummaryData(params: SummaryParams) {
  const paramsKey = JSON.stringify(params);

  // local-first：本地流水直接聚合，口径与原回源链路一致（排除 is_virtual）
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    let startTime: string, endTime: string;
    if (params.viewMode === 'daily') {
      startTime = getTodayStartISO();
      endTime = getTodayEndISO();
    } else if (params.selectedDate) {
      startTime = `${params.selectedDate}T00:00:00`;
      endTime = `${params.selectedDate}T23:59:59`;
    } else if (params.startDate && params.endDate) {
      startTime = `${params.startDate}T00:00:00`;
      endTime = `${params.endDate}T23:59:59`;
    } else {
      startTime = getMonthStartISO();
      endTime = getMonthEndISO();
    }
    const startMs = new Date(startTime).getTime();
    const endMs = new Date(endTime).getTime();
    const scoped = allLocal.filter((t) => {
      const ms = new Date(t.transaction_time).getTime();
      return ms >= startMs && ms <= endMs;
    });
    const slim = scoped.map((t) => ({
      transaction_type: t.transaction_type,
      amount: t.amount,
      is_non_cash: t.is_non_cash,
      is_virtual: t.is_virtual,
    }));
    let income = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    slim.forEach((t) => {
      if (t.transaction_type === 'income' && !t.is_virtual) {
        income += Number(t.amount);
      } else if (t.transaction_type === 'expense' && !t.is_virtual) {
        if (t.is_non_cash) nonCashExpense += Number(t.amount);
        else cashExpense += Number(t.amount);
      }
    });
    return { transactions: slim, income, cashExpense, nonCashExpense, startTime, endTime };
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return cachedRequest(
    CacheKeys.summary(paramsKey),
    async () => {
      const now = new Date();
      let startTime: string, endTime: string;

      if (params.viewMode === 'daily') {
        startTime = getTodayStartISO();
        endTime = getTodayEndISO();
      } else if (params.selectedDate) {
        startTime = `${params.selectedDate}T00:00:00`;
        endTime = `${params.selectedDate}T23:59:59`;
      } else if (params.startDate && params.endDate) {
        startTime = `${params.startDate}T00:00:00`;
        endTime = `${params.endDate}T23:59:59`;
      } else {
        startTime = getMonthStartISO();
        endTime = getMonthEndISO();
      }

      const { data: transactions, error } = await supabase
        .from('transactions')
        .select('transaction_type, amount, is_non_cash, is_virtual')
        .gte('transaction_time', startTime)
        .lte('transaction_time', endTime)
        .order('transaction_time', { ascending: false });

      if (error) throw error;

      // 计算汇总
      let income = 0;
      let cashExpense = 0;
      let nonCashExpense = 0;

      (transactions || []).forEach(t => {
        if (t.transaction_type === 'income' && !t.is_virtual) {
          income += Number(t.amount);
        } else if (t.transaction_type === 'expense' && !t.is_virtual) {
          if (t.is_non_cash) {
            nonCashExpense += Number(t.amount);
          } else {
            cashExpense += Number(t.amount);
          }
        }
      });

      return {
        transactions: transactions || [],
        income,
        cashExpense,
        nonCashExpense,
        startTime,
        endTime,
      };
    },
    { ttl: 5000, priority: 2 } // 5秒缓存
  );
}

/**
 * 获取剩余金额列表（localStorage 优先，通过串行队列 P2 调度）
 * @param forceRefresh 写操作后传 true：跳过 LS/IDB 两层本地短路，直接以云端为准回源，
 *   并顺带清掉可能残留的脏 LS 键 —— 这是「以云端为准」铁律在读取侧的落地点。
 */
export async function fetchRemainingMoney(forceRefresh = false): Promise<RemainingMoney[]> {
  // local-first：本地即真相源，forceRefresh 无意义（保留签名兼容调用方）；按 created_at 倒序
  const localRows = await readLiveRows<RemainingMoney & { created_at?: string }>('remaining_money');
  if (localRows !== null) {
    const sorted = [...localRows].sort(
      (a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime()
    );
    lsSet(LS_KEYS.remainingMoney, sorted);
    return sorted as RemainingMoney[];
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  void forceRefresh;
  const cached = lsGet<RemainingMoney[]>(LS_KEYS.remainingMoney);
  if (cached && cached.length > 0) return cached;

  return cachedRequest(CacheKeys.remainingMoney, async () => {
    const { data, error } = await supabase
      .from('remaining_money')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    const result = data || [];
    // 云端为准：空列表同样落盘（先删队列 lsSet 再 removeItem，防 100ms 防抖竞态）
    lsSet(LS_KEYS.remainingMoney, result);
    if (result.length === 0) localStorage.removeItem(LS_KEYS.remainingMoney);
    console.log('[fetchRemainingMoney] 降级云端回源完成，条数:', result.length);
    return result;
  }, { ttl: 10000, staleWhileRevalidate: true, priority: 2 });
}

/**
 * 「本月小结」直连回源（get-stats 不可用时的降级链路）
 *
 * 【为什么必须收口到服务层】
 * DetailPage 原先在组件里直接 `supabase.from('transactions')` 查区间流水再前端聚合，
 * 既不检查 error、也不受 requestQueue 限流保护：记账后的请求风暴里这条查询最容易被拒，
 * 返回 data=null 时被当成「这个月没有流水」→ 汇总刷成 ¥0 且静默无提示。
 * 现在统一走这里：失败必 throw，让调用方进入明确的错误态而不是假装有数据。
 *
 * @returns income / cashExpense / nonCashExpense；口径与 get-stats 日粒度一致（排除 is_virtual）
 */
export interface SummaryFallbackResult {
  income: number;
  cashExpense: number;
  nonCashExpense: number;
}

export async function fetchSummaryFallback(params: {
  startTime: string;
  endTime: string;
}): Promise<SummaryFallbackResult> {
  // local-first：本地流水聚合，口径不变（排除 is_virtual）
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const startMs = new Date(params.startTime).getTime();
    const endMs = new Date(params.endTime).getTime();
    let income = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    allLocal.forEach((t) => {
      const ms = new Date(t.transaction_time).getTime();
      if (ms < startMs || ms > endMs) return;
      if (t.is_virtual) return;
      if (t.transaction_type === 'income') income += Number(t.amount);
      else if (t.transaction_type === 'expense') {
        if (t.is_non_cash) nonCashExpense += Number(t.amount);
        else cashExpense += Number(t.amount);
      }
    });
    return { income, cashExpense, nonCashExpense };
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATS_TIMEOUT_MS);
  try {
    const { data, error } = await supabase
      .from('transactions')
      .select('transaction_type, amount, is_non_cash, is_virtual, transaction_time')
      .gte('transaction_time', params.startTime)
      .lte('transaction_time', params.endTime)
      .abortSignal(controller.signal);

    if (error) {
      console.error('[fetchSummaryFallback] 直连回源查询失败:', error.message);
      throw new Error(`统计数据回源失败: ${error.message}`);
    }
    if (!Array.isArray(data)) {
      // null / undefined 一律视为「这次没查到」，绝不能当空数组算出全 0 交给 UI
      throw new Error('统计数据回源返回空响应');
    }

    let income = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    data.forEach((t: any) => {
      if (t.is_virtual) return;
      if (t.transaction_type === 'income') {
        income += Number(t.amount);
      } else if (t.transaction_type === 'expense') {
        if (t.is_non_cash) nonCashExpense += Number(t.amount);
        else cashExpense += Number(t.amount);
      }
    });
    console.log('[fetchSummaryFallback] 直连回源成功', {
      rows: data.length,
      income,
      cashExpense,
      nonCashExpense,
    });
    return { income, cashExpense, nonCashExpense };
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error(`统计数据回源超时（${STATS_TIMEOUT_MS}ms）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ==================== 发薪后数据 ====================

/**
 * 发薪后聚合结果（区间边界 + 收支合计 + 分类排行榜）
 */
export interface PostSalaryResult {
  postSalaryStartDate: string;
  postSalaryEndDate: string | null;
  totalIncome: number;
  cashExpense: number;
  nonCashExpense: number;
  ranking: Array<{ category_id: number; cash: number; nonCash: number; total: number }>;
  expenses?: any[];
  incomes?: any[];
}

// 【为什么必须做模块级缓存 + 订阅广播】
// PostSalaryCard 的取数 effect 依赖数组是 [salaryType]，而记账/删除/编辑都不会改变
// 「工资」这个收入类型 → effect 永不重跑。原先两级缓存（localStorage + requestQueue）
// 虽然被 invalidateTransactionCache() 清掉了，但没有任何人去重新读它 ——
// 观感即「记完账切到统计页，本月小结更新了，发薪后支出还是旧值，再切一次才更新」。
// 这是「派生值只活在组件 useState」这类 bug 在本项目的第四次复发，范式统一照抄
// subscribeEstimatedRemaining / subscribeStatsAggregate。
const postSalaryLiveCache = new Map<number, PostSalaryResult>();
const postSalaryListeners = new Set<(result: PostSalaryResult | null, salaryTypeId: number) => void>();

/**
 * 广播发薪后数据变化。
 * result 为 null 表示「作废」（请求失败），不是「该区间没有流水」——
 * 订阅方应保留已渲染数字并转可重试态，绝不能刷成 ¥0。
 */
function notifyPostSalary(salaryTypeId: number, result: PostSalaryResult | null) {
  postSalaryListeners.forEach((l) => l(result, salaryTypeId));
}

/**
 * 订阅发薪后数据变化。
 * 订阅时把内存里已有的键全推一遍，组件按当前 salaryTypeId 自取 ——
 * 这样首帧就能拿到旧数据，不必干等一次网络往返。
 */
export function subscribePostSalary(
  listener: (result: PostSalaryResult | null, salaryTypeId: number) => void
): () => void {
  postSalaryListeners.add(listener);
  postSalaryLiveCache.forEach((result, salaryTypeId) => listener(result, salaryTypeId));
  return () => {
    postSalaryListeners.delete(listener);
  };
}

/** 同步读取发薪后数据（内存优先，未命中则尝试 localStorage 冷启动快照）；无数据返回 null */
export function getCachedPostSalary(salaryTypeId: number): PostSalaryResult | null {
  const inMemory = postSalaryLiveCache.get(salaryTypeId);
  if (inMemory) return inMemory;
  const fromLs = lsGet<any>(LS_KEYS.postSalary);
  if (fromLs && fromLs._salaryTypeId === salaryTypeId && fromLs.postSalaryStartDate) {
    const { _salaryTypeId, ...rest } = fromLs;
    postSalaryLiveCache.set(salaryTypeId, rest as PostSalaryResult);
    return rest as PostSalaryResult;
  }
  return null;
}

// 发薪后「区间统计」的模块级缓存 + 广播（与 postSalaryLiveCache 同一范式，
// 服务的是卡片内「选中某日 / 首次未就绪」这条独立取数链路）
const postSalaryRangeLiveCache = new Map<string, PostSalaryRangeStats>();
const postSalaryRangeListeners = new Set<(result: PostSalaryRangeStats | null, liveKey: string) => void>();

/**
 * 广播区间统计变化。result 为 null 表示「作废」（请求失败），
 * 订阅方必须保留已渲染数字，绝不能刷成 ¥0。
 */
function notifyPostSalaryRange(liveKey: string, result: PostSalaryRangeStats | null) {
  postSalaryRangeListeners.forEach((l) => l(result, liveKey));
}

/** 订阅发薪后区间统计变化；订阅时把内存里已有的键全推一遍，组件按当前区间自取 */
export function subscribePostSalaryRange(
  listener: (result: PostSalaryRangeStats | null, liveKey: string) => void
): () => void {
  postSalaryRangeListeners.add(listener);
  postSalaryRangeLiveCache.forEach((result, liveKey) => listener(result, liveKey));
  return () => {
    postSalaryRangeListeners.delete(listener);
  };
}

/** 同步读取区间统计快照（冷启动首帧出数用）；无数据返回 null */
export function getCachedPostSalaryRange(
  startTimeStr: string,
  endTimeStr: string
): PostSalaryRangeStats | null {
  return postSalaryRangeLiveCache.get(`${startTimeStr}~${endTimeStr}`) ?? null;
}

/**
 * 作废发薪后数据的全部缓存层（内存 + localStorage + requestQueue），并广播「作废」信号。
 * ⚠️ 必须一并清 requestQueue 里 stats:postSalary* 的条目，否则下一次调用会直接
 * 命中队列的内存缓存、既不回源也不广播 —— 两级缓存只清一层是本项目反复踩过的坑。
 * 广播 null 同样关键：组件侧的取数 effect 只依赖 [salaryType]，记账不会让它重跑，
 * 唯有靠广播把它推回「回源」这条路。
 */
export function invalidatePostSalaryCache() {
  const invalidatedIds = Array.from(postSalaryLiveCache.keys());
  const invalidatedRangeKeys = Array.from(postSalaryRangeLiveCache.keys());
  postSalaryLiveCache.clear();
  postSalaryRangeLiveCache.clear();
  localStorage.removeItem(LS_KEYS.postSalary);
  // 区间统计的键形如 stats:postSalaryRange:<start>~<end>，前缀同样是 stats:postSalary
  requestQueue.invalidate(/^stats:postSalary/);
  console.log('[postSalary] 流水已变更，清空发薪后数据缓存（内存 + localStorage + requestQueue）', {
    invalidatedIds,
    invalidatedRangeKeys,
  });
  // 通知所有订阅方：旧值已作废，请回源重取（null ≠ 该区间没有流水）
  invalidatedIds.forEach((id) => notifyPostSalary(id, null));
  invalidatedRangeKeys.forEach((k) => notifyPostSalaryRange(k, null));
}

/**
 * 获取发薪后统计数据
 */
export async function fetchPostSalaryData(salaryTypeId: number): Promise<PostSalaryResult | null> {
  const cacheKey = `stats:postSalary:${salaryTypeId}`;

  // localStorage 持久化缓存：刷新时立即返回上次数据，后台静默刷新
  const lsKey = LS_KEYS.postSalary;
  const lsCached = lsGet<any>(lsKey);
  if (lsCached && lsCached._salaryTypeId === salaryTypeId && lsCached.postSalaryStartDate) {
    const { _salaryTypeId, ...rest } = lsCached;
    // 后台静默刷新，不阻塞当前渲染；结果经广播出口推给已挂载的卡片
    cachedRequest(
      cacheKey as any,
      async () => {
        const result = await fetchPostSalaryDataFromDB(salaryTypeId);
        if (result) {
          lsSet(lsKey, { ...result, _salaryTypeId: salaryTypeId });
          postSalaryLiveCache.set(salaryTypeId, result);
          notifyPostSalary(salaryTypeId, result);
        }
        return result;
      },
      { ttl: 10000, staleWhileRevalidate: true, priority: 2 }
    ).catch(() => {});
    return rest as PostSalaryResult;
  }

  return cachedRequest(
    cacheKey as any,
    async () => {
      const result = await fetchPostSalaryDataFromDB(salaryTypeId);
      if (result) {
        lsSet(lsKey, { ...result, _salaryTypeId: salaryTypeId });
        postSalaryLiveCache.set(salaryTypeId, result);
        notifyPostSalary(salaryTypeId, result);
      }
      return result;
    },
    { ttl: 10000, priority: 2 }
  );
}

/**
 * 从数据库获取发薪后数据（内部函数）
 */
async function fetchPostSalaryDataFromDB(salaryTypeId: number): Promise<PostSalaryResult | null> {
  // local-first：全部在本地流水上计算，口径与下方云端降级链路一致
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const salaries = sortTxDesc(
      allLocal.filter((t) => t.transaction_type === 'income' && t.category_id === salaryTypeId && !t.is_virtual)
    );
    if (salaries.length === 0) return null;
    const latestSalaryTime = salaries[0].transaction_time;
    const laterSalaries = allLocal
      .filter((t) => t.transaction_type === 'income' && t.category_id === salaryTypeId && !t.is_virtual)
      .filter((t) => new Date(t.transaction_time).getTime() > new Date(latestSalaryTime).getTime())
      .sort((a, b) => new Date(a.transaction_time).getTime() - new Date(b.transaction_time).getTime());
    const nextSalaryTime = laterSalaries[0]?.transaction_time || null;

    const latestMs = new Date(latestSalaryTime).getTime();
    const nextMs = nextSalaryTime ? new Date(nextSalaryTime).getTime() : Infinity;
    const inWindow = (t: Transaction) => {
      const ms = new Date(t.transaction_time).getTime();
      return ms >= latestMs && ms < nextMs;
    };
    const postSalaryExpenses = allLocal.filter((t) => t.transaction_type === 'expense' && inWindow(t));
    const postSalaryIncomes = allLocal.filter((t) => t.transaction_type === 'income' && !t.is_virtual && inWindow(t));

    let totalIncome = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    postSalaryIncomes.forEach((t) => { totalIncome += Number(t.amount); });

    const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
    postSalaryExpenses.forEach((t) => {
      if (!t.is_virtual && Number(t.amount) > 0) {
        if (!typeStats[t.category_id]) typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
        if (t.is_non_cash) { typeStats[t.category_id].nonCash += Number(t.amount); nonCashExpense += Number(t.amount); }
        else { typeStats[t.category_id].cash += Number(t.amount); cashExpense += Number(t.amount); }
        typeStats[t.category_id].total += Number(t.amount);
      }
    });
    const ranking = Object.entries(typeStats)
      .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
      .sort((a, b) => b.total - a.total);
    return {
      postSalaryStartDate: latestSalaryTime,
      postSalaryEndDate: nextSalaryTime,
      totalIncome,
      cashExpense,
      nonCashExpense,
      ranking,
      expenses: postSalaryExpenses,
      incomes: postSalaryIncomes,
    };
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return (async () => {
      // 【为什么必须逐个检查 error】
      // 原先所有查询都写成 `const { data } = await supabase...`，error 被完全丢弃。
      // 记账后的收尾链路会一次性排入多路请求（最近支出 / 预计剩余 / 发薪后预热 /
      // 统计聚合），平台限流触发时这些查询返回 data=null + error，旧代码把
      // 「查询失败」当成「没有工资记录」直接 return null —— 组件收到 null 后清空
      // 区间与排行榜，观感即「记完账切到统计页，发薪后支出变成 ¥0、暂无数据」。
      // 现在失败一律 throw：让 cachedRequest 的重试与降级机制接管，
      // 也让组件侧的 catch 能区分「真的没有工资记录」和「这次没查到」。
      // 获取最新工资记录
      const { data: salaryIncomes, error: salaryError } = await supabase
        .from('transactions')
        .select('*')
        .eq('transaction_type', 'income')
        .eq('category_id', salaryTypeId)
        .eq('is_virtual', false)
        .order('transaction_time', { ascending: false })
        .limit(1);

      if (salaryError) {
        console.error('[fetchPostSalaryDataFromDB] 查询最新工资记录失败:', salaryError.message);
        throw new Error(`查询工资记录失败: ${salaryError.message}`);
      }

      if (!salaryIncomes || salaryIncomes.length === 0) {
        return null;
      }

      const latestSalaryTime = salaryIncomes[0].transaction_time;

      // 获取下一条工资记录的时间（用于确定结束时间）
      // "下一条"指时间上更晚的记录，用 .gt() 查找比当前工资更晚的最近一条
      const { data: nextSalaryIncomes, error: nextSalaryError } = await supabase
        .from('transactions')
        .select('*')
        .eq('transaction_type', 'income')
        .eq('category_id', salaryTypeId)
        .eq('is_virtual', false)
        .gt('transaction_time', latestSalaryTime)
        .order('transaction_time', { ascending: true })
        .limit(1);

      if (nextSalaryError) {
        console.error('[fetchPostSalaryDataFromDB] 查询下一期工资记录失败:', nextSalaryError.message);
        throw new Error(`查询下一期工资失败: ${nextSalaryError.message}`);
      }

      const nextSalaryTime = nextSalaryIncomes?.[0]?.transaction_time || null;

      // 构建查询条件
      let expenseQuery = supabase
        .from('transactions')
        .select('*')
        .eq('transaction_type', 'expense')
        .gte('transaction_time', latestSalaryTime)
        .order('transaction_time', { ascending: false });

      // 对应收入口径：区间内全部收入（含当期工资这笔），不再排除工资类型
      let incomeQuery = supabase
        .from('transactions')
        .select('*')
        .eq('transaction_type', 'income')
        .eq('is_virtual', false)
        .gte('transaction_time', latestSalaryTime)
        .order('transaction_time', { ascending: false });

      // 如果有下一条工资记录，使用其时间作为结束时间（不包含）
      if (nextSalaryTime) {
        expenseQuery = expenseQuery.lt('transaction_time', nextSalaryTime);
        incomeQuery = incomeQuery.lt('transaction_time', nextSalaryTime);
      }

      const [postSalaryExpensesResult, postSalaryIncomesResult] = await Promise.all([
        expenseQuery,
        incomeQuery,
      ]);

      if (postSalaryExpensesResult.error) {
        console.error('[fetchPostSalaryDataFromDB] 查询区间支出失败:', postSalaryExpensesResult.error.message);
        throw new Error(`查询发薪后支出失败: ${postSalaryExpensesResult.error.message}`);
      }
      if (postSalaryIncomesResult.error) {
        console.error('[fetchPostSalaryDataFromDB] 查询区间收入失败:', postSalaryIncomesResult.error.message);
        throw new Error(`查询发薪后收入失败: ${postSalaryIncomesResult.error.message}`);
      }

      const postSalaryExpenses = postSalaryExpensesResult.data || [];
      const postSalaryIncomes = postSalaryIncomesResult.data || [];

      // 计算统计
      let totalIncome = 0;
      let cashExpense = 0;
      let nonCashExpense = 0;

      (postSalaryIncomes || []).forEach(t => {
        totalIncome += Number(t.amount);
      });

      const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
      (postSalaryExpenses || []).forEach(t => {
        if (!t.is_virtual && t.amount > 0) {
          if (!typeStats[t.category_id]) {
            typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
          }
          if (t.is_non_cash) {
            typeStats[t.category_id].nonCash += Number(t.amount);
            nonCashExpense += Number(t.amount);
          } else {
            typeStats[t.category_id].cash += Number(t.amount);
            cashExpense += Number(t.amount);
          }
          typeStats[t.category_id].total += Number(t.amount);
        }
      });

      const ranking = Object.entries(typeStats)
        .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
        .sort((a, b) => b.total - a.total);

      return {
        postSalaryStartDate: latestSalaryTime,
        postSalaryEndDate: nextSalaryTime,
        totalIncome,
        cashExpense,
        nonCashExpense,
        ranking,
        expenses: postSalaryExpenses,
        incomes: postSalaryIncomes,
      };
  })();
}

/**
 * 发薪后区间收支聚合（供 PostSalaryCard 的「选中某日 / 首次未就绪」链路回源）
 *
 * 【为什么必须从组件里搬出来】
 * 原先这段逻辑直接写在 PostSalaryCard 里，用裸 supabase 查询且完全不检查 error：
 * 记账后的请求风暴触发限流时 data=null，`(expenses || [])` 聚合出全 0，
 * 然后无条件 setPostSalaryStats({totalIncome: 0, ...}) 覆盖已渲染的数字 ——
 * 这就是「记完账切到统计页，发薪后支出变成 ¥0」的直接写手。
 * 现在：① 失败一律 throw，由调用方保留旧数字并转错误态；
 *      ② 走 requestQueue（priority 2）受串行限流保护，不再抢打后端。
 */
export interface PostSalaryRangeStats {
  totalIncome: number;
  cashExpense: number;
  nonCashExpense: number;
  ranking: Array<{ category_id: number; cash: number; nonCash: number; total: number }>;
}

async function fetchPostSalaryRangeStatsFromDB(
  startTimeStr: string,
  endTimeStr: string,
  /** 是否把「消费撤回」（is_virtual 的收入）计入区间收入 */
  includeWithdrawal = false
): Promise<PostSalaryRangeStats> {
  // local-first：本地流水区间聚合，口径与降级链路一致
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const startMs = new Date(startTimeStr).getTime();
    const endMs = new Date(endTimeStr).getTime();
    const inWindow = (t: Transaction) => {
      const ms = new Date(t.transaction_time).getTime();
      return ms >= startMs && ms < endMs;
    };
    let totalIncome = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
    allLocal.forEach((t) => {
      if (!inWindow(t)) return;
      if (t.transaction_type === 'income') {
        // 「消费撤回」是删除现金支出后生成的对冲收入（is_virtual = true）。
        // 余额变化卡片要还原真实资金流，必须计入；发薪后支出卡片沿用旧口径，排除。
        if (t.is_virtual && !includeWithdrawal) return;
        totalIncome += Number(t.amount);
        return;
      }
      // 虚拟支出（转账等派生行）任何口径都不计入
      if (t.is_virtual) return;
      if (t.transaction_type !== 'expense') return;
      if (!typeStats[t.category_id]) typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
      if (t.is_non_cash) { typeStats[t.category_id].nonCash += Number(t.amount); nonCashExpense += Number(t.amount); }
      else { typeStats[t.category_id].cash += Number(t.amount); cashExpense += Number(t.amount); }
      typeStats[t.category_id].total += Number(t.amount);
    });
    const ranking = Object.entries(typeStats)
      .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
      .sort((a, b) => b.total - a.total);
    return { totalIncome, cashExpense, nonCashExpense, ranking };
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  // 对应收入口径：区间内全部收入（含当期工资这笔），不再排除工资类型；
  // includeWithdrawal 时连「消费撤回」（虚拟收入）一并计入，否则维持排除。
  const buildIncomesQuery = () => {
    const q = supabase
      .from('transactions')
      .select('amount')
      .eq('transaction_type', 'income')
      .gte('transaction_time', startTimeStr)
      .lt('transaction_time', endTimeStr);
    return includeWithdrawal ? q : q.eq('is_virtual', false);
  };
  const [expensesRes, incomesRes] = await Promise.all([
    supabase
      .from('transactions')
      .select('category_id, amount, is_non_cash')
      .eq('transaction_type', 'expense')
      .eq('is_virtual', false)
      .gte('transaction_time', startTimeStr)
      .lt('transaction_time', endTimeStr),
    buildIncomesQuery(),
  ]);

  if (expensesRes.error) {
    console.error('[fetchPostSalaryRangeStats] 区间支出查询失败:', expensesRes.error.message);
    throw new Error(`发薪后支出查询失败: ${expensesRes.error.message}`);
  }
  if (incomesRes.error) {
    console.error('[fetchPostSalaryRangeStats] 区间收入查询失败:', incomesRes.error.message);
    throw new Error(`发薪后收入查询失败: ${incomesRes.error.message}`);
  }
  // null 响应（被拒/截断）与「区间内确实没有流水」（空数组）是两回事，
  // 前者必须 throw，否则前端聚合出的全 0 会被当成真值刷进 UI。
  if (!Array.isArray(expensesRes.data) || !Array.isArray(incomesRes.data)) {
    throw new Error('发薪后区间数据返回空响应');
  }

  let totalIncome = 0;
  let cashExpense = 0;
  let nonCashExpense = 0;

  incomesRes.data.forEach((t: any) => {
    totalIncome += Number(t.amount);
  });

  const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
  expensesRes.data.forEach((t: any) => {
    if (!typeStats[t.category_id]) {
      typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
    }
    if (t.is_non_cash) {
      typeStats[t.category_id].nonCash += Number(t.amount);
      nonCashExpense += Number(t.amount);
    } else {
      typeStats[t.category_id].cash += Number(t.amount);
      cashExpense += Number(t.amount);
    }
    typeStats[t.category_id].total += Number(t.amount);
  });

  const ranking = Object.entries(typeStats)
    .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
    .sort((a, b) => b.total - a.total);

  console.log('[fetchPostSalaryRangeStats] 区间聚合完成', {
    startTimeStr,
    endTimeStr,
    incomeCount: incomesRes.data.length,
    expenseCount: expensesRes.data.length,
    totalIncome,
    cashExpense,
    nonCashExpense,
  });

  return { totalIncome, cashExpense, nonCashExpense, ranking };
}

/**
 * 区间统计的广播键。
 * ⚠️ 必须带上「是否计入消费撤回」这一维度：否则发薪卡（排除）与余额变化卡（计入）
 * 一旦恰好落在同一区间，后写的会覆盖前者的缓存并广播出错误数字。
 */
export function buildPostSalaryRangeLiveKey(
  startTimeStr: string,
  endTimeStr: string,
  includeWithdrawal = false
): string {
  return `${startTimeStr}~${endTimeStr}${includeWithdrawal ? '|w' : ''}`;
}

/**
 * 区间统计（带缓存与广播）。
 * 键按「区间边界 + 消费撤回口径」分：同一区间重复请求命中 requestQueue 内存缓存，
 * 写操作后由 invalidatePostSalaryCache() 的 /^stats:postSalary/ 一并作废。
 *
 * @param includeWithdrawal 是否把「消费撤回」（is_virtual 的收入）计入区间收入。
 *   余额变化卡片传 true（还原真实资金流）；发薪后支出卡片用默认 false 维持旧口径。
 */
export async function fetchPostSalaryRangeStats(
  startTimeStr: string,
  endTimeStr: string,
  includeWithdrawal = false
): Promise<PostSalaryRangeStats> {
  const liveKey = buildPostSalaryRangeLiveKey(startTimeStr, endTimeStr, includeWithdrawal);
  const cacheKey = `stats:postSalaryRange:${liveKey}`;

  return cachedRequest(
    cacheKey as any,
    async () => {
      const result = await fetchPostSalaryRangeStatsFromDB(startTimeStr, endTimeStr, includeWithdrawal);
      postSalaryRangeLiveCache.set(liveKey, result);
      notifyPostSalaryRange(liveKey, result);
      return result;
    },
    { ttl: 10000, staleWhileRevalidate: true, priority: 2 }
  );
}

// ==================== 本月完整数据（预算卡片用）====================
/**
 * 获取指定工资类型的全量发薪记录（倒序），供「历史发薪」选择器使用。
 * 云端数据库已退役：纯本地 IDB 过滤，失败抛错由调用方 catch 保持原值。
 */
export async function fetchSalaryRecords(salaryTypeId: number): Promise<Transaction[]> {
  const all = await getLocalTransactions();
  const records = sortTxDesc(
    all.filter((t) => t.transaction_type === 'income' && t.category_id === salaryTypeId && !t.is_virtual)
  );
  console.log('[fetchSalaryRecords] 本地发薪记录', { salaryTypeId, count: records.length });
  return records;
}

/**
 * 获取本月完整交易数据
 */
export async function fetchMonthlyTransactions(): Promise<Transaction[]> {
  // local-first：本月流水直接本地过滤
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const monthStartStr = getMonthStartISO();
    const monthEndStr = getMonthEndISO();
    const startMs = new Date(monthStartStr).getTime();
    const endMs = new Date(monthEndStr).getTime();
    return allLocal.filter((t) => {
      const ms = new Date(t.transaction_time).getTime();
      return ms >= startMs && ms <= endMs;
    });
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return cachedRequest(
    CacheKeys.monthlyTransactions,
    async () => {
      const now = new Date();
      const monthStartStr = getMonthStartISO();
      const monthEndStr = getMonthEndISO();

      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .gte('transaction_time', monthStartStr)
        .lte('transaction_time', monthEndStr);

      if (error) throw error;
      return data || [];
    },
    { ttl: 10000, priority: 2 }
  );
}

// ==================== 预计剩余金额计算 ====================

/**
 * 获取指定时间范围内的支出和收入（用于预计剩余金额计算）
 * 通过串行队列 P2 高优先级调度（priority: 1.5，仅次于记账页请求）
 */
export async function fetchEstimatedRemainingData(submitTime: string, endTime?: string) {
  // local-first：本地流水过滤，口径与降级链路一致（支出含虚拟、收入原样返回由 calcEstimatedRemaining 处理）
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const startMs = new Date(submitTime).getTime();
    const endMs = endTime ? new Date(endTime).getTime() : Infinity;
    const inWindow = (t: Transaction) => {
      const ms = new Date(t.transaction_time).getTime();
      return ms >= startMs && ms < endMs;
    };
    return {
      expenses: allLocal
        .filter((t) => t.transaction_type === 'expense' && inWindow(t))
        .map((t) => ({ amount: t.amount, is_non_cash: t.is_non_cash })),
      incomes: allLocal
        .filter((t) => t.transaction_type === 'income' && inWindow(t))
        .map((t) => ({ amount: t.amount, is_virtual: t.is_virtual, transaction_time: t.transaction_time, note: t.note })),
    };
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const paramsKey = `estimated:${submitTime}:${endTime || 'now'}`;

  return cachedRequest(
    `stats:estimated:${paramsKey}`,
    async () => {
      // 并行查询支出和收入
      let expenseQuery = supabase
        .from('transactions')
        .select('amount, is_non_cash')
        .eq('transaction_type', 'expense')
        .gte('transaction_time', submitTime);

      let incomeQuery = supabase
        .from('transactions')
        .select('amount, is_virtual, transaction_time, note')
        .eq('transaction_type', 'income')
        .gte('transaction_time', submitTime);

      if (endTime) {
        expenseQuery = expenseQuery.lt('transaction_time', endTime);
        incomeQuery = incomeQuery.lt('transaction_time', endTime);
      }

      // 注意：这里不能并发发起两个查询。cachedRequest 的 priority 只决定「入队排位」，
      // 出网仍受 requestQueue 的 isProcessing 单锁 + minInterval 250ms 串行节流；
      // 用 Promise.all 只是让两个请求都早点进队列，实际还是一前一后出去。
      const [expensesResult, incomesResult] = await Promise.all([
        expenseQuery,
        incomeQuery,
      ]);

      if (expensesResult.error) throw expensesResult.error;
      if (incomesResult.error) throw incomesResult.error;

      return {
        expenses: expensesResult.data || [],
        incomes: incomesResult.data || [],
      };
    },
    { ttl: 10000, priority: 1.5 }
  );
}

/**
 * 最新一笔剩余金额的「预计剩余金额」计算结果（模块级内存缓存）
 *
 * 原先这个派生值只存在于 RemainingMoneyCard 的组件 state 里，而该组件随统计 Tab
 * 懒挂载 —— 于是无论应用开了多久，首次切到统计页才会开始拉数据+计算，用户必然看到「—」。
 * 提到模块级之后，记账页空闲期即可预热，统计页首帧直接同步读缓存出数。
 *
 * 【为什么这里不设时间 TTL】
 * 这个派生值只在两类事件下会变：新增/删除交易流水、新增/删除剩余金额记录。
 * 两者都已显式调用 invalidateTransactionCache / invalidateRemainingMoneyCache 精确作废，
 * 再加一层时间过期只会带来两个害处：① 切页白等一次串行队列 ② 过期瞬间 getCached 返回
 * null 导致 UI 先闪「—」再回填，观感上等同于「没缓存」。故缓存长期有效，只由事件失效。
 */
let estimatedRemainingCache: number | null = null;
/** 是否已成功算出过至少一次；未算出前不允许被当作「有效缓存」命中 */
let estimatedRemainingValid = false;
let estimatedRemainingPending: Promise<number | null> | null = null;

/** localStorage 落盘结构：值 + 对应的最新提交记录 id，冷启动读盘时用于校验归属 */
type EstimatedRemainingSnapshot = { value: number; budgetId: number };

/**
 * 冷启动读盘：把上次会话算好的真值灌进内存缓存。
 * 注意这里只作为「首帧展示值」——预热链路照常 force 校准，
 * 若期间记过账（budgetId 变化或流水变化），校准完成后会覆盖并重新落盘。
 */
function hydrateEstimatedRemainingFromLS() {
  if (estimatedRemainingValid) return;
  const snap = lsGet<EstimatedRemainingSnapshot>(LS_KEYS.estimatedRemaining);
  if (snap && typeof snap.value === 'number' && typeof snap.budgetId === 'number') {
    estimatedRemainingCache = snap.value;
    estimatedRemainingValid = true;
    console.log('[estimatedRemaining] 冷启动命中 localStorage 快照:', snap);
  }
}

function persistEstimatedRemaining(value: number, budgetId: number) {
  lsSet(LS_KEYS.estimatedRemaining, { value, budgetId } satisfies EstimatedRemainingSnapshot);
}

/**
 * 派生缓存订阅者（供已挂载组件同步后台重算结果）
 * RemainingMoneyCard 的挂载 effect 依赖数组是 []，只在首次挂载时读一次缓存；
 * 记账页在后台 force 重算完成后，若组件仍处于挂载状态（Tab 常驻显隐），
 * 没有任何机制把新值推给它 —— 这就是「记完账切到统计页不更新、再切一次才更新」的根因。
 */
const estimatedRemainingListeners = new Set<(value: number | null) => void>();

export function subscribeEstimatedRemaining(
  listener: (value: number | null) => void
): () => void {
  estimatedRemainingListeners.add(listener);
  return () => estimatedRemainingListeners.delete(listener);
}

function notifyEstimatedRemainingListeners() {
  const value = estimatedRemainingValid ? estimatedRemainingCache : null;
  estimatedRemainingListeners.forEach((l) => l(value));
}

export function getCachedEstimatedRemaining(): number | null {
  // 冷启动（内存缓存尚未建立）时先尝试从 localStorage 恢复上次会话的真值，
  // 让统计卡首帧就有数可展示；预热链路随后会 force 校准并覆盖。
  hydrateEstimatedRemainingFromLS();
  return estimatedRemainingValid ? estimatedRemainingCache : null;
}

export function invalidateEstimatedRemainingCache() {
  estimatedRemainingCache = null;
  estimatedRemainingValid = false;
  // 落盘快照一并清除：避免下次冷启动把已作废的旧值再灌回内存
  try {
    localStorage.removeItem(LS_KEYS.estimatedRemaining);
    lsWriteQueue.delete(LS_KEYS.estimatedRemaining);
  } catch { /* ignore */ }
}

/**
 * 计算最新一笔剩余金额记录的「预计剩余金额」。
 * force=true 用于写操作后的强制穿透；否则命中有效缓存时零请求。
 * 同一时刻只允许一个真实计算在飞（pending 合并），后台预热与组件挂载同时调用也只会发一份请求。
 */
export async function computeLatestEstimatedRemaining(force = false): Promise<number | null> {
  // local-first：数据源就是本地，force 不再需要穿透任何远端缓存
  void force;
  if (!force && estimatedRemainingValid) {
    console.log('[estimatedRemaining] 命中模块级缓存，跳过计算:', estimatedRemainingCache);
    return estimatedRemainingCache;
  }
  if (estimatedRemainingPending) return estimatedRemainingPending;

  estimatedRemainingPending = (async () => {
    try {
      const list = await fetchRemainingMoney();
      if (!list || list.length === 0) {
        console.log('[estimatedRemaining] 无剩余金额记录，作废并广播 null');
        invalidateEstimatedRemainingCache();
        notifyEstimatedRemainingListeners();
        return null;
      }
      const latest = list[0];
      const submitTime = latest.submitted_at;
      // ⚠️ 此分支原先 `return estimatedRemainingCache`（此时必为 null，因为进入计算前
      // valid 已被写操作或冷启动置 false），既不落缓存、也不广播 —— 统计卡订阅方
      // 永远收不到「作废」信号，state 停在记账前的旧值。观感即「新增记账后
      // 预计剩余金额不更新」。必须显式作废并通知，让组件走自己的回源路径。
      if (!submitTime) {
        console.log('[estimatedRemaining] 最新一笔缺少 submitted_at，作废并广播 null', { budgetId: latest.id });
        invalidateEstimatedRemainingCache();
        notifyEstimatedRemainingListeners();
        return null;
      }

      const { expenses, incomes } = await fetchEstimatedRemainingData(submitTime);
      estimatedRemainingCache = calcEstimatedRemaining(Number(latest.amount), expenses, incomes, submitTime);
      estimatedRemainingValid = true;
      // 计算成功后同步落盘：下次冷启动首帧即可展示上次会话的真值（预热仍会 force 校准）
      persistEstimatedRemaining(estimatedRemainingCache, latest.id);
      console.log('[estimatedRemaining] 计算完成并写入模块级缓存+localStorage:', {
        budgetId: latest.id,
        submitTime,
        value: estimatedRemainingCache,
      });
      // 通知已挂载的订阅者（如统计页 RemainingMoneyCard）同步新值，
      // 否则组件要等到下次重挂载才看得到后台重算的结果。
      notifyEstimatedRemainingListeners();
      return estimatedRemainingCache;
    } catch (e) {
      console.warn('[estimatedRemaining] 计算失败:', e);
      // ⚠️ 原先静默 return 旧缓存且不广播 —— 写操作已把 valid 置 false，
      // 订阅方（统计卡）收不到任何信号，state 永远停在记账前的旧值。
      // 移动端 Safari 切后台会冻结 setTimeout/挂起 fetch，被中断的原料请求
      // 正是走这条分支（表现为「iOS 上记完账预计剩余金额不更新」）。
      // 这里必须作废 + 广播 null，让组件在下次激活时自行回源重算。
      invalidateEstimatedRemainingCache();
      notifyEstimatedRemainingListeners();
      return null;
    } finally {
      estimatedRemainingPending = null;
    }
  })();

  return estimatedRemainingPending;
}

// ==================== 写操作后的缓存失效 ====================

/**
 * 消费撤回判定所需的原料查询 —— 全部走 requestQueue 串行限流。
 *
 * 【为什么必须进队列】
 * 后端限流每秒 5 并发，requestQueue 用 minInterval 250ms + 优先级排队保证不越界。
 * 原实现里这几个查询直连 supabase client，与切 Tab 预加载并发时会被限流拒绝；
 * 而失败又落进调用方的 catch 静默吞掉，用户观感即「撤回功能好像失效了但说不清」。
 * ttl 取 0：删除动作本身要求读到最新状态，不能命中旧缓存。
 */
export async function fetchWithdrawalSourceRecord(id: number): Promise<Transaction | null> {
  // local-first：本地按 id 取行（排除墓碑）
  if (local.isLocalStoreAvailable()) {
    const row = await local.getRow<any>('transactions', id);
    return row && row._deleted !== true ? toPublicRow<Transaction>(row) : null;
  }
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return cachedRequest(
    `withdrawal:source:${id}`,
    async () => {
      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return (data as Transaction) ?? null;
    },
    { ttl: 0, staleWhileRevalidate: false, priority: 1.5 }
  );
}

/** 最新一笔剩余金额的登记时间（撤回生成的时间门槛依据），无记录返回 null */
export async function fetchLatestRemainingSubmittedAt(): Promise<string | null> {
  // local-first：本地 remaining_money 取最新 submitted_at
  if (local.isLocalStoreAvailable()) {
    const rows = await readLiveRows<RemainingMoney & { submitted_at?: string }>('remaining_money');
    if (rows !== null) {
      const times = rows.map((r) => r.submitted_at).filter(Boolean) as string[];
      times.sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
      return times[0] ?? null;
    }
  }
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return cachedRequest(
    'withdrawal:latest_remaining_submitted_at',
    async () => {
      const { data, error } = await supabase
        .from('remaining_money')
        .select('submitted_at')
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data?.submitted_at ?? null;
    },
    { ttl: 0, staleWhileRevalidate: false, priority: 1.5 }
  );
}

/**
 * 按 id 取支出类型名（走队列）。
 * 原实现在删除链路里直连 supabase 查 expense_types，既占限流额度、又与
 * fetchExpenseTypes 的 localStorage 缓存重复。改为优先读本地缓存，缺失才入队。
 */
export async function fetchExpenseTypeName(id: number): Promise<string | null> {
  // local-first：本地类型表按 id 取名（含停用行，历史流水的分类名不能因停用而丢失）
  if (local.isLocalStoreAvailable()) {
    const row = await local.getRow<any>('expense_types', id);
    if (row && row._deleted !== true) return row.name ?? null;
  }
  const cached = lsGet<ExpenseType[]>(LS_KEYS.expenseTypes);
  const hit = cached?.find(tp => tp.id === id);
  if (hit) return hit.name;

  if (local.CLOUD_DB_DISABLED) cloudRetired();
  return cachedRequest(
    `withdrawal:expense_type:${id}`,
    async () => {
      const { data, error } = await supabase
        .from('expense_types')
        .select('name')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return data?.name ?? null;
    },
    { ttl: 0, staleWhileRevalidate: false, priority: 1.5 }
  );
}

/** 把云端校准后的默认视图第一页写入 IDB 并同步落影子键（fire-and-forget） */
function writeTxIdbSnapshot(rows: Transaction[], count: number): void {
  if (!local.isLocalStoreAvailable()) return;
  local.kvSetV('tx:firstPage', { data: rows.slice(0, 5), count }).then(() => {
    try {
      localStorage.setItem(TX_IDB_SNAPSHOT_KEY, JSON.stringify({ data: rows.slice(0, 5), count }));
    } catch { /* quota, ignore */ }
  });
}

// ==================== 远端数据变更广播（多端拉平） ====================
// syncService 在前台合并合入其他设备写入的数据后调用，通知所有订阅了
// transactions / stats / chart 类派生数据的视图重新取数。
// 铁律：本模块不得 import appStore（循环依赖），广播一律收口在 dataService。

const remoteChangeListeners = new Set<() => void>();

export function subscribeRemoteDataChanged(listener: () => void): () => void {
  remoteChangeListeners.add(listener);
  return () => remoteChangeListeners.delete(listener);
}

export function notifyRemoteDataChanged(): void {
  remoteChangeListeners.forEach((l) => {
    try {
      l();
    } catch (e) {
      console.warn('[dataService] 远端变更订阅者异常:', e);
    }
  });
}

/**
 * 交易变更后失效相关缓存。
 * local-first 模式下语义收窄为「作废派生/展示缓存」——数据本身就在 IDB，
 * 列表读取天然即时反映；requestQueue / LS 短路键仅在降级链路里才需要清。
 */
export function invalidateTransactionCache() {
  // 串行队列缓存失效
  requestQueue.invalidate([CacheKeys.lastExpense, CacheKeys.remainingMoney, CacheKeys.monthlyTransactions]);
  requestQueue.invalidate(/^transactions:/);
  requestQueue.invalidate(/^summary:/);
  requestQueue.invalidate(/^stats:/);
  // 撤回链路的原料缓存（ttl 0 只是防同一次点击内重复入队，跨操作必须作废）
  requestQueue.invalidate(/^withdrawal:/);
  // stats:estimated:* 是「预计剩余金额」的原始数据源，新记账会直接改变其结果
  invalidateEstimatedRemainingCache();
  // 统计聚合的内存快照 + pending 一并作废（localStorage 由下方 lsRemoveByPrefix 处理）。
  // 收口在这里而非各调用方：新增一个记账入口就不会漏一次。
  invalidateStatsAggregateCache();
  // 发薪后数据同理：它的取数 effect 只依赖 [salaryType]，记账不会触发重跑，
  // 必须在这里把 requestQueue 里的 stats:postSalary:* 一并作废并广播 null，
  // 否则组件侧即便订阅了广播也拿不到「该回源」的信号。
  invalidatePostSalaryCache();
  // 清除 localStorage 缓存（多键化缓存需按前缀整体清除）
  lsRemoveByPrefix(LS_PREFIX.statsAggregate);
  lsRemoveByPrefix(LS_PREFIX.transactionsList);
  // 列表刷新冷却必须一起作废：否则记账后 15s 内的第一次取数会因为「刚刷新过」
  // 被冷却短路、继续返回改动前的旧列表 —— 那会把本次并发修复变成「明细不更新」。
  txListLastFetchAt.clear();
  try {
    localStorage.removeItem(TX_COOLDOWN_LS_KEY);
    localStorage.removeItem(TX_INFLIGHT_LS_KEY);
  } catch {
    /* ignore */
  }
  localStorage.removeItem(LS_KEYS.lastExpense);
  localStorage.removeItem(LS_KEYS.remainingMoney);
  // IndexedDB 首屏影子快照同样作废：写操作后本地值已不可信，下次回源重建
  try {
    localStorage.removeItem(TX_IDB_SNAPSHOT_KEY);
  } catch { /* ignore */ }
  mirror(() => local.kvRemoveByPrefixV('tx:'), 'invalidateTransactionCache');
  // 备注候选池完全由历史流水聚合而来，任何增删改都会改变它。
  // 失效同样收口在这里（与 invalidateEstimatedRemainingCache 同一取向）：
  // 若散落到各调用方，新增一个记账入口就会漏一次，表现为候选项长期不更新。
  invalidateNoteSuggestionsCache();
  // 「本期精确区间」的统计结果由 remaining_money 记录切分而来，新记一笔账会改变该期数字。
  // 必须一并作废按区间分键的 statsAggregate / transactionsList 落盘快照（上方
  // lsRemoveByPrefix 已覆盖），否则消费方带 startTime/endTime 重查时会命中旧值。
  // ⚠️ 绝不清空 exactPeriodRange 本身 —— 用户正盯着的那一期视图不该因为记一笔账被踢回默认视图。
  lsRemoveByPrefix(LS_PREFIX.exactPeriodStats);
}

// ==================== 本期精确区间（预计剩余金额专用）====================

/**
 * 「本期精确区间」：由统计页「预计剩余金额 → 历史记录」点击某条提交记录注入的
 * 精确到秒的时间区间（该记录 submitted_at → 下一条记录 submitted_at）。
 *
 * 【为什么放在模块级而不是组件 state】
 * RemainingMoneyCard（写入方）与 DetailPage 的本月小结卡片（消费方）是两张平级卡片，
 * 中间隔着 card-stack 容器与堆叠卡片的显隐逻辑，走 props 需要一路透传；
 * 且本项目已有先例：派生值只活在组件 useState 会导致「写方改了、消费方收不到」。
 * 这里沿用 subscribeEstimatedRemaining 的同一范式：模块级变量 + 订阅广播。
 *
 * 【为什么不落 localStorage / 不设 TTL】
 * 它是「查看某一期的临时视角」，不是数据。刷新后回到默认视图才是正确语义 ——
 * 否则用户重开应用会看到一个自己没选过的区间，且该区间随新提交记录的产生而失真。
 * 因此只在内存存活，退出方式只有「点 ✕」「再点同一条记录」「记账/删记录」。
 */
export interface ExactPeriodRange {
  /** 起始（含），本地时间字符串 YYYY-MM-DDTHH:mm:ss */
  startTime: string;
  /** 结束（不含）；null 表示最新一期，开放至当前时刻 */
  endTime: string | null;
  /** 归属的 remaining_money 记录 id，用于点同一条时切换展开/收起 */
  budgetId: number;
}

let exactPeriodRange: ExactPeriodRange | null = null;
const exactPeriodListeners = new Set<(range: ExactPeriodRange | null) => void>();

export function getExactPeriodRange(): ExactPeriodRange | null {
  return exactPeriodRange;
}

export function setExactPeriodRange(range: ExactPeriodRange | null): void {
  // 引用与字段全等时不广播，避免重复点击造成消费方无谓重算
  const prev = exactPeriodRange;
  if (prev === range) return;
  if (
    prev && range &&
    prev.budgetId === range.budgetId &&
    prev.startTime === range.startTime &&
    prev.endTime === range.endTime
  ) {
    return;
  }
  exactPeriodRange = range;
  console.log('[exactPeriod] 区间变更:', range);
  exactPeriodListeners.forEach((l) => l(exactPeriodRange));
}

export function subscribeExactPeriodRange(
  listener: (range: ExactPeriodRange | null) => void
): () => void {
  exactPeriodListeners.add(listener);
  return () => exactPeriodListeners.delete(listener);
}

/**
 * 「本期精确区间」的分类排行榜聚合。
 *
 * 【为什么不走 get-stats Edge Function】
 * 精确区间是临时视角，若把它塞进 buildStatsParams 的 startDate/endDate，
 * paramsKey 会与日粒度视图共用 LS_PREFIX.statsAggregate 命名空间 ——
 * 一旦用户切回默认视图又切回来，就会命中「键相同、语义不同」的陈旧快照。
 * 这里用独立前缀分键，与日粒度链路物理隔离。
 *
 * 【为什么不复用 stats.ranking】
 * get-stats 返回的 ranking 受 viewMode / selectedDate 等分支影响，
 * 且 dailyRanking 在函数内按「服务器今天」二次过滤 —— 对精确区间毫无意义。
 * 自己聚合一次最稳，且只取聚合必需的列，避免重蹈 `select('*')` 响应体膨胀的覆辙。
 */
export async function fetchExactPeriodRanking(
  range: ExactPeriodRange
): Promise<Array<{ category_id: number; cash: number; nonCash: number; total: number }>> {
  const paramsKey = JSON.stringify({ start: range.startTime, end: range.endTime });
  const lsKey = LS_PREFIX.exactPeriodStats + paramsKey;

  // local-first：本地流水聚合，结果即时准确（写操作后无需冷却/回源）
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const startMs = new Date(range.startTime).getTime();
    const endMs = range.endTime ? new Date(range.endTime).getTime() : Infinity;
    const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
    allLocal.forEach((t) => {
      if (t.transaction_type !== 'expense' || t.is_virtual) return;
      const ms = new Date(t.transaction_time).getTime();
      if (ms < startMs || ms >= endMs) return;
      if (!typeStats[t.category_id]) typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
      if (t.is_non_cash) typeStats[t.category_id].nonCash += Number(t.amount);
      else typeStats[t.category_id].cash += Number(t.amount);
      typeStats[t.category_id].total += Number(t.amount);
    });
    const ranked = Object.entries(typeStats)
      .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
      .sort((a, b) => b.total - a.total);
    lsSet(lsKey, ranked);
    return ranked;
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const cached = lsGet<Array<{ category_id: number; cash: number; nonCash: number; total: number }>>(lsKey);
  if (cached) return cached;

  const result = await cachedRequest(
    `interval:ranking:${paramsKey}`,
    async () => {
      let query = supabase
        .from('transactions')
        .select('category_id, amount, is_non_cash')
        .eq('transaction_type', 'expense')
        .eq('is_virtual', false)
        .gte('transaction_time', range.startTime);

      // endTime 为 null 表示最新一期，开放至当前时刻（不加 lt）
      if (range.endTime) {
        query = query.lt('transaction_time', range.endTime);
      }

      const { data, error } = await query;
      if (error) throw error;

      const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
      (data || []).forEach((t: any) => {
        if (!typeStats[t.category_id]) {
          typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
        }
        if (t.is_non_cash) {
          typeStats[t.category_id].nonCash += Number(t.amount);
        } else {
          typeStats[t.category_id].cash += Number(t.amount);
        }
        typeStats[t.category_id].total += Number(t.amount);
      });

      return Object.entries(typeStats)
        .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
        .sort((a, b) => b.total - a.total);
    },
    { ttl: 15000, staleWhileRevalidate: false, priority: 2 }
  );

  lsSet(lsKey, result);
  return result;
}

/**
 * 类型变更后失效相关缓存
 */
export function invalidateTypesCache() {
  requestQueue.invalidate([
    CacheKeys.expenseTypes,
    CacheKeys.incomeTypes,
  ]);
}

/**
 * 剩余金额变更后失效相关缓存
 */
export function invalidateRemainingMoneyCache() {
  requestQueue.invalidate([
    CacheKeys.remainingMoney,
  ]);
  // remaining_money 的 localStorage 键必须同步清除：fetchRemainingMoney 首行
  // 「cached.length > 0 即短路返回」，只清内存队列缓存的话 LS 旧列表会永久残留，
  // IDB 兜底分支又把它回填 → 删除/提交后「本期剩余金额记录」长期显示旧数据。
  localStorage.removeItem(LS_KEYS.remainingMoney);
  lsWriteQueue.delete(LS_KEYS.remainingMoney);
  // 「预计剩余金额」派生自 remaining_money 最新一笔，记录集变更后必须一并作废
  invalidateEstimatedRemainingCache();
  console.log('[invalidateRemainingMoneyCache] 已清除 LS+队列缓存并作废派生缓存');
}

/**
 * 设置变更后失效相关缓存
 */
export function invalidateSettingsCache(key?: string) {
  if (key) {
    requestQueue.invalidate(CacheKeys.settings(key));
  } else {
    requestQueue.invalidate(/^settings:/);
  }
}


// ==================== 写操作封装（不经过缓存）====================

// 交易记录插入参数类型
export interface InsertTransactionParams {
  transaction_time: string;
  transaction_type: 'expense' | 'income';
  amount: number;
  category_id: number;
  category_type: 'expense' | 'income';
  is_non_cash: boolean;
  note?: string;
  is_virtual?: boolean;
}

/**
 * 插入交易记录
 * 【为什么在服务层内部就作废派生缓存】
 * 「预计剩余金额」= 最新一笔提交金额 − 该时点后现金支出 + 收入，任何流水增删改都会改变它。
 * 该缓存已取消时间 TTL、完全依赖事件失效，因此失效必须收口在唯一的写入出口，
 * 而不是散落在各调用方——否则新增一个记账入口就会漏一次（App.tsx 曾因此长期显示旧值）。
 */
export async function insertTransaction(record: InsertTransactionParams): Promise<Transaction> {
  if (local.isLocalStoreAvailable()) {
    // local-first：负数临时 id 先落本地，立即返回给 UI；云端由 syncService 后台插入后原位替换真实 id
    const tempId = await local.nextLocalId();
    const row = await localUpsert('transactions', { ...record, id: tempId });
    invalidateEstimatedRemainingCache();
    console.log('[insertTransaction] 流水已写入本地（待同步云端）', { tempId });
    return toPublicRow<Transaction>(row);
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('transactions')
    .insert(record)
    .select()
    .single();
  if (error) throw error;
  invalidateEstimatedRemainingCache();
  console.log('[insertTransaction] 降级链路：流水已写入云端', { id: data?.id });
  return data;
}

/**
 * 删除交易记录
 */
export async function deleteTransaction(id: number): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    // local-first：软删除打墓碑 + 入队；UI 侧立即移除由 appStore 处理
    await localDelete('transactions', id);
    invalidateEstimatedRemainingCache();
    console.log('[deleteTransaction] 流水已在本地删除（待同步云端）', { id });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from('transactions')
    .delete()
    .eq('id', id);
  if (error) throw error;
  invalidateEstimatedRemainingCache();
  console.log('[deleteTransaction] 降级链路：流水已删除，作废预计剩余金额缓存', { id });
}

/**
 * 更新交易记录（编辑弹窗保存）
 * 返回数据库真实记录（含服务端派生列 amount_text），供 Store 局部替换。
 * 契约与 insertTransaction 一致：失败即 throw，不返回 { data, error }。
 */
export async function updateTransaction(
  id: number,
  patch: InsertTransactionParams
): Promise<Transaction> {
  if (local.isLocalStoreAvailable()) {
    // local-first：本地行合并 patch 后立即返回；amount_text 是服务端生成列，本地按同口径补齐
    const prev = await local.getRow<any>('transactions', id);
    if (!prev) throw new Error('记录不存在');
    const merged = { ...prev, ...patch, amount_text: Number(patch.amount).toFixed(2) };
    const row = await localUpsert('transactions', merged);
    invalidateEstimatedRemainingCache();
    console.log('[updateTransaction] 流水已在本地修改（待同步云端）', { id });
    return toPublicRow<Transaction>(row);
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('transactions')
    .update(patch)
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  invalidateEstimatedRemainingCache();
  console.log('[updateTransaction] 降级链路：流水已修改，作废预计剩余金额缓存', { id });
  return data;
}

/**
 * 获取所有交易记录（导出用，不缓存）
 */
export async function fetchAllTransactionsForExport(): Promise<Transaction[]> {
  // local-first：导出/备份直接读本地全量（含待同步行，本地即最新）
  const localRows = await readLiveRows<Transaction>('transactions');
  if (localRows !== null) return sortTxDesc(localRows);

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .order('transaction_time', { ascending: false });
  if (error) throw error;
  return data || [];
}

// ==================== remaining_money 表操作 ====================

/**
 * 插入剩余金额记录
 * 「最新一笔」变了 → 预计剩余金额的基准值必须重算，故在服务层内一并作废派生缓存。
 */
export async function insertRemainingMoney(amount: number): Promise<RemainingMoney> {
  if (local.isLocalStoreAvailable()) {
    const tempId = await local.nextLocalId();
    const nowIso = new Date().toISOString();
    const row = await localUpsert('remaining_money', {
      id: tempId,
      amount,
      submitted_at: nowIso,
      created_at: nowIso,
    });
    invalidateRemainingMoneyCache();
    console.log('[insertRemainingMoney] 新提交记录已写入本地（待同步云端）', { tempId });
    return toPublicRow<RemainingMoney>(row);
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('remaining_money')
    .insert({ amount })
    .select()
    .single();
  if (error) throw error;
  invalidateRemainingMoneyCache();
  console.log('[insertRemainingMoney] 降级链路：新提交记录成为最新一笔，作废列表+预计剩余金额缓存', { id: data?.id });
  return data;
}

/**
 * 删除剩余金额记录
 */
export async function deleteRemainingMoney(id: number): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    await localDelete('remaining_money', id);
    invalidateRemainingMoneyCache();
    console.log('[deleteRemainingMoney] 提交记录已在本地删除（待同步云端）', { id });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from('remaining_money')
    .delete()
    .eq('id', id);
  if (error) throw error;
  invalidateRemainingMoneyCache();
  console.log('[deleteRemainingMoney] 降级链路：提交记录已删除，作废列表+预计剩余金额缓存', { id });
}

// ==================== expense_types / income_types 表操作 ====================

type TypeTable = 'expense_types' | 'income_types';

/**
 * 内置「消费撤回」类型（系统保留，不在 income_types / expense_types 任何一行里）。
 * 供所有需要把 category_id 渲染成分类名的地方统一兜底，避免各处重复硬编码字符串。
 */
export const BUILTIN_VIRTUAL_TYPE = {
  id: VIRTUAL_WITHDRAWAL_TYPE_ID,
  name: VIRTUAL_WITHDRAWAL_TYPE_NAME,
};

/**
 * 解析一条流水的分类名。
 *
 * 【为什么必须收口到这一个函数】
 * 虚拟撤回记录的 category_id 是保留值 -1，在任何真实类型表里都查不到；
 * 若各展示点各自 `map.get(category_id) || '未知'`，撤回记录会显示成「未知类型」。
 * 这里以 is_virtual 为准强制返回内置名，即使某条历史记录仍带着借用的真实类型 id
 * （迁移前的旧数据）也不会串味。
 */
export function resolveTransactionTypeName(
  record: { category_id: number; is_virtual?: boolean | null },
  lookup?: (categoryId: number) => string | undefined
): string {
  if (record.is_virtual === true || record.category_id === VIRTUAL_WITHDRAWAL_TYPE_ID) {
    return VIRTUAL_WITHDRAWAL_TYPE_NAME;
  }
  return lookup?.(record.category_id) || '未知';
}

/**
 * 更新类型颜色
 */
export async function updateTypeColor(table: TypeTable, id: number, color: string): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    const prev = await local.getRow<any>(table, id);
    if (!prev) throw new Error('类型不存在');
    await localUpsert(table, { ...prev, color });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from(table)
    .update({ color })
    .eq('id', id);
  if (error) throw error;
}

/**
 * 插入新类型
 */
export async function insertType(
  table: TypeTable,
  name: string,
  sortOrder: number,
  color: string
): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    const tempId = await local.nextLocalId();
    await localUpsert(table, { id: tempId, name, sort_order: sortOrder, color, is_active: true });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from(table)
    .insert({ name, sort_order: sortOrder, color });
  if (error) throw error;
}

/**
 * 更新类型名称
 */
export async function updateTypeName(table: TypeTable, id: number, name: string): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    const prev = await local.getRow<any>(table, id);
    if (!prev) throw new Error('类型不存在');
    await localUpsert(table, { ...prev, name });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from(table)
    .update({ name })
    .eq('id', id);
  if (error) throw error;
}

/**
 * 停用类型
 */
export async function deactivateType(table: TypeTable, id: number): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    const prev = await local.getRow<any>(table, id);
    if (!prev) throw new Error('类型不存在');
    await localUpsert(table, { ...prev, is_active: false });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { error } = await supabase
    .from(table)
    .update({ is_active: false })
    .eq('id', id);
  if (error) throw error;
}

/**
 * 获取活跃支出类型（按 sort_order 排序）
 */
export async function fetchActiveExpenseTypes(): Promise<ExpenseType[]> {
  const localRows = await readLiveRows<ExpenseType & { is_active?: boolean; sort_order?: number }>('expense_types');
  if (localRows !== null) {
    return localRows.filter((t) => t.is_active !== false).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)) as ExpenseType[];
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('expense_types')
    .select('*')
    .eq('is_active', true)
    .order('sort_order');
  if (error) throw error;
  return data || [];
}

/**
 * 获取所有支出类型（导出用，不缓存）
 */
export async function fetchAllExpenseTypes(): Promise<ExpenseType[]> {
  const localRows = await readLiveRows<ExpenseType>('expense_types');
  if (localRows !== null) return localRows;
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('expense_types')
    .select('*');
  if (error) throw error;
  return data || [];
}

/**
 * 获取所有收入类型（导出用，不缓存）
 */
export async function fetchAllIncomeTypes(): Promise<IncomeType[]> {
  const localRows = await readLiveRows<IncomeType>('income_types');
  if (localRows !== null) return localRows;
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('income_types')
    .select('*');
  if (error) throw error;
  return data || [];
}

// ==================== annual_income_settings 表操作 ====================

type AnnualIncomeSetting = Database['public']['Tables']['annual_income_settings']['Row'];

/**
 * 获取年收入设置
 */
export async function fetchAnnualIncomeSettings(): Promise<AnnualIncomeSetting | null> {
  // local-first：单行配置表，取本地唯一存活行
  if (local.isLocalStoreAvailable()) {
    const rows = await readLiveRows<AnnualIncomeSetting>('annual_income_settings');
    if (rows !== null) return rows[0] ?? null;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('annual_income_settings')
    .select('*')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * 保存年收入设置（存在则更新，不存在则插入）
 */
export async function upsertAnnualIncomeSettings(settings: Partial<AnnualIncomeSetting>): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    // 单行配置语义：本地已有存活行 → 原位合并；否则新建负数 id 行。云端由 syncService 按唯一行对齐。
    const rows = await readLiveRows<AnnualIncomeSetting & Record<string, any>>('annual_income_settings');
    const prev = rows?.[0];
    await localUpsert('annual_income_settings', prev ? { ...prev, ...settings } : { ...settings, id: await local.nextLocalId() });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data: existing } = await supabase
    .from('annual_income_settings')
    .select('id')
    .limit(1)
    .maybeSingle();

  if (existing) {
    const { data: updated, error } = await supabase
      .from('annual_income_settings')
      .update({ ...settings, id: undefined })
      .eq('id', existing.id)
      .select()
      .maybeSingle();
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from('annual_income_settings')
      .insert({ ...settings, id: undefined });
    if (error) throw error;
  }
}

// ==================== disposable_income_settings 表操作 ====================

type DisposableIncomeSetting = Database['public']['Tables']['disposable_income_settings']['Row'];

/**
 * 获取可支配收入设置
 */
export async function fetchDisposableIncomeSettings(): Promise<DisposableIncomeSetting | null> {
  if (local.isLocalStoreAvailable()) {
    const rows = await readLiveRows<DisposableIncomeSetting>('disposable_income_settings');
    if (rows !== null) return rows[0] ?? null;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data, error } = await supabase
    .from('disposable_income_settings')
    .select('*')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * 保存可支配收入设置（存在则更新，不存在则插入）
 */
export async function upsertDisposableIncomeSettings(settings: Partial<DisposableIncomeSetting>): Promise<void> {
  if (local.isLocalStoreAvailable()) {
    const rows = await readLiveRows<DisposableIncomeSetting & Record<string, any>>('disposable_income_settings');
    const prev = rows?.[0];
    await localUpsert('disposable_income_settings', prev ? { ...prev, ...settings } : { ...settings, id: await local.nextLocalId() });
    return;
  }
  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const { data: existing } = await supabase
    .from('disposable_income_settings')
    .select('id')
    .limit(1)
    .maybeSingle();

  if (existing) {
    const { data: updated, error } = await supabase
      .from('disposable_income_settings')
      .update({ ...settings, id: undefined })
      .eq('id', existing.id)
      .select()
      .maybeSingle();
    if (error) throw error;
  } else {
    const { error } = await supabase
      .from('disposable_income_settings')
      .insert({ ...settings, id: undefined });
    if (error) throw error;
  }
}

// ==================== 聚合接口（Edge Function）====================

/**
 * 冷启动本地镜像初始化（过渡架构：云端权威 + 本地加速）。
 *
 * 做两件事，均 fire-and-forget、失败静默：
 * 1) 首帧填充：从 IndexedDB 读 transactions / expense_types / income_types 镜像，
 *    灌进 appStore 对应切片（dirty=true、不写 ServerSyncAt → 云端校准照常进行）。
 *    localStorage 侧同步回填，使 getFirstPageTransactionsSnapshot 等既有链路立即受益。
 * 2) 首次对账：若本地完全为空（全新设备/清库后），主动拉一次云端默认视图与类型表，
 *    把结果镜像落进 IndexedDB —— 下次冷启动就有首帧数据。
 *
 * ⚠️ 本函数由 UI 入口（App.tsx）调用，dataService 不 import appStore：
 * loader 结果通过参数回调注入，保持单向依赖。
 */
export async function bootstrapLocalMirror(handlers: {
  primeTypes: (data: { expense: ExpenseType[]; income: IncomeType[] }) => void;
  primeTransactions: (snapshot: { data: Transaction[]; count: number }) => void;
}): Promise<void> {
  if (!local.isLocalStoreAvailable()) return;

  // ---- 1) 用本地权威数据填首帧（local-first：IDB 即真相源，无需回源校准才出数）----
  const [txRows, expenseRows, incomeRows] = await Promise.all([
    readLiveRows<Transaction>('transactions'),
    readLiveRows<ExpenseType>('expense_types'),
    readLiveRows<IncomeType>('income_types'),
  ]);

  if (expenseRows && expenseRows.length > 0 && incomeRows && incomeRows.length > 0) {
    lsSet(LS_KEYS.expenseTypes, expenseRows);
    lsSet(LS_KEYS.incomeTypes, incomeRows);
    handlers.primeTypes({ expense: expenseRows, income: incomeRows });
  }

  if (txRows && txRows.length > 0) {
    // 按 transaction_time 倒序取第一页（与 DetailPage 默认查询同口径）
    const sorted = sortTxDesc(txRows);
    const firstPage = { data: sorted.slice(0, 5), count: sorted.length };
    try {
      localStorage.setItem(TX_IDB_SNAPSHOT_KEY, JSON.stringify(firstPage));
    } catch { /* quota, ignore */ }
    handlers.primeTransactions(firstPage);
  }

  // ---- 2) 云端同步由 syncService.bootstrapLocalFirst 负责（存量迁移 / 建镜像 /
  // 增量合并 / 推送待同步行），本函数只做本地填充，不再直连 supabase。----
}

import { getSupabaseUrl, supabaseAnonKey } from '../supabase/client';

/**
 * 统计聚合接口参数
 */
export interface StatsAggregateParams {
  viewMode: 'monthly' | 'daily' | 'postSalary';
  selectedDate?: string;
  startDate?: string;
  endDate?: string;
  /**
   * 精确区间起点（YYYY-MM-DDTHH:mm:ss）。传入时优先于 startDate/endDate，
   * 用于「预计剩余金额 → 历史记录」的本期视图。
   */
  startTime?: string;
  /** 精确区间终点（不含）；缺省表示开放至当前时刻 */
  endTime?: string;
}

/**
 * 统计聚合接口返回结果
 */
export interface StatsAggregateResult {
  income: number;
  cashExpense: number;
  nonCashExpense: number;
  ranking: Array<{ category_id: number; cash: number; nonCash: number; total: number }>;
  dailyRanking: Array<{ category_id: number; cash: number; nonCash: number; total: number }>;
  expenseTypes: ExpenseType[];
  startTime: string;
  endTime: string;
}

// Edge Function 超时与重试参数：无超时的 fetch 在冷启动/网络抖动时会一直挂起，
// 表现为「本月小结」永远停在 ¥0，用户观感就是「加载不出来」
const STATS_TIMEOUT_MS = 12000;
const STATS_RETRY_COUNT = 2;

/**
 * 「后台静默刷新」的新鲜度门槛（ms）。
 * 【为什么必须有】这是 get-stats 429 的直接根因：localStorage 命中分支原先**无条件**
 * 再打一次 Edge Function，而这次刷新的成功路径又会 `notifyStatsAggregate` 广播 →
 * 已挂载的 DetailPage 回填数字 → 同参数取数再次走到「命中缓存 + 后台刷新」→
 * 再次广播……形成自我触发链路。预览日志实测同一 paramsKey
 * （整月 10-01~10-19、单日 10-06）在十几秒内被反复打出「localStorage 命中，
 * 后台静默刷新」，请求量只增不减，最终把 /functions/v1/get-stats 打到 429。
 * 语义保持不变：数据仍然会被刷新（只是不再无限即时重入），写操作仍由
 * invalidateStatsAggregateCache() 整体作废本表，记账后依旧能立刻拿到新值。
 */
const STATS_LS_REFRESH_COOLDOWN_MS = 15_000;
/**
 * 记录每个 paramsKey 最近一次「真正出网」的时间，用于冷却判定。
 * ⚠️ 同时写一份到 localStorage（STATS_COOLDOWN_LS_KEY）：预览环境里同一份逻辑可能
 * 被多个采集/执行上下文各自实例化，纯内存 Map 会变成互不可见的副本 → 冷却形同虚设。
 * 落盘后任意实例读到的都是同一条时间戳。写操作由 invalidateStatsAggregateCache 整体清除。
 */
const statsLastFetchAt = new Map<string, number>();
const STATS_COOLDOWN_LS_KEY = 'cache:stats_refresh_at';

function readStatsCooldown(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STATS_COOLDOWN_LS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function markStatsFetched(paramsKey: string) {
  const at = Date.now();
  statsLastFetchAt.set(paramsKey, at);
  try {
    const map = readStatsCooldown();
    map[paramsKey] = at;
    localStorage.setItem(STATS_COOLDOWN_LS_KEY, JSON.stringify(map));
  } catch {
    /* quota exceeded, ignore */
  }
  return at;
}

function getStatsFetchedAt(paramsKey: string): number {
  return Math.max(statsLastFetchAt.get(paramsKey) ?? 0, readStatsCooldown()[paramsKey] ?? 0);
}

function clearStatsFetched(paramsKey: string) {
  statsLastFetchAt.delete(paramsKey);
  try {
    const map = readStatsCooldown();
    if (map[paramsKey] !== undefined) {
      delete map[paramsKey];
      localStorage.setItem(STATS_COOLDOWN_LS_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore */
  }
}

/**
 * 调用统计聚合 Edge Function
 *
 * 一次性获取统计页所需的所有核心数据，将多个请求合并为 1 个
 */
// Edge Function 请求去重：相同参数只发一次，后续调用复用同一 Promise
const statsAggregatePending = new Map<string, Promise<StatsAggregateResult>>();

// ==================== 统计聚合的模块级缓存 + 订阅广播 ====================
// 【为什么必须做这一层】
// fetchStatsAggregate 命中 localStorage 时会「立即返回旧值 + 后台静默刷新」，
// 而后台刷新的结果只落了盘、没有任何出口。Tab 常驻显隐下 DetailPage 不会重挂载，
// 其加载 effect 依赖数组是 []，永远不会再跑一次 → 新算出来的数字推不到已挂载的组件。
// 观感即「记完账切到统计页停在旧值/¥0，要再切一次或翻一次月才更新」。
// 这与「预计剩余金额」「最近支出占位符」是同一类 bug 的第三次复发：
// 派生值只活在组件 useState，写操作无法推送。统一范式 = 模块级缓存 + subscribe* 广播。
const statsLiveCache = new Map<string, StatsAggregateResult>();
const statsListeners = new Set<(result: StatsAggregateResult | null, paramsKey: string) => void>();

/**
 * 广播统计聚合变化。
 * result 为 null 表示「作废」而非「无数据」—— 订阅方应回源重取，绝不能把 UI 刷成 ¥0。
 */
function notifyStatsAggregate(paramsKey: string, result: StatsAggregateResult | null) {
  statsListeners.forEach((l) => l(result, paramsKey));
}

/**
 * 订阅统计聚合结果变化。
 * 订阅时把内存里已有的键全推一遍，组件按当前 paramsKey 自取 ——
 * 这样切视图/翻月时首帧就能拿到旧数据，不必干等一次网络往返。
 */
export function subscribeStatsAggregate(
  listener: (result: StatsAggregateResult | null, paramsKey: string) => void
): () => void {
  statsListeners.add(listener);
  statsLiveCache.forEach((result, paramsKey) => listener(result, paramsKey));
  return () => {
    statsListeners.delete(listener);
  };
}

/** 同步读取内存里的聚合结果（冷启动未命中则尝试 localStorage 快照）；无数据返回 null */
export function getCachedStatsAggregate(params: StatsAggregateParams): StatsAggregateResult | null {
  const paramsKey = JSON.stringify(params);
  const inMemory = statsLiveCache.get(paramsKey);
  if (inMemory) return inMemory;
  const fromLs = lsGet<StatsAggregateResult>(LS_PREFIX.statsAggregate + paramsKey);
  // 磁盘上可能残留被网关截断出来的残缺快照，这类值一律视为「无缓存」并顺手清掉，
  // 否则它会以有效数据的身份把统计页永久钉在 ¥0（只有杀进程才恢复）。
  if (!isUsableStatsAggregate(fromLs)) {
    if (fromLs) {
      console.warn('[getCachedStatsAggregate] 丢弃结构不完整的落盘快照', { paramsKey });
      localStorage.removeItem(LS_PREFIX.statsAggregate + paramsKey);
    }
    return null;
  }
  statsLiveCache.set(paramsKey, fromLs);
  return fromLs;
}

/**
 * 判断一份聚合结果是否「结构完整」。
 * 【为什么需要它】
 * 历史版本曾把网关截断出来的残缺对象（`{}` / `{income: undefined}`）当作有效结果
 * 落进 localStorage 与 statsLiveCache，此后每次读缓存都会命中这份零值快照 ——
 * 组件侧一律 `result.income || 0`，观感即「本月小结与发薪后支出全是 ¥0、
 * 排行榜暂无数据，必须杀掉进程重启才恢复」。
 * 现在写入侧已在 fetchStatsAggregateFromEdge 校验，这里再对**读出的旧快照**兜一层：
 * 磁盘上已经存在的污染键不能继续被当真值使用。
 * 注意合法的「本期确实没有流水」（各字段为 0）仍然通过，不会误伤真实零值。
 */
function isUsableStatsAggregate(result: unknown): result is StatsAggregateResult {
  if (!result || typeof result !== 'object') return false;
  const r = result as Record<string, unknown>;
  const okNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const okStr = (v: unknown) => typeof v === 'string' && v.length > 0;
  // 【冷启动 ¥0 根因修复】原先只检查 income/cashExpense/nonCashExpense/ranking 四个字段，
  // 网关过载或函数异常返回的「结构看似完整但缺 startTime/endTime/dailyRanking/expenseTypes」
  // 的残缺对象能穿过校验 → 被 lsSet 写入 localStorage → 下次冷启动读出来当成有效缓存 →
  // appStore.loadStats 因 _paramsKey 匹配 + staleSync 未超时 + !needsLoad 直接短路返回这份
  // 零值快照 → 统计页长期钉死在 ¥0，直到后台刷新拿到真值或用户杀掉重开才恢复。
  // 现在把接口里所有必填字段都纳入校验：合法零值响应这些字段一定在，残缺响应必然缺失。
  return (
    okNum(r.income) &&
    okNum(r.cashExpense) &&
    okNum(r.nonCashExpense) &&
    Array.isArray(r.ranking) &&
    Array.isArray(r.dailyRanking) &&
    Array.isArray(r.expenseTypes) &&
    okStr(r.startTime) &&
    okStr(r.endTime)
  );
}

/**
 * 作废统计聚合的全部缓存层（内存 + localStorage + 待写队列项）。
 * ⚠️ 必须同时清 lsWriteQueue 里的待写项，否则已被记账作废的旧值会在下一次落盘后复活，
 * 并在下次冷启动时被当成有效快照读出来。
 */
export function invalidateStatsAggregateCache() {
  statsLiveCache.clear();
  lsRemoveByPrefix(LS_PREFIX.statsAggregate);
  // 正在飞的请求其结果已不可信：从 pending 表摘掉，避免下一次调用 await 到作废前的旧 promise
  statsAggregatePending.clear();
  // 【必须一起清】冷却时间戳若保留，记账后的第一次取数会因为「刚刷新过」而被
  // 冷却短路、继续返回改动前的快照 —— 那会把本次并发修复变成「数据不更新」的新 bug。
  // 清空后写操作永远能立刻回源，新鲜度语义与修复前完全一致。
  statsLastFetchAt.clear();
  try {
    localStorage.removeItem(STATS_COOLDOWN_LS_KEY);
  } catch {
    /* ignore */
  }
  console.log('[statsAggregate] 流水已变更，清空聚合缓存（内存 + localStorage + pending + 冷却时间戳）');
}

export async function fetchStatsAggregate(params: StatsAggregateParams): Promise<StatsAggregateResult> {
  const paramsKey = JSON.stringify(params);

  // local-first：统计聚合直接在本地流水上计算，零出网、写后即时准确。
  // 结果仍走 statsLiveCache + notifyStatsAggregate 广播，保持订阅方（Tab 常驻的统计页）契约不变。
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const typeRows = await readLiveRows<ExpenseType>('expense_types');
    const result = aggregateStatsLocal(allLocal, typeRows ?? [], params);
    const lsKey = LS_PREFIX.statsAggregate + paramsKey;
    lsSet(lsKey, result);
    statsLiveCache.set(paramsKey, result);
    statsAggregatePending.delete(paramsKey);
    notifyStatsAggregate(paramsKey, result);
    console.log('[fetchStatsAggregate] 本地聚合完成', {
      paramsKey,
      income: result.income,
      cashExpense: result.cashExpense,
      nonCashExpense: result.nonCashExpense,
    });
    return result;
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  // localStorage 持久化缓存（按 paramsKey 分键）：首次加载时立即返回上次数据，后台静默刷新
  const lsKey = LS_PREFIX.statsAggregate + paramsKey;
  let cached = lsGet<StatsAggregateResult>(lsKey);
  if (cached) {
    // 【防污染】磁盘上可能残留历史版本写入的残缺快照（网关截断出的 `{}` / 缺字段对象）。
    // 这类值一旦被当成 cached 返回，组件侧 `|| 0` 就会把统计页刷成 ¥0 并长期停留 ——
    // 读出即校验，不合格直接丢弃，让本次走完整回源链路拿真值。
    if (!isUsableStatsAggregate(cached)) {
      console.warn('[fetchStatsAggregate] 丢弃结构不完整的落盘快照，强制回源', { paramsKey });
      localStorage.removeItem(lsKey);
      cached = null;
    }
  }
  if (!cached && local.isLocalStoreAvailable()) {
    // localStorage 无快照 → 尝试 IndexedDB kv 镜像（异步首帧兜底，随后照常回源覆盖）
    const idbCached = await local.kvGetV<StatsAggregateResult>(LS_PREFIX.statsAggregate + paramsKey);
    if (idbCached && isUsableStatsAggregate(idbCached)) {
      lsSet(lsKey, idbCached);
      cached = idbCached;
      console.log('[fetchStatsAggregate] 命中 IndexedDB 聚合快照', { paramsKey });
    }
  }
  if (cached) {
    // 【切断自我触发】冷却期内直接返回快照，不再补一次后台刷新。
    // 刷新成功 → notifyStatsAggregate 广播 → 组件回填 → 同参数再次取数 →
    // 又落到本分支 → 再刷新……这条闭环是 get-stats 429 的根因（详见
    // STATS_LS_REFRESH_COOLDOWN_MS 注释）。写操作会清空 statsLastFetchAt，
    // 所以记账后第一次取数仍会立刻回源，数据新鲜度语义不变。
    const lastFetchAt = getStatsFetchedAt(paramsKey);
    const sinceLastFetch = Date.now() - lastFetchAt;
    if ((lastFetchAt && sinceLastFetch < STATS_LS_REFRESH_COOLDOWN_MS) || statsAggregatePending.has(paramsKey)) {
      console.log('[fetchStatsAggregate] localStorage 命中且处于刷新冷却期，直接复用快照', {
        paramsKey,
        sinceLastFetchMs: lastFetchAt ? sinceLastFetch : null,
        inFlight: statsAggregatePending.has(paramsKey),
        cooldownMs: STATS_LS_REFRESH_COOLDOWN_MS,
      });
      return cached;
    }
    console.log('[fetchStatsAggregate] localStorage 命中，后台静默刷新', {
      paramsKey,
      sinceLastFetchMs: lastFetchAt ? sinceLastFetch : null,
    });
    // 后台静默刷新，不阻塞当前渲染
    // 【必须在发起时就登记】若等刷新成功回调才写时间戳，同一 tick 内的多个并发调用
    // （首挂 effect + Tab 激活 effect + 广播回填 + App 预热）都会看到「从未出网过」
    // → 各自补刷一次。实测进明细页瞬间就有两次同参数 get-stats，正是这个时序漏洞。
    // 失败时由 refreshStatsAggregate 的 catch 撤销登记，保留下次取数自然重试的能力。
    markStatsFetched(paramsKey);
    refreshStatsAggregate(params, paramsKey, lsKey);
    return cached;
  }

  // 缓存未命中：直接调用 Edge Function，不走串行队列（Edge Function 是独立调用，不应被其他请求阻塞）
  const pending = statsAggregatePending.get(paramsKey);
  if (pending) {
    console.log('[fetchStatsAggregate] 复用进行中请求', { paramsKey });
    return pending;
  }

  console.log('[fetchStatsAggregate] 缓存未命中，发起 Edge Function 请求', {
    paramsKey,
    hasStaleCache: !!cached,
  });

  const promise = requestStatsWithRetry(params)
    .then((result) => {
      lsSet(lsKey, result);
      statsAggregatePending.delete(paramsKey);
      statsLiveCache.set(paramsKey, result);
      // 真正走完一次出网 → 登记时间戳，供 localStorage 命中分支的冷却判定使用
      markStatsFetched(paramsKey);
      // 【关键】计算成功后广播给已挂载的统计页组件 —— 后台预热/静默刷新的新值
      // 只有走这个出口才可能到达 Tab 常驻、不会重挂载的 DetailPage。
      notifyStatsAggregate(paramsKey, result);
      console.log('[fetchStatsAggregate] 请求成功', {
        paramsKey,
        income: result.income,
        cashExpense: result.cashExpense,
        nonCashExpense: result.nonCashExpense,
      });
      return result;
    })
    .catch((error) => {
      statsAggregatePending.delete(paramsKey);
      // 降级：参数不匹配的陈旧缓存也比「永久停在 ¥0」有用，先出数再由后台刷新纠正
      if (cached) {
        console.warn('[fetchStatsAggregate] 全部重试失败，降级使用陈旧缓存', {
          paramsKey,
          message: error?.message,
        });
        // 【不再补刷】原先这里会立刻再发一次 refreshStatsAggregate，而本条 catch 的
        // 触发条件正是「已经重试到上限仍失败」（含 429）—— 等于在限流之上继续加压。
        // 冷却时间戳只在真正出网成功时登记，失败不留痕，因此下一次同参数取数
        // 会自然走到「命中快照 + 已过冷却 → 后台刷新」这条正常链路完成重试，
        // 既保留自愈能力，又不会把失败变成即时放大。
        return cached;
      }
      // 彻底失败且无缓存：广播「作废」信号，让订阅方知道该显示错误态而不是停在旧值上。
      // 注意这里传 null 的语义是「作废」，组件侧不得据此把数字刷成 0。
      notifyStatsAggregate(paramsKey, null);
      console.error('[fetchStatsAggregate] 全部重试失败且无可用缓存', {
        paramsKey,
        message: error?.message,
      });
      throw error;
    });

  statsAggregatePending.set(paramsKey, promise);
  return promise;
}

/**
 * 带超时与指数退避重试的聚合请求（内部函数）
 * 只重试可恢复错误（超时 / 网络异常 / 5xx / 429），4xx 业务错误直接抛出
 */
async function requestStatsWithRetry(params: StatsAggregateParams): Promise<StatsAggregateResult> {
  let lastError: any;

  for (let attempt = 0; attempt <= STATS_RETRY_COUNT; attempt++) {
    try {
      return await fetchStatsAggregateFromEdge(params);
    } catch (error: any) {
      lastError = error;
      const retryable = isRetryableStatsError(error);
      console.warn(`[requestStatsWithRetry] 第 ${attempt + 1} 次失败`, {
        retryable,
        status: error?.status,
        message: error?.message,
      });
      if (!retryable) throw error;
      if (attempt < STATS_RETRY_COUNT) {
        await new Promise(r => setTimeout(r, 600 * Math.pow(2, attempt)));
      }
    }
  }

  throw lastError;
}

function isRetryableStatsError(error: any): boolean {
  if (!error) return false;
  const status = error.status;
  if (status === 429 || (typeof status === 'number' && status >= 500)) return true;
  const message = String(error.message || '');
  return message.includes('timeout')
    || message.includes('Failed to fetch')
    || message.includes('NetworkError');
}

// 后台静默刷新（不阻塞 UI，失败也不影响已返回的缓存数据）
function refreshStatsAggregate(params: StatsAggregateParams, paramsKey: string, lsKey: string) {
  // 避免重复刷新
  if (statsAggregatePending.has(paramsKey)) return;

  const promise = requestStatsWithRetry(params)
    .then((result) => {
      lsSet(lsKey, result);
      statsAggregatePending.delete(paramsKey);
      statsLiveCache.set(paramsKey, result);
      // 刷新同样是一次真正出网 → 登记时间戳，让后续同参数取数进入冷却、
      // 不再无限补刷（这是切断 get-stats 请求自我触发的关键一环）
      markStatsFetched(paramsKey);
      // 【关键】后台静默刷新的新值必须走广播出口 ——
      // localStorage 命中分支已把旧值返回给组件了，若不广播，
      // Tab 常驻不重挂载的统计页永远停在旧数字上（记完账切过去不更新）。
      notifyStatsAggregate(paramsKey, result);
      console.log('[refreshStatsAggregate] 后台刷新成功', { paramsKey });
      return result;
    })
    .catch((error) => {
      statsAggregatePending.delete(paramsKey);
      // 本次出网未成功 → 撤销「发起时登记」的冷却时间戳，让下一次同参数取数
      // 能重新尝试回源（保留自愈能力，不会因一次失败被冷却锁死 15s）。
      clearStatsFetched(paramsKey);
      // 刷新失败同样要通知订阅方「这次作废了」，否则组件会一直以为旧值仍然有效。
      notifyStatsAggregate(paramsKey, null);
      console.warn('[refreshStatsAggregate] 后台刷新失败，保留已有缓存', {
        paramsKey,
        message: error?.message,
      });
      // 必须 rethrow：本 promise 会被塞进 statsAggregatePending，而 pending 的契约是
      // Promise<StatsAggregateResult>。若这里静默返回 undefined，类型就退化成
      // Promise<void | StatsAggregateResult>，后续复用该 pending 的调用方会把 undefined
      // 当成聚合结果交给上层。失败信号由 fetchStatsAggregate 的 catch + 陈旧缓存降级统一处理。
      throw error;
    });

  statsAggregatePending.set(paramsKey, promise);
}

/**
 * 校验聚合结果的形状。
 * 【为什么必须校验】
 * 记账后的统计页「两张卡同时归零、必须杀进程重启才恢复」的真凶就在这里：
 * 网关过载时 /functions/v1/get-stats 会返回 **200 + 空对象或残缺 JSON**（函数冷启动被
 * 中断、代理截断都会这样）。旧代码直接 `result as StatsAggregateResult` 收下，
 * 于是 `{income: undefined}` 被 lsSet 落进 localStorage、塞进 statsLiveCache 并广播出去，
 * 组件侧一律 `result.income || 0` → 本月小结与排行榜全部刷成 ¥0 / 「暂无数据」。
 * 更糟的是这份零值成了「有效缓存」：invalidateStatsAggregateCache 只由写操作触发，
 * 用户不再记账就永远命中它 —— 只有杀掉进程清掉内存与磁盘才恢复，与用户描述完全一致。
 * 判定标准取「数值字段必须是有限数字」+「ranking 必须是数组」，
 * 合法的「本月确实没有流水」（income: 0）仍然通过，不会误伤真实零值。
 */
function assertValidStatsAggregate(result: any): asserts result is StatsAggregateResult {
  const numericFields = ['income', 'cashExpense', 'nonCashExpense'] as const;
  const arrayFields = ['ranking', 'dailyRanking', 'expenseTypes'] as const;
  const stringFields = ['startTime', 'endTime'] as const;
  const badNum = numericFields.filter(
    (f) => typeof result?.[f] !== 'number' || !Number.isFinite(result[f])
  );
  const badArr = arrayFields.filter((f) => !Array.isArray(result?.[f]));
  const badStr = stringFields.filter((f) => typeof result?.[f] !== 'string' || !result[f]);
  const allBad = [...badNum, ...badArr, ...badStr];
  if (allBad.length > 0) {
    console.error('[assertValidStatsAggregate] get-stats 响应结构非法，拒绝落盘', {
      missingOrInvalid: allBad,
      rawKeys: result ? Object.keys(result) : null,
    });
    const err: any = new Error(
      `get-stats 响应结构非法（缺失/类型错误: ${allBad.join('/')}）`
    );
    // 502：让 requestStatsWithRetry 认定可重试，而不是把畸形响应直接抛给 UI
    err.status = 502;
    throw err;
  }
}

/**
 * 从 Edge Function 获取统计数据（内部函数，不直接暴露）
 * 带 AbortController 超时保护，避免请求无限挂起
 */
async function fetchStatsAggregateFromEdge(params: StatsAggregateParams): Promise<StatsAggregateResult> {
  // 云端数据库已退役：Edge Function 聚合回源不再调用（local-first 下本就走本地聚合）
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATS_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${getSupabaseUrl()}/functions/v1/get-stats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': supabaseAnonKey,
      },
      body: JSON.stringify(params),
      signal: controller.signal,
    });

    if (!response.ok) {
      // 必须先 text 再 parse：网关在过载时会返回 502 + 纯文本「502 Bad Gateway」，
      // 直接 response.json() 会让 WebKit 抛「JSON Parse error」，真因反而丢了。
      const raw = await response.text().catch(() => '');
      let errBody: any = {};
      try {
        errBody = raw ? JSON.parse(raw) : {};
      } catch {
        errBody = { error: `HTTP ${response.status} 非JSON响应: ${raw.slice(0, 80)}` };
      }
      const err: any = new Error(errBody.error || `Failed to fetch stats (${response.status})`);
      err.status = response.status;
      throw err;
    }

    // 2xx 同样可能是被代理塞进的 HTML/空体（登录跳转、网关页、函数被截断），
    // 统一走 text + parse，解析不出来按 502 交给重试逻辑。
    const rawOk = await response.text().catch(() => '');
    let result: any;
    try {
      result = rawOk ? JSON.parse(rawOk) : null;
    } catch {
      const err: any = new Error(`get-stats 响应非JSON: ${rawOk.slice(0, 80) || '(空响应体)'}`);
      err.status = 502;
      throw err;
    }

    // 【关键】结构校验必须在落盘与广播之前 —— 一旦让残缺对象穿过这里，
    // 它就会以「有效缓存」的身份把统计页永久钉死在 ¥0。
    assertValidStatsAggregate(result);

    console.log('[fetchStatsAggregateFromEdge] 响应完成', {
      durationMs: Date.now() - startedAt,
      income: result?.income,
      cashExpense: result?.cashExpense,
    });
    // transactions 已从聚合结果中移除（旧版函数可能仍回传），不再进入前端缓存
    delete (result as any).transactions;
    return result as StatsAggregateResult;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      const err: any = new Error(`get-stats timeout after ${STATS_TIMEOUT_MS}ms`);
      err.status = 408;
      console.error('[fetchStatsAggregateFromEdge] 请求超时中止', {
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ==================== 备注历史候选（记账页备注框）====================
// 规则：同【交易类型 + 分类】下出现 ≥2 次的备注优先（去重、次数降序），
// 不足上限时用该分类「最近用过的」单次备注补齐。排序口径与 Edge Function 完全一致，
// 否则前端乐观插入的结果会和下次回源的结果互相跳变。
//
// 【为什么走模块级缓存 + 订阅广播，而不是组件 useState】
// Tab 常驻显隐下记账页组件不会重挂载，useEffect([]) 只在首挂跑一次；
// 明细页的编辑/删除同样会改变历史备注池，候选若只活在组件 state 里就推不进新值。
// 这个坑本项目已踩过两次（预计剩余金额、最近支出占位符）。
//
// 【为什么不走 requestQueue】
// 与 fetchStatsAggregate 同一取向：Edge Function 是独立调用，不该被串行队列的
// minInterval 250ms 拖慢候选响应。候选只在用户点备注框时触发（低频交互），
// 且带 pending 合并，连点/重入也只会发一份请求。

export interface NoteSuggestion {
  note: string;
  count: number;
  last_used: string | null;
}

const NOTE_SUGGESTION_LIMIT = 8;
const NOTE_SUGGESTION_TIMEOUT_MS = 8000;
const NOTE_SUGGESTION_RETRY_COUNT = 1;
/** 与 Edge Function 的 HIGH_FREQ_MIN_COUNT 保持一致 */
const NOTE_HIGH_FREQ_MIN_COUNT = 2;

/** 候选按 (交易类型, 分类) 分键；内存与 localStorage 共用同一串，避免两套口径 */
export function buildNoteSuggestionParamsKey(
  transactionType: 'expense' | 'income',
  categoryId: number
): string {
  return JSON.stringify({ transaction_type: transactionType, category_id: categoryId });
}

const noteSuggestionCache = new Map<string, NoteSuggestion[]>();
const noteSuggestionLoaded = new Set<string>();
const noteSuggestionPending = new Map<string, Promise<NoteSuggestion[]>>();
const noteSuggestionListeners = new Set<(list: NoteSuggestion[], paramsKey: string) => void>();

function notifyNoteSuggestions(paramsKey: string) {
  const list = noteSuggestionCache.get(paramsKey) ?? [];
  noteSuggestionListeners.forEach((l) => l(list, paramsKey));
}

/**
 * 订阅备注候选变化。
 * 订阅时把已加载过的键全推一遍，组件自己按当前「类型 + 分类」取对应那份 ——
 * 这样切类型时首帧就能拿到旧候选，不必干等一次网络往返。
 */
export function subscribeNoteSuggestions(
  listener: (list: NoteSuggestion[], paramsKey: string) => void
): () => void {
  noteSuggestionListeners.add(listener);
  noteSuggestionCache.forEach((list, paramsKey) => listener(list, paramsKey));
  return () => {
    noteSuggestionListeners.delete(listener);
  };
}

/** 同步读取候选（内存优先，未命中则尝试 localStorage 冷启动快照）；彻底没数据返回 null */
export function getCachedNoteSuggestions(
  transactionType: 'expense' | 'income',
  categoryId: number
): NoteSuggestion[] | null {
  const paramsKey = buildNoteSuggestionParamsKey(transactionType, categoryId);
  if (noteSuggestionLoaded.has(paramsKey)) {
    const inMemory = noteSuggestionCache.get(paramsKey) ?? [];
    // 【关键】空数组绝不能算有效缓存。上层是 `if (cached)` 判定，而 [] 是 truthy：
    // 只要某次回源拿到 0 条（或缓存被作废后 prime 之前），就会被当成命中直接返回，
    // 后台校准又因 pending 已存在而跳过 —— 表现为浮层「永远没有任何候选」。
    if (inMemory.length > 0) return inMemory;
    // 空缓存不作为命中：删掉 loaded 标记让上层回源，并留日志证明这条短路已生效
    noteSuggestionLoaded.delete(paramsKey);
    console.warn('[getCachedNoteSuggestions] 命中空缓存，判定为无效并回源', { paramsKey });
  }
  const fromLs = lsGet<NoteSuggestion[]>(LS_PREFIX.noteSuggestions + paramsKey);
  if (fromLs && fromLs.length > 0) {
    noteSuggestionCache.set(paramsKey, fromLs);
    noteSuggestionLoaded.add(paramsKey);
    return fromLs;
  }
  console.warn('[getCachedNoteSuggestions] 无有效缓存，将回源 Edge Function', {
    paramsKey,
    lsSize: Array.isArray(fromLs) ? fromLs.length : -1,
  });
  return null;
}

/** 作废全部备注候选缓存（内存 + localStorage） */
export function invalidateNoteSuggestionsCache() {
  noteSuggestionCache.clear();
  noteSuggestionLoaded.clear();
  // 多键化缓存必须按前缀整体清除，单删基础键无效
  lsRemoveByPrefix(LS_PREFIX.noteSuggestions);
  console.log('[noteSuggestions] 流水已变更，清空备注候选缓存（内存 + localStorage）');
}

/** 与 Edge Function 同口径：高频在前（次数降序、同次数最近使用降序），单次备注按最近使用补齐 */
function rankNoteSuggestions(list: NoteSuggestion[]): NoteSuggestion[] {
  const byRecent = (a: NoteSuggestion, b: NoteSuggestion) =>
    (b.last_used ?? '').localeCompare(a.last_used ?? '');
  const highFreq = list
    .filter((i) => i.count >= NOTE_HIGH_FREQ_MIN_COUNT)
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : byRecent(a, b)));
  const recent = list.filter((i) => i.count < NOTE_HIGH_FREQ_MIN_COUNT).sort(byRecent);
  return [...highFreq, ...recent].slice(0, NOTE_SUGGESTION_LIMIT);
}

/**
 * 记账成功后乐观把本次备注计回候选池，省一次回源请求。
 * 只接受带备注的真实流水 —— 消费撤回的 note 是程序拼装的长文本，
 * 一旦进候选池，用户误点一下就成了正常支出的备注。
 */
export function primeNoteSuggestions(record: Transaction | null | undefined): boolean {
  const note = (record?.note ?? '').trim();
  if (!record || !note || record.is_virtual === true) return false;

  const paramsKey = buildNoteSuggestionParamsKey(
    record.transaction_type as 'expense' | 'income',
    record.category_id
  );
  const list = noteSuggestionCache.get(paramsKey) ?? [];
  const hit = list.find((i) => i.note === note);
  const merged = hit
    ? list.map((i) =>
        i.note === note ? { ...i, count: i.count + 1, last_used: record.transaction_time } : i
      )
    : [{ note, count: 1, last_used: record.transaction_time }, ...list];

  const ranked = rankNoteSuggestions(merged);
  noteSuggestionCache.set(paramsKey, ranked);
  noteSuggestionLoaded.add(paramsKey);
  lsSet(LS_PREFIX.noteSuggestions + paramsKey, ranked);
  notifyNoteSuggestions(paramsKey);
  console.log('[noteSuggestions] 乐观计入本次备注', {
    paramsKey,
    note,
    count: hit ? hit.count + 1 : 1,
  });
  return true;
}

/**
 * 获取某「类型 + 分类」下的备注候选。
 * 命中缓存时立即返回并后台静默校准；force=true 穿透两级缓存直接回源。
 */
export async function fetchNoteSuggestions(
  transactionType: 'expense' | 'income',
  categoryId: number,
  force = false
): Promise<NoteSuggestion[]> {
  const paramsKey = buildNoteSuggestionParamsKey(transactionType, categoryId);
  const lsKey = LS_PREFIX.noteSuggestions + paramsKey;

  // local-first：候选直接在本地流水上聚合，零出网；写后即算，无需回源校准
  void force;
  const allLocal = await readLiveRows<Transaction>('transactions');
  if (allLocal !== null) {
    const list = aggregateNoteSuggestionsLocal(allLocal, transactionType, categoryId);
    noteSuggestionCache.set(paramsKey, list);
    noteSuggestionLoaded.add(paramsKey);
    lsSet(lsKey, list);
    notifyNoteSuggestions(paramsKey);
    return list;
  }

  // ---- IDB 不可用 → 纯云端降级链路（CLOUD_DB_DISABLED 时已退役）----
  if (local.CLOUD_DB_DISABLED) cloudRetired();

  if (force) {
    noteSuggestionLoaded.delete(paramsKey);
    noteSuggestionCache.delete(paramsKey);
    localStorage.removeItem(lsKey);
    lsWriteQueue.delete(lsKey);
  }

  const cached = force ? null : getCachedNoteSuggestions(transactionType, categoryId);
  if (cached && cached.length > 0) {
    console.log('[fetchNoteSuggestions] 缓存命中，后台静默校准', { paramsKey, size: cached.length });
    refreshNoteSuggestions(transactionType, categoryId, paramsKey, lsKey);
    return cached;
  }
  console.log('[fetchNoteSuggestions] 无有效缓存，准备回源', {
    paramsKey,
    cachedSize: cached?.length ?? -1,
    hasPending: noteSuggestionPending.has(paramsKey),
  });

  const pending = noteSuggestionPending.get(paramsKey);
  if (pending) {
    console.log('[fetchNoteSuggestions] 复用进行中请求', { paramsKey });
    return pending;
  }

  console.log('[fetchNoteSuggestions] 无缓存，发起 Edge Function 请求', { paramsKey });
  const promise = requestNoteSuggestionsWithRetry(transactionType, categoryId)
    .then((list) => {
      noteSuggestionCache.set(paramsKey, list);
      noteSuggestionLoaded.add(paramsKey);
      lsSet(lsKey, list);
      noteSuggestionPending.delete(paramsKey);
      notifyNoteSuggestions(paramsKey);
      console.log('[fetchNoteSuggestions] 请求成功并广播', { paramsKey, size: list.length });
      return list;
    })
    .catch((error) => {
      noteSuggestionPending.delete(paramsKey);
      console.error('[fetchNoteSuggestions] 加载失败，浮层降级为空态', {
        paramsKey,
        message: error?.message,
      });
      throw error;
    });

  noteSuggestionPending.set(paramsKey, promise);
  return promise;
}

/** 只重试可恢复错误（超时 / 网络异常 / 5xx / 429），4xx 参数错误直接抛出 */
async function requestNoteSuggestionsWithRetry(
  transactionType: 'expense' | 'income',
  categoryId: number
): Promise<NoteSuggestion[]> {
  let lastError: any;
  for (let attempt = 0; attempt <= NOTE_SUGGESTION_RETRY_COUNT; attempt++) {
    try {
      return await fetchNoteSuggestionsFromEdge(transactionType, categoryId);
    } catch (error: any) {
      lastError = error;
      const status = error?.status;
      const retryable =
        status === 429 ||
        (typeof status === 'number' && status >= 500) ||
        String(error?.message || '').includes('timeout') ||
        String(error?.message || '').includes('Failed to fetch');
      console.warn(`[requestNoteSuggestionsWithRetry] 第 ${attempt + 1} 次失败`, {
        retryable,
        status,
        message: error?.message,
      });
      if (!retryable) throw error;
      if (attempt < NOTE_SUGGESTION_RETRY_COUNT) {
        await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastError;
}

/** 后台静默校准：失败不影响已返回的候选，只留日志 */
function refreshNoteSuggestions(
  transactionType: 'expense' | 'income',
  categoryId: number,
  paramsKey: string,
  lsKey: string
) {
  if (noteSuggestionPending.has(paramsKey)) return;
  const promise = requestNoteSuggestionsWithRetry(transactionType, categoryId)
    .then((list) => {
      noteSuggestionCache.set(paramsKey, list);
      lsSet(lsKey, list);
      noteSuggestionPending.delete(paramsKey);
      notifyNoteSuggestions(paramsKey);
      console.log('[refreshNoteSuggestions] 后台校准成功', { paramsKey, size: list.length });
      return list;
    })
    .catch((error) => {
      noteSuggestionPending.delete(paramsKey);
      console.warn('[refreshNoteSuggestions] 后台校准失败，保留已有候选', {
        paramsKey,
        message: error?.message,
      });
      // 返回空数组而非 undefined：保持 pending 契约 Promise<NoteSuggestion[]>，
      // 且本函数是 fire-and-forget，不能 rethrow（会产生 unhandled rejection）。
      return [] as NoteSuggestion[];
    });
  noteSuggestionPending.set(paramsKey, promise);
}

/** 调用 Edge Function 取聚合候选，带 AbortController 超时保护 */
async function fetchNoteSuggestionsFromEdge(
  transactionType: 'expense' | 'income',
  categoryId: number
): Promise<NoteSuggestion[]> {
  // 云端数据库已退役：Edge Function 候选回源不再调用（local-first 下本就走本地聚合）
  if (local.CLOUD_DB_DISABLED) cloudRetired();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTE_SUGGESTION_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${getSupabaseUrl()}/functions/v1/get-note-suggestions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': supabaseAnonKey,
      },
      body: JSON.stringify({
        transaction_type: transactionType,
        category_id: categoryId,
        limit: NOTE_SUGGESTION_LIMIT,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // 同源代理在过载时会返回 502 + 纯文本「502 Bad Gateway」，直接 response.json()
      // 会让 WebKit 抛「JSON Parse error: Unexpected token: 5」，错误信息里反而丢了真因。
      // 必须先取 text 再尝试 parse，非 JSON 时把原文带进 message。
      const raw = await response.text().catch(() => '');
      let errBody: any = {};
      try {
        errBody = raw ? JSON.parse(raw) : {};
      } catch {
        errBody = { error: `HTTP ${response.status} 非JSON响应: ${raw.slice(0, 80)}` };
      }
      const err: any = new Error(
        errBody.error || `Failed to fetch note suggestions (${response.status})`
      );
      err.status = response.status;
      throw err;
    }

    // 同上：2xx 也可能被代理塞进 HTML/纯文本（登录跳转、网关页），统一走 text + parse
    const rawOk = await response.text().catch(() => '');
    let result: any = {};
    try {
      result = rawOk ? JSON.parse(rawOk) : {};
    } catch {
      const err: any = new Error(`响应非JSON: ${rawOk.slice(0, 80)}`);
      err.status = 502;
      throw err;
    }
    const list = Array.isArray(result?.suggestions) ? (result.suggestions as NoteSuggestion[]) : [];
    console.log('[fetchNoteSuggestionsFromEdge] 响应完成', {
      durationMs: Date.now() - startedAt,
      params: { transactionType, categoryId },
      returned: list.length,
      highFreq: result?.high_freq_count,
      scanned: result?.scanned,
    });
    return list;
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      const err: any = new Error(
        `get-note-suggestions timeout after ${NOTE_SUGGESTION_TIMEOUT_MS}ms`
      );
      err.status = 408;
      console.error('[fetchNoteSuggestionsFromEdge] 请求超时中止', {
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
