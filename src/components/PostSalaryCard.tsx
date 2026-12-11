import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion } from 'framer-motion';
import type { Database } from '../supabase/types';
import { toUTCISOString, formatLocalDate } from '../utils/dateUtils';
import {
  fetchPostSalaryData as fetchPostSalaryDataService,
  subscribePostSalary,
  fetchPostSalaryRangeStats,
  fetchSalaryRecords,
  getLocalTransactions,
  type PostSalaryResult,
} from '../services/dataService';
import RankingList from './RankingList';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];

interface PostSalaryCardProps {
  expenseTypes: ExpenseType[];
  incomeTypes: IncomeType[];
  onShowDetail: (categoryId: number, type: 'cash' | 'nonCash' | 'total', customStartTime?: string, customEndTime?: string) => void;
  onShowIncomeDetailInRange: (startTimeStr: string, endTimeStr: string, title?: string) => void;
  /** 统计页扑克牌堆叠：当前是否位于最外层 */
  stackTop?: boolean;
  /** 统计页扑克牌堆叠：层级（0 = 最里层，越大越靠外） */
  stackLayer?: number;
}

const PostSalaryCard: React.FC<PostSalaryCardProps> = ({
  expenseTypes,
  incomeTypes,
  onShowDetail,
  onShowIncomeDetailInRange,
  stackTop = true,
  stackLayer = 0,
}) => {
  // 发薪后核心状态
  const [postSalaryRanking, setPostSalaryRanking] = useState<any[]>([]);
  const [postSalaryStartDate, setPostSalaryStartDate] = useState<string | null>(null);
  const [postSalaryEndDate, setPostSalaryEndDate] = useState<string | null>(null);
  const [postSalarySortBy, setPostSalarySortBy] = useState<'total' | 'cash' | 'nonCash'>('cash');
  const [postSalaryStats, setPostSalaryStats] = useState<{
    totalIncome: number;
    cashExpense: number;
    nonCashExpense: number;
    totalExpense: number;
  }>({ totalIncome: 0, cashExpense: 0, nonCashExpense: 0, totalExpense: 0 });
  const [salaryType, setSalaryType] = useState<IncomeType | null>(null);

  // 柱状图相关状态（保留备用）
  const [isPostSalaryChartOpen, setIsPostSalaryChartOpen] = useState(false);
  const [isPostSalaryRankingCollapsed, setIsPostSalaryRankingCollapsed] = useState(true);
  const [postSalaryChartData, setPostSalaryChartData] = useState<{ date: string; cash: number; nonCash: number }[]>([]);
  const [selectedPostSalaryDate, setSelectedPostSalaryDate] = useState<string | null>(null);

  // 工资记录选择相关状态
  const [isSalarySelectorOpen, setIsSalarySelectorOpen] = useState(false);
  const [salaryRecords, setSalaryRecords] = useState<Transaction[]>([]);
  const [selectedSalaryRecordIndex, setSelectedSalaryRecordIndex] = useState(0);

  // 防重复查询标记
  const postSalaryDataReadyRef = useRef(false);
  const postSalaryStatsTimerRef = useRef<NodeJS.Timeout | null>(null);
  // 强制补算区间统计的计数器（ref 变化不会触发 effect，必须用 state）
  const [statsReloadTick, setStatsReloadTick] = useState(0);
  // 本次会话是否真正完成过区间排行榜计算（readyRef 会被 loadPostSalaryData 无条件置 true，不能复用作此判定）
  const hasComputedRankingRef = useRef(false);

  // ========== 初始化：从 incomeTypes 中查找工资类型 ==========
  useEffect(() => {
    if (incomeTypes.length === 0) return;
    const foundSalaryType = incomeTypes.find(t => t.name.includes('工资') || t.name.includes('薪资'));
    if (!foundSalaryType) {
      setSalaryType(null);
      setPostSalaryStartDate(null);
      setPostSalaryRanking([]);
      return;
    }
    setSalaryType(foundSalaryType);
  }, [incomeTypes]);

  // ========== salaryType 变化时获取时间范围 ==========
  // 【修复「默认未选中最新一条发薪记录」】原先只依赖 [salaryType]：Tab 常驻显隐下
  // 组件不重挂载、effect 只在冷启动跑一次。若那一刻 incomeTypes 尚未就绪（salaryType
  // 为 null）或首次回源失败，本卡就永远停在空态，直到用户手动选记录才出数。
  // 现补重试 effect：只要区间从未成功建立过（hasLoadedOnceRef），类型快照 /
  // 排行榜状态每次变化都再尝试一次；成功建立后不再重复触发。
  const hasLoadedOnceRef = useRef(false);

  // 用 useCallback 收口取数逻辑，供「salaryType 变化」「重试」与「收到作废广播」路径复用。
  const loadPostSalaryData = useCallback(async (typeId: number) => {
    try {
      // ⚠️ 原先这里写的是 requestQueue.invalidateCache(...) —— 该方法在 RequestQueue 上
      // 并不存在（只有 invalidate / invalidateAll / clearAllCache），每次调用都抛
      // TypeError 并被下面的 catch 吞掉，等于「强制回源」从未生效过。
      // 现在缓存作废统一由服务层 invalidatePostSalaryCache() 收口，组件不再自行操作队列。
      console.log('[PostSalaryCard] 回源发薪后数据', { typeId });
      const result = await fetchPostSalaryDataService(typeId);

      if (result && result.postSalaryStartDate) {
        setPostSalaryRanking(result.ranking || []);
        setPostSalaryStats({
          totalIncome: result.totalIncome || 0,
          cashExpense: result.cashExpense || 0,
          nonCashExpense: result.nonCashExpense || 0,
          totalExpense: (result.cashExpense || 0) + (result.nonCashExpense || 0),
        });
        postSalaryDataReadyRef.current = true;
        hasComputedRankingRef.current = true;
        hasLoadedOnceRef.current = true;
        setPostSalaryStartDate(result.postSalaryStartDate);
        setPostSalaryEndDate(result.postSalaryEndDate || null);
      } else {
        setPostSalaryStartDate(null);
        setPostSalaryEndDate(null);
        setPostSalaryRanking([]);
      }
    } catch (error) {
      console.error('[PostSalaryCard] 获取发薪后时间范围失败:', error);
      setPostSalaryStartDate(null);
      setPostSalaryEndDate(null);
      setPostSalaryRanking([]);
    }
  }, []);

  useEffect(() => {
    if (!salaryType) return;

    // salaryType 变化时重置为默认（最新）记录
    setSelectedSalaryRecordIndex(0);
    loadPostSalaryData(salaryType.id);
  }, [salaryType, loadPostSalaryData]);

  // 【重试保险】区间从未成功建立过（冷启动时类型未就绪 / 首次回源失败）→
  // 依赖变化时再试一次；hasLoadedOnceRef 置位后永不再触发，不会反复打数据。
  useEffect(() => {
    if (hasLoadedOnceRef.current || !salaryType) return;
    console.log('[PostSalaryCard] 区间尚未成功建立，重试默认加载最新发薪记录', {
      typeId: salaryType.id,
      startDate: postSalaryStartDate,
    });
    void loadPostSalaryData(salaryType.id);
  }, [salaryType, postSalaryRanking, loadPostSalaryData]);

  // ==================== 订阅发薪后数据广播 ====================
  // 【为什么必须订阅】Tab 常驻显隐下本组件不会重挂载，上面的 effect 依赖是 [salaryType]，
  // 而记账/删除/编辑都不会改变「工资」这个收入类型 → effect 永不重跑。
  // 两级缓存虽被 invalidateTransactionCache() 清掉了，但没有任何人去重新读它，
  // 观感即「记完账切过来本月小结更新了、这张卡还是旧值，再切一次才更新」。
  // salaryType 用 ref 读取，避免类型列表变化时反复退订/重订阅。
  const salaryTypeIdRef = useRef<number | null>(null);
  useEffect(() => {
    salaryTypeIdRef.current = salaryType?.id ?? null;
  }, [salaryType]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribePostSalary((result, typeId) => {
      if (cancelled) return;
      if (typeId !== salaryTypeIdRef.current) return;
      if (result === null) {
        // null 的语义是「作废」（流水已变更），不是「该区间没有支出」。
        // 保留当前已渲染的数字，立刻回源重取 —— 新值到达后仍会经本订阅回填。
        console.log('[PostSalaryCard] 收到作废广播，回源重取发薪后数据', { typeId });
        void loadPostSalaryData(typeId);
        return;
      }
      if (!result.postSalaryStartDate) return;
      console.log('[PostSalaryCard] 收到发薪后数据广播，回填最新数字', {
        typeId,
        cashExpense: result.cashExpense,
        nonCashExpense: result.nonCashExpense,
      });
      setPostSalaryRanking(result.ranking || []);
      setPostSalaryStats({
        totalIncome: result.totalIncome || 0,
        cashExpense: result.cashExpense || 0,
        nonCashExpense: result.nonCashExpense || 0,
        totalExpense: (result.cashExpense || 0) + (result.nonCashExpense || 0),
      });
      setPostSalaryStartDate(result.postSalaryStartDate);
      setPostSalaryEndDate(result.postSalaryEndDate || null);
      postSalaryDataReadyRef.current = true;
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [loadPostSalaryData]);

  // ========== 数据就绪监听 ==========
  useEffect(() => {
    if (!postSalaryStartDate && salaryType && postSalaryRanking.length > 0) {
      setPostSalaryRanking([]);
    }
    // 兜底：区间已定、本次会话从未真正算过排行榜（hasComputedRankingRef 只在
    // fetchPostSalaryStatsUnified 成功时置位；readyRef 会被 loadPostSalaryData
    // 无条件置 true，不能复用作此判定）→ 强制 bump tick 驱动统一监听补算一次。
    if (postSalaryStartDate && salaryType && postSalaryRanking.length === 0 && !hasComputedRankingRef.current) {
      console.log('[PostSalaryCard] 区间已定但排行榜从未计算成功，强制补算', {
        typeId: salaryType.id,
      });
      setStatsReloadTick(t => t + 1);
    }
  }, [postSalaryStartDate, salaryType, postSalaryRanking, loadPostSalaryData]);

  // ========== 柱状图数据加载 ==========
  const fetchPostSalaryChartData = async () => {
    if (!postSalaryStartDate) return;

    let startTimeStr: string;
    let endTimeStr: string;

    if (postSalaryStartDate.includes('T')) {
      startTimeStr = postSalaryStartDate;
    } else {
      const startDate = new Date(postSalaryStartDate);
      startTimeStr = toUTCISOString(startDate);
    }

    if (postSalaryEndDate) {
      if (postSalaryEndDate.includes('T')) {
        endTimeStr = postSalaryEndDate;
      } else {
        const endDate = new Date(postSalaryEndDate);
        endTimeStr = toUTCISOString(endDate);
      }
    } else {
      const now = new Date();
      endTimeStr = toUTCISOString(now);
    }

    // 云端数据库已退役：本地流水过滤（支出、排除虚拟、正序）
    const startMs = new Date(startTimeStr).getTime();
    const endMs = new Date(endTimeStr).getTime();
    const transactions = (await getLocalTransactions()).filter((t: any) => {
      const ms = new Date(t.transaction_time).getTime();
      return t.transaction_type === 'expense' && !t.is_virtual && ms >= startMs && ms < endMs;
    }).sort((a: any, b: any) => new Date(a.transaction_time).getTime() - new Date(b.transaction_time).getTime());
    console.log('[PostSalaryCard] 柱状图本地流水过滤', { startTimeStr, endTimeStr, count: transactions.length });

    if (!transactions || transactions.length === 0) {
      setPostSalaryChartData([]);
      return;
    }

    const dailyStats: Record<string, { cash: number; nonCash: number }> = {};
    const startDate = new Date(postSalaryStartDate);
    const endDate = postSalaryEndDate ? new Date(postSalaryEndDate) : new Date();
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
      const year = currentDate.getFullYear();
      const month = String(currentDate.getMonth() + 1).padStart(2, '0');
      const day = String(currentDate.getDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;
      dailyStats[dateStr] = { cash: 0, nonCash: 0 };
      currentDate.setDate(currentDate.getDate() + 1);
    }

    transactions.forEach((t: any) => {
      const localDate = new Date(t.transaction_time);
      const year = localDate.getFullYear();
      const month = String(localDate.getMonth() + 1).padStart(2, '0');
      const day = String(localDate.getDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;

      if (!dailyStats[dateStr]) {
        dailyStats[dateStr] = { cash: 0, nonCash: 0 };
      }

      if (t.is_non_cash) {
        dailyStats[dateStr].nonCash += Number(t.amount);
      } else {
        dailyStats[dateStr].cash += Number(t.amount);
      }
    });

    const chartData = Object.entries(dailyStats).map(([date, stats]) => ({
      date,
      ...stats
    })).sort((a, b) => a.date.localeCompare(b.date));

    setPostSalaryChartData(chartData);
  };

  useEffect(() => {
    if (isPostSalaryChartOpen && postSalaryStartDate) {
      fetchPostSalaryChartData();
    }
  }, [isPostSalaryChartOpen, postSalaryStartDate, postSalaryEndDate]);

  // ========== 统一统计数据获取（带防抖） ==========
  const fetchPostSalaryStatsUnified = useCallback((selectedDate?: string | null) => {
    if (postSalaryStatsTimerRef.current) {
      clearTimeout(postSalaryStatsTimerRef.current);
    }

    postSalaryStatsTimerRef.current = setTimeout(async () => {
      console.log('[PostSalaryCard] 开始获取统计数据', { selectedDate, postSalaryStartDate });

      if (!postSalaryStartDate) return;

      let startTimeStr: string;
      let endTimeStr: string;

      if (selectedDate) {
        startTimeStr = `${selectedDate}T00:00:00`;
        const nextDay = new Date(selectedDate);
        nextDay.setDate(nextDay.getDate() + 1);
        const nextYear = nextDay.getFullYear();
        const nextMonth = String(nextDay.getMonth() + 1).padStart(2, '0');
        const nextDayNum = String(nextDay.getDate()).padStart(2, '0');
        endTimeStr = `${nextYear}-${nextMonth}-${nextDayNum}T00:00:00`;
      } else {
        if (postSalaryStartDate.includes('T')) {
          startTimeStr = postSalaryStartDate;
        } else {
          const startDate = new Date(postSalaryStartDate);
          startTimeStr = toUTCISOString(startDate);
        }

        if (postSalaryEndDate) {
          if (postSalaryEndDate.includes('T')) {
            endTimeStr = postSalaryEndDate;
          } else {
            const endDate = new Date(postSalaryEndDate);
            endTimeStr = toUTCISOString(endDate);
          }
        } else {
          const now = new Date();
          endTimeStr = toUTCISOString(now);
        }
      }

      // 区间聚合收口到服务层：失败必 throw（不再静默返回 null），
      // 且走 requestQueue 受串行限流保护。原先这里裸查 supabase 且不检查 error，
      // 记账后被拒时 data=null → (expenses||[]) 聚合出全 0 → 无条件 setState
      // 把已渲染的数字刷成 ¥0 —— 就是「发薪后支出变 0」的直接写手。
      try {
        const stats = await fetchPostSalaryRangeStats(startTimeStr, endTimeStr);
        setPostSalaryRanking(stats.ranking);
        setPostSalaryStats({
          totalIncome: stats.totalIncome,
          cashExpense: stats.cashExpense,
          nonCashExpense: stats.nonCashExpense,
          totalExpense: stats.cashExpense + stats.nonCashExpense,
        });
        hasComputedRankingRef.current = true;
        console.log('[PostSalaryCard] 统计数据获取完成（对应收入含当期工资）', {
          startTimeStr,
          endTimeStr,
          totalIncome: stats.totalIncome,
          cashExpense: stats.cashExpense,
          nonCashExpense: stats.nonCashExpense,
          rankingCount: stats.ranking.length,
        });
      } catch (err) {
        // 查询失败：保留已渲染数字，绝不写零值覆盖
        console.error('[PostSalaryCard] 区间统计回源失败，保留旧数字:', err);
      }
    }, 300);
  }, [postSalaryStartDate, postSalaryEndDate, salaryType]);

  // ========== 统一数据监听 ==========
  // 【云端退役修复】手动选择历史发薪记录后排行榜空白：switchToSalaryPeriod 把
  // readyRef 置 false，但本 effect 的依赖数组里没有它 —— ref 变化不触发重跑，
  // 区间聚合（fetchPostSalaryRangeStats）从未执行，观感即「选了记录、数字对、排行榜暂无数据」。
  // 现改为显式的 statsReloadTick：每次切换工资区间 / 作废广播回填都 +1，强制补算一次。
  useEffect(() => {
    if (!postSalaryStartDate) return;
    fetchPostSalaryStatsUnified(selectedPostSalaryDate);
  }, [selectedPostSalaryDate, postSalaryStartDate, postSalaryEndDate, salaryType, fetchPostSalaryStatsUnified, statsReloadTick]);

  // ========== 清理防抖定时器 ==========
  useEffect(() => {
    return () => {
      if (postSalaryStatsTimerRef.current) {
        clearTimeout(postSalaryStatsTimerRef.current);
      }
    };
  }, []);

  // ========== 获取工资记录列表 ==========
  const openSalaryRecords = async () => {
    if (!salaryType) return;

    // 云端数据库已退役：本地发薪记录（倒序）
    try {
      const data = await fetchSalaryRecords(salaryType.id);
      console.log('[PostSalaryCard] 历史发薪列表加载完成', { count: data.length });
      setSalaryRecords(data || []);
    } catch (err) {
      console.error('[PostSalaryCard] 获取工资记录失败:', err);
    }
    setIsSalarySelectorOpen(true);
  };

  // ========== 切换到指定工资记录区间 ==========
  const switchToSalaryPeriod = (selectedSalary: Transaction, index: number) => {
    const nextSalary = index > 0 ? salaryRecords[index - 1] : null;
    const newStartDate = selectedSalary.transaction_time;
    const newEndDate = nextSalary ? nextSalary.transaction_time : null;

    postSalaryDataReadyRef.current = false;
    hasComputedRankingRef.current = false;
    console.log('[PostSalaryCard] 切换工资区间，强制补算排行榜', {
      index,
      newStartDate,
      newEndDate: newEndDate || '至今',
    });
    setPostSalaryStartDate(newStartDate);
    setPostSalaryEndDate(newEndDate);
    setSelectedPostSalaryDate(null);
    setSelectedSalaryRecordIndex(index);
    setIsSalarySelectorOpen(false);
    // ref 置 false 不会触发统一监听 effect（依赖数组里没有它），必须显式 bump tick
    setStatsReloadTick(t => t + 1);
  };

  // ========== 构建排行榜点击的时间范围 ==========
  const buildTimeRange = () => {
    let startTime: string;
    let endTime: string;
    if (selectedPostSalaryDate) {
      const selectedDateObj = new Date(selectedPostSalaryDate);
      const startOfDayLocal = new Date(selectedDateObj.getFullYear(), selectedDateObj.getMonth(), selectedDateObj.getDate());
      const endOfDayLocal = new Date(selectedDateObj.getFullYear(), selectedDateObj.getMonth(), selectedDateObj.getDate() + 1);
      startTime = toUTCISOString(startOfDayLocal);
      endTime = toUTCISOString(endOfDayLocal);
    } else {
      startTime = postSalaryStartDate || '';
      const now = new Date();
      endTime = postSalaryEndDate || toUTCISOString(now);
    }
    return { startTime, endTime };
  };

  // ========== 渲染 ==========
  return (
    <>
      <div
        data-card="salary"
        style={{ '--stack-layer': stackLayer } as React.CSSProperties}
        className={`card-stack-item bg-white rounded-3xl px-6 py-4 ${
          stackTop ? 'card-stack-top' : 'card-stack-bottom'
        }`}
      >
        {/* 底部卡片时露出的头部区域：标题，保证被遮挡时仍有有效信息 */}
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <h4 className="text-sm font-semibold text-gray-800">
              发薪后支出
            </h4>
            <button
              onClick={openSalaryRecords}
              className={`w-6 h-6 flex items-center justify-center rounded-full transition-colors ${selectedSalaryRecordIndex !== 0 ? 'bg-indigo-100 hover:bg-indigo-200' : 'hover:bg-gray-100 active:bg-gray-200'}`}
              title="选择记录"
            >
              <i className={`fas fa-list-ul text-xs ${selectedSalaryRecordIndex !== 0 ? 'text-indigo-500' : 'text-gray-500'}`}></i>
            </button>
          </div>
          <div className="flex gap-6 text-sm items-center">
            <div className="text-center">
              <div className="text-xs text-gray-500">对应支出(现/非现)</div>
              <div className="font-bold text-gray-800">
                {`¥${postSalaryStats.cashExpense.toFixed(0)} | ¥${postSalaryStats.nonCashExpense.toFixed(0)}`}
              </div>
            </div>
            <div
              className="text-center cursor-pointer hover:opacity-80 transition-opacity"
              onClick={() => {
                if (salaryType) {
                  let startTimeStr: string, endTimeStr: string;
                  if (selectedPostSalaryDate) {
                    const selectedDate = new Date(selectedPostSalaryDate);
                    const startLocal = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate());
                    const endLocal = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate() + 1);
                    startTimeStr = toUTCISOString(startLocal);
                    endTimeStr = toUTCISOString(endLocal);
                    onShowIncomeDetailInRange(startTimeStr, endTimeStr, '选中日期收入明细');
                  } else if (postSalaryStartDate) {
                    startTimeStr = postSalaryStartDate;
                    if (postSalaryEndDate) {
                      endTimeStr = postSalaryEndDate.includes('T') ? postSalaryEndDate : toUTCISOString(new Date(postSalaryEndDate));
                    } else {
                      endTimeStr = toUTCISOString(new Date());
                    }
                    onShowIncomeDetailInRange(startTimeStr, endTimeStr, '发薪后收入明细');
                  }
                }
              }}
            >
              <div className="text-xs text-gray-500">对应收入</div>
              <div className="font-bold text-gray-800 underline">
                {`¥${postSalaryStats.totalIncome.toFixed(0)}`}
              </div>
            </div>
          </div>
        </div>

        {/* 发薪后消费排行榜 - 使用可复用组件 */}
        <RankingList
          items={postSalaryRanking}
          sortBy={postSalarySortBy}
          onSortChange={setPostSalarySortBy}
          onItemClick={(categoryId, type) => {
            const { startTime, endTime } = buildTimeRange();
            onShowDetail(categoryId, type, startTime, endTime);
          }}
          typeNameMap={new Map(expenseTypes.map(t => [t.id, t.name]))}
        />
      </div>

      {/* 工资记录选择弹窗 */}
      {isSalarySelectorOpen && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[100] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[80vh] overflow-hidden flex flex-col">
            <div className="p-4 border-b border-gray-100 flex items-center justify-between">
              <h3 className="font-bold text-gray-800">选择工资记录</h3>
              <button
                onClick={() => setIsSalarySelectorOpen(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-gray-100 transition-colors"
              >
                <i className="fas fa-times text-gray-500"></i>
              </button>
            </div>
            <div className="overflow-y-auto flex-1 p-2">
              {salaryRecords.length === 0 ? (
                <div className="text-center py-8 text-gray-400 text-sm">
                  暂无工资记录
                </div>
              ) : (
                salaryRecords.map((salary, index) => {
                  const date = new Date(salary.transaction_time);
                  const dateStr = formatLocalDate(date);
                  const timeStr = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                  const isCurrentPeriod = postSalaryStartDate === salary.transaction_time;

                  return (
                    <div
                      key={salary.id}
                      onClick={() => switchToSalaryPeriod(salary, index)}
                      className={`p-3 mb-2 rounded-xl cursor-pointer transition-colors ${
                        isCurrentPeriod
                          ? 'bg-indigo-50 border-2 border-indigo-300'
                          : 'bg-gray-50 hover:bg-gray-100 border-2 border-transparent'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="font-semibold text-gray-800">
                            ¥{Number(salary.amount).toFixed(2)}
                          </div>
                          <div className="text-xs text-gray-500 mt-0.5">
                            {dateStr} {timeStr}
                          </div>
                        </div>
                        {isCurrentPeriod && (
                          <div className="text-xs text-indigo-600 font-medium">
                            当前区间
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default PostSalaryCard;
