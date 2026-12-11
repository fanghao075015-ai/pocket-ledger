import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Database } from '../supabase/types';
import {
  fetchRemainingMoney,
  insertRemainingMoney,
  deleteRemainingMoney,
  fetchEstimatedRemainingData,
  computeLatestEstimatedRemaining,
  getCachedEstimatedRemaining,
  subscribeEstimatedRemaining,
  getExactPeriodRange,
  setExactPeriodRange,
  subscribeExactPeriodRange,
  type ExactPeriodRange,
} from '../services/dataService';
import { markGithubBackupDirty } from '../services/githubBackupService';
import { calcEstimatedRemaining } from '../utils/dateUtils';

type RemainingMoney = Database['public']['Tables']['remaining_money']['Row'];

/** 提交时间 → 本地时间字符串 YYYY-MM-DDTHH:mm:ss（与 transaction_time 同口径，可直接比较） */
const toLocalDateTimeString = (iso: string): string => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** 区间标签展示用：MM-DD HH:mm:ss */
const formatPeriodTime = (value: string | null): string => {
  if (!value) return '至今';
  const d = new Date(value);
  if (isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const RemainingMoneyCard: React.FC<{ onRevealSummary?: () => void }> = ({ onRevealSummary }) => {
  const [remainingMoneyInput, setRemainingMoneyInput] = useState('');
  const [isRemainingExpanded, setIsRemainingExpanded] = useState(false);
  const [remainingMoneyList, setRemainingMoneyList] = useState<RemainingMoney[]>([]);
  const [estimatedRemainingMap, setEstimatedRemainingMap] = useState<Record<number, number>>({});
  // 首帧同步读模块级缓存：记账页空闲期已预热过，切到统计页时不必再等一次网络往返
  const [estimatedRemaining, setEstimatedRemaining] = useState<number | null>(() => getCachedEstimatedRemaining());
  const [deletingRemainingId, setDeletingRemainingId] = useState<number | null>(null);
  const [isDeletingRemaining, setIsDeletingRemaining] = useState(false);
  const [isSubmittingRemaining, setIsSubmittingRemaining] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  // 「本期精确区间」：点历史记录注入，下方「本月小结」卡片订阅后按该区间统计。
  // 只存活在 dataService 模块级状态里（不落盘、不设 TTL），退出方式是再点同一条或点标签上的 ✕。
  const [activeRange, setActiveRange] = useState(() => getExactPeriodRange());

  useEffect(
    () => subscribeExactPeriodRange((range) => setActiveRange(range)),
    []
  );

  // 初始化加载：本地缓存只作「首帧占位」，绝不短路回源。
  // ⚠️ 铁律「以云端为准」：本组件原先在挂载时一旦读到非空的 cache:remaining_money
  // 就直接 setList 并 return、永不回源。手机端昨天迁移前残留的脏 LS 键因此被长期
  // 无条件信任 —— 用户只是打开看记录、没触发增删，组件里那两刀 invalidate 根本没
  // 机会执行，表现就是「本期剩余金额记录错误」（预览 iframe 每次重载且键被清过所以正常）。
  // 现改为：有本地旧值先同步铺上避免白屏，随后无论有无缓存都照常 loadData 回源，
  // 云端结果回来后无条件覆盖列表与派生值。
  useEffect(() => {
    const cached = localStorage.getItem('cache:remaining_money');
    let cachedList: RemainingMoney[] | null = null;
    if (cached) {
      try {
        const data = JSON.parse(cached);
        if (data && data.length > 0) cachedList = data as RemainingMoney[];
      } catch (e) {
        console.error('解析缓存失败:', e);
      }
    }

    if (cachedList) setRemainingMoneyList(cachedList);

    const estimated = getCachedEstimatedRemaining();
    console.log('[remaining_money] 挂载首帧（本地仅作占位，仍会回源校准）', {
      hasLocalPlaceholder: !!cachedList,
      hitEstimatedCache: estimated !== null,
      estimated,
    });

    // 不论本地是否有占位值，都回源一次以云端为准刷新（force=false：命中新鲜内存缓存时秒回）
    loadData();
  }, []);

  // 订阅模块级派生缓存：记账页在后台 force 重算「预计剩余金额」完成后，
  // 新值会立即推给仍处于挂载状态的统计卡。没有这个订阅时，组件只在挂载
  // 瞬间读一次缓存（effect 依赖为 []），导致「记完账切到统计页不更新、
  // 再切一次才更新」。
  // ⚠️ null 是「缓存已作废 / 后台重算失败」的信号（移动端 Safari 切后台会挂起
  // fetch，正是失败高发场景）—— 必须回源重算，绝不能 setEstimatedRemaining(null)
  // 把卡片刷成空。
  /**
   * 收到作废信号后的兜底回源。
   * 不能直接调 computeLatestEstimatedRemaining(true) —— 它会复用当前正在飞的 pending，
   * 而那次 pending 正是触发本条广播的失败计算。这里先等它落定（await 其返回值，
   * 失败也无妨），再用 fetchRemainingMoney（自带 pending 合并 + ttl 10s）拿最新一笔重算。
   */
  const recalcFromSource = async () => {
    try {
      await computeLatestEstimatedRemaining(false);
      const list = await fetchRemainingMoney(true);
      const latest = list?.[0];
      console.log('[remaining_money] 作废信号后回源重算', {
        budgetId: latest?.id ?? null,
        hasSubmitTime: !!latest?.submitted_at,
      });
      if (latest) await calculateEstimatedRemaining(latest, true);
    } catch (e) {
      console.warn('[remaining_money] 作废后回源重算失败:', e);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeEstimatedRemaining((value) => {
      console.log('[remaining_money] 收到派生缓存更新通知:', value);
      if (cancelled) return;
      if (value !== null) {
        setEstimatedRemaining(value);
        return;
      }
      void recalcFromSource();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const loadData = async (forceRecalculate = false) => {
    try {
      // local-first：fetchRemainingMoney 直接读 IndexedDB 权威数据，forceRefresh
      // 参数仅为兼容降级链路（IDB 不可用时穿透云端缓存）而保留，本地模式下零开销。
      const data = await fetchRemainingMoney(true);
      const list = data ?? [];
      // 无条件覆盖：删空最后一条时也要把列表清空，否则 UI 残留旧记录
      setRemainingMoneyList(list);
      if (list.length > 0) {
        calculateEstimatedRemaining(list[0], forceRecalculate);
      } else {
        setEstimatedRemaining(null);
      }
      console.log('[remaining_money] loadData 完成，记录数:', list.length, '强制重算:', forceRecalculate);
    } catch (e) {
      console.error('[remaining_money] loadData 失败:', e);
    }
  };

  /**
   * 由第 index 条记录推导「本期精确区间」。
   * 列表按 submitted_at 倒序，故上界取 index-1（更晚的那一笔）的提交时间；
   * index 0（最新一期）无上界，开放至当前时刻。
   */
  const buildRangeFor = (rb: RemainingMoney, index: number): ExactPeriodRange | null => {
    const startTime = rb.submitted_at;
    if (!startTime) return null;
    const nextUp = index > 0 ? remainingMoneyList[index - 1]?.submitted_at : undefined;
    return {
      startTime,
      endTime: nextUp ? nextUp : null,
      budgetId: rb.id,
    };
  };

  /**
   * 点某条 → 应用该期区间、收起弹窗，并把「本月小结」翻到堆叠顶层，让用户直接看到本期筛选结果。
   * 再点同一条 → 退出。
   *
   * 【为什么要手动关弹窗 + 主动置顶】
   * 历史记录是 fixed 遮罩（z-index 80），会整块盖住统计页卡片；而本月小结与预计剩余金额
   * 是扑克牌式堆叠的两张卡，默认顶层是「预计剩余金额」。只关弹窗不置顶的话，
   * 用户看到的仍是原卡片，本期标签条藏在被压住的那张里，观感即「点了没反应」。
   * stackTop 由 DetailPage 持有，这里通过 onRevealSummary 回调单向通知，避免跨层 state。
   */
  const handleToggleExactPeriod = (rb: RemainingMoney, index: number) => {
    const current = getExactPeriodRange();
    if (current && current.budgetId === rb.id) {
      setExactPeriodRange(null);
      return;
    }
    const range = buildRangeFor(rb, index);
    if (!range) return;
    setExactPeriodRange(range);
    setIsHistoryModalOpen(false);
    onRevealSummary?.();
  };

  const fetchEstimatedRemainingMap = async () => {
    if (remainingMoneyList.length <= 1) return;
    // 并行入队而非串行 await：串行时 N 条记录要占 N×250ms 出队额度，
    // 弹窗打开后数字会一条条慢慢蹦出来。Promise.allSettled 让它们挤在同一批队列里。
    const results = await Promise.allSettled(
      remainingMoneyList.map(async (budget) => {
        const submitTime = budget.submitted_at;
        if (!submitTime) return null;
        const range = buildRangeFor(budget, remainingMoneyList.indexOf(budget));
        const { expenses, incomes } = await fetchEstimatedRemainingData(
          submitTime,
          range?.endTime ?? undefined
        );
        // 复用 dateUtils 的纯函数，避免与 computeLatestEstimatedRemaining 出现口径分叉
        // （原先此处硬编码全角冒号正则，漏匹配半角「原支出数据:」的撤回记录）。
        return {
          id: budget.id,
          value: calcEstimatedRemaining(Number(budget.amount), expenses, incomes, submitTime),
        };
      })
    );

    const estimatedMap: Record<number, number> = {};
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value) {
        estimatedMap[r.value.id] = r.value.value;
      } else if (r.status === 'rejected') {
        console.warn(`历史记录 ${remainingMoneyList[i].id} 预计剩余计算失败:`, r.reason);
      }
    });
    setEstimatedRemainingMap(estimatedMap);
  };

  const calculateEstimatedRemaining = async (latestBudget: RemainingMoney, force = false) => {
    const submitTime = latestBudget.submitted_at;
    if (!submitTime) return;

    // 与后台预热共用同一份模块级缓存 + pending 合并：
    // 若记账页空闲期已算好，这里同步命中、一次请求都不发；否则才回源。
    try {
      const value = await computeLatestEstimatedRemaining(force);
      console.log('[remaining_money] 预计剩余金额取值:', {
        budgetId: latestBudget.id,
        force,
        value,
      });
      setEstimatedRemaining(value);
    } catch (e) {
      console.warn('预计剩余金额计算失败:', e);
    }
  };

  const handleSubmitRemainingMoney = async () => {
    if (!remainingMoneyInput || isSubmittingRemaining) return;
    const amount = parseFloat(remainingMoneyInput);
    if (isNaN(amount)) return;

    setIsSubmittingRemaining(true);
    setActionError(null);
    try {
      // 服务层成功时直接返回记录对象，失败时 throw，因此用 try/catch 而非解构 error
      const record = await insertRemainingMoney(amount);
      markGithubBackupDirty();
      console.log('[remaining_money] 插入成功, id:', record?.id);
      setRemainingMoneyInput('');
      // 列表+派生缓存已在服务层 insertRemainingMoney 内一并作废，这里只需强制回源刷新
      await loadData(true);
      // 新增登记会改变「余额变化」卡片的统计起点，广播出去让它重新解析区间
      window.dispatchEvent(new CustomEvent('pocket-ledger:remaining-money-changed'));
    } catch (e) {
      console.error('[remaining_money] 插入失败:', e);
      setActionError('提交失败，请检查网络后重试');
    } finally {
      setIsSubmittingRemaining(false);
    }
  };

  const handleDeleteRemainingMoney = (id: number) => {
    setActionError(null);
    setDeletingRemainingId(id);
  };

  const confirmDeleteRemainingMoney = async () => {
    if (deletingRemainingId === null || isDeletingRemaining) return;
    const targetId = deletingRemainingId;

    setIsDeletingRemaining(true);
    setActionError(null);
    try {
      // 服务层返回 Promise<void>：成功即 resolve(undefined)，失败 throw
      await deleteRemainingMoney(targetId);
      markGithubBackupDirty();
      console.log('[remaining_money] 删除成功, id:', targetId);
      // 先本地移除，避免任何缓存延迟造成「删了还在」的观感
      setRemainingMoneyList((prev) => prev.filter((item) => item.id !== targetId));
      // 列表+派生缓存已在服务层 deleteRemainingMoney 内一并作废，这里只需强制回源刷新
      await loadData(true);
      setDeletingRemainingId(null);
    } catch (e) {
      console.error('[remaining_money] 删除失败, id:', targetId, e);
      setActionError('删除失败，请检查网络后重试');
    } finally {
      setIsDeletingRemaining(false);
    }
  };

  const cancelDeleteRemainingMoney = () => {
    if (isDeletingRemaining) return;
    setDeletingRemainingId(null);
    setActionError(null);
  };

  return (
    <>
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-3 bg-white rounded-3xl shadow-xl shadow-gray-200/50 px-6 pt-3 pb-3"
      >
        {remainingMoneyList.length > 0 && (
          <div>
            <div className="flex items-center gap-2">
              <div className="flex-1 rounded-xl px-3 pt-3 pb-0.75 -ml-3">
                <div className="grid grid-cols-3 gap-2">
                  <div className="text-center">
                    <div className="text-xs text-gray-500 mb-1">预计剩余金额</div>
                    <div className={`text-sm font-bold ${estimatedRemaining !== null && estimatedRemaining >= 0 ? 'text-emerald-600' : 'text-gray-800'}`}>
                      {estimatedRemaining !== null ? `¥${estimatedRemaining.toFixed(2)}` : '—'}
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="text-xs text-gray-500 mb-1">提交时间</div>
                    <div className="text-sm text-gray-400">
                      {new Date(remainingMoneyList[0].submitted_at || '').toLocaleDateString('zh-CN')}
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="text-xs text-gray-500 mb-1">提交金额</div>
                    <div className="text-sm text-gray-400">
                      ¥{Number(remainingMoneyList[0].amount).toFixed(2)}
                    </div>
                  </div>
                </div>
              </div>

              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setIsRemainingExpanded(!isRemainingExpanded);
                }}
                className="p-2 text-gray-400 hover:text-gray-600 transition-colors flex-shrink-0"
              >
                <i className={`fas fa-chevron-${isRemainingExpanded ? 'up' : 'down'} text-xs`}></i>
              </button>
            </div>

            <AnimatePresence>
              {isRemainingExpanded && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="overflow-hidden"
                >
                  <div className="pt-3">
                    <div className="flex gap-2">
                      <input
                        type="number"
                        step="0.01"
                        value={remainingMoneyInput}
                        onChange={(e) => setRemainingMoneyInput(e.target.value)}
                        placeholder="输入本期剩余金额"
                        className="w-1/2 bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                      />
                      <button
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleSubmitRemainingMoney}
                        disabled={!remainingMoneyInput || isSubmittingRemaining}
                        className="px-4 py-2 bg-indigo-500 text-white font-semibold text-sm rounded-xl shadow-lg shadow-indigo-500/30 hover:shadow-xl hover:shadow-indigo-500/40 transition-all disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                      >
                        {isSubmittingRemaining ? '保存中...' : '提交'}
                      </button>
                      <button
                        onClick={() => { fetchEstimatedRemainingMap(); setIsHistoryModalOpen(true); }}
                        className="px-4 py-2 bg-gray-100 text-gray-600 font-semibold text-sm rounded-xl hover:bg-gray-200 transition-colors whitespace-nowrap"
                      >
                        历史记录
                      </button>
                    </div>
                    {actionError && (
                      <p className="mt-2 text-xs font-medium text-rose-500">{actionError}</p>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {remainingMoneyList.length === 0 && (
          <div className="flex gap-2">
            <input
              type="number"
              step="0.01"
              value={remainingMoneyInput}
              onChange={(e) => setRemainingMoneyInput(e.target.value)}
              placeholder="输入本期剩余金额"
              className="flex-1 bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
            />
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleSubmitRemainingMoney}
              disabled={!remainingMoneyInput}
              className="px-4 py-2 bg-indigo-500 text-white font-semibold text-sm rounded-xl shadow-lg shadow-indigo-500/30 hover:shadow-xl hover:shadow-indigo-500/40 transition-all disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
            >
              提交
            </button>
            <button
              onClick={() => { fetchEstimatedRemainingMap(); setIsHistoryModalOpen(true); }}
              className="px-4 py-2 bg-gray-100 text-gray-600 font-semibold text-sm rounded-xl hover:bg-gray-200 transition-colors whitespace-nowrap"
            >
              历史记录
            </button>
          </div>
        )}
      </motion.div>

      {/* 删除确认弹窗 */}
      <AnimatePresence>
        {deletingRemainingId && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[90] flex items-center justify-center p-4 overscroll-contain"
            onTouchMove={(e) => e.stopPropagation()}
          >
            <motion.div
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              className="bg-white rounded-3xl shadow-2xl w-full max-w-sm p-6 overscroll-contain"
              onTouchMove={(e) => e.stopPropagation()}
            >
              <div className="text-center mb-6">
                <div className="w-16 h-16 rounded-full bg-rose-100 text-rose-500 flex items-center justify-center mx-auto mb-4">
                  <i className="fas fa-exclamation-triangle text-2xl"></i>
                </div>
                <h3 className="text-lg font-semibold text-gray-800 mb-2">确认删除</h3>
                <p className="text-gray-500">确定要删除这条剩余金额记录吗？此操作无法撤销。</p>
                {actionError && (
                  <p className="mt-3 text-sm font-medium text-rose-500">{actionError}</p>
                )}
              </div>
              <div className="flex gap-3">
                <button
                  onClick={cancelDeleteRemainingMoney}
                  disabled={isDeletingRemaining}
                  className="flex-1 py-3 bg-gray-100 text-gray-600 font-semibold rounded-2xl hover:bg-gray-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  取消
                </button>
                <button
                  onClick={confirmDeleteRemainingMoney}
                  disabled={isDeletingRemaining}
                  className="flex-1 py-3 bg-rose-500 text-white font-semibold rounded-2xl shadow-lg shadow-rose-500/30 hover:bg-rose-600 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isDeletingRemaining ? '删除中...' : '删除'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 历史记录弹窗 */}
      <AnimatePresence>
        {isHistoryModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[80] flex items-center justify-center p-4 overscroll-contain"
            onClick={() => setIsHistoryModalOpen(false)}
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
                <h3 className="text-lg font-semibold text-gray-800">提交记录</h3>
                <button
                  onClick={() => setIsHistoryModalOpen(false)}
                  className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-gray-500 hover:bg-gray-200 transition-colors"
                >
                  <i className="fas fa-times"></i>
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {remainingMoneyList.length === 0 ? (
                  <div className="text-center py-12 text-gray-400">
                    <i className="fas fa-inbox text-4xl mb-3"></i>
                    <p>暂无提交记录</p>
                  </div>
                ) : (
                  remainingMoneyList.map((rb, index) => {
                    const estimated = estimatedRemainingMap[rb.id];
                    const isLatest = index === 0;
                    const range = buildRangeFor(rb, index);
                    const isActive = !!activeRange && activeRange.budgetId === rb.id;
                    return (
                      <div
                        key={rb.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => handleToggleExactPeriod(rb, index)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleToggleExactPeriod(rb, index);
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
                          <div className="flex items-center justify-between mb-1 gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              {isLatest && (
                                <span className="px-2 py-0.5 bg-indigo-500 text-white text-xs font-semibold rounded-full flex-shrink-0">
                                  最新
                                </span>
                              )}
                              <div className={`text-sm font-medium truncate ${isLatest ? 'text-indigo-900' : 'text-gray-800'}`}>
                                ¥{Number(rb.amount).toFixed(2)}
                              </div>
                            </div>
                            {estimated !== undefined && (
                              <div className={`text-xs font-semibold flex-shrink-0 ${estimated >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                                预计剩余: ¥{estimated.toFixed(2)}
                              </div>
                            )}
                          </div>
                          <div className={`text-xs ${isLatest ? 'text-indigo-400' : 'text-gray-400'}`}>
                            {new Date(rb.submitted_at || '').toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                          </div>
                          {/* 本期区间提示：点击即在下方「本月小结」卡片按该区间统计 */}
                          {range && (
                            <div className={`mt-1.5 text-[11px] font-medium flex items-center gap-1 ${isActive ? 'text-indigo-600' : 'text-gray-400'}`}>
                              <i className={`fas ${isActive ? 'fa-eye' : 'fa-hand-pointer'} text-[9px]`}></i>
                              <span className="truncate">
                                {isActive ? '正在查看本期 · 点击退出' : `查看本期 ${formatPeriodTime(range.startTime)} → ${formatPeriodTime(range.endTime)}`}
                              </span>
                            </div>
                          )}
                        </div>
                        <button
                          onClick={(e) => { e.stopPropagation(); handleDeleteRemainingMoney(rb.id); }}
                          className={`transition-colors p-2 ml-2 flex-shrink-0 ${
                            isLatest ? 'text-indigo-300 hover:text-rose-500' : 'text-gray-300 hover:text-rose-500'
                          }`}
                        >
                          <i className="fas fa-trash text-sm"></i>
                        </button>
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

export default RemainingMoneyCard;
