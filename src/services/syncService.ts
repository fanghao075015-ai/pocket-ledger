/**
 * 后台同步服务（local-first：本地权威 → 云端单向推送）
 *
 * 职责：
 * 1. 消费 IndexedDB syncQueue：把本地 pending 变更逐条推送到 Supabase，
 *    成功即标 synced / 替换临时 id / 清出队列；失败保留并指数退避重试。
 * 2. 冷启动初始化：IDB 完全为空（新设备/清库后升级）时从云端全量拉一次建镜像；
 *    平时按 TTL 做一次「拉取合并」（本机基本是唯一写入端，冲突以 _updatedAt 大者胜）。
 * 3. 广播「待同步 N 条」状态供 UI 角标订阅。
 *
 * 铁律：
 * - 本模块绝不 throw 给业务层——同步失败只影响角标，不影响本地数据可用性。
 * - 推送云端前必须剥离内部字段（_syncState/_updatedAt/_deleted 等下划线键）。
 * - 所有 supabase 写走 requestQueue（priority 4，低于一切业务读），不越 5 req/s 限流。
 */

import { supabase } from '../supabase/client';
import { requestQueue, cachedRequest, CacheKeys } from './requestQueue';
import { notifyRemoteDataChanged } from './dataService';
import * as local from './localStore';
import type { LocalStoreName, SyncOp } from './localStore';

// ==================== 待同步数广播 ====================

let pendingCount = 0;
let syncing = false;
const listeners = new Set<(state: { pending: number; syncing: boolean }) => void>();

function notify() {
  listeners.forEach((l) => l({ pending: pendingCount, syncing }));
}

export function subscribeSyncState(
  listener: (state: { pending: number; syncing: boolean }) => void
): () => void {
  listeners.add(listener);
  listener({ pending: pendingCount, syncing });
  return () => listeners.delete(listener);
}

export function getPendingSyncCount(): number {
  return pendingCount;
}

async function refreshPendingCount(): Promise<void> {
  const ops = await local.getAllSyncOps();
  pendingCount = ops.length;
  notify();
}

// ==================== 行工具 ====================

/** 剥离内部字段，得到可推云端的纯净行 */
export function stripLocalFields(row: any): any {
  if (!row) return row;
  const out: any = {};
  Object.keys(row).forEach((k) => {
    if (!k.startsWith('_')) out[k] = row[k];
  });
  return out;
}

/** 给本地行打内部标记 */
export function tagLocal<T extends Record<string, any>>(
  row: T,
  opts: { syncState?: 'pending' | 'synced'; deleted?: boolean } = {}
): T & local.LocalMeta {
  return {
    ...row,
    _syncState: opts.syncState ?? 'pending',
    _updatedAt: Date.now(),
    ...(opts.deleted !== undefined ? { _deleted: opts.deleted } : {}),
  };
}

/** 过滤掉墓碑行 */
export function liveRows<T extends local.LocalMeta>(rows: T[] | null): T[] {
  return (rows ?? []).filter((r) => r._deleted !== true);
}

// 表名 → IDB store 名一致；amount_history/salary_plans 只在备份场景由 backupEmailService 直写，
// 本模块的通用 upsert/delete 天然支持任意 BUSINESS_STORES。
const AUTO_SYNC_TABLES: LocalStoreName[] = [
  'transactions',
  'expense_types',
  'income_types',
  'remaining_money',
  'annual_income_settings',
  'disposable_income_settings',
  'amount_history',
  'salary_plans',
];

// ==================== 单条操作执行 ====================

/** settings 两表是「单行配置」语义：云端按现有唯一行 update，不按本地 id 匹配 */
async function syncSettingsRow(store: LocalStoreName, row: any): Promise<any | null> {
  const table = store as 'annual_income_settings' | 'disposable_income_settings';
  const clean = stripLocalFields(row);
  const { data: existing } = await supabase.from(table).select('id').limit(1).maybeSingle();
  if (existing) {
    const { id, ...patch } = clean;
    const { data, error } = await supabase
      .from(table)
      .update({ ...patch, id: undefined })
      .eq('id', existing.id)
      .select()
      .maybeSingle();
    if (error) throw error;
    return data;
  }
  const { id, ...insertRow } = clean;
  const { data, error } = await supabase
    .from(table)
    .insert({ ...insertRow, id: undefined })
    .select()
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function executeSyncOp(op: SyncOp): Promise<{ realId: number | null }> {
  // supabase 生成类型的 from() 只接受表名字面量联合，store 名与表名一一对应，此处断言收窄
  const table = op.store as 'transactions' | 'expense_types' | 'income_types' | 'remaining_money' | 'annual_income_settings' | 'disposable_income_settings' | 'amount_history' | 'salary_plans';

  if (op.op === 'delete') {
    if (op.localId < 0) {
      // 临时 id 从未上过云端，直接视为已同步
      return { realId: null };
    }
    const { error } = await supabase.from(table).delete().eq('id', op.localId);
    if (error) throw error;
    return { realId: null };
  }

  const row = op.row;
  if (!row) return { realId: op.localId };

  if (table === 'annual_income_settings' || table === 'disposable_income_settings') {
    const saved = await syncSettingsRow(op.store, row);
    return { realId: saved?.id ?? null };
  }

  if (op.localId < 0) {
    // 新建：去掉临时 id 让云端自增，返回真实 id 供原位替换
    const clean = stripLocalFields(row);
    delete clean.id;
    const { data, error } = await supabase.from(table).insert(clean).select().single();
    if (error) throw error;
    return { realId: data.id };
  }

  const clean = stripLocalFields(row);
  const { id, ...patch } = clean;
  const { error } = await supabase.from(table).update(patch).eq('id', op.localId);
  if (error) throw error;
  return { realId: op.localId };
}

/**
 * 把临时负 id 的行替换为云端真实 id：
 * transactions 需同步修正引用该类型 id 的流水 category_id（仅 expense/income_types）。
 */
async function applyRealId(store: LocalStoreName, localId: number, realId: number): Promise<void> {
  const row = await local.getRow<any>(store, localId);
  if (!row) return;
  await local.deleteRow(store, localId);
  const promoted = { ...row, id: realId, _syncState: 'synced' as const, _updatedAt: Date.now() };
  await local.upsertRow(store, promoted);
  console.log('[syncService] 临时 id 已替换为云端真实 id', { store, localId, realId });
}

// ==================== 队列串行器 ====================

let drainTimer: ReturnType<typeof setTimeout> | null = null;
let draining = false;
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 5 * 60 * 1000;

/** 同一 localId 只保留最新一条 upsert（旧条目作废，避免中间态上云） */
function dedupeOps(ops: SyncOp[]): SyncOp[] {
  const latestByKey = new Map<string, SyncOp>();
  ops.forEach((op) => {
    const key = `${op.store}:${op.localId}`;
    const prev = latestByKey.get(key);
    if (!prev || op.at >= prev.at) latestByKey.set(key, op);
  });
  return Array.from(latestByKey.values()).sort((a, b) => a.at - b.at);
}

/** 按失败次数计算退避等待时长 */
function backoffMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * Math.pow(2, attempts), RETRY_MAX_MS);
}

async function drainOnce(): Promise<void> {
  if (draining) return;
  draining = true;
  syncing = true;
  notify();
  let nextRetryDelay = 0;
  try {
    const allOps = dedupeOps(await local.getAllSyncOps());
    // 退避过滤：失败次数多的条目本轮跳过（保留在队列），避免持续离线时无限紧循环
    const now = Date.now();
    const ops = allOps.filter((op) => {
      const wait = backoffMs(op.attempts ?? 0);
      if ((op.attempts ?? 0) > 0 && now - op.at < wait) {
        nextRetryDelay = Math.max(nextRetryDelay, wait - (now - op.at));
        return false;
      }
      return true;
    });
    if (ops.length === 0) {
      await refreshPendingCount();
      return;
    }
    console.log('[syncService] 开始推送待同步操作', { count: ops.length, skipped: allOps.length - ops.length });
    for (const op of ops) {
      try {
        // 复用 requestQueue 的全局限流（minInterval 250ms + 串行），priority 4 最低
        const { realId } = await requestQueue.execute(
          `sync:${op.qid}`,
          () => executeSyncOp(op),
          { key: `sync:${op.qid}`, ttl: 0, retryCount: 0, staleWhileRevalidate: false, priority: 4 }
        );
        if (op.op === 'upsert' && realId != null && op.localId < 0) {
          await applyRealId(op.store, op.localId, realId);
        } else if (op.op === 'upsert' && realId != null) {
          const row = await local.getRow<any>(op.store, op.localId);
          if (row) await local.upsertRow(op.store, { ...row, _syncState: 'synced' });
        } else if (op.op === 'delete') {
          // 墓碑物理清除（已确认云端删除成功）
          if (op.localId > 0) await local.deleteRow(op.store, op.localId);
          else {
            const ghost = await local.getRow(op.store, op.localId);
            if (ghost) await local.deleteRow(op.store, op.localId);
          }
        }
        await local.dequeueSync(op.qid);
        console.log('[syncService] 操作已同步', { qid: op.qid, store: op.store, op: op.op });
      } catch (error: any) {
        // 失败：attempts+1 留在队列，按退避门槛随下轮 drain 重试
        const attempts = (op.attempts ?? 0) + 1;
        await local.enqueueSync({ ...op, attempts });
        const wait = backoffMs(attempts);
        console.warn(`[syncService] 同步失败（第 ${attempts} 次），${wait}ms 后随下轮重试`, {
          qid: op.qid,
          message: error?.message,
        });
        nextRetryDelay = wait;
        break; // 串行中断：保持顺序性，后面的操作等下一轮
      }
    }
  } finally {
    draining = false;
    syncing = false;
    await refreshPendingCount();
    // 仍有残留（失败/退避中）→ 安排下一轮，避免队列永久搁置
    if (pendingCount > 0 && nextRetryDelay > 0) scheduleDrift(nextRetryDelay);
  }
}

function scheduleDrift(delayMs: number): void {
  if (drainTimer) clearTimeout(drainTimer);
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drainOnce().catch(() => {});
  }, delayMs);
}

/** 入队一条同步操作并择机推送（dataService 写路径的唯一出口） */
export async function queueSync(op: Omit<SyncOp, 'qid' | 'at'>): Promise<void> {
  // 云端数据库已退役（CLOUD_DB_DISABLED）：不再入队推送，本地行保持 pending 态即可
  if (local.CLOUD_DB_DISABLED) return;
  if (!local.isLocalStoreAvailable()) return;
  const qid = `${op.store}:${op.localId}:${Date.now()}`;
  await local.enqueueSync({ ...op, qid, at: Date.now() });
  await refreshPendingCount();
  // 短延迟合并同一批交互（如连续记多笔），再统一推送
  scheduleDrift(800);
}

// ==================== 本地权威写入口（dataService 调用） ====================

/**
 * 本地 upsert + 入队同步。返回落库后的行（含内部字段）。
 * row.id 为负数时视为「新建」，云端 insert 成功后由 drain 替换为真实 id。
 */
export async function localUpsert(store: LocalStoreName, row: any): Promise<any> {
  const tagged = tagLocal(row, { syncState: 'pending' });
  const ok = await local.upsertRow(store, tagged);
  if (!ok) throw new Error('本地存储写入失败');
  await queueSync({ store, op: 'upsert', localId: tagged.id, row: tagged });
  return tagged;
}

/**
 * 本地软删除（打 _deleted 墓碑）+ 入队同步。
 * 物理清理由 drain 成功后执行；临时 id（从未上过云端）直接物理删。
 */
export async function localDelete(store: LocalStoreName, id: number): Promise<void> {
  if (id < 0) {
    // 从未同步到云端的临时记录：直接物理删除，无需入队
    await local.deleteRow(store, id);
    return;
  }
  const row = await local.getRow<any>(store, id);
  if (!row) return; // 已不存在，幂等
  const tombstone = tagLocal({ ...row, _deleted: true }, { syncState: 'pending' });
  const ok = await local.upsertRow(store, tombstone);
  if (!ok) throw new Error('本地存储写入失败');
  await queueSync({ store, op: 'delete', localId: id });
}

// ==================== 冷启动：初始化 + 拉取合并 ====================

// 多端使用：冷启动后台合并的节流窗口；切回前台走 syncOnResume，不受此 TTL 限制
const PULL_TTL_MS = 5 * 60 * 1000;
// 前台自动合并最小间隔，防频繁切前后台打爆请求
const RESUME_MIN_INTERVAL_MS = 30 * 1000;

/**
 * 从云端全量拉取建本地镜像（仅在 IDB 业务表完全为空时执行一次）。
 * 覆盖 transactions / 两张类型表 / remaining_money / settings 两表。
 */
async function pullFullMirror(): Promise<boolean> {
  console.log('[syncService] 本地为空，从云端全量建镜像');
  const results = await Promise.all([
    supabase.from('transactions').select('*').order('transaction_time', { ascending: false }).limit(2000),
    supabase.from('expense_types').select('*'),
    supabase.from('income_types').select('*'),
    supabase.from('remaining_money').select('*').order('created_at', { ascending: false }),
    supabase.from('annual_income_settings').select('*').limit(1),
    supabase.from('disposable_income_settings').select('*').limit(1),
  ]);
  const stores: LocalStoreName[] = [
    'transactions',
    'expense_types',
    'income_types',
    'remaining_money',
    'annual_income_settings',
    'disposable_income_settings',
  ];
  let anyOk = false;
  for (let i = 0; i < stores.length; i++) {
    const res = results[i] as any;
    if (res.error) {
      console.warn(`[syncService] 拉取 ${stores[i]} 失败:`, res.error.message);
      continue;
    }
    const rows = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
    await local.replaceAll(stores[i], rows.map((r: any) => ({ ...r, _syncState: 'synced', _updatedAt: Date.now() })));
    anyOk = true;
  }
  if (anyOk) await local.markFullSyncDone();
  return anyOk;
}

/**
 * 增量拉取合并：只处理「云端有、本地没有」或「云端更新」的行。
 * 单机使用为主，冲突概率极低 —— 策略：last-write-wins by _updatedAt；
 * 本地 pending 的行一律保留本地值（等待推送），绝不被云端覆盖。
 */
/**
 * 本地批量 upsert（多行一次入队）：供 salary_plans「全量置位」这类
 * 一次改多行的云端写操作镜像到 IDB，避免逐行 queueSync 产生重复队列项。
 */
export async function localUpsertMany(store: LocalStoreName, rows: any[]): Promise<void> {
  if (rows.length === 0) return;
  const tagged = rows.map((r) => tagLocal(r, { syncState: 'pending' }));
  const ok = await local.upsertRows(store, tagged);
  if (!ok) throw new Error('本地存储写入失败');
  for (const row of tagged) {
    await queueSync({ store, op: 'upsert', localId: row.id, row });
  }
}

/**
 * 本地批量删除（打墓碑 + 逐行入队 delete）：与 localUpsertMany 配对。
 */
export async function localDeleteMany(store: LocalStoreName, ids: number[]): Promise<void> {
  for (const id of ids) {
    await localDelete(store, id);
  }
}

/** 云端同步队列是否仍有未推完的操作（启动自愈用：上次会话退出时脏标可能丢失） */
export async function hasPendingLocalOps(): Promise<boolean> {
  if (!local.isLocalStoreAvailable()) return false;
  try {
    const ops = await local.getAllSyncOps();
    return ops.length > 0;
  } catch {
    return false;
  }
}

export async function pullMerge(force = false): Promise<boolean> {
  // 云端数据库已退役：不再从 Supabase 拉取合并
  if (local.CLOUD_DB_DISABLED) return false;
  const tables = ['transactions', 'expense_types', 'income_types', 'remaining_money', 'amount_history', 'salary_plans'] as const;
  let changed = false;
  for (const table of tables) {
    try {
      const { data, error } = await supabase.from(table).select('*');
      if (error || !Array.isArray(data)) {
        console.warn(`[syncService] 增量拉取 ${table} 失败:`, error?.message);
        continue;
      }
      const localRows = (await local.getAllRows<any>(table)) ?? [];
      const localById = new Map<number, any>(localRows.map((r) => [r.id, r]));
      const toPut: any[] = [];
      data.forEach((cloud: any) => {
        const mine = localById.get(cloud.id);
        if (!mine) {
          // 本地没有（其他端写入）→ 收下
          toPut.push({ ...cloud, _syncState: 'synced', _updatedAt: Date.now() });
          return;
        }
        if (mine._syncState === 'pending') {
          // 本地未推送的改动：默认以本地为准；force（切回前台且队列已排空）时才允许云端较新版本覆盖
          if (!force) return;
          if ((mine._updatedAt ?? 0) >= new Date(cloud.updated_at ?? cloud.created_at ?? 0).getTime()) return;
        }
        if ((mine._updatedAt ?? 0) < new Date(cloud.updated_at ?? cloud.created_at ?? 0).getTime()) {
          toPut.push({ ...cloud, _syncState: 'synced', _updatedAt: Date.now() });
        }
      });
      if (toPut.length > 0) {
        await local.upsertRows(table, toPut);
        changed = true;
        console.log(`[syncService] ${table} 合并云端行`, { count: toPut.length });
      }
    } catch (e) {
      console.warn(`[syncService] 合并 ${table} 异常:`, e);
    }
  }
  await local.markPullDone();
  return changed;
}

/**
 * 应用启动入口（App.tsx 调用，fire-and-forget）：
 * 1. IDB 不可用 → 什么都不做（dataService 自动走纯云端降级链路）
 * 2. 存量 v1 数据无 _syncState → 统一补标 synced（老数据都已在云端）
 * 3. 本地业务表全空 → 云端全量建镜像；否则按 TTL 做增量合并
 * 4. 恢复上次未推完的队列
 */
export async function bootstrapLocalFirst(): Promise<void> {
  if (!local.isLocalStoreAvailable()) {
    console.warn('[syncService] IndexedDB 不可用，本次会话走纯云端链路');
    return;
  }

  // ---- 2) v1 存量迁移：无标记的行补 synced ----
  for (const store of AUTO_SYNC_TABLES) {
    const rows = await local.getAllRows<any>(store);
    if (!rows || rows.length === 0) continue;
    const untagged = rows.filter((r) => !r._syncState);
    if (untagged.length > 0) {
      await local.upsertRows(
        store,
        untagged.map((r) => ({ ...r, _syncState: 'synced', _updatedAt: Date.now() }))
      );
      console.log(`[syncService] ${store} 存量行已打同步标记`, { count: untagged.length });
    }
  }

  // ---- 云端数据库退役（CLOUD_DB_DISABLED）----
  // 不再建云镜像 / 增量合并 / 推送队列；清空历史遗留的待推条目与角标，
  // GitHub 快照成为唯一异地备份。本地负数临时 id 永久保留（ID 仅本机引用）。
  if (local.CLOUD_DB_DISABLED) {
    await local.clearSyncQueue();
    await refreshPendingCount();
    console.log('[syncService] 云端数据库已退役，数据仅存本地 + GitHub 快照备份');
    return;
  }

  // ---- 3) 初始化 / 合并 ----
  const txRows = await local.getAllRows('transactions');
  const isEmpty = !txRows || txRows.length === 0;
  if (isEmpty) {
    await pullFullMirror();
  } else {
    const lastPull = (await local.getLastPullAt()) ?? 0;
    if (Date.now() - lastPull > PULL_TTL_MS) {
      pullMerge().catch((e) => console.warn('[syncService] 增量合并失败（不影响本地）:', e));
    }
  }

  // ---- 4) 恢复待同步队列 ----
  await refreshPendingCount();
  if (pendingCount > 0) {
    console.log('[syncService] 检测到待同步操作，稍后自动推送', { pending: pendingCount });
    scheduleDrift(2000);
  }

  // 网络恢复时立即重试
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => scheduleDrift(500));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncOnResume().catch(() => {});
    });
  }
}

let lastResumeSyncAt = 0;
let resuming = false;

/**
 * 切回前台的多端拉平入口（bootstrapLocalFirst 注册 visibilitychange 调用）：
 * 先把本地积压变更推上云端 → 队列排空后强制增量合并拉回其他设备的数据 →
 * 有合入则作废云端短路缓存并广播，UI 各视图激活时以最新本地数据重算。
 * 任何一步失败只影响本次合并，不影响本地可用性。
 */
export async function syncOnResume(): Promise<void> {
  if (!local.isLocalStoreAvailable() || resuming) return;
  if (Date.now() - lastResumeSyncAt < RESUME_MIN_INTERVAL_MS) return;
  resuming = true;
  try {
    await drainOnce();
    const stillBusy = (await local.getAllSyncOps()).length > 0 || syncing;
    if (stillBusy) return; // 本机仍有未推完的变更 → 不做覆盖式合并，等下轮
    const changed = await pullMerge(true);
    lastResumeSyncAt = Date.now();
    if (changed) {
      invalidateCloudCaches();
      notifyRemoteDataChanged();
      console.log('[syncService] 切回前台已合入其他设备数据');
    }
  } catch (e) {
    console.warn('[syncService] 前台合并失败（不影响本地）:', e);
  } finally {
    resuming = false;
  }
}

/** 强制立刻推送（设置页「立即同步」按钮 / 备份前调用） */
/**
 * 手动「立即同步」：无视退避等待，强制把队列全部推一遍。
 * 若正有自动 drain 在跑则等其结束后立即补一轮，保证按钮必有真实动作。
 */
export async function flushSyncNow(): Promise<void> {
  // 云端数据库已退役：无推送目标，直接返回（按钮入口已在 UI 移除）
  if (local.CLOUD_DB_DISABLED) return;
  if (draining) {
    console.log('[syncService] 立即同步：已有推送在进行，等待其完成后补跑');
    while (draining) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  // 清掉退避节流定时器，避免刚排队的延迟轮与本冲突
  if (drainTimer) {
    clearTimeout(drainTimer);
    drainTimer = null;
  }
  await forceDrainOnce();
}

/** 跳过 backoff 过滤的完整推送（仅供 flushSyncNow 使用） */
async function forceDrainOnce(): Promise<void> {
  if (draining) return;
  draining = true;
  syncing = true;
  notify();
  let nextRetryDelay = 0;
  try {
    const ops = dedupeOps(await local.getAllSyncOps());
    if (ops.length === 0) {
      await refreshPendingCount();
      return;
    }
    console.log('[syncService] 手动立即同步开始推送', { count: ops.length });
    for (const op of ops) {
      try {
        const { realId } = await requestQueue.execute(
          `sync:${op.qid}`,
          () => executeSyncOp(op),
          { key: `sync:${op.qid}`, ttl: 0, retryCount: 0, staleWhileRevalidate: false, priority: 4 }
        );
        if (op.op === 'upsert' && realId != null && op.localId < 0) {
          await applyRealId(op.store, op.localId, realId);
        } else if (op.op === 'upsert' && realId != null) {
          const row = await local.getRow<any>(op.store, op.localId);
          if (row) await local.upsertRow(op.store, { ...row, _syncState: 'synced' });
        } else if (op.op === 'delete') {
          if (op.localId > 0) await local.deleteRow(op.store, op.localId);
          else {
            const ghost = await local.getRow(op.store, op.localId);
            if (ghost) await local.deleteRow(op.store, op.localId);
          }
        }
        await local.dequeueSync(op.qid);
        console.log('[syncService] 操作已同步', { qid: op.qid, store: op.store, op: op.op });
      } catch (error: any) {
        const attempts = (op.attempts ?? 0) + 1;
        await local.enqueueSync({ ...op, attempts });
        const wait = backoffMs(attempts);
        console.warn(`[syncService] 手动同步失败（第 ${attempts} 次），${wait}ms 后随下轮重试`, {
          qid: op.qid,
          message: error?.message,
        });
        nextRetryDelay = wait;
        break;
      }
    }
  } finally {
    draining = false;
    syncing = false;
    await refreshPendingCount();
    if (pendingCount > 0 && nextRetryDelay > 0) scheduleDrift(nextRetryDelay);
  }
}

/** 全量推送本地数据到云端（备份还原后调用：本地刚被整体覆盖，需要重建云端副本） */
export async function pushAllToCloud(): Promise<void> {
  // 云端数据库已退役：备份还原只落本地 IDB，不再整表推云
  if (local.CLOUD_DB_DISABLED) return;
  if (!local.isLocalStoreAvailable()) return;
  for (const store of AUTO_SYNC_TABLES) {
    const rows = await local.getAllRows<any>(store);
    if (!rows || rows.length === 0) continue;
    // replaceAll 之后逐行入队；正 id 行先打 pending 标再 strip，
    // 保证 executeSyncOp 走 update 分支时能命中云端同 id 记录（备份保留了原 id）。
    for (const row of rows) {
      if (row._deleted === true) {
        await queueSync({ store, op: 'delete', localId: row.id });
      } else {
        const tagged = tagLocal(stripLocalFields(row), { syncState: 'pending' });
        await local.upsertRow(store, tagged);
        await queueSync({ store, op: 'upsert', localId: tagged.id, row: tagged });
      }
    }
  }
  await drainOnce();
  console.log('[syncService] 全量推送完成');
}

// ==================== 纯云端降级链路用的缓存失效辅助 ====================
// （IDB 不可用时 dataService 退回 cloud-first，仍复用原有 requestQueue 缓存键）
export function invalidateCloudCaches(): void {
  requestQueue.invalidate([CacheKeys.lastExpense, CacheKeys.remainingMoney, CacheKeys.monthlyTransactions]);
  requestQueue.invalidate(/^transactions:/);
  requestQueue.invalidate(/^summary:/);
  requestQueue.invalidate(/^stats:/);
  requestQueue.invalidate(/^withdrawal:/);
}
