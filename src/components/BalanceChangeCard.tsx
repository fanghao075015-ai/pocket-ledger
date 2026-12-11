import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Database } from '../supabase/types';
import {
  fetchRemainingMoney,
  fetchPostSalaryRangeStats,
  subscribePostSalaryRange,
  buildPostSalaryRangeLiveKey,
  type PostSalaryRangeStats,
} from '../services/dataService';
import RankingList from './RankingList';

type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type RemainingMoney = Database['public']['Tables']['remaining_money']['Row'];

interface BalanceChangeCardProps {
  expenseTypes: ExpenseType[];
  onShowDetail: (categoryId: number, type: 'cash' | 'nonCash' | 'total', customStartTime?: string, customEndTime?: string) => void;
  /** 第 4 个参数 includeWithdrawal：本卡口径要求把「消费撤回」计入收入明细 */
  onShowIncomeDetailInRange: (startTimeStr: string, endTimeStr: string, title?: string, includeWithdrawal?: boolean) => void;
  /** 统计页扑克牌堆叠：当前是否位于最外层 */
  stackTop?: boolean;
  /** 统计页扑克牌堆叠：层级（0 = 最里层，越大越靠外） */
  stackLayer?: number;
}

/**
 * 余额变化卡片：统计区间 = 一次「剩余金额登记」到它的下一条登记之间。
 * - 默认取最新一笔登记 → 现在
 * - 点头部的记录按钮可选任意历史登记：区间改为「该笔登记时间 → 比它更新一笔的登记时间」
 *
 * 口径与「发薪后支出」完全一致（区间内收入 / 现金支出 / 非现金支出 + 分类排行），
 * 只是起点不是发薪日，而是余额登记的时刻。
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

  // 剩余金额登记记录（按 submitted_at 倒序，[0] 为最新）
  const [records, setRecords] = useState<RemainingMoney[]>([]);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  // 当前选中的登记记录 id；null 表示「默认最新一笔」
  const [selectedId, setSelectedId] = useState<number | null>(null);

  // 订阅回调靠它过滤「不属于本区间」的广播（订阅时会立刻收到全部缓存项）
  const liveKeyRef = useRef<string>('');
  // 选中的 id 用 ref 镜像，供 load 内部读取而不必进依赖数组
  const selectedIdRef = useRef<number | null>(null);

  /**
   * ⚠️ 时间格式归一：remaining_money.submitted_at 存在两种写法 ——
   * 本地写入的是 new Date().toISOString()（带 Z），而由数据库默认值生成的旧行
   * 是不带时区后缀的 "2026-11-25T09:31:42.759899"（列类型为 timestamp，存的是 UTC）。
   * 若直接交给 new Date()，不带 Z 的会被当成本地时间（东八区），边界整体后移 8 小时，
   * 把区间头尾那一段流水算错。故缺少时区信息时按 UTC 补齐。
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

  /**
   * 取区间统计；失败保留已渲染数字，绝不写零值覆盖（与发薪卡同一约定）。
   * ⚠️ 本卡的收入口径要计入「消费撤回」（删除现金支出后生成的对冲收入），
   * 与发薪卡/本月小结相反 —— 故第三个实参传 true，广播键也要带上同一维度。
   */
  const loadStats = useCallback(async (start: string, end: string) => {
    liveKeyRef.current = buildPostSalaryRangeLiveKey(start, end, true);
    setStartTimeStr(start);
    setEndTimeStr(end);
    try {
      const result = await fetchPostSalaryRangeStats(start, end, true);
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
      console.error('[BalanceChangeCard] 余额变化区间统计失败，保留旧数字:', err);
    }
  }, []);

  /**
   * 拉取登记记录并据此确定区间。
   * 记录倒序后：选中项的下一条「更新的一笔」= 数组里它的前一项（index - 1）；
   * 选中的是最新一笔时，终点就是「现在」。
   */
  const load = useCallback(async () => {
    let list: RemainingMoney[] = [];
    try {
      const rows = await fetchRemainingMoney();
      list = (rows || [])
        .filter((r) => !!r.submitted_at)
        .sort((a, b) => new Date(normalizeTime(b.submitted_at as string)).getTime() - new Date(normalizeTime(a.submitted_at as string)).getTime());
      setRecords(list);
    } catch (err) {
      console.error('[BalanceChangeCard] 读取剩余金额登记记录失败:', err);
      return;
    }

    if (list.length === 0) {
      // 从未登记过余额 → 没有可用起点，卡片保持空态（不猜一个默认起点冒充数据）
      liveKeyRef.current = '';
      setStartTimeStr(null);
      setEndTimeStr(null);
      setRanking([]);
      setStats({ totalIncome: 0, cashExpense: 0, nonCashExpense: 0 });
      return;
    }

    // 之前选中的那条可能已被删除 → 回落到最新一笔
    let index = selectedIdRef.current === null
      ? 0
      : list.findIndex((r) => r.id === selectedIdRef.current);
    if (index < 0) {
      index = 0;
      selectedIdRef.current = null;
      setSelectedId(null);
    }

    const start = normalizeTime(list[index].submitted_at as string);
    const end = index > 0 ? normalizeTime(list[index - 1].submitted_at as string) : new Date().toISOString();
    await loadStats(start, end);
  }, [loadStats]);

  // 首次挂载取数
  useEffect(() => {
    void load();
  }, [load]);

  // 流水/余额登记发生变化 → 缓存作废广播（result === null 表示作废，需回源）
  // 另外监听余额登记成功事件：新增登记会改变本卡区间，必须重新解析。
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

  const p2 = (n: number) => String(n).padStart(2, '0');
  const fmt = (iso: string | null) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  };

  const isLatestSelected = selectedId === null;
  // 区间起点的展示文本（本地时区，精确到秒）
  const rangeLabel = !startTimeStr
    ? '尚未登记剩余金额'
    : isLatestSelected
      ? `统计自 ${fmt(startTimeStr)} 起`
      : `统计 ${fmt(startTimeStr)} → ${fmt(endTimeStr)}`;

  const handleIncomeClick = () => {
    if (!startTimeStr || !endTimeStr) return;
    onShowIncomeDetailInRange(startTimeStr, endTimeStr, '余额变化收入明细', true);
  };

  /** 选中某笔登记：最新一笔 → 至今；历史一笔 → 到它更新一笔的登记时间 */
  const handleSelectRecord = (rb: RemainingMoney, index: number) => {
    setIsPickerOpen(false);
    const nextId = index === 0 ? null : rb.id;
    setSelectedId(nextId);
    selectedIdRef.current = nextId;
    const start = normalizeTime(rb.submitted_at as string);
    const end = index > 0 ? normalizeTime(records[index - 1].submitted_at as string) : new Date().toISOString();
    void loadStats(start, end);
  };

  return (
    <>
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
            <button
              onClick={() => setIsPickerOpen(true)}
              className={`w-6 h-6 flex items-center justify-center rounded-full transition-colors ${!isLatestSelected ? 'bg-indigo-100 hover:bg-indigo-200' : 'hover:bg-gray-100 active:bg-gray-200'}`}
              title="选择登记记录"
            >
              <i className={`fas fa-list-ul text-xs ${!isLatestSelected ? 'text-indigo-500' : 'text-gray-500'}`}></i>
            </button>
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

        {/* 区间提示：精确到秒，放在头部之下，避免撑高「被压住时露出的标题行」 */}
        <div className="text-[11px] text-gray-400 mb-2 truncate">{rangeLabel}</div>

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

      {/* 登记记录选择弹窗：内容与「预计剩余金额」卡片里的历史记录一致，仅用于切换本卡统计区间 */}
      <AnimatePresence>
        {isPickerOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[90] flex items-center justify-center p-4 overscroll-contain"
            onClick={() => setIsPickerOpen(false)}
            onTouchMove={(e) => e.stopPropagation()}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0, y: 20 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 20 }}
              className="bg-white rounded-3xl shadow-2xl w-full max-w-md max-h-[80vh] flex flex-col overflow-hidden overscroll-contain"
              onClick={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
            >
              <div className="p-6 border-b border-gray-100 flex items-center justify-between">
                <h3 className="text-lg font-semibold text-gray-800">剩余金额登记记录</h3>
                <button
                  onClick={() => setIsPickerOpen(false)}
                  className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-gray-500 hover:bg-gray-200 transition-colors"
                >
                  <i className="fas fa-times"></i>
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {records.length === 0 ? (
                  <div className="text-center py-12 text-gray-400">
                    <i className="fas fa-inbox text-4xl mb-3"></i>
                    <p>暂无提交记录</p>
                  </div>
                ) : (
                  records.map((rb, index) => {
                    const isLatest = index === 0;
                    const isActive = index === 0 ? isLatestSelected : selectedId === rb.id;
                    const start = normalizeTime(rb.submitted_at as string);
                    const end = index > 0 ? normalizeTime(records[index - 1].submitted_at as string) : null;
                    return (
                      <div
                        key={rb.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => handleSelectRecord(rb, index)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectRecord(rb, index);
                          }
                        }}
                        className={`rounded-2xl p-4 flex items-center justify-between cursor-pointer transition-all ${
                          isActive
                            ? 'bg-indigo-100 border-2 border-indigo-400 ring-2 ring-indigo-200'
                            : isLatest
                              ? 'bg-indigo-50 border-2 border-indigo-200 hover:border-indigo-300'
                              : 'bg-gray-50 hover:bg-gray-100'
                        }`}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            {isLatest && (
                              <span className="px-2 py-0.5 bg-indigo-500 text-white text-xs font-semibold rounded-full flex-shrink-0">
                                最新
                              </span>
                            )}
                            <div className={`text-sm font-medium truncate ${isLatest ? 'text-indigo-900' : 'text-gray-800'}`}>
                              ¥{Number(rb.amount).toFixed(2)}
                            </div>
                          </div>
                          <div className={`text-xs ${isLatest ? 'text-indigo-400' : 'text-gray-400'}`}>
                            {fmt(start)}
                          </div>
                          <div className="text-[11px] text-gray-400 mt-1 truncate">
                            {end ? `统计至 ${fmt(end)}` : '统计至现在'}
                          </div>
                        </div>
                        {isActive && (
                          <div className="text-xs text-indigo-600 font-medium ml-2 flex-shrink-0">
                            当前区间
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};

export default BalanceChangeCard;