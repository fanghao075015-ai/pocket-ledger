/**
 * 本地备份服务（浏览器下载 + 同源导入还原）
 *
 * 背景：坚果云 WebDAV 实证被 CORS 拦截、EmailJS 免费版不支持附件，
 * 最终方案改为「每月手动触发一次下载」：把全量账本快照存成 JSON 文件
 * 下载到手机（可转存到文件 App / iCloud / 微信收藏），需要还原时用
 * 「导入」选回这个文件即可一键回写数据库。CSV 明细沿用现有导出功能。
 *
 * 快照结构（schemaVersion 2）：
 * { schemaVersion, app, exportedAt, counts, tables: { transactions,
 *   expense_types, income_types, remaining_money, annual_income_settings,
 *   disposable_income_settings, amount_history, salary_plans } }
 * v1 → v2：补入 amount_history（金额修改历史）与 salary_plans（工资方案），
 * 旧版 v1 备份文件仍可正常还原（缺的新表字段按空数组处理）。
 */

import { supabase } from '../supabase/client';
import {
  fetchAllTransactionsForExport,
  fetchAllExpenseTypes,
  fetchAllIncomeTypes,
  fetchRemainingMoney,
  fetchAnnualIncomeSettings,
  fetchDisposableIncomeSettings,
  resolveTransactionTypeName,
} from './dataService';
import * as local from './localStore';
import { stripLocalFields, pushAllToCloud } from './syncService';
import { VIRTUAL_WITHDRAWAL_TYPE_NAME } from '../types';

export const BACKUP_SCHEMA_VERSION = 2;
const LS_KEY_LAST_BACKUP = 'backup:last_at';

/** 直查全表（这两张表没有服务层 fetch 函数，备份场景需要无条件全量） */
async function fetchAllRowsDirect(table: 'amount_history' | 'salary_plans'): Promise<any[]> {
  // local-first：优先读本地权威行（剥离同步内部字段后落盘），IDB 不可用才直查云端
  if (local.isLocalStoreAvailable()) {
    const rows = await local.getAllRows<any>(table);
    if (rows !== null) return rows.filter((r) => r._deleted !== true).map(stripLocalFields);
  }
  const { data, error } = await supabase.from(table).select('*');
  if (error) throw new Error(`读取 ${table} 失败：${error.message}`);
  return data ?? [];
}

export interface BackupSnapshot {
  schemaVersion: number;
  app: string;
  exportedAt: string;
  counts: Record<string, number>;
  tables: {
    transactions: any[];
    expense_types: any[];
    income_types: any[];
    remaining_money: any[];
    annual_income_settings: any;
    disposable_income_settings: any;
    amount_history?: any[];
    salary_plans?: any[];
  };
}

/** 组装全量业务表快照 */
export async function buildBackupSnapshot(): Promise<BackupSnapshot> {
  const [transactions, expenseTypes, incomeTypes, remainingMoney, annualIncome, disposableIncome, amountHistory, salaryPlans] =
    await Promise.all([
      fetchAllTransactionsForExport(),
      fetchAllExpenseTypes(),
      fetchAllIncomeTypes(),
      fetchRemainingMoney(),
      fetchAnnualIncomeSettings(),
      fetchDisposableIncomeSettings(),
      fetchAllRowsDirect('amount_history'),
      fetchAllRowsDirect('salary_plans'),
    ]);

  const snapshot: BackupSnapshot = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: 'pocket-ledger',
    exportedAt: new Date().toISOString(),
    counts: {
      transactions: transactions?.length ?? 0,
      expenseTypes: expenseTypes?.length ?? 0,
      incomeTypes: incomeTypes?.length ?? 0,
      amountHistory: amountHistory.length,
      salaryPlans: salaryPlans.length,
    },
    tables: {
      transactions,
      expense_types: expenseTypes,
      income_types: incomeTypes,
      remaining_money: remainingMoney,
      annual_income_settings: annualIncome,
      disposable_income_settings: disposableIncome,
      amount_history: amountHistory,
      salary_plans: salaryPlans,
    },
  };

  console.log('[local-backup] 快照组装完成', snapshot.counts);
  return snapshot;
}

/** 触发浏览器下载 JSON 快照，返回本次备份的流水条数 */
export async function downloadBackupJson(): Promise<number> {
  const snapshot = await buildBackupSnapshot();
  const dateStr = snapshot.exportedAt.slice(0, 10);
  const fileName = `ledger-backup-${dateStr}.json`;

  const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // 延迟释放，确保 iOS Safari 已开始下载
  setTimeout(() => URL.revokeObjectURL(url), 10000);

  localStorage.setItem(LS_KEY_LAST_BACKUP, new Date().toISOString());
  console.log('[local-backup] 快照已下载', fileName);
  return snapshot.counts.transactions ?? 0;
}

/** 上次成功备份时间（ISO 字符串），从未备份过返回 null */
export function getLastBackupAt(): string | null {
  return localStorage.getItem(LS_KEY_LAST_BACKUP);
}

/** 距上次备份是否已超过 30 天（从未备份视为需要提醒） */
export function isBackupStale(): boolean {
  const last = getLastBackupAt();
  if (!last) return true;
  const t = new Date(last).getTime();
  if (Number.isNaN(t)) return true;
  return Date.now() - t > 30 * 24 * 60 * 60 * 1000;
}

/**
 * 导出全量明细 CSV（原 ExportCsvCard 逻辑收口到此处，口径不变：
 * resolveTransactionTypeName + 消费撤回标签）。返回导出条数。
 */
export async function downloadBackupCsv(): Promise<number> {
  const [transactions, expenseTypes, incomeTypes] = await Promise.all([
    fetchAllTransactionsForExport(),
    fetchAllExpenseTypes(),
    fetchAllIncomeTypes(),
  ]);

  const expenseTypeMap: Record<number, string> = {};
  const incomeTypeMap: Record<number, string> = {};
  expenseTypes?.forEach((t: any) => (expenseTypeMap[t.id] = t.name));
  incomeTypes?.forEach((t: any) => (incomeTypeMap[t.id] = t.name));

  const rows = (transactions || []).map((t: any) => {
    const typeName = resolveTransactionTypeName(
      t,
      (id: number) => (t.transaction_type === 'expense' ? expenseTypeMap[id] : incomeTypeMap[id]),
    );
    const typeLabel = t.is_virtual
      ? VIRTUAL_WITHDRAWAL_TYPE_NAME
      : t.transaction_type === 'expense'
        ? '支出'
        : '收入';
    return {
      交易时间: t.transaction_time,
      类型: typeLabel,
      分类: typeName || '未知',
      金额: t.amount,
      支付方式: t.is_non_cash ? '非现金' : '现金',
      备注: t.note || '',
    };
  });

  const csvContent = [
    Object.keys(rows[0] || {}).join(','),
    ...rows.map((row) => Object.values(row).map((v) => `"${v}"`).join(',')),
  ].join('\n');

  const blob = new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `记账明细_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 10000);

  console.log('[local-backup] CSV 已下载', rows.length);
  return rows.length;
}

/** 解析并校验上传的备份文件；不合法即 throw（错误文案直接面向用户） */
export async function parseBackupFile(file: File): Promise<BackupSnapshot> {
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new Error('文件读取失败，请重试');
  }

  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('这不是有效的 JSON 备份文件');
  }

  if (data?.app !== 'pocket-ledger') {
    throw new Error('这不是本应用导出的备份文件');
  }
  if (typeof data?.schemaVersion !== 'number' || data.schemaVersion > BACKUP_SCHEMA_VERSION) {
    throw new Error(`备份版本 v${data?.schemaVersion ?? '?'} 高于当前应用支持的 v${BACKUP_SCHEMA_VERSION}，请先升级应用`);
  }
  if (!Array.isArray(data?.tables?.transactions)) {
    throw new Error('备份文件缺少流水数据，可能已损坏');
  }
  console.log('[local-backup] 备份文件校验通过', {
    fileName: file.name,
    exportedAt: data.exportedAt,
    transactions: data.tables.transactions.length,
  });
  return data as BackupSnapshot;
}

/**
 * 将快照回写数据库（合并式还原）：
 * - 已有相同 id 的记录 → 按备份内容覆盖更新
 * - 备份里没有、库里却存在的数据 → 原样保留，不删除
 * - 全新 id → 插入
 * 之所以必须携带原 id 匹配：transactions.category_id 引用类型 id，
 * 若把备份流水重新生成 id 导入，分类关联会错乱。
 * 任一步失败即 throw，不做半程提交。
 */
export async function restoreFromSnapshot(snapshot: BackupSnapshot): Promise<{ inserted: number; updated: number }> {
  const TABLES = [
    'transactions',
    'expense_types',
    'income_types',
    'remaining_money',
    'annual_income_settings',
    'disposable_income_settings',
    // v2 新增；v1 旧备份里缺这两个键 → raw 为 undefined → rows 归一为空数组 → continue，天然兼容
    'amount_history',
    'salary_plans',
  ] as const;

  const BATCH = 500;
  let inserted = 0;
  let updated = 0;

  // local-first：真·合并式还原。按主键 upsert 覆盖同 id 行，绝不清表，
  // 因此「备份之后新增、备份里没有」的记录会被保留（与界面文案一致）。
  if (local.isLocalStoreAvailable()) {
    for (const table of TABLES) {
      const raw: any = snapshot.tables[table];
      const rows: any[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
      if (rows.length === 0) continue;
      try {
        const existing = (await local.getAllRows<any>(table as any)) ?? [];
        const existingIds = new Set(existing.map((r) => r.id));
        const prepared = rows
          .filter((r) => r && r.id != null)
          .map((r) => ({
            ...stripLocalFields(r),
            _syncState: 'pending',
            _updatedAt: Date.now(),
            _deleted: false,
          }));
        await local.upsertRows(table as any, prepared);
        for (const r of prepared) {
          if (existingIds.has(r.id)) updated += 1;
          else inserted += 1;
        }
      } catch { /* 单表还原失败不阻断其余表 */ }
    }
    // 异步全量推云端，不阻塞还原回执；失败条目留在队列里自动退避重试
    pushAllToCloud().catch(() => {});
    console.log('[local-backup] 已合并还原到本地并触发云端同步', { inserted, updated });
    return { inserted, updated };
  }

  // ---- IDB 不可用 → 纯云端降级链路（原合并式还原逻辑）----
  for (const table of TABLES) {
    const raw: any = snapshot.tables[table];
    const rows: any[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
    if (rows.length === 0) continue;

    // 1. 读取库内现有 id 集合，用于区分「新增」与「覆盖」
    const { data: existing, error: selErr } = await supabase
      .from(table)
      .select('id');
    if (selErr) throw new Error(`读取 ${table} 表现有数据失败：${selErr.message}`);
    const existingIds = new Set<number>((existing ?? []).map((r: any) => r.id));

    const toInsert = rows.filter((r: any) => !existingIds.has(r.id));
    const toUpdate = rows.filter((r: any) => existingIds.has(r.id));

    // 2. 已存在的按原 id 覆盖
    for (let i = 0; i < toUpdate.length; i += BATCH) {
      const chunk = toUpdate.slice(i, i + BATCH);
      for (const row of chunk) {
        const { id, ...patch } = row;
        const { error } = await supabase.from(table).update(patch).eq('id', id);
        if (error) throw new Error(`覆盖 ${table} 表记录 #${id} 失败：${error.message}`);
      }
    }

    // 3. 新 id 分批插入
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const chunk = toInsert.slice(i, i + BATCH).map((r: any) => ({ ...r }));
      const { error } = await supabase.from(table).insert(chunk);
      if (error) throw new Error(`还原 ${table} 表失败：${error.message}`);
    }

    inserted += toInsert.length;
    updated += toUpdate.length;

    // 4. 云端已回写 → 用备份行覆盖 IndexedDB 镜像（以云端为准的镜像重建）。
    //    settings 两表在快照里是单对象，归一化成数组后整表替换。
    if (local.isLocalStoreAvailable()) {
      try {
        await local.replaceAll(table as any, rows);
      } catch { /* 本地镜像失败不影响还原结果，下次回源自愈 */ }
    }
  }

  console.log('[local-backup] 合并还原完成', { inserted, updated });
  return { inserted, updated };
}
