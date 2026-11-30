/**
 * 模块级全局数据 Store
 *
 * 目的：把「跨视图共享的数据」从各页面的 useState 中剥离出来，让 tab 切换
 * 不再因为组件卸载重建而丢失数据，实现「切页秒开、只在无数据或标脏时才请求」。
 *
 * 设计约束：
 * - 不引入新依赖，基于 React 18 原生 useSyncExternalStore
 * - 所有网络请求仍必须经 dataService → requestQueue，本 Store 只负责「缓存快照 + 脏标记」
 * - 严禁突破后端每秒 5 请求限流：Store 内置 inflight 去重，同一 slice 的并发拉取只发一次
 */
import { useCallback, useRef, useSyncExternalStore } from 'react';
import type { Database } from '../supabase/types';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];

export type SliceStatus = 'idle' | 'loading' | 'ready' | 'error';

interface Slice<T> {
  data: T;
  status: SliceStatus;
  error: string | null;
  /** 数据是否已过期（写操作后置为 true），激活视图时若为 true 会静默刷新 */
  dirty: boolean;
  /** 最近一次成功填充数据的时间戳，用于判断是否需要后台刷新 */
  updatedAt: number;
}

const emptySlice = <T>(data: T): Slice<T> => ({
  data,
  status: 'idle',
  error: null,
  dirty: true,
  updatedAt: 0,
});

// ==================== 统计聚合结果契约（与 dataService.StatsAggregateResult 对齐）====================

export interface StatsSnapshot {
  income: number;
  cashExpense: number;
  nonCashExpense: number;
  ranking: any[];
  dailyRanking: any[];
  expenseTypes?: any[];
}

export interface TransactionsSnapshot {
  data: Transaction[];
  count: number;
}

// ==================== Store 形状 ====================

interface AppStoreShape {
  types: Slice<{ expense: ExpenseType[]; income: IncomeType[] }>;
  stats: Slice<StatsSnapshot>;
  transactions: Slice<TransactionsSnapshot>;
  chart: Slice<{ date: string; cash: number; nonCash: number }[]>;
}

const initialStats: StatsSnapshot = {
  income: 0,
  cashExpense: 0,
  nonCashExpense: 0,
  ranking: [],
  dailyRanking: [],
};

let state: AppStoreShape = {
  types: emptySlice({ expense: [], income: [] }),
  stats: emptySlice(initialStats),
  transactions: emptySlice({ data: [], count: 0 }),
  chart: emptySlice([]),
};

type SliceKey = keyof AppStoreShape;

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const getSnapshot = () => state;

/** 同 key 的并发加载只发一次请求，后续调用复用同一个 Promise */
const inflight = new Map<string, Promise<unknown>>();

// ==================== 乐观局部更新的写入辅助（模块级，供 appStore 对象方法调用）====================
// 【为什么乐观局部更新后必须标脏】
// loadTransactions 的缓存命中条件之一是 !needsLoad，而 fillSlice 会把 dirty 清成 false ——
// 若 prepend/remove/replace 之后不再标脏，切回明细页时 Store 直接 resolve 旧快照、
// 连 service 都不进：新记录只是被插进内存切片头部，服务端第一页从未重新拉取，
// 观感即「记完账明细不更新，要刷新好几次」。
// 因此三个局部更新一律以 dirty=true 收尾：首帧仍展示乐观结果，激活时的静默校准照常发出去。
// 注意：这里**不刷新** txServerSyncAt —— 只有 loader 真正走完服务端才算校准完成。
function localWriteTransactions(nextData: TransactionsSnapshot) {
  fillSlice('transactions', nextData);
  state = { ...state, transactions: { ...state.transactions, dirty: true } };
  emit();
}

function markTransactionsDirty() {
  console.log('[appStore] transactions 切片标脏，下次激活将静默重新拉取');
  state = { ...state, transactions: { ...state.transactions, dirty: true } };
  emit();
}

// ==================== 切片的服务端校准时间戳（仅降级链路生效）====================
// local-first 模式下 loader 读的是 IndexedDB，数据即时准确 —— TTL 设得足够长，
// 正常写操作不会因超时打网络；只有 IDB 不可用走云端降级 loader 时，
// 才依赖它兜住「乐观局部更新把 dirty 清成 false → 旧快照短路」的坑。
const TX_SERVER_SYNC_TTL = 30 * 60_000;
const txServerSyncAt = new Map<string, number>();

/** 写操作后调用：让所有视图参数的列表在下一次激活时必定打一次网络 */
export function invalidateTransactionsServerSync() {
  txServerSyncAt.clear();
  console.log('[appStore] 已清空列表服务端校准时间戳，下次激活将静默重新拉取');
}

// ==================== 统计 / 图表的服务端校准时间戳 ====================
// 与 txServerSyncAt 同构，解决的是同一个坑的另一次复发：
// fillSlice 会把 dirty 清成 false，而记账页乐观写入、App.tsx 空闲预热、翻月/切粒度的
// 后台填充都会走 fillSlice。只要 stats 切片曾以「未标脏」姿态留在内存里，
// loadStats 的同 key + !needsLoad 判定就会直接 resolve 旧快照、连 service 都不进 ——
// 观感即「记完账切到统计页，数字还是旧的（冷启动预加载时那笔还没记进去）」。
// markDirty(['stats','chart']) 只能覆盖「记账前恰好没发生过任何成功填充」的情形，
// 所以必须再有一层按 paramsKey 的时间戳兜住短路。
const STATS_SERVER_SYNC_TTL = 30 * 60_000;
const CHART_SERVER_SYNC_TTL = 30 * 60_000;
const statsServerSyncAt = new Map<string, number>();
const chartServerSyncAt = new Map<string, number>();

/**
 * 写操作后调用：让统计聚合在下一次激活时必定打一次网络。
 * ⚠️ 接线位置只能在 UI 写入口（App.tsx 记账、DetailPage 编辑/删除）。
 * dataService 不能 import 本模块 —— 页面层把 loader 注入 appStore，反向依赖会形成循环。
 */
export function invalidateStatsServerSync() {
  statsServerSyncAt.clear();
  console.log('[appStore] 已清空统计服务端校准时间戳，下次激活将回源聚合接口');
}

/** 写操作后调用：让图表数据在下一次激活时必定打一次网络 */
export function invalidateChartServerSync() {
  chartServerSyncAt.clear();
  console.log('[appStore] 已清空图表服务端校准时间戳，下次激活将重新拉取');
}

function beginInflight<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const p = task().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** 写入某个 slice 的成功结果 */
function fillSlice<K extends SliceKey>(key: K, data: AppStoreShape[K]['data']) {
  state = {
    ...state,
    [key]: {
      ...state[key],
      data,
      status: 'ready' as SliceStatus,
      error: null,
      dirty: false,
      updatedAt: Date.now(),
    },
  };
  emit();
}

function markSliceStatus<K extends SliceKey>(key: K, status: SliceStatus, error?: string | null) {
  state = {
    ...state,
    [key]: { ...state[key], status, error: error ?? null },
  };
  emit();
}

// ==================== 对外读取 API ====================

export const appStore = {
  getState: () => state,

  getSlice<K extends SliceKey>(key: K): AppStoreShape[K] {
    return state[key];
  },

  /** 该 slice 是否需要在激活时拉取（从未成功出数，或被写操作标脏） */
  needsLoad(key: SliceKey): boolean {
    const s = state[key];
    return s.status === 'idle' || s.status === 'error' || s.dirty;
  },

  /** 已有可用数据（可用于首帧直接渲染，不等网络） */
  hasData(key: SliceKey): boolean {
    return state[key].status === 'ready' || state[key].status === 'loading';
  },

  // ---------- 写操作后的局部更新（乐观更新的「列表切片」部分）----------

  /**
   * 归一化 transactions 切片数据。
   * 契约是 { data: Transaction[], count }，但 loader 返回值由调用方提供，
   * 一旦某处传入裸数组，后续 cur.some / state.transactions.count 都会炸。
   * 这里统一兜底，避免形状不一致导致的运行时 TypeError。
   */
  txList(): Transaction[] {
    const d = state.transactions.data as unknown;
    if (Array.isArray(d)) return d;
    const arr = (d as TransactionsSnapshot | null)?.data;
    return Array.isArray(arr) ? arr : [];
  },

  txCount(): number {
    const d = state.transactions.data as unknown;
    if (Array.isArray(d)) return d.length;
    const c = (d as TransactionsSnapshot | null)?.count;
    return typeof c === 'number' ? c : this.txList().length;
  },

  /** 新增记录即时插入列表头部；统计标脏由调用方 markDirty('stats') 负责 */
  prependTransaction(record: Transaction) {
    const cur = appStore.txList();
    if (cur.some((t) => t.id === record.id)) {
      markTransactionsDirty();
      return;
    }
    console.log('[appStore.prependTransaction] 局部插入并标脏', {
      id: record?.id,
      listLen: cur.length,
    });
    localWriteTransactions({ data: [record, ...cur], count: appStore.txCount() + 1 });
  },

  removeTransaction(id: number) {
    const cur = appStore.txList();
    const next = cur.filter((t) => t.id !== id);
    if (next.length === cur.length) {
      markTransactionsDirty();
      return;
    }
    localWriteTransactions({ data: next, count: Math.max(0, appStore.txCount() - 1) });
  },

  replaceTransaction(record: Transaction) {
    const cur = appStore.txList();
    if (!cur.some((t) => t.id === record.id)) {
      markTransactionsDirty();
      return;
    }
    localWriteTransactions({
      data: cur.map((t) => (t.id === record.id ? record : t)),
      count: appStore.txCount(),
    });
  },

  /** 回滚用：直接用给定列表覆盖 */
  setTransactions(snapshot: TransactionsSnapshot | Transaction[]) {
    fillSlice(
      'transactions',
      Array.isArray(snapshot)
        ? { data: snapshot, count: snapshot.length }
        : { data: snapshot?.data ?? [], count: snapshot?.count ?? (snapshot?.data?.length ?? 0) }
    );
  },

  // ---------- 脏标记 ----------

  /**
   * 交易变更后标脏。
   * 注意：这里**不清除**已有 data，保证切页时仍能立刻渲染旧数据，
   * 只在视图激活时静默刷新 —— 这是「UI 绝对静态」的关键。
   */
  markDirty(keys: SliceKey[] = ['types', 'stats', 'transactions', 'chart']) {
    let changed = false;
    const next = { ...state };
    keys.forEach((k) => {
      if (!next[k].dirty) {
        next[k] = { ...next[k], dirty: true };
        changed = true;
      }
    });
    if (changed) {
      state = next;
      emit();
    }
  },

  // ---------- 加载器（内部统一处理 inflight 去重与状态流转）----------

  loadTypes(loader: () => Promise<{ expense: ExpenseType[]; income: IncomeType[] }>, force = false) {
    if (!force && !appStore.needsLoad('types')) return Promise.resolve(state.types.data);
    return beginInflight('types', async () => {
      markSliceStatus('types', 'loading');
      try {
        const result = await loader();
        fillSlice('types', result);
        return result;
      } catch (e) {
        markSliceStatus('types', 'error', e instanceof Error ? e.message : '类型数据加载失败');
        throw e;
      }
    });
  },

  loadStats(
    paramsKey: string,
    loader: () => Promise<StatsSnapshot>,
    options: { force?: boolean; silent?: boolean } = {}
  ) {
    // paramsKey 变化说明用户改了视图参数（月/日、日期区间），必须重新请求；
    // 「同参数 + 未标脏」还不够 —— fillSlice 会把 dirty 清成 false，乐观写入与空闲预热
    // 都会留下「未标脏的旧快照」，只看 dirty 就会短路掉真实回源（记完账统计不更新）。
    // staleSync 兜住这一点：只有 loader 真正走完服务端才刷新时间戳。
    const lastKey = (state.stats as any)._paramsKey as string | undefined;
    const keyChanged = lastKey !== paramsKey;
    const staleSync = Date.now() - (statsServerSyncAt.get(paramsKey) ?? 0) > STATS_SERVER_SYNC_TTL;
    if (!options.force && !keyChanged && !staleSync && !appStore.needsLoad('stats')) {
      return Promise.resolve(state.stats.data);
    }
    console.log('[appStore.loadStats] 触发服务端拉取', { keyChanged, staleSync, dirty: state.stats.dirty });
    return beginInflight(`stats:${paramsKey}`, async () => {
      if (!options.silent) markSliceStatus('stats', 'loading');
      try {
        const result = await loader();
        fillSlice('stats', result);
        state = { ...state, stats: { ...state.stats, _paramsKey: paramsKey } as any };
        emit();
        // 只有「真正走完 loader」才刷新校准时间戳；任何乐观填充不允许触碰它。
        statsServerSyncAt.set(paramsKey, Date.now());
        return result;
      } catch (e) {
        if (!options.silent) markSliceStatus('stats', 'error', e instanceof Error ? e.message : '统计数据加载失败');
        else state = { ...state, stats: { ...state.stats, dirty: true } };
        throw e;
      }
    });
  },

  loadTransactions(
    paramsKey: string,
    loader: () => Promise<TransactionsSnapshot>,
    options: { force?: boolean; silent?: boolean } = {}
  ) {
    const lastKey = (state.transactions as any)._paramsKey as string | undefined;
    const keyChanged = lastKey !== paramsKey;
    // 缓存命中三条件：同参数 + 未标脏 + 距上次真正拉服务端未超时。
    // staleSync 兜住「乐观局部更新把 dirty 清成 false」导致的旧快照短路（记完账明细不更新）。
    const staleSync = Date.now() - (txServerSyncAt.get(paramsKey) ?? 0) > TX_SERVER_SYNC_TTL;
    if (!options.force && !keyChanged && !staleSync && !appStore.needsLoad('transactions')) {
      return Promise.resolve(state.transactions.data);
    }
    console.log('[appStore.loadTransactions] 触发服务端拉取', { keyChanged, staleSync, dirty: state.transactions.dirty });
    return beginInflight(`transactions:${paramsKey}`, async () => {
      if (!options.silent) markSliceStatus('transactions', 'loading');
      try {
        const raw = await loader();
        // 归一化：无论 loader 返回 { data, count } 还是裸数组，落盘一律为契约形状，
        // 否则 prependTransaction/removeTransaction 里的 cur.some 会抛 TypeError。
        const result: TransactionsSnapshot = Array.isArray(raw)
          ? { data: raw as unknown as Transaction[], count: (raw as unknown as Transaction[]).length }
          : {
              data: (raw as TransactionsSnapshot)?.data ?? [],
              count:
                (raw as TransactionsSnapshot)?.count ??
                ((raw as TransactionsSnapshot)?.data?.length ?? 0),
            };
        console.log('[appStore.loadTransactions] 填充快照', {
          paramsKey,
          listLen: result.data.length,
          count: result.count,
        });
        fillSlice('transactions', result);
        state = { ...state, transactions: { ...state.transactions, _paramsKey: paramsKey } as any };
        emit();
        // 只有「真正走完 loader」才刷新校准时间戳；乐观局部更新不允许触碰它。
        txServerSyncAt.set(paramsKey, Date.now());
        return result;
      } catch (e) {
        if (!options.silent) {
          markSliceStatus('transactions', 'error', e instanceof Error ? e.message : '列表加载失败');
        } else {
          state = { ...state, transactions: { ...state.transactions, dirty: true } };
        }
        throw e;
      }
    });
  },

  loadChart(
    paramsKey: string,
    loader: () => Promise<AppStoreShape['chart']['data']>,
    options: { force?: boolean } = {}
  ) {
    const lastKey = (state.chart as any)._paramsKey as string | undefined;
    // 同 loadStats：dirty 会被任何一次成功填充清掉，必须叠加按 paramsKey 的服务端校准时间戳，
    // 否则记账后切回统计页时图表会短路命中旧快照。
    const keyChanged = lastKey !== paramsKey;
    const staleSync = Date.now() - (chartServerSyncAt.get(paramsKey) ?? 0) > CHART_SERVER_SYNC_TTL;
    if (!options.force && !keyChanged && !staleSync && !appStore.needsLoad('chart')) {
      return Promise.resolve(state.chart.data);
    }
    return beginInflight(`chart:${paramsKey}`, async () => {
      markSliceStatus('chart', 'loading');
      try {
        const result = await loader();
        fillSlice('chart', result);
        state = { ...state, chart: { ...state.chart, _paramsKey: paramsKey } as any };
        emit();
        chartServerSyncAt.set(paramsKey, Date.now());
        return result;
      } catch (e) {
        markSliceStatus('chart', 'error', e instanceof Error ? e.message : '图表数据加载失败');
        throw e;
      }
    });
  },

  /** 仅更新排行榜（供 rankingSortBy 本地重排使用，不发请求） */
  setRanking(ranking: any[]) {
    fillSlice('stats', { ...state.stats.data, ranking });
  },

  // ---------- 冷启动本地快照填充（IndexedDB → 切片首帧）----------

  /**
   * 用 IndexedDB 镜像填充 types 切片首帧。
   * ⚠️ 以 dirty=true 收尾且**不写** *ServerSyncAt —— 语义是「本地副本先出数、
   * 云端校准照常进行」，与乐观局部更新同一契约。仅在切片从未出数时生效，
   * 绝不覆盖已就绪/已乐观写入的内存数据。
   */
  primeTypesFromLocal(data: { expense: ExpenseType[]; income: IncomeType[] }): boolean {
    if (state.types.status === 'ready' && !appStore.needsLoad('types')) return false;
    fillSlice('types', data);
    state = { ...state, types: { ...state.types, dirty: true } };
    emit();
    console.log('[appStore] types 切片已由本地快照填充（待云端校准）', {
      expense: data.expense.length,
      income: data.income.length,
    });
    return true;
  },

  /** 用 IndexedDB 镜像填充 transactions 默认视图切片首帧（同 primeTypesFromLocal 契约） */
  primeTransactionsFromLocal(snapshot: TransactionsSnapshot): boolean {
    if (state.transactions.status === 'ready' && !appStore.needsLoad('transactions')) return false;
    fillSlice('transactions', snapshot);
    state = { ...state, transactions: { ...state.transactions, dirty: true } };
    emit();
    console.log('[appStore] transactions 切片已由本地快照填充（待云端校准）', {
      listLen: snapshot.data.length,
      count: snapshot.count,
    });
    return true;
  },
};

// ==================== React Hook ====================

/**
 * 订阅整个 Store 快照。
 * 返回 getState 引用，调用方按需解构；引用在任意 slice 变化时才更新。
 */
export function useAppStore() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 订阅单个 slice。selector 结果需保持稳定引用，因此这里按 slice 维度返回。
 */
export function useAppSlice<K extends SliceKey>(key: K): AppStoreShape[K] {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return snap[key];
}

/**
 * 视图激活时的「按需加载」守卫：
 * 只有该 slice 处于 idle/error/dirty 时才真正发起请求，否则直接命中内存快照。
 */
export function useEnsureLoaded<K extends SliceKey>(
  key: K,
  loader: () => Promise<AppStoreShape[K]['data']>,
  deps: React.DependencyList = []
) {
  const loadedRef = useRef(false);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  return useCallback(() => {
    if (loadedRef.current && !appStore.needsLoad(key)) return;
    loadedRef.current = true;
    // @ts-expect-error 各 slice loader 返回类型不同，统一走 unknown
    return Promise.resolve(loaderRef.current()).catch(() => {});
  }, [key, ...deps]);
}
