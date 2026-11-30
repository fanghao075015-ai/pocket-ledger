/**
 * IndexedDB 本地数据层（local-first 架构：本地权威 + 云端后台静默同步）
 *
 * 定位（与用户确认的方案一一对应）：
 * 1. IndexedDB 是业务数据的**唯一真相源**：所有写操作先落这里、成功即返回给 UI，
 *    不再等待 Supabase；云端由 syncService 在后台单向推送（本地 → 云端）。
 * 2. 每行业务记录携带三个内部字段（下划线前缀，推云端时一律剥离）：
 *    - _syncState: 'pending' | 'synced'   是否还有未推送到云端的改动
 *    - _updatedAt: number                 最后修改时间戳（冲突时"最后写入者胜"）
 *    - _deleted:   boolean                软删除墓碑（删除动作也要能同步到云端）
 * 3. 本地新建记录先用负数临时 id（_tmpId 标记），云端 insert 拿到真实 id 后
 *    由 syncService 原位替换（同事务内修正引用该 id 的行）。
 * 4. IndexedDB 不可用（无痕模式等）时 isLocalStoreAvailable() 为 false，
 *    dataService 自动降级回纯云端链路（cloud-first 旧路径），功能不受损。
 *
 * 设计要点：
 * - 原生 IDB 封装，不引新依赖；单连接复用 + openPromise 去重
 * - v1 → v2 升级：新增 syncQueue store；保留既有业务表数据（不清库），
 *   存量行由 bootstrapLocalFirst 统一打 _syncState 标记
 * - meta 表存同步水位（lastFullSyncAt / lastPullAt / pendingCount 快照）
 */

const DB_NAME = 'pocket-ledger';
const DB_VERSION = 2;

export type LocalStoreName =
  | 'transactions'
  | 'expense_types'
  | 'income_types'
  | 'remaining_money'
  | 'annual_income_settings'
  | 'disposable_income_settings'
  | 'amount_history'
  | 'salary_plans'
  | 'syncQueue'
  | 'kv'
  | 'meta';

const STORE_NAMES: LocalStoreName[] = [
  'transactions',
  'expense_types',
  'income_types',
  'remaining_money',
  'annual_income_settings',
  'disposable_income_settings',
  'amount_history',
  'salary_plans',
  'syncQueue',
  'kv',
  'meta',
];

/** 业务表（带 _syncState/_updatedAt/_deleted 内部字段的行存储） */
export const BUSINESS_STORES: LocalStoreName[] = [
  'transactions',
  'expense_types',
  'income_types',
  'remaining_money',
  'annual_income_settings',
  'disposable_income_settings',
  'amount_history',
  'salary_plans',
];

/** kv store 的键前缀约定（value 均为 JSON 可序列化对象） */
export const KV_PREFIX = {
  /** 交易列表按 paramsKey 分键：list:{paramsKey} → { data, count } */
  txList: 'list:',
  /** 统计聚合按 paramsKey 分键：stats:{paramsKey} → StatsAggregateResult */
  stats: 'stats:',
  /** 类型快照：types:snapshot → { expense, income } */
  types: 'types:',
} as const;

/** 本地行的内部字段（附加在各表 Row 类型上） */
export interface LocalMeta {
  _syncState?: 'pending' | 'synced';
  _updatedAt?: number;
  _deleted?: boolean;
}

/** syncQueue 条目：一条待推送到云端的操作 */
export interface SyncOp {
  /** 队列主键（自增字符串：{store}:{id}:{ts}） */
  qid: string;
  store: LocalStoreName;
  op: 'upsert' | 'delete';
  /** 本地行 id（可能为负数临时 id） */
  localId: number;
  /** upsert 时的完整行（含内部字段，推送前剥离） */
  row?: any;
  /** 入队时间（同 localId 多条时以最新为准） */
  at: number;
  /** 失败次数（退避用） */
  attempts?: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** 一旦确认不可用（隐私模式等），不再反复尝试打开 */
let unavailable = false;

export function isLocalStoreAvailable(): boolean {
  return !unavailable && typeof indexedDB !== 'undefined';
}

/**
 * 【云端数据库退役开关】用户决策：Supabase 不再作为数据链路的一部分，
 * GitHub 快照是唯一异地备份。置 true 后全应用（dataService / syncService /
 * backupEmailService）的「IDB 不可用 → 纯云端降级链路」一律短路，
 * 所有读写只走 IndexedDB；无痕/无 IDB 环境下应用不可用属已知接受的取舍。
 */
export const CLOUD_DB_DISABLED = true;

function openDB(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      unavailable = true;
      resolve(null);
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      unavailable = true;
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      STORE_NAMES.forEach((name) => {
        if (!db.objectStoreNames.contains(name)) {
          // kv / meta 以 keyPath 'k'；syncQueue 以 'qid'；业务表以 id
          if (name === 'kv' || name === 'meta') {
            db.createObjectStore(name, { keyPath: 'k' });
          } else if (name === 'syncQueue') {
            db.createObjectStore(name, { keyPath: 'qid' });
          } else {
            db.createObjectStore(name, { keyPath: 'id' });
          }
        }
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      console.warn('[localStore] IndexedDB 打开失败，降级为纯云端模式', req.error?.message);
      unavailable = true;
      resolve(null);
    };
    // 兜底超时：个别 webview 既不 success 也不 error
    setTimeout(() => {
      if (!req.result) {
        unavailable = true;
        resolve(null);
      }
    }, 3000);
  });
  return dbPromise;
}

/** 在事务中执行一组 store 操作；任何失败 resolve(false)，不 throw */
function runWrite(
  storeName: LocalStoreName,
  op: (store: IDBObjectStore) => void
): Promise<boolean> {
  return openDB().then((db) => {
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        op(tx.objectStore(storeName));
        // 兼容 Safari：不用 tx.done promise，统一走事件回调
        tx.addEventListener('complete', () => resolve(true));
        tx.addEventListener('error', () => resolve(false));
        tx.addEventListener('abort', () => resolve(false));
      } catch {
        resolve(false);
      }
    });
  });
}

function runRead<T>(
  storeName: LocalStoreName,
  op: (store: IDBObjectStore) => IDBRequest
): Promise<T | null> {
  return openDB().then((db) => {
    if (!db) return null;
    return new Promise<T | null>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = op(tx.objectStore(storeName));
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

// ==================== 业务表 API ====================

/** 全量替换某张表（初始化灌入 / 备份还原覆盖）；行会被统一打上 synced 标记 */
export async function replaceAll(storeName: LocalStoreName, rows: any[]): Promise<boolean> {
  const ok = await runWrite(storeName, (s) => s.clear());
  if (!ok) return false;
  return runWrite(storeName, (s) => {
    rows.forEach((r) => r && s.put(r));
  });
}

/** 按主键 upsert 单行（本地权威写入，调用方负责补 _syncState/_updatedAt） */
export async function upsertRow(storeName: LocalStoreName, row: any): Promise<boolean> {
  if (!row || row.id == null) return false;
  return runWrite(storeName, (s) => s.put(row));
}

/** 批量 upsert（bootstrap 灌入 / 备份还原用） */
export async function upsertRows(storeName: LocalStoreName, rows: any[]): Promise<boolean> {
  if (!Array.isArray(rows) || rows.length === 0) return true;
  return runWrite(storeName, (s) => {
    rows.forEach((r) => r && s.put(r));
  });
}

/** 按主键删除单行（物理删除，仅用于墓碑清理 / 还原场景） */
export async function deleteRow(storeName: LocalStoreName, id: number): Promise<boolean> {
  return runWrite(storeName, (s) => s.delete(id));
}

/** 读取整表（含墓碑行；调用方按需过滤 _deleted） */
export async function getAllRows<T = any>(storeName: LocalStoreName): Promise<T[] | null> {
  return runRead<T[]>(storeName, (s) => s.getAll());
}

/** 按主键读单行 */
export async function getRow<T = any>(storeName: LocalStoreName, id: number): Promise<T | null> {
  return runRead<T>(storeName, (s) => s.get(id));
}

/**
 * 分配本地临时 id（负数递减）。
 * 水位持久化在 meta，避免刷新后重复；云端真实 id 为正整数序列，互不冲突。
 */
export async function nextLocalId(): Promise<number> {
  const cur = (await getMeta<number>('nextLocalId')) ?? -1;
  const next = cur - 1;
  await setMeta('nextLocalId', next);
  return cur;
}

// ==================== syncQueue API ====================

export async function enqueueSync(op: SyncOp): Promise<boolean> {
  return runWrite('syncQueue', (s) => s.put(op));
}

export async function dequeueSync(qid: string): Promise<boolean> {
  return runWrite('syncQueue', (s) => s.delete(qid));
}

/** 读取全部待同步操作（按入队时间升序） */
export async function getAllSyncOps(): Promise<SyncOp[]> {
  const rows = await runRead<SyncOp[]>('syncQueue', (s) => s.getAll());
  if (!Array.isArray(rows)) return [];
  return rows.sort((a, b) => a.at - b.at);
}

export async function clearSyncQueue(): Promise<boolean> {
  return runWrite('syncQueue', (s) => s.clear());
}

// ==================== kv / meta API ====================

async function kvGet<T = any>(storeName: 'kv' | 'meta', k: string): Promise<T | null> {
  const rec = await runRead<{ k: string; v: T }>(storeName, (s) => s.get(k));
  return rec ? rec.v : null;
}

async function kvSet(storeName: 'kv' | 'meta', k: string, v: unknown): Promise<boolean> {
  return runWrite(storeName, (s) => s.put({ k, v }));
}

async function kvRemoveByPrefix(storeName: 'kv', prefix: string): Promise<boolean> {
  const all = await runRead<IDBValidKey[]>('kv', (s) => s.getAllKeys());
  if (!Array.isArray(all)) return false;
  const keys = all.filter((key) => typeof key === 'string' && key.startsWith(prefix));
  if (keys.length === 0) return true;
  return runWrite('kv', (s) => keys.forEach((key) => s.delete(key)));
}

/** 读 kv 值（列表快照 / 统计聚合等按 paramsKey 分键） */
export function kvGetV<T = any>(k: string): Promise<T | null> {
  return kvGet<T>('kv', k);
}

/** 写 kv 值 */
export function kvSetV(k: string, v: unknown): Promise<boolean> {
  return kvSet('kv', k, v);
}

/** 按前缀批量清除 kv */
export function kvRemoveByPrefixV(prefix: string): Promise<boolean> {
  return kvRemoveByPrefix('kv', prefix);
}

// ==================== 同步水位（meta） ====================

export function getMeta<T = any>(k: string): Promise<T | null> {
  return kvGet<T>('meta', k);
}

export function setMeta(k: string, v: unknown): Promise<boolean> {
  return kvSet('meta', k, v);
}

/** 记录一次「云端全量校准完成」的时间戳 */
export async function markFullSyncDone(): Promise<void> {
  await setMeta('lastFullSyncAt', Date.now());
}

export function getLastFullSyncAt(): Promise<number | null> {
  return getMeta<number>('lastFullSyncAt');
}

/** 记录一次「从云端拉取合并完成」的时间戳 */
export async function markPullDone(): Promise<void> {
  await setMeta('lastPullAt', Date.now());
}

export function getLastPullAt(): Promise<number | null> {
  return getMeta<number>('lastPullAt');
}
