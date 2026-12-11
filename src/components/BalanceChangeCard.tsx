import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { Database } from '../supabase/types';
import {
  fetchLatestRemainingSubmittedAt,
  fetchPostSalaryRangeStats,
  subscribePostSalaryRange,
  type PostSalaryRangeStats,
} from '../services/dataService';
import RankingList from './RankingList';

type ExpenseType = Database['public']['Tables']['expense_types']['Row'];

interface BalanceChangeCardProps {
  expenseTypes: ExpenseType[];
  onShowDetail: (categoryId: number, type: 'cash' | 'nonCash' | 'total', customStartTime?: string, customEndTime?: string) => void;
  onShowIncomeDetailInRange: (startTimeStr: string, endTimeStr: string, title?: string) => void;
  /** 统计页扑克牌堆叠：当前是否位于最外层 */
  stackTop?: boolean;
  /** 统计页扑克牌堆叠：层级（0 = 最里层，越大越靠外） */
  stackLayer?: number;
}

/**
 * 余额变化卡片：统计区间 =「最新一笔剩余金额登记时间（精确到秒）→ 现在」。
 * 口径与「发薪后支出」完全一致（区间内收入 / 现金支出 / 非现金支出 + 分类排行），
 * 只是起点不是发薪日，而是最近一次余额登记的时刻。
 */
const BalanceChangeCard: React.FC<BalanceChangeCardProps> = ({
  expenseTypes,
  onShowDetail,
  onShowIncomeDetailInRange,
  stackTop = true,
  stackLayer = 0,
}) => {
  // 区间边界（保留原始字符串，供明细跳转与缓存键复用）
  const [startTimeStr, setStartTimeStr] = useState<string | null>(null);
  const [endTimeStr, setEndTimeStr] = useState<string | null>(null);
  const [ranking, setRanking] = useState<PostSalaryRangeStats['ranking']>([]);
  const [sortBy, setSortBy] = useState<'total' | 'cash' | 'nonCash'>('cash');
  const [stats, setStats] = useState({
    totalIncome: 0,
    cashExpense: 0,
    nonCashExpense: 0,
  });

  // 订阅回调靠它过滤「不属于本区间」的广播（订阅时会立刻收到全部缓存项）
  const liveKeyRef = useRef<string>('');

  /**
   * ⚠️ 时间格式归一：remaining_money.submitted_at 存在两种写法 ——
   * 本地写入的是 new Date().toISOString()（带 Z），而由数据库默认值生成的旧行
   * 是不带时区后缀的 "2026-11-25T09:31:42.759899"（列类型为 timestamp，存的是 UTC）。
   * 若直接交给 new Date()，不带 Z 的会被当成本地时间（东八区），起点整体后移 8 小时，
   * 把区间头部那一段流水算漏。故缺少时区信息时按 UTC 补齐。
   */
  const normalizeTime = (raw: string): string => {
    const s = raw.trim();
    if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) return s;
    return `${s}Z`;
  };

  const applyStats = (result: PostSalaryRangeStats) => {
    setRanking(result.ranking || []);
    setStats({
      totalIncome: result.totalIncome || 0,
      cashExpense: result.cashExpense || 0,
      nonCashExpense: result.nonCashExpense || 0,
    });
  };

  /** 重新解析起点并回源取区间统计 */
  const load = useCallback(async () => {
    try {
      const latest = await fetchLatestRemainingSubmittedAt();
      if (!latest) {
        // 从未登记过余额 → 没有可用起点，卡片保持空态（不猜一个默认起点冒充数据）
        liveKeyRef.current = '';
        setStartTimeStr(null);
        setEndTimeStr(null);
        setRanking([]);
        setStats({ totalIncome: 0, cashExpense: 0, nonCashExpense: 0 });
        return;
      }
      const start = normalizeTime(latest);
      const end = new Date().toISOString();
      liveKeyRef.current = `${start}~${end}`;
      setStartTimeStr(start);
      setEndTimeStr(end);
      const result = await fetchPostSalaryRangeStats(start, end);
      applyStats(result);
      console.log('[BalanceChangeCard] 余额变化区间统计完成', {
        start,
        end,
        totalIncome: result.totalIncome,
        cashExpense: result.cashExpense,
        nonCashExpense: result.nonCashExpense,
        rankingCount: result.ranking.length,
      });
    } catch (err) {
      // 失败保留已渲染数字，绝不写零值覆盖（与发薪卡同一约定）
      console.error('[BalanceChangeCard] 余额变化区间统计失败，保留旧数字:', err);
    }
  }, []);

  // 首次挂载取数
  useEffect(() => {
    void load();
  }, [load]);

  // 流水/余额登记发生变化 → 缓存作废广播（result === null 表示作废，需回源）
  // 另外监听余额登记成功事件：新增一笔登记会改变本卡起点，必须重新解析。
  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribePostSalaryRange((result, liveKey) => {
      if (cancelled) return;
      if (!liveKeyRef.current || liveKey !== liveKeyRef.current) return;
      if (result === null) {
        void load();
        return;
      }
      applyStats(result);
    });
    const onRemainingChanged = () => {
      if (cancelled) return;
      void load();
    };
    window.addEventListener('pocket-ledger:remaining-money-changed', onRemainingChanged);
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('pocket-ledger:remaining-money-changed', onRemainingChanged);
    };
  }, [load]);

  // 每次翻到最外层时刷新终点（"至今"会随时间走，长时间挂在统计页时不该停在旧快照）
  const prevTopRef = useRef(false);
  useEffect(() => {
    if (stackTop && !prevTopRef.current) void load();
    prevTopRef.current = stackTop;
  }, [stackTop, load]);

  // 区间起点的展示文本（本地时区，精确到秒）
  const rangeLabel = (() => {
    if (!startTimeStr) return '尚未登记剩余金额';
    const d = new Date(startTimeStr);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} 起`;
  })();

  const handleIncomeClick = () => {
    if (!startTimeStr || !endTimeStr) return;
    onShowIncomeDetailInRange(startTimeStr, endTimeStr, '余额变化收入明细');
  };

  return (
    <div
      data-card="balance"
      style={{ '--stack-layer': stackLayer } as React.CSSProperties}
      className={`card-stack-item bg-white rounded-3xl px-6 py-4 ${
        stackTop ? 'card-stack-top' : 'card-stack-bottom'
      }`}
    >
      {/* 被压住时露出的头部区域：与「发薪后支出」同结构同高度，保证每层露出的切片等宽等高 */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-gray-800">余额变化</h4>
        </div>
        <div className="flex gap-6 text-sm items-center">
          <div className="text-center">
            <div className="text-xs text-gray-500">对应支出(现/非现)</div>
            <div className="font-bold text-gray-800">
              {`¥${stats.cashExpense.toFixed(0)} | ¥${stats.nonCashExpense.toFixed(0)}`}
            </div>
          </div>
          <div
            className={`text-center transition-opacity ${startTimeStr ? 'cursor-pointer hover:opacity-80' : 'opacity-60'}`}
            onClick={handleIncomeClick}
          >
            <div className="text-xs text-gray-500">对应收入</div>
            <div className="font-bold text-gray-800 underline">
              {`¥${stats.totalIncome.toFixed(0)}`}
            </div>
          </div>
        </div>
      </div>

      {/* 区间起点：精确到秒，放在头部之下，避免撑高「被压住时露出的标题行」 */}
      <div className="text-[11px] text-gray-400 mb-2 truncate">统计自 {rangeLabel}</div>

      <RankingList
        items={ranking}
        sortBy={sortBy}
        onSortChange={setSortBy}
        onItemClick={(categoryId, type) => {
          if (!startTimeStr || !endTimeStr) return;
          onShowDetail(categoryId, type, startTimeStr, endTimeStr);
        }}
        typeNameMap={new Map(expenseTypes.map(t => [t.id, t.name]))}
      />
    </div>
  );
};

export default BalanceChangeCard;