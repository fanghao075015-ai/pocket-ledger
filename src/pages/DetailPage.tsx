import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, type FC } from 'react';
import { useLocation } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { supabase } from '../supabase/client';
import type { Database } from '../supabase/types';

import { toUTCISOString, sortRanking, excludeVirtual, calculateDailyStats, getDayStartISO, getDayEndISO, getMonthStartISO, getMonthEndISO, getTodayStartISO, getTodayEndISO } from '../utils/dateUtils';
import EditModal from '../components/EditModal';
import RemainingMoneyCard from '../components/RemainingMoneyCard';
import PostSalaryCard from '../components/PostSalaryCard';
import BalanceChangeCard from '../components/BalanceChangeCard';
import DateRangePicker from '../components/DateRangePicker';
import BarChart, { PASTEL_COLORS } from '../components/BarChart';
import RankingList from '../components/RankingList';
import TransactionList from '../components/TransactionList';
import SortControls from '../components/SortControls';
import { sortItems, TRANSACTION_SORT_ACCESSORS, type SortState } from '../utils/sortItems';
import {
  fetchExpenseTypes,
  fetchIncomeTypes,
  fetchStatsAggregate,
  fetchTransactions as fetchTransactionsService,
  fetchSummaryFallback,
  invalidateTransactionCache,
  invalidateLocalStorage,
  deleteTransaction as deleteTransactionFromDB,
  insertTransaction,
  computeLatestEstimatedRemaining,
  getFirstPageTransactionsSnapshot,
  refreshLastExpenseState,
  resolveTransactionTypeName,
  fetchWithdrawalSourceRecord,  fetchLatestRemainingSubmittedAt,
  fetchExpenseTypeName,
  prefetchAdjacentTransactions,
  buildTransactionParamsKey,
  subscribeStatsAggregate,
  getLocalTransactions,
  normalizeAmountKeyword,
  matchAmountKeyword,
  type StatsAggregateResult,
} from '../services/dataService';
import { useExactPeriodView } from '../hooks/useExactPeriodView';
import {
  appStore,
} from '../services/appStore';
import { VIRTUAL_WITHDRAWAL_TYPE_ID, VIRTUAL_WITHDRAWAL_TYPE_NAME } from '../types';
import { markGithubBackupDirty } from '../services/githubBackupService';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];
/** 统计页堆叠卡片标识 */
type StackCardKey = 'summary' | 'salary' | 'balance';

// ==================== 类型定义 ====================
interface DetailPageProps {
  defaultTab?: 'statistics' | 'detail';
}

// ==================== 辅助函数 ====================
/**
 * 获取交易类型的显示名称
 */
const getTypeName = (t: Transaction, expenseTypes: ExpenseType[], incomeTypes: IncomeType[]): string => {
  const typeMap = t.transaction_type === 'expense' ? expenseTypes : incomeTypes;
  return resolveTransactionTypeName(t, id => typeMap.find(tp => tp.id === id)?.name);
};

/**
 * 格式化金额显示
 */
const formatAmount = (amount: number, transactionType: string): string => {
  const prefix = transactionType === 'expense' ? '-' : '+';
  return `${prefix}¥${Math.abs(amount).toFixed(2)}`;
};

/**
 * 清理时间字符串中的双T格式
 */
const cleanTimeFormat = (time: string): string => {
  const match = time.match(/^(\d{4}-\d{2}-\d{2})T/);
  if (!match) return time;
  const datePart = match[1];
  const remaining = time.substring(match[0].length);
  if (remaining.includes('T')) {
    return `${datePart}${remaining.substring(remaining.indexOf('T') + 1)}`;
  }
  return time;
};

// ==================== 主组件 ====================
const DetailPage: React.FC<DetailPageProps> = ({ defaultTab = 'statistics' }) => {
  const location = useLocation();

  // ---------- 路由与标签页状态 ----------
  // 初始值直接由 pathname 派生，避免「先渲染 statistics 一帧再切到 detail」的闪烁
  const initialTab: 'statistics' | 'detail' =
    typeof window !== 'undefined' && window.location.hash.startsWith('#/detail')
      ? 'detail'
      : defaultTab;
  const [activeTab, setActiveTab] = useState<'statistics' | 'detail'>(initialTab);

  useEffect(() => {
    const targetTab = location.pathname === '/detail' ? 'detail' : 'statistics';
    if (activeTab !== targetTab) {
      setActiveTab(targetTab);
    }
  }, [location.pathname]);

  // ---------- 下拉菜单状态 ----------
  const [showTypeDropdown, setShowTypeDropdown] = useState(false);
  const [showExpenseSubmenu, setShowExpenseSubmenu] = useState(false);
  const [showIncomeSubmenu, setShowIncomeSubmenu] = useState(false);
  const [showAmountDropdown, setShowAmountDropdown] = useState(false);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.type-dropdown-container') && !target.closest('.amount-dropdown-container')) {
        setShowTypeDropdown(false);
        setShowExpenseSubmenu(false);
        setShowIncomeSubmenu(false);
        setShowAmountDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // ---------- 筛选条件状态(从 localStorage 恢复) ----------
  const loadFiltersFromStorage = (): {
    treeFilter: string;
    startDate: string;
    endDate: string;
    filterPaymentType: 'all' | 'cash' | 'nonCash';
    activeSearchKeyword: string;
    filterAmountMode: 'none' | 'eq';
    filterAmountMin: string;
    filterAmountMax: string;
  } => {
    try {
      // 旧版本把筛选存在 localStorage（跨会话持久），迁移到 sessionStorage 后
      // 一次性搬运旧值并清除残留，避免升级后首次打开仍被上次会话的筛选复活。
      const legacy = localStorage.getItem('detailPageFilters');
      if (legacy && !sessionStorage.getItem('detailPageFilters')) {
        sessionStorage.setItem('detailPageFilters', legacy);
      }
      if (legacy) localStorage.removeItem('detailPageFilters');

      const stored = sessionStorage.getItem('detailPageFilters');
      if (stored) {
        const parsed = JSON.parse(stored);
        return {
          treeFilter: parsed.treeFilter || 'all',
          startDate: parsed.startDate || '',
          endDate: parsed.endDate || '',
          filterPaymentType: parsed.filterPaymentType || 'all',
          activeSearchKeyword: parsed.activeSearchKeyword || '',
          // 会话内恢复用户上次选择的金额模式；空值兜底为「不限」（'none'），
          // 历史版本遗留的 gte/lte/between 一律归一到 'none'（金额筛选仅保留模糊等于）
          filterAmountMode: parsed.filterAmountMode === 'eq' ? 'eq' : 'none',
          filterAmountMin: parsed.filterAmountMin || '',
          filterAmountMax: parsed.filterAmountMax || '',
        };
      }
    } catch (e) {
      console.error('读取筛选缓存失败:', e);
    }
    return {
      treeFilter: 'all',
      startDate: '',
      endDate: '',
      filterPaymentType: 'all',
      activeSearchKeyword: '',
      // 默认「不限」：'eq' 会让冷启动查询带上 amountFilterMode:'eq'，
      // 既不是默认视图（isDefaultQuery 判 false、不落盘），也与首帧快照语义不符
      filterAmountMode: 'none',
      filterAmountMin: '',
      filterAmountMax: '',
    };
  };

  const savedFilters = loadFiltersFromStorage();
  const filterParamsRef = useRef({
    startDate: savedFilters.startDate,
    endDate: savedFilters.endDate,
    treeFilter: savedFilters.treeFilter,
    filterPaymentType: savedFilters.filterPaymentType,
    activeSearchKeyword: savedFilters.activeSearchKeyword,
    filterAmountMode: savedFilters.filterAmountMode,
    filterAmountMin: savedFilters.filterAmountMin,
    filterAmountMax: savedFilters.filterAmountMax
  });
  const [searchKeyword, setSearchKeyword] = useState('');
  const [activeSearchKeyword, setActiveSearchKeyword] = useState(savedFilters.activeSearchKeyword);
  const [startDate, setStartDate] = useState(savedFilters.startDate);
  const [endDate, setEndDate] = useState(savedFilters.endDate);
  const [filterPaymentType, setFilterPaymentType] = useState<'all' | 'cash' | 'nonCash'>(savedFilters.filterPaymentType);
  const [filterAmountMode, setFilterAmountMode] = useState<'none' | 'eq'>(savedFilters.filterAmountMode);
  const [filterAmountMin, setFilterAmountMin] = useState<string>(savedFilters.filterAmountMin);
  const [filterAmountMax, setFilterAmountMax] = useState<string>(savedFilters.filterAmountMax);
  const [treeFilter, setTreeFilter] = useState<string>(savedFilters.treeFilter);

  // 筛选条件变化时同步到 sessionStorage：
  // 同一标签页内（含切 Tab、刷新）保留；关闭应用重开即销毁，回到默认筛选。
  useEffect(() => {
    try {
      const filtersToSave = {
        treeFilter,
        startDate,
        endDate,
        filterPaymentType,
        activeSearchKeyword,
        filterAmountMode,
        filterAmountMin,
        filterAmountMax,
      };
      sessionStorage.setItem('detailPageFilters', JSON.stringify(filtersToSave));
    } catch (e) {
      console.error('保存筛选缓存失败:', e);
    }
  }, [treeFilter, startDate, endDate, filterPaymentType, activeSearchKeyword, filterAmountMode, filterAmountMin, filterAmountMax]);

  // ---------- 交易列表状态 ----------
  // 冷启动首帧同步读 localStorage「默认视图第一页」快照：
  // 磁盘上本来就有上次会话的结果（fetchTransactions 对默认查询做了持久化），
  // 原先只是没赶在首帧读它 —— 先出数、网络回来再静默校准，消除首次进明细页的加载感。
  const firstPageSnapshotRef = useRef<{ data: Transaction[]; count: number } | null>(null);
  if (firstPageSnapshotRef.current === null) {
    firstPageSnapshotRef.current = getFirstPageTransactionsSnapshot() || { data: [], count: -1 };
  }
  const hasColdStartSnapshot = firstPageSnapshotRef.current.data.length > 0;
  const [transactions, setTransactions] = useState<Transaction[]>(
    () => firstPageSnapshotRef.current!.data
  );
  const [isLoadingTransactions, setIsLoadingTransactions] = useState(!hasColdStartSnapshot);
  const [transactionPage, setTransactionPage] = useState(0);
  const [totalTransactionCount, setTotalTransactionCount] = useState(
    () => Math.max(0, firstPageSnapshotRef.current!.count)
  );
  // ⚠️ 这个值是「跨文件契约」，不是纯 UI 常量：dataService.getFirstPageTransactionsSnapshot()
  //   的冷启动快照精确键、App.tsx 预热的 listParamsKey 都各自复刻了一份字面量。
  //   改动此处必须同步那两处，否则 paramsKey 永不相等 → 双层缓存全部短路失效（本项目踩过两次）。
  const TRANSACTIONS_PER_PAGE = 5;

  // 分页栏布局：底部安全区 40px + 导航栏 73px，分页栏自身高度约 49px
  const PAGINATION_BAR_BOTTOM = 113;
  const PAGINATION_BAR_HEIGHT = 49;
  // 外层滚动容器（flex-1 overflow-y-auto）：承载可视高，卡片等高的推导基准
  const detailListRef = useRef<HTMLDivElement>(null);
  const paginationRef = useRef({ page: 0, hasMore: true, loadingMore: false });

  // 卡片固定高度：写死避免动态测量在冷启动/Tab切换/视口变化时的竞态问题。
  // 5 张卡片 × 108px + 4 个间距 × 12px = 588px，适配主流手机视口。
  const CARD_GAP = 12;
  const CARD_FIXED_H = 108;

  // 用 JS 实测视口高度替代 CSS 100dvh：Meoo 预览环境（iframe/webview）中 dvh
  // 可能不等于实际可见视口高度，导致外层容器偏矮或偏矮 → 卡片推导高度失真。
  // window.innerHeight 在所有环境下都返回真实视口像素。
  const [viewportHeight, setViewportHeight] = useState(
    typeof window !== 'undefined' ? window.innerHeight : 800
  );
  useEffect(() => {
    const onResize = () => setViewportHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    const vv = window.visualViewport;
    if (vv) vv.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (vv) vv.removeEventListener('resize', onResize);
    };
  }, []);

  // ---------- 统计页卡片堆叠（扑克牌式） ----------
  // 三张卡片叠成一摞：数组顺序 = 从最外层（完整展开）到最里层（只露标题行）。
  // 点击被压住的任意一张 → 它翻到最外层，其余保持原有先后顺序（不整体轮转，
  // 否则点一次三张卡同时换位，用户会找不到自己刚看的那张）。
  const STACK_CARDS: StackCardKey[] = ['summary', 'salary', 'balance'];
  const [stackOrder, setStackOrder] = useState<StackCardKey[]>(STACK_CARDS);
  const bringStackCardToTop = (key: StackCardKey) =>
    setStackOrder(prev => [key, ...prev.filter(k => k !== key)]);
  // 层级：0 = 最里层（贴 y=0），数字越大越靠外
  const stackLayerOf = (key: StackCardKey) => stackOrder.length - 1 - stackOrder.indexOf(key);
  const stackRef = useRef<HTMLDivElement>(null);
  // 柱状图 framer-motion 展开动画结束后自增，强制 measure() 再跑一次。
  // 根因：isChartOpen 变化时 effect 同步 measure() 读到的是 height:0 的动画起始态，
  // 容器被写成收起态高度；RO 虽观察内容层，但动画末帧与 rAF 合并时序不稳，
  // 偶发停在偏矮值 → 绝对定位卡片溢出容器、底部内容拉到底仍显示不全。
  const [stackMeasureTick, setStackMeasureTick] = useState(0);

  // 下移量与容器高度都按 DOM 实测：--stack-offset = 底部卡片「上内边距 + 标题行高度 + 标题行下边距」，
  // 容器高度 = offset + 顶部卡片高度（绝对定位卡片脱离文档流，必须手动撑高）。
  // 用 layout effect 保证在浏览器绘制前完成测量，避免首帧出现裁切；ResizeObserver 负责后续内容变化。
  //
  // ⚠️ ResizeObserver loop 防护（曾报 "loop completed with undelivered notifications"）：
  // measure() 会写回尺寸（container.style.height、摘/加 clipped class 改变卡片高度），
  // 而写回的正是「被自己观察的节点」。若在 RO 回调里同步改尺寸，浏览器在同一投递周期内
  // 又观察到新尺寸 → 再回调 → 再改，循环到深度上限后抛错。两条硬约束：
  //   ① 只观察「不会被 measure() 改写尺寸」的内容节点：卡片根与容器本身都不进观察集
  //      （它们的高度正是 measure 的输出），只观察卡片内部的真实内容层。
  //   ② RO 回调不直接执行 measure，而是 rAF 推到下一个渲染帧，跳出当前投递周期。
  //      注意 rAF 在隐藏 iframe 里会被节流，所以 React 依赖变化时仍同步 measure 一次，
  //      保证首帧就有正确裁切（不依赖 rAF）。
  // 观察器绑定：容器节点变化（骨架屏 ↔ 真卡片、切换视图重挂载）时重建
  const stackBindRef = useRef<{ el: HTMLElement; ro: ResizeObserver; mo: MutationObserver } | null>(null);

  useLayoutEffect(() => {
    // ⚠️ 这里故意不挂依赖数组，每次 render 后都同步测一次。
    // 原因：切换「本月小结 / 今日小结」时整块卡片会先卸载（骨架屏）再挂载新节点，
    // 依赖数组里的值（viewMode 等）在卸载后不再变化 → effect 不会重跑 →
    // 新容器永远等不到测高，style.height 与 --stack-offset 保持为空、裁切失效，
    // 观感就是「短卡片压着长卡片，长卡片整条尾巴从下面露出来」。
    // 每次 render 重跑的代价可忽略：读取 + 仅在数值变化时写 style。
    const teardown = () => {
      stackBindRef.current?.ro.disconnect();
      stackBindRef.current?.mo.disconnect();
      stackBindRef.current = null;
    };

    if (activeTab !== 'statistics') {
      teardown();
      return;
    }
    const container = stackRef.current;
    if (!container || container.querySelectorAll('.card-stack-item').length < 2) {
      // 骨架屏阶段容器还不存在/不完整：直接返回，下一次 render 会再来一次
      return;
    }

    const measure = (el: HTMLElement) => {
      // 支持任意张卡片（目前 3 张：本月小结 / 发薪后支出 / 余额变化）。
      // 层级来自 JS 写在卡片上的 --stack-layer：0 = 最里层（贴 y=0，只露标题行），
      // maxLayer = 最外层（完整展开，压在其余卡片之上）。
      const cards = Array.from(el.querySelectorAll<HTMLElement>('.card-stack-item')).map((node) => ({
        node,
        layer: parseInt(getComputedStyle(node).getPropertyValue('--stack-layer'), 10) || 0,
      }));
      if (cards.length < 2) return;
      const topCard = cards.reduce((a, b) => (b.layer > a.layer ? b : a));
      if (!topCard) return;
      const covered = cards.filter((c) => c !== topCard);
      const maxLayer = topCard.layer;

      // 每层露出的高度 = 该卡片「上内边距 + 标题行高度 + 标题行下边距」。
      // 三张卡片标题行结构一致、实测高度基本相同；取最大值是为了兜住字体回退等
      // 个别卡稍高的情况 —— 取小了会把某个标题行从中间切断。
      let offset = 0;
      cards.forEach(({ node }) => {
        const header = node.firstElementChild as HTMLElement | null;
        if (!header) return;
        const padTop = parseFloat(getComputedStyle(node).paddingTop) || 0;
        const headerGap = parseFloat(getComputedStyle(header).marginBottom) || 0;
        offset = Math.max(offset, Math.round(padTop + header.offsetHeight + headerGap));
      });
      if (offset <= 0) return;
      el.style.setProperty('--stack-offset', `${offset}px`);

      // 容器高度 = 最外层卡片的下移量 + 它自身高度。
      // （绝对定位卡片脱离文档流，必须手动撑高，否则容器高度为 0。）
      const topSpan = maxLayer * offset + topCard.node.offsetHeight;
      // 仅在数值真正变化时写 style，避免无谓的尺寸写入触发额外观察
      const nextHeight = `${topSpan}px`;
      if (el.style.height !== nextHeight) {
        // ⚠️ .card-stack 带 transition:height 0.5s。JS 写入新高度会走这段缓动，
        // 而柱状图 framer-motion 动画结束触发本次重测后，内容层已稳定、RO 不再回调，
        // 没有第二次 measure 来"追平"——容器就永久停在缓动中途读到的偏矮快照上，
        // 表现为排行榜最后一行被底部导航栏切掉半截。故写入前临时关掉 height 过渡，
        // 写完强制回流读取一次再恢复，保证测高写入是瞬时的、不拖尾。
        el.style.transition = 'none';
        el.style.height = nextHeight;
        void el.offsetHeight; // 强制同步布局，让上面的 height 立即生效
        el.style.removeProperty('transition');
      }

      // 被压住的卡片只要比自己可见区域（容器底线以上）更高，多出来的「尾巴」就会
      // 从最外层卡片下方露出来。解法：逐卡限高（各按自己的层级扣除下移量），
      // 由 CSS 在可见框底部叠渐隐遮罩。
      // ⚠️ 绝不能给 .card-stack 容器加 overflow:hidden —— 那会把最外层卡片的圆角外沿
      // 与四边投影一起切断，观感就是"左右也被裁了"。
      // 自然高度必须临时摘掉 max-height 才能量到（scrollHeight 会被 max-height 截断）。
      // 摘/戴 class 会改变卡片自身高度，因此 clipped class 只在状态真的翻转时才动，
      // 且卡片根本不在观察集里 —— 不会自激。
      let anyClipped = false;
      covered.forEach(({ node, layer }) => {
        const wasClipped = node.classList.contains('card-stack-clipped');
        if (wasClipped) node.classList.remove('card-stack-clipped');
        const naturalH = node.offsetHeight;
        // 该卡片自身从 y = layer×offset 起画，可见下界就是容器底线 topSpan
        const clip = topSpan - layer * offset;
        const shouldClip = naturalH > clip + 1;
        if (shouldClip) {
          anyClipped = true;
          const nextClip = `${clip}px`;
          if (node.style.getPropertyValue('--stack-clip') !== nextClip) {
            node.style.setProperty('--stack-clip', nextClip);
          }
          node.classList.add('card-stack-clipped');
        } else if (wasClipped) {
          node.style.removeProperty('--stack-clip');
        }
      });
      // 承接带是容器的兄弟节点，靠容器上的这个标记控制显隐
      el.classList.toggle('card-stack-fading', anyClipped);
    };

    let rafId = 0;
    const scheduleMeasure = () => {
      // 合并同一帧内的多次尺寸变化，并跳出 RO 当前投递周期
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const el = stackRef.current;
        if (el) measure(el);
      });
    };

    // 容器节点变了（重新挂载）才重建观察器
    if (stackBindRef.current?.el !== container) {
      teardown();
      const ro = new ResizeObserver(scheduleMeasure);
      // 数据到达后分类/排行榜行是「整块新增」的子节点，既不在 RO 观察集里、
      // 也不改变已观察节点的高度，只靠 RO 会漏掉这类变化 → 再挂结构观察兜底。
      // ⚠️ 只监听 childList/characterData，绝不监听 attributes——
      // measure() 自己就在写 class 与 style，监听 attributes 必然自激成环。
      const mo = new MutationObserver(scheduleMeasure);
      mo.observe(container, { childList: true, subtree: true, characterData: true });
      stackBindRef.current = { el: container, ro, mo };
    }

    // 每次 render 刷新 RO 观察集：只观察卡片内部的真实内容层。
    // 卡片根与容器本身的高度正是 measure() 的输出，放进观察集等于自己改自己。
    const ro = stackBindRef.current.ro;
    ro.disconnect();
    container.querySelectorAll<HTMLElement>('.card-stack-item > *').forEach(node => ro.observe(node));

    // 依赖变化/重挂载后立即同步测一次，保证首帧就正确（不等 rAF）
    measure(container);
  });

  // 组件卸载时断开观察器
  useEffect(() => () => {
    stackBindRef.current?.ro.disconnect();
    stackBindRef.current?.mo.disconnect();
    stackBindRef.current = null;
  }, []);

  const handleStackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // 命中可交互元素：只有它确实属于「顶部卡片」时才放行其自身行为、不触发切换。
    // 底部卡片的子元素已在 CSS 里设了 pointer-events: none，正常不会走到这里；
    // 这层判断是兜底，防止被压住的卡片里的按钮仍能被点着。
    const interactive = target.closest('button, a, input, select, textarea, label');
    if (interactive && !interactive.closest('.card-stack-top')) return;
    // 由容器代劳判断落点：用几何位置确定命中的是哪张卡片。
    // （不能靠 e.target.closest('[data-card]') —— 卡片内容禁用 pointer-events 后，
    // 事件目标会退到 .card-stack 容器本身，closest 永远找不到卡片节点。）
    const stack = stackRef.current;
    if (!stack) return;
    const x = e.clientX;
    const y = e.clientY;
    // 按层级从「最外层」到「最里层」逐张判定落点：最外层压在上面，命中优先。
    // 每个卡片都是绝对定位、各自下移 layer×offset，所以几何矩形不会互相抢错。
    const cards = Array.from(stack.querySelectorAll<HTMLElement>('[data-card]')).map((node) => ({
      key: node.getAttribute('data-card') as StackCardKey,
      layer: parseInt(getComputedStyle(node).getPropertyValue('--stack-layer'), 10) || 0,
      node,
    })).sort((a, b) => b.layer - a.layer);
    if (cards.length === 0) return;
    const hit = cards.find(({ node }) => {
      const r = node.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    if (!hit) return;
    // 点最外层卡片不做任何操作；点到被压住的任意一张，就把它翻到最外层
    if (hit.layer === cards[0].layer) return;
    bringStackCardToTop(hit.key);
  };

  // 分页栏固定在底部后，翻页时把列表滚回顶部，避免停留在上一页的滚动位置
  useEffect(() => {
    if (detailListRef.current) detailListRef.current.scrollTop = 0;
  }, [transactionPage]);

  // 用于无感刷新：保存上一次的数据，在加载期间显示旧数据
  const previousTransactionsRef = useRef<Transaction[]>([]);

  // ---------- 编辑与删除状态 ----------
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  // ---------- 类型数据状态 ----------
  const [expenseTypes, setExpenseTypes] = useState<ExpenseType[]>([]);
  const [incomeTypes, setIncomeTypes] = useState<IncomeType[]>([]);

  // ---------- 统计数据状态 ----------
  const [totalCash, setTotalCash] = useState(0);
  const [totalNonCash, setTotalNonCash] = useState(0);
  const [totalIncome, setTotalIncome] = useState(0);
  // 本月小结加载状态：区分「加载中 / 已出数 / 失败」，避免失败时静默停在 ¥0
  const [summaryStatus, setSummaryStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [summaryError, setSummaryError] = useState<string | null>(null);
  // 竞态防护：只允许最后一次请求的结果落到 state
  const summaryRequestIdRef = useRef(0);
  const [expenseRanking, setExpenseRanking] = useState<any[]>([]);
  const [dailyExpenseRanking, setDailyExpenseRanking] = useState<any[]>([]);
  const [rankingSortBy, setRankingSortBy] = useState<'total' | 'cash' | 'nonCash'>('total');
  const [isRankingExpanded, setIsRankingExpanded] = useState(false);

  // ---------- 骨架屏：统计数据加载中时替代真实内容 ----------
  const showStatsSkeleton = summaryStatus !== 'ready' && summaryStatus !== 'error';

  // ---------- 图表状态 ----------
  const [selectedChartDate, setSelectedChartDate] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'monthly' | 'daily'>('monthly');
  const [isChartOpen, setIsChartOpen] = useState(false);
  const [chartStartDate, setChartStartDate] = useState<string>(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    return `${year}-${month}-01`;
  });
  const [chartEndDate, setChartEndDate] = useState<string>(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  });
  const [chartData, setChartData] = useState<{ date: string; cash: number; nonCash: number }[]>([]);

  // ---------- 本期视图（由「预计剩余金额 → 历史记录」点击注入的临时视角）----------
  // 状态、拉数、排序重排、标签文案与下钻边界全部收口在 useExactPeriodView，
  // 本文件只消费返回值 —— 避免同一套判定散落在渲染层各处导致漏改（曾因此出现
  // 「顶部 ¥105、点开明细只有 ¥100.5」的金额对不上）。
  const exact = useExactPeriodView({
    rankingSortBy,
    // 弹窗关闭后必须把被压住的本月小结卡片翻到顶层，否则观感即「点了没反应」
    onActiveChange: (active) => {
      if (active) bringStackCardToTop('summary');
    },
    // 退出后交回日粒度链路：清空选中日 + 重取图表与本月小结数字
    onExit: () => {
      setSelectedChartDate(null);
      fetchChartData();
      fetchSummaryData();
    },
    onError: setSummaryError,
  });

  // ---------- 详情弹窗状态 ----------
  const [detailModal, setDetailModal] = useState<{
    isOpen: boolean;
    title: string;
    transactions: Transaction[];
  }>({ isOpen: false, title: '', transactions: [] });
  const [detailSort, setDetailSort] = useState<SortState>({ field: 'time', direction: 'desc' });
  // 明细弹窗内列表的滚动容器：排序变化后需把滚动位置重置回顶部，
  // 否则重排后视口仍停在旧偏移处，用户看到的是"换了排序但内容没变"的错觉。
  const detailModalListRef = useRef<HTMLDivElement>(null);

  // 弹窗每次打开都回到默认排序（时间降序），与后端查询口径保持一致
  useEffect(() => {
    if (detailModal.isOpen) setDetailSort({ field: 'time', direction: 'desc' });
  }, [detailModal.isOpen, detailModal.title]);

  const sortedDetailTransactions = useMemo(
    () => sortItems(detailModal.transactions, detailSort, TRANSACTION_SORT_ACCESSORS),
    [detailModal.transactions, detailSort]
  );

  // 排序项/升降序变化 → 列表重排，滚动位置自动回到顶部
  useEffect(() => {
    console.log('[明细弹窗] 排序变化，重置滚动到顶部', detailSort);
    if (detailModalListRef.current) detailModalListRef.current.scrollTop = 0;
  }, [detailSort.field, detailSort.direction]);

  // ==================== 事件处理函数 ====================

  /**
   * 显示交易明细弹窗
   */
  const handleShowDetail = async (categoryId: number, type: 'cash' | 'nonCash' | 'total', customStartTime?: string, customEndTime?: string) => {
    const now = new Date();

    let startTimeStr: string, endTimeStr: string;

    if (customStartTime && customEndTime) {
      const cleanedStart = cleanTimeFormat(customStartTime);
      const cleanedEnd = cleanTimeFormat(customEndTime);

      // 检测是否已是本地时间格式（含 T 但不含 Z）
      // 数据库 transaction_time 是 timestamp without time zone（本地时间）
      // 排行榜传入的本地时间字符串应直接使用，不做 UTC 转换
      const isLocalFormat = (s: string) => s.includes('T') && !s.endsWith('Z');

      if (isLocalFormat(cleanedStart) && isLocalFormat(cleanedEnd)) {
        startTimeStr = cleanedStart;
        endTimeStr = cleanedEnd;
      } else {
        const startLocal = new Date(cleanedStart);
        const endLocal = new Date(cleanedEnd);
        startTimeStr = toUTCISOString(startLocal);
        endTimeStr = toUTCISOString(endLocal);
      }
    } else if (selectedChartDate) {
      startTimeStr = getDayStartISO(selectedChartDate);
      endTimeStr = getDayEndISO(selectedChartDate);
    } else {
      startTimeStr = getMonthStartISO();
      endTimeStr = getMonthEndISO();
    }

    // 云端数据库已退役：本地流水过滤（口径与原查询一致）
    const periodTransactions = (await getLocalTransactions()).filter((t: any) => {
      const ms = new Date(t.transaction_time).getTime();
      return t.transaction_type === 'expense' && t.category_id === categoryId
        && ms >= new Date(startTimeStr).getTime() && ms < new Date(endTimeStr).getTime();
    }).sort((a: any, b: any) => new Date(b.transaction_time).getTime() - new Date(a.transaction_time).getTime());

    let filtered = periodTransactions || [];
    filtered = excludeVirtual(filtered);

    if (type === 'cash') {
      filtered = filtered.filter(t => !t.is_non_cash);
    } else if (type === 'nonCash') {
      filtered = filtered.filter(t => t.is_non_cash);
    }

    const typeName = expenseTypes.find(et => et.id === categoryId)?.name || '未知类型';
    const typeLabel = type === 'cash' ? '现金' : type === 'nonCash' ? '非现金' : '总金额';

    setDetailModal({
      isOpen: true,
      title: `${typeName} - ${typeLabel}`,
      transactions: filtered
    });
  };

  const handleShowIncomeDetail = async () => {
    let startTimeStr: string, endTimeStr: string;
    let title: string;

    if (viewMode === 'daily') {
      startTimeStr = getTodayStartISO();
      endTimeStr = getTodayEndISO();
      title = '今日收入明细';
    } else {
      startTimeStr = getMonthStartISO();
      endTimeStr = getMonthEndISO();
      title = '当月收入明细';
    }

    // 云端数据库已退役：本地流水过滤（区间内全部收入，倒序）
    const incomeTransactions = (await getLocalTransactions()).filter((t: any) => {
      const ms = new Date(t.transaction_time).getTime();
      return t.transaction_type === 'income'
        && ms >= new Date(startTimeStr).getTime() && ms <= new Date(endTimeStr).getTime();
    }).sort((a: any, b: any) => new Date(b.transaction_time).getTime() - new Date(a.transaction_time).getTime());

    let filtered = excludeVirtual(incomeTransactions || []);

    setDetailModal({
      isOpen: true,
      title,
      transactions: filtered
    });
  };

  const handleShowIncomeDetailInRange = async (startTimeStr: string, endTimeStr: string, title: string = '收入明细', includeWithdrawal: boolean = false) => {
    // 区间收入明细：包含全部收入记录（含当期工资），不做类型排除。
    // includeWithdrawal 仅由「本期精确区间」视图传入 —— 「消费撤回」(is_virtual) 是删除
    // 现金支出后生成的对冲收入，本期视图要还原真实资金流所以必须计入；
    // 本月小结等原有口径保持排除（.eq('is_virtual', false)），否则既有统计凭空变大。
    // 云端数据库已退役：本地流水过滤（口径与原查询一致）
    const startMs = new Date(startTimeStr).getTime();
    const endMs = new Date(endTimeStr).getTime();
    const incomeTransactions = (await getLocalTransactions()).filter((t: any) => {
      const ms = new Date(t.transaction_time).getTime();
      if (t.transaction_type !== 'income') return false;
      if (ms < startMs || ms >= endMs) return false;
      if (!includeWithdrawal && t.is_virtual) return false;
      return true;
    }).sort((a: any, b: any) => new Date(b.transaction_time).getTime() - new Date(a.transaction_time).getTime());

    const filtered = incomeTransactions || [];
    const withdrawalCount = filtered.filter((t: any) => t.is_virtual).length;

    console.log('[DetailPage] 区间收入明细（含当期工资）', { title, startTimeStr, endTimeStr, includeWithdrawal, count: filtered.length, withdrawalCount });

    setDetailModal({
      isOpen: true,
      title,
      transactions: filtered
    });
  };

  // ==================== 数据加载逻辑 ====================

  const isInitializedRef = useRef(false);

  /**
   * 初始化加载类型数据和统计数据（全部并行）
   */
  useEffect(() => {
    const loadData = async () => {
      try {
        // 构建统计参数（与 fetchSummaryData 共享逻辑，确保缓存 paramsKey 一致）
        let paramsStartDate: string | undefined;
        let paramsEndDate: string | undefined;
        if (viewMode === 'daily') {
          const now = new Date();
          const year = now.getFullYear();
          const month = String(now.getMonth() + 1).padStart(2, '0');
          const day = String(now.getDate()).padStart(2, '0');
          paramsStartDate = `${year}-${month}-${day}`;
          paramsEndDate = `${year}-${month}-${day}`;
        } else {
          paramsStartDate = chartStartDate || undefined;
          paramsEndDate = chartEndDate || undefined;
        }

        console.log('[loadData] 统计参数:', { viewMode, paramsStartDate, paramsEndDate });

        // ========== 先同步读 Store 快照立即出数 ==========
        if (appStore.hasData('stats')) {
          const statsData = appStore.getSlice('stats').data;
          setTotalIncome(statsData.income || 0);
          setTotalCash(statsData.cashExpense || 0);
          setTotalNonCash(statsData.nonCashExpense || 0);
          setDailyExpenseRanking(statsData.dailyRanking || []);
          setExpenseRanking(statsData.ranking || []);
          setSummaryStatus('ready');
          setSummaryError(null);
        }
        if (appStore.hasData('types')) {
          const typesData = appStore.getSlice('types').data;
          setExpenseTypes(typesData.expense);
          setIncomeTypes(typesData.income);
        }
        // 已有数据可直接渲染，不必等网络
        isInitializedRef.current = true;

        // ========== 再按需静默刷新 ==========
        // paramsKey 字段集合与取值必须与 buildStatsParams() 完全一致，否则缓存永不命中
        const paramsKey = JSON.stringify({
          viewMode,
          selectedDate: undefined,
          startDate: paramsStartDate,
          endDate: paramsEndDate,
        });
        // 首挂即登记当前 paramsKey，让统计广播在预热/后台刷新完成时能回填本页
        statsParamsKeyRef.current = paramsKey;

        // ========== 交易列表先入队，不等 types/stats 回来 ==========
        // 列表参数与 types/stats 互不依赖，原先放在 await 之后等于白等一次网络往返。
        // 注意：这里只是「提前入队」而非「并发出网」—— requestQueue 的 isProcessing
        // 单锁 + minInterval 250ms 保证同一时刻仍只有 1 个请求在飞，不会触发平台限流。
        if (activeTab === 'detail') {
          setTransactionPage(0);
          fetchTransactions();
        }

        // 并行获取类型数据和统计数据。
        // 切页回来时 Store 已有同参数快照 → loadStats/loadTypes 同步 resolve、不发请求；
        // 因此这里不再无条件 setSummaryStatus('loading')，避免首帧闪 loading。
        const [typesResult, statsResult] = await Promise.all([
          appStore.loadTypes(async () => {
            const [expenseTypesData, incomeTypesData] = await Promise.all([
              fetchExpenseTypes(),
              fetchIncomeTypes(),
            ]);
            return { expense: expenseTypesData, income: incomeTypesData };
          }),
          appStore.loadStats(paramsKey, async () => {
            const result = await fetchStatsAggregate({
              viewMode,
              selectedDate: undefined,
              startDate: paramsStartDate,
              endDate: paramsEndDate,
            });
            if (!result) throw new Error('统计接口返回空结果');
            return {
              income: result.income || 0,
              cashExpense: result.cashExpense || 0,
              nonCashExpense: result.nonCashExpense || 0,
              ranking: result.ranking || [],
              dailyRanking: result.dailyRanking || [],
              expenseTypes: result.expenseTypes,
            };
          }, { silent: true }),
        ]);

        // 更新本地 state（即使 Store 已有数据，也确保 state 同步）
        setExpenseTypes(typesResult.expense);
        setIncomeTypes(typesResult.income);
        // 本期视图激活时顶部数字与排行榜由 Hook 的 summary / ranking 驱动，
        // 这里若继续覆盖会把「本期」视图刷成日粒度的旧值。
        if (exact.isCurrent()) {
          exact.retry();
        } else {
          setTotalIncome(statsResult.income || 0);
          setTotalCash(statsResult.cashExpense || 0);
          setTotalNonCash(statsResult.nonCashExpense || 0);
          setDailyExpenseRanking(statsResult.dailyRanking || []);
          setExpenseRanking(statsResult.ranking || []);
          setSummaryStatus('ready');
          setSummaryError(null);
        }
      } catch (error) {
        console.error('统计页初始化加载失败:', error);
        setSummaryStatus('error');
        setSummaryError(error instanceof Error ? error.message : '未知错误');
        isInitializedRef.current = true;
      }
    };
    loadData();
  }, []);

  const summaryDataTimerRef = useRef<NodeJS.Timeout | null>(null);
  const transactionsTimerRef = useRef<NodeJS.Timeout | null>(null);

  const fetchSummaryDataDebounced = useCallback(() => {
    if (summaryDataTimerRef.current) {
      clearTimeout(summaryDataTimerRef.current);
    }
    summaryDataTimerRef.current = setTimeout(() => {
      fetchSummaryData();
    }, 300);
  }, [fetchSummaryData]);

  const fetchTransactionsDebounced = useCallback(() => {
    if (transactionsTimerRef.current) {
      clearTimeout(transactionsTimerRef.current);
    }
    transactionsTimerRef.current = setTimeout(() => {
      // 筛选条件变化时从第0页开始，但保持旧数据展示直到新数据返回
      fetchTransactions(0, false);
    }, 300);
  }, []);

  useEffect(() => {
    if (!isInitializedRef.current) return;
    fetchSummaryData();
  }, [viewMode, selectedChartDate, chartStartDate, chartEndDate]);

  // ==================== 订阅统计聚合广播 ====================
  // 【为什么必须订阅】Tab 常驻显隐下本组件不会重挂载，上面的加载 effect（依赖 []）
  // 只在首挂跑一次；记账页的预热、fetchStatsAggregate 命中 localStorage 后的
  // 「后台静默刷新」算出的新值原先只落了盘、没有任何出口 → 统计页永远停在旧数字。
  // 这与「预计剩余金额」「最近支出占位符」是同一类 bug 的第三次复发，范式统一：
  // dataService 模块级缓存 + subscribe* 广播，组件侧用 ref 读依赖避免反复重挂。
  const statsParamsKeyRef = useRef<string>('');
  useEffect(
    () =>
      subscribeStatsAggregate((result, paramsKey) => {
        if (paramsKey !== statsParamsKeyRef.current) return;
        if (exact.isCurrent()) return; // 本期视图由 Hook 驱动，日粒度链路不得覆盖
        if (!result) {
          // null 的语义是「作废」（请求失败），不是「本月没有数据」。
          // 保留当前已渲染的数字，仅提示可重试 —— 绝不能刷成 ¥0。
          console.warn('[DetailPage] 收到统计作废信号，保留旧值并提示重试', { paramsKey });
          setSummaryStatus('error');
          setSummaryError('统计数据更新失败，请点击重试');
          return;
        }
        console.log('[DetailPage] 收到统计广播，回填最新数字', {
          paramsKey,
          cashExpense: result.cashExpense,
        });
        setTotalIncome(result.income || 0);
        setTotalCash(result.cashExpense || 0);
        setTotalNonCash(result.nonCashExpense || 0);
        setDailyExpenseRanking(result.dailyRanking || []);
        setExpenseRanking(result.ranking || []);
        setSummaryStatus('ready');
        setSummaryError(null);
        if (result.expenseTypes && result.expenseTypes.length > 0) {
          setExpenseTypes(result.expenseTypes);
        }
      }),
    // exact 的 isCurrent 走 ref 语义稳定，不放进依赖以免每次状态变化都退订重订
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  useEffect(() => {
    if (!isInitializedRef.current) return;
    // 同步更新 filterParamsRef，确保 fetchTransactions 能读到最新筛选条件
    filterParamsRef.current = {
      startDate,
      endDate,
      treeFilter,
      filterPaymentType,
      activeSearchKeyword,
      filterAmountMode,
      filterAmountMin,
      filterAmountMax
    };
    console.log('[filterParamsRef] 同步筛选状态:', filterParamsRef.current);
    // 无感刷新：不重置 page，直接获取第0页数据静默替换
    fetchTransactionsDebounced();
  }, [startDate, endDate, treeFilter, filterPaymentType, activeSearchKeyword, filterAmountMode, filterAmountMin, filterAmountMax, fetchTransactionsDebounced]);

  useEffect(() => {
    if (!isInitializedRef.current) return;
    if (activeTab === 'detail') {
      setTransactionPage(0);
      fetchTransactions();
    }
  }, [activeTab]);

  useEffect(() => {
    return () => {
      if (summaryDataTimerRef.current) {
        clearTimeout(summaryDataTimerRef.current);
      }
      if (transactionsTimerRef.current) {
        clearTimeout(transactionsTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (expenseRanking.length > 0) {
      setExpenseRanking(sortRanking(expenseRanking, rankingSortBy));
    }
  }, [rankingSortBy]);

  const fetchTransactions = async (page: number = 0, append: boolean = false) => {
    const {
      startDate: sd,
      endDate: ed,
      treeFilter: tf,
      filterPaymentType: fpt,
      activeSearchKeyword: ask,
      filterAmountMode: fam,
      filterAmountMin: famin,
      filterAmountMax: famax
    } = filterParamsRef.current;

    // 无感刷新策略：
    // 1. 滚动加载更多时显示 loading
    // 2. 已有数据时的筛选刷新：静默替换，不触发 loading（保持旧数据直到新数据返回）
    // 3. 首次加载或数据为空时才显示 loading
    // 冷启动命中 localStorage 快照时 transactions 已非空 → 自动走静默校准分支，不再闪骨架屏
    const isDefaultView = !sd && !ed && !tf && (!fpt || fpt === 'all') && !ask.trim() && (!fam || fam === 'none');
    const shouldShowLoading = append || (page === 0 && transactions.length === 0);
    // 默认视图 + 已有冷启动快照 → Store 侧也走 silent，避免把共享切片打成 loading 态
    const silentRefresh = !append && page === 0 && transactions.length > 0 && isDefaultView;
    console.log('[fetchTransactions] Loading 判断:', {
      append,
      page,
      transactionsLength: transactions.length,
      shouldShowLoading,
      silentRefresh
    });

    if (shouldShowLoading) {
      setIsLoadingTransactions(true);
      if (append) {
        paginationRef.current.loadingMore = true;
      }
    } else {
      console.log('[fetchTransactions] 无感刷新模式 - 保持旧数据展示，不设置 loading');
    }

    try {
      let startTime: string | undefined;
      let endTime: string | undefined;

      if (sd) {
        const start = new Date(sd);
        start.setHours(0, 0, 0, 0);
        startTime = toUTCISOString(start);
      }

      if (ed) {
        const end = new Date(ed);
        end.setHours(23, 59, 59, 999);
        endTime = toUTCISOString(end);
      }

      let typeFilter: 'all' | 'expense' | 'income' | 'virtual' | number | undefined;
      let categoryType: 'expense' | 'income' | undefined;
      if (tf === 'expense') {
        typeFilter = 'expense';
      } else if (tf === 'income') {
        typeFilter = 'income';
      } else if (tf === 'virtual') {
        typeFilter = 'virtual';
      } else if (tf.startsWith('expense:')) {
        typeFilter = parseInt(tf.split(':')[1]);
        categoryType = 'expense';
      } else if (tf.startsWith('income:')) {
        typeFilter = parseInt(tf.split(':')[1]);
        categoryType = 'income';
      }

      let paymentFilter: 'all' | 'cash' | 'nonCash' | undefined;
      if (fpt === 'cash') paymentFilter = 'cash';
      else if (fpt === 'nonCash') paymentFilter = 'nonCash';

      const searchKw = ask.trim() || undefined;

      // 构建金额筛选参数（优先使用 ref 中的值）
      let amountFilterMode: 'none' | 'eq' = fam === 'eq' ? 'eq' : 'none';
      let amountFilterMin: string | undefined = famin;
      let amountFilterMax: string | undefined = famax;

      console.log('[fetchTransactions] 金额筛选状态 (from ref):', {
        fam,
        famin,
        famax,
        amountFilterMode,
        amountFilterMin,
        amountFilterMax
      });

      // service 层请求参数：翻页与预取必须共用同一份，否则 paramsKey 不相等、缓存永不命中
      const serviceParams = {
        startTime,
        endTime,
        typeFilter,
        categoryType,
        paymentFilter,
        searchKeyword: searchKw,
        amountFilterMode,
        amountFilterMin,
        amountFilterMax,
        pageSize: TRANSACTIONS_PER_PAGE,
      };

      // 切片键与 service 层落盘键**同源**：统一由 buildTransactionParamsKey(serviceParams)
      // 生成。⚠️ 原先这里用「UI 筛选态字段」（startDate/treeFilter/filterAmountMode…）
      // 另拼一份 JSON，与 App.tsx 预热用的 {page,pageSize} 永远不相等 → appStore 那个
      // 唯一的 _paramsKey 槽位被两个键来回顶掉，每次切回明细页都判为 keyChanged 重新
      // 拉服务端（get-stats/transactions 429 的放大器之一）。现在三处（本页 / App 预热 /
      // service 落盘 / 冷启动快照）走同一函数同一形态，键天然相等 → 缓存真正生效；
      // 带筛选时该键仍随筛选内容变化，不会串数据。
      const paramsKey = buildTransactionParamsKey({ ...serviceParams, page });

      // append 场景必须强制请求，不能被缓存短路
      const result = await appStore.loadTransactions(
        paramsKey,
        async () => {
          return await fetchTransactionsService({
            ...serviceParams,
            page,
          });
        },
        { silent: !shouldShowLoading || silentRefresh, force: append }
      );

      // Store 命中缓存时 loadTransactions 会同步 resolve（微任务），
      // 此时 filterParamsRef 可能已被后续筛选变更更新 —— 过期响应直接丢弃，
      // 否则会把旧参数的结果覆盖到新列表上。
      const latest = filterParamsRef.current;
      if (
        !append &&
        (latest.startDate !== sd ||
          latest.endDate !== ed ||
          latest.treeFilter !== tf ||
          latest.filterPaymentType !== fpt ||
          latest.activeSearchKeyword !== ask ||
          latest.filterAmountMode !== fam ||
          latest.filterAmountMin !== famin ||
          latest.filterAmountMax !== famax)
      ) {
        console.log('[fetchTransactions] 丢弃过期响应（筛选已变化）');
        return;
      }

      setTotalTransactionCount(result.count);
      if (append) {
        if (result.data && result.data.length > 0) {
          setTransactions(prev => [...prev, ...result.data]);
          const hasMore = (page + 1) * TRANSACTIONS_PER_PAGE < result.count;
          setTransactionPage(page);
          paginationRef.current = { page, hasMore, loadingMore: false };
        } else {
          paginationRef.current = { page, hasMore: false, loadingMore: false };
        }
      } else {
        // 无感刷新：先保存旧数据到 ref，然后设置新数据
        // 这样即使 React 重新渲染，也能保持旧数据显示直到新数据准备好
        if (transactions.length > 0) {
          previousTransactionsRef.current = transactions;
          console.log('[fetchTransactions] 保存旧数据到 ref，数量:', transactions.length);
        }
        setTransactions(result.data);
        const hasMore = (page + 1) * TRANSACTIONS_PER_PAGE < result.count;
        setTransactionPage(page);
        paginationRef.current = { page, hasMore, loadingMore: false };

        // ── 相邻页预取 ──
        // 当前页落位后，把「下一页 / 上一页」塞进 requestQueue 内存缓存（ttl 15s）。
        // 翻页不产生写请求、队列此刻基本空闲，预取的 250ms 出队间隔被提前消耗掉，
        // 用户点「下一页」时直接命中缓存 → 零等待。
        // ⚠️ 参数必须与真实翻页完全同源（serviceParams + page），否则 paramsKey 不等、永不命中；
        // ⚠️ 只在非 append 的整页替换分支触发，且过期响应已被上面 return 拦掉，不会为旧筛选预取。
        if (!append && hasMore) {
          prefetchAdjacentTransactions({ ...serviceParams, page: page + 1 });
        }
        if (!append && page > 0) {
          prefetchAdjacentTransactions({ ...serviceParams, page: page - 1 });
        }
      }
    } catch (error) {
      console.error('Fetch transactions error:', error);
      if (append) {
        paginationRef.current.loadingMore = false;
      }
    } finally {
      setIsLoadingTransactions(false);
      if (!append) {
        paginationRef.current.loadingMore = false;
      }
    }
  };

  // 用 useMemo 缓存类型映射表，避免每次渲染都遍历查找
  // 注意：支出和收入类型的 ID 可能重复，必须用 transaction_type:category_id 作为复合键
  const typeNameMap = useMemo(() => {
    const map = new Map<string, string>();
    expenseTypes.forEach(t => map.set(`expense:${t.id}`, t.name));
    incomeTypes.forEach(t => map.set(`income:${t.id}`, t.name));
    return map;
  }, [expenseTypes, incomeTypes]);

  const getTypeName = useCallback((t: Transaction): string => {
    if (t.is_virtual) {
      return VIRTUAL_WITHDRAWAL_TYPE_NAME;
    }
    const key = `${t.transaction_type}:${t.category_id}`;
    return typeNameMap.get(key) || '其他';
  }, [typeNameMap]);

  const deleteTransaction = async (id: number) => {
    if (!confirm('确定要删除这条记录吗?此操作无法撤销。')) return;
    await confirmDeleteDirect(id);
  };

  // 【撤回生成失败提示】项目无 toast 体系，沿用与「删除失败」同级的 alert 出口。
  // 用 state + effect 而非在 async 函数里直接弹：保证提示出现在 React 提交之后，
  // 且不会因用户连续删多笔而叠加多个弹窗（每次赋值都覆盖上一条）。
  const [withdrawalAlert, setWithdrawalAlert] = useState<string | null>(null);
  useEffect(() => {
    if (withdrawalAlert) {
      alert(withdrawalAlert);
      setWithdrawalAlert(null);
    }
  }, [withdrawalAlert]);

  const confirmDeleteDirect = async (id: number) => {
    // 【乐观 UI】先把记录从列表里移除，网络链路（撤回判定 + 删除 + 派生重算）全部放后台。
    // 原实现把 setTransactions(filter) 排在 await deleteTransactionFromDB 之后，
    // 而前面还串了 2~4 个 supabase 查询（取被删记录、最新剩余金额、类型名等），
    // 每个都要过串行限流队列 —— 用户观感就是「点了删除，数据约 1 秒才消失」。
    // 失败时回滚并提示；成功后再补一条虚拟「消费撤回」收入记录到列表头部。
    const snapshot = transactions;
    const snapshotCount = totalTransactionCount;
    setTransactions(prev => prev.filter(t => t.id !== id));
    setTotalTransactionCount(c => Math.max(0, c - 1));
    console.log('[confirmDeleteDirect] 乐观移除，ID:', id, '剩余展示数:', transactions.length - 1);

    // 撤回生成是否失败：删除本身成功但撤回没生成时，必须明确告知用户，
    // 不能再只 console.error 静默吞掉（旧行为让用户以为功能失效却说不清）。
    let withdrawalFailed = false;

    try {
      // 前置查询走 requestQueue（fetchWithdrawalSourceRecord / fetchLatestRemainingSubmittedAt
      // / fetchExpenseTypeName），不再直连 supabase client 抢限流额度。
      const deletedRecord = await fetchWithdrawalSourceRecord(id);

      if (deletedRecord &&
          deletedRecord.transaction_type === 'expense' &&
          !deletedRecord.is_non_cash &&
          !deletedRecord.is_virtual) {

        try {
          // 检查是否需要生成消费撤回数据：只有当被删除记录的登记时间(transaction_time)早于最新剩余金额登记时间时才生成
          const latestRemainingTimeStr = await fetchLatestRemainingSubmittedAt();

          console.log('[confirmDeleteDirect] 最新剩余金额登记时间:', latestRemainingTimeStr);

          const shouldCreateVirtualIncome = !!latestRemainingTimeStr
            && new Date(deletedRecord.transaction_time) < new Date(latestRemainingTimeStr);

          console.log('[confirmDeleteDirect] 时间比较结果:', {
            transactionTime: deletedRecord.transaction_time,
            latestRemainingTime: latestRemainingTimeStr,
            shouldCreateVirtualIncome
          });

          if (shouldCreateVirtualIncome) {
            // 内置「消费撤回」类型：保留 id，不查 income_types。
            // 旧实现取 income_types 按 sort_order 的第一条（实际是「工资」）作为 category_id，
            // 一旦任何聚合漏掉 !is_virtual 就会虚增工资；改用保留值后与真实类型彻底脱钩。
            const originalType = await fetchExpenseTypeName(deletedRecord.category_id);
            const originalTime = new Date(deletedRecord.transaction_time).toLocaleString('zh-CN');
            const originalNote = deletedRecord.note || '';

            let noteText = `原支出数据:${originalTime}、${originalType || '未知类型'}`;
            if (originalNote) {
              noteText += `、${originalNote}`;
            }

            const now = new Date();
            const localISOString = toUTCISOString(now);
            const virtualRecord = await insertTransaction({
              transaction_time: localISOString,
              transaction_type: 'income',
              amount: deletedRecord.amount,
              category_id: VIRTUAL_WITHDRAWAL_TYPE_ID,
              category_type: 'income',
              is_non_cash: false,
              is_virtual: true,
              // 溯源关系：撤回记录 → 原始支出。写入原始 id 后，即使原始行随后被删除，
              // 也能通过 source_transaction_id 追溯来源（此前一直写死 null）。
              source_transaction_id: id,
              note: noteText,
            } as any);
            // 撤回记录已真实入库，补进列表与 Store（删除-1 与撤回+1 相互抵消）
            console.log('[confirmDeleteDirect] 消费撤回已生成, id:', virtualRecord?.id);
            setTransactions(prev => [virtualRecord, ...prev.filter(t => t.id !== virtualRecord.id)]);
            setTotalTransactionCount(c => c + 1);
            appStore.prependTransaction(virtualRecord);
            markGithubBackupDirty();
          }
        } catch (err) {
          withdrawalFailed = true;
          console.error('创建消费撤回记录失败,继续删除原始记录:', err);
        }
      }

      await deleteTransactionFromDB(id);
      markGithubBackupDirty();
      console.log('[confirmDeleteDirect] 删除成功，ID:', id);
      invalidateTransactionCache();
      // local-first：数据源就是 IndexedDB，乐观移除 + Store 局部删除即为最新状态，
      // 无需再作废服务端校准时间戳（cloud-first 过渡架构遗留）。
      // 同步更新 Store
      appStore.removeTransaction(id);
      appStore.markDirty(['stats', 'chart']);
      // 派生缓存已在写函数内部作废；这里主动 force 重算，让统计页即时看到新值
      computeLatestEstimatedRemaining(true).catch(() => {});
      // 【关键】被删的很可能就是「最近支出」那笔 → 必须 force 穿透缓存回源并广播，
      // 否则记账页（Tab 常驻不重挂载）的占位符会一直停在已删除的旧记录上。
      refreshLastExpenseState(null, true).catch(() => {});

      if (withdrawalFailed) {
        setWithdrawalAlert(
          '该笔支出已删除，但「消费撤回」记录未能自动生成（网络异常或请求被限流）。\n' +
          '这意味着这笔钱没有退回余额，如需补回请在统计页手动调整剩余金额。'
        );
      }
    } catch (error) {
      // 删除失败：回滚乐观移除，恢复原列表与计数
      console.error('[confirmDeleteDirect] 删除失败，回滚乐观移除:', error);
      setTransactions(snapshot);
      setTotalTransactionCount(snapshotCount);
      alert('删除失败，请检查网络后重试');
    }
  };

  const openEditModal = (t: Transaction) => {
    setEditingTransaction(t);
    setIsEditModalOpen(true);
  };

  const closeEditModal = () => {
    setIsEditModalOpen(false);
    setEditingTransaction(null);
  };

  const handleSave = async (updatedTransaction?: Transaction) => {
    if (!editingTransaction) return;

    // EditModal 内部已完成 updateTransaction + amount_history 落库，此处标脏触发 GitHub 自动备份
    markGithubBackupDirty();
    closeEditModal();

    invalidateLocalStorage('statsAggregate');
    invalidateLocalStorage('transactionsList');
    invalidateLocalStorage('remainingMoney');
    invalidateTransactionCache();
    // local-first：编辑结果已落 IDB 并即时反映到列表切片，无需作废服务端校准时间戳。

    if (updatedTransaction) {
      setTransactions(prev =>
        prev.map(t => t.id === updatedTransaction.id ? updatedTransaction : t)
      );
      // 同步更新 Store（EditModal 已走服务层返回数据库真实记录）
      appStore.replaceTransaction(updatedTransaction);
    } else {
      // 编辑弹窗未能返回最新记录，标脏让下次激活时刷新
      appStore.markDirty(['transactions', 'stats', 'chart']);
    }
    appStore.markDirty(['stats', 'chart']);
    // 【关键】被编辑的记录很可能就是「最近支出」那笔（改了金额/类型/时间都会改变结果），
    // force 穿透缓存回源并广播，记账页占位符才能同步；失败静默保留旧值。
    console.log('[DetailPage.handleSave] 触发最近支出 force 重算广播');
    refreshLastExpenseState(null, true).catch(() => {});
  };

  // 构建统计聚合请求参数（loadData 和 fetchSummaryData 共享，确保缓存 paramsKey 一致）
  const buildStatsParams = useCallback(() => {
    let paramsStartDate: string | undefined;
    let paramsEndDate: string | undefined;

    if (viewMode === 'daily') {
      // daily 模式：前端明确传入本地日期，避免 Edge Function 使用服务器时区导致数据错误
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      paramsStartDate = `${year}-${month}-${day}`;
      paramsEndDate = `${year}-${month}-${day}`;
    } else {
      paramsStartDate = chartStartDate || undefined;
      paramsEndDate = chartEndDate || undefined;
    }

    // ⚠️ 点击柱状图某一天（selectedChartDate）时，顶部「对应支出/对应收入」必须一起
    // 收窄到那一天。get-stats 的区间优先级是 startDate/endDate > selectedDate
    // （见 functions/get-stats/index.ts），monthly 模式下 chartStartDate/chartEndDate
    // 已是整个本月 —— 只补传 selectedDate 会被区间短路、数字仍是全月值。
    // 所以这里把区间收成那一天；paramsKey 随之变化，天然获得独立缓存切片。
    if (viewMode !== 'daily' && selectedChartDate) {
      paramsStartDate = selectedChartDate;
      paramsEndDate = selectedChartDate;
    }

    return {
      viewMode,
      selectedDate: undefined,
      startDate: paramsStartDate,
      endDate: paramsEndDate,
    };
  }, [viewMode, chartStartDate, chartEndDate, selectedChartDate]);

  const fetchSummaryData = async () => {
    // 本期视图激活时顶部数字由 Hook 的 summary 驱动，日粒度链路必须完全短路：
    // 既不发请求，也不覆盖 summaryStatus（否则会把本期视图刷成加载中/旧值）。
    if (exact.isCurrent()) return;
    // 竞态防护：快速切换视图/日期时，只允许最后一次请求的结果落到 state
    const requestId = ++summaryRequestIdRef.current;
    setSummaryStatus('loading');
    setSummaryError(null);

    const statsParams = buildStatsParams();
    const paramsKey = JSON.stringify(statsParams);
    console.log('[fetchSummaryData] 顶部「对应支出/对应收入」取数参数', {
      viewMode,
      selectedChartDate,
      startDate: statsParams.startDate,
      endDate: statsParams.endDate,
      narrowedToSingleDay: viewMode !== 'daily' && !!selectedChartDate,
      paramsKey,
    });
    // 记录当前生效的 paramsKey，供统计广播订阅比对 ——
    // 只有「就是本页正在看的那份参数」的结果才允许回填，避免翻月后旧月份的
    // 后台刷新结果把新月份的数字覆盖掉。
    statsParamsKeyRef.current = paramsKey;

    try {
      const result = await appStore.loadStats(paramsKey, async () => {
        const aggResult = await fetchStatsAggregate(statsParams);
        if (!aggResult) throw new Error('统计接口返回空结果');
        return {
          income: aggResult.income || 0,
          cashExpense: aggResult.cashExpense || 0,
          nonCashExpense: aggResult.nonCashExpense || 0,
          ranking: aggResult.ranking || [],
          dailyRanking: aggResult.dailyRanking || [],
          expenseTypes: aggResult.expenseTypes,
        };
      });

      if (requestId !== summaryRequestIdRef.current) {
        console.log('[fetchSummaryData] 丢弃过期响应', { requestId, latest: summaryRequestIdRef.current });
        return;
      }

      // 注意：不设置 transactions，避免覆盖明细页的筛选数据
      // transactions 由 fetchTransactions 独立管理
      setTotalIncome(result.income || 0);
      setTotalCash(result.cashExpense || 0);
      setTotalNonCash(result.nonCashExpense || 0);
      setDailyExpenseRanking(result.dailyRanking || []);
      setExpenseRanking(result.ranking || []);
      setSummaryStatus('ready');

      if (result.expenseTypes && result.expenseTypes.length > 0) {
        setExpenseTypes(result.expenseTypes);
      }

    } catch (error) {
      if (requestId !== summaryRequestIdRef.current) return;
      console.error('[fetchSummaryData] 聚合接口失败,回退到直接查询:', error);
      await fetchSummaryDataFallback(error);
    }
  };

  const fetchSummaryDataFallback = async (aggregateError?: unknown) => {
    const requestId = summaryRequestIdRef.current;
    try {
      // 回源必须走服务层：原先在组件里裸查 supabase，既不检查 error 也不受超时保护，
      // 记账后的请求风暴里这条查询最容易被拒 —— data=null 被当成「本月没有流水」，
      // 于是汇总被静默刷成 ¥0（用户观感即「两个卡片都是 0，杀掉进程重开才有数」）。
      // 与 buildStatsParams 同口径：选中柱子时回退查询也必须收窄到那一天，
      // 否则聚合接口一旦失败，顶部数字会退回全月值（表现为「点了没反应」）
      const singleDay = viewMode !== 'daily' && selectedChartDate
        ? selectedChartDate
        : null;
      const fallbackStart = singleDay ?? chartStartDate;
      const fallbackEnd = singleDay ?? chartEndDate;
      const startLocal = new Date(fallbackStart + 'T00:00:00');
      const endLocal = new Date(fallbackEnd + 'T23:59:59');
      const result = await fetchSummaryFallback({
        startTime: toUTCISOString(startLocal),
        endTime: toUTCISOString(endLocal),
      });
      console.log('[fetchSummaryDataFallback] 回退查询区间', {
        selectedChartDate,
        viewMode,
        fallbackStart,
        fallbackEnd,
        narrowedToSingleDay: !!singleDay,
      });

      if (requestId !== summaryRequestIdRef.current) {
        console.log('[fetchSummaryDataFallback] 丢弃过期回退结果', { requestId, latest: summaryRequestIdRef.current });
        return;
      }

      // 注意：不设置 transactions，避免覆盖明细页的筛选数据
      setTotalIncome(result.income || 0);
      setTotalCash(result.cashExpense || 0);
      setTotalNonCash(result.nonCashExpense || 0);
      setSummaryStatus('ready');
      setSummaryError(null);
      console.log('[fetchSummaryDataFallback] 回退查询成功出数');
    } catch (error) {
      if (requestId !== summaryRequestIdRef.current) return;
      // 聚合接口与回退查询都失败：显式进入 error 态并提供重试入口，
      // 不再静默停留在 ¥0（用户观感即「加载不出来」）
      console.error('[fetchSummaryDataFallback] 回退查询也失败:', {
        aggregateMessage: aggregateError instanceof Error ? aggregateError.message : undefined,
        fallbackMessage: error instanceof Error ? error.message : String(error),
      });
      setSummaryStatus('error');
      setSummaryError(error instanceof Error ? error.message : '统计数据加载失败');
    }
  };

  const fetchChartData = async () => {
    if (!chartStartDate || !chartEndDate) return;
    // 本期视图下柱状图被隐藏（按天建桶的结构无法表达时刻），
    // 不必为看不见的图占用一次出网额度。
    if (exact.isCurrent()) return;

    const paramsKey = JSON.stringify({ chartStartDate, chartEndDate });

    const data = await appStore.loadChart(paramsKey, async () => {
      const startLocal = new Date(chartStartDate + 'T00:00:00');
      const endLocal = new Date(chartEndDate + 'T23:59:59');
      const startTimeStr = toUTCISOString(startLocal);
      const endTimeStr = toUTCISOString(endLocal);

      // 云端数据库已退役：本地流水过滤（支出、排除虚拟、正序）
      const transactions = (await getLocalTransactions()).filter((t: any) => {
        const ms = new Date(t.transaction_time).getTime();
        return t.transaction_type === 'expense' && !t.is_virtual
          && ms >= new Date(startTimeStr).getTime() && ms <= new Date(endTimeStr).getTime();
      }).sort((a: any, b: any) => new Date(a.transaction_time).getTime() - new Date(b.transaction_time).getTime());

      if (!transactions) {
        return [];
      }

      // 使用可复用函数计算每日统计（本地行含 _syncState 等内部字段，结构对齐原查询结果）
      return calculateDailyStats(transactions.map((t: any) => ({ ...t })) as { transaction_time: string; amount: number; is_non_cash: boolean }[], chartStartDate, chartEndDate);
    });

    setChartData(data);
  };

  useEffect(() => {
    if (isChartOpen) {
      fetchChartData();
    }
  }, [isChartOpen, chartStartDate, chartEndDate]);

  useEffect(() => {
    if (!isInitializedRef.current) return;
    // 排行榜由日粒度链路计算；本期视图激活时它由 Hook 的 ranking 驱动，必须整体短路
    if (exact.isCurrent()) return;

    // rankingSortBy 单独变化时只做本地重排，绝不重新请求
    if (!selectedChartDate) {
      const storeRanking = appStore.getSlice('stats').data.ranking;
      if (storeRanking && storeRanking.length > 0) {
        setExpenseRanking(sortRanking(storeRanking, rankingSortBy));
        return;
      }
    }

    // 只有在需要按单日下钻（selectedChartDate 有值）或 Store 里没有 ranking 时，才走原来的 supabase 查询路径
    const calculateRanking = async () => {
      let startTime: string, endTime: string;

      if (viewMode === 'daily') {
        const now = new Date();
        const startOfDayLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const endOfDayLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        startTime = toUTCISOString(startOfDayLocal);
        endTime = toUTCISOString(endOfDayLocal);
      } else {
        const startLocal = new Date(chartStartDate + 'T00:00:00');
        const endLocal = new Date(chartEndDate + 'T23:59:59');
        startTime = toUTCISOString(startLocal);
        endTime = toUTCISOString(endLocal);
      }

      // 云端数据库已退役：本地流水过滤（区间全部类型）
      const periodTransactions = (await getLocalTransactions()).filter((t: any) => {
        const ms = new Date(t.transaction_time).getTime();
        return ms >= new Date(startTime).getTime() && ms <= new Date(endTime).getTime();
      });

      if (!periodTransactions || periodTransactions.length === 0) {
        setExpenseRanking([]);
        return;
      }

      const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};

      const transactionsForRanking = selectedChartDate
        ? periodTransactions.filter((t: any) => {
            const localDate = new Date(t.transaction_time);
            const year = localDate.getFullYear();
            const month = String(localDate.getMonth() + 1).padStart(2, '0');
            const day = String(localDate.getDate()).padStart(2, '0');
            const dateStr = `${year}-${month}-${day}`;
            return dateStr === selectedChartDate;
          })
        : periodTransactions;

      transactionsForRanking.forEach((t: any) => {
        if (t.transaction_type === 'expense' && !t.is_virtual && (t.amount > 0)) {
          if (!typeStats[t.category_id]) {
            typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
          }
          if (t.is_non_cash) {
            typeStats[t.category_id].nonCash += Number(t.amount);
          } else {
            typeStats[t.category_id].cash += Number(t.amount);
          }
          typeStats[t.category_id].total += Number(t.amount);
        }
      });

      const ranking = sortRanking(
        Object.entries(typeStats).map(([id, stats]) => ({
          category_id: parseInt(id),
          ...stats
        })),
        rankingSortBy
      );
      setExpenseRanking(ranking);
    };

    calculateRanking();
  }, [selectedChartDate, rankingSortBy, chartStartDate, chartEndDate, viewMode]);

  const filteredTransactions = React.useMemo(() => {
    if (filterAmountMode !== 'eq') return transactions;

    // 关键词归一化与服务端 ilike 完全同口径，避免二次过滤把服务端命中项全滤掉
    const keyword = normalizeAmountKeyword(filterAmountMin);
    if (!keyword) return transactions;

    const result = transactions.filter(t => matchAmountKeyword(t, keyword));
    console.log('[DetailPage] 金额客户端二次过滤', {
      keyword,
      before: transactions.length,
      after: result.length
    });
    return result;
  }, [transactions, filterAmountMode, filterAmountMin]);

  // 金额筛选是否真正生效：未填写金额时不视为已筛选
  const hasAmountFilter = filterAmountMode === 'eq' && filterAmountMin.trim() !== '';

  // ---------- 卡片固定等高 ----------
  // 写死 108px，彻底避免动态测量在冷启动/Tab切换/视口变化时的竞态问题。
  console.log('[detail-card-height] 使用固定高度', { CARD_FIXED_H });
  const cardStyle = useMemo<React.CSSProperties>(() => ({
    height: `${CARD_FIXED_H}px`,
    flexBasis: `${CARD_FIXED_H}px`,
    flexGrow: 1,
    flexShrink: 0,
  }), []);

  // ---------- 长备注浮层（hover / 点击展示全文）----------
  // 只有「真的被截断」的备注才响应：靠 scrollWidth > clientWidth 实测，
  // 未超出的备注 hover 不弹任何东西，避免满屏 tooltip 噪声。
  const truncatedNoteIdsRef = useRef<Set<number>>(new Set());
  const noteElRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  // ⚠️ 溢出判定不再包 requestAnimationFrame：ref 回调在 React commit 阶段执行，
  //   但 truncate class 本来就无条件挂在节点上（样式与判定结果无关），rAF 只是把
  //   一次同步读取推迟到下一帧、翻页时白白多占一轮调度。改由下方 effect 在数据
  //   落位后统一批量实测一次（见「备注溢出统一实测」），逐条回调里只登记节点引用。
  const bindNoteRef = useCallback((id: number) => (el: HTMLDivElement | null) => {
    if (!el) { noteElRefs.current.delete(id); return; }
    noteElRefs.current.set(id, el);
  }, []);

  // 备注溢出统一实测：数据落位后一次性遍历所有已登记的备注节点做 scrollWidth 比对。
  // 比「每条卡片一个 rAF 回调」少一轮调度（翻页卡顿的来源之一），且判定必然发生在
  // truncate 样式生效之后 —— 同一批 DOM 只测一次，结果写入 truncatedNoteIdsRef。
  useEffect(() => {
    let count = 0;
    noteElRefs.current.forEach((el, id) => {
      if (el.scrollWidth - el.clientWidth > 1) { truncatedNoteIdsRef.current.add(id); count++; }
      else truncatedNoteIdsRef.current.delete(id);
    });
    console.log('[note-overflow] 批量实测完成', { nodes: noteElRefs.current.size, truncated: count });
  }, [filteredTransactions]);

  const [notePopup, setNotePopup] = useState<{ id: number; text: string; top: number; left: number; width: number } | null>(null);
  const notePopupTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearNotePopupTimer = useCallback(() => {
    if (notePopupTimer.current) { clearTimeout(notePopupTimer.current); notePopupTimer.current = null; }
  }, []);

  const showNotePopup = useCallback((t: Transaction) => {
    const el = noteElRefs.current.get(t.id);
    if (!el) return;
    // 未截断的备注不需要浮层（用户已经看全了）
    if (!truncatedNoteIdsRef.current.has(t.id)) return;
    const rect = el.getBoundingClientRect();
    clearNotePopupTimer();
    setNotePopup({
      id: t.id,
      text: t.note ?? '',
      // 定位到备注下方一点；水平方向对齐卡片内容左缘（rect.left）
      top: rect.bottom + 6,
      left: rect.left,
      width: rect.width,
    });
    notePopupTimer.current = setTimeout(() => setNotePopup(null), 2000);
  }, [clearNotePopupTimer]);

  const hideNotePopup = useCallback(() => {
    clearNotePopupTimer();
    setNotePopup(null);
  }, [clearNotePopupTimer]);

  // 浮层存续期间：滚动或切换 Tab 立即消失（fixed 浮层不跟随文档流，留着会飘在错位置）
  useEffect(() => {
    if (!notePopup) return;
    const onScroll = () => hideNotePopup();
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [notePopup, hideNotePopup]);

  // 切 Tab / 卸载时清掉浮层与定时器，避免残留
  useEffect(() => { hideNotePopup(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [activeTab]);
  useEffect(() => () => clearNotePopupTimer(), [clearNotePopupTimer]);

  return (
    <div className={`max-w-md mx-auto${activeTab === 'statistics' ? ' pb-28' : ''}`}>
      <div className="px-4">
        {activeTab === 'statistics' && showStatsSkeleton && (
          /* 骨架屏：统计数据加载中时显示占位块，避免先闪 ¥0 再刷新 */
          <div className="space-y-3">
            {/* RemainingMoneyCard 占位 */}
            <div className="bg-white rounded-3xl p-5 shadow-sm">
              <div className="skeleton-pulse h-4 w-24 mb-3"></div>
              <div className="skeleton-pulse h-8 w-40 mb-2"></div>
              <div className="skeleton-pulse h-3 w-32"></div>
            </div>
            {/* 本月小结卡片占位 */}
            <div className="bg-white rounded-3xl pt-3 pb-4 px-6 shadow-sm">
              <div className="flex items-center justify-between mb-4">
                <div className="skeleton-pulse h-4 w-20"></div>
                <div className="flex gap-6">
                  <div className="text-center">
                    <div className="skeleton-pulse h-3 w-16 mb-1 mx-auto"></div>
                    <div className="skeleton-pulse h-5 w-20 mx-auto"></div>
                  </div>
                  <div className="text-center">
                    <div className="skeleton-pulse h-3 w-14 mb-1 mx-auto"></div>
                    <div className="skeleton-pulse h-5 w-16 mx-auto"></div>
                  </div>
                </div>
              </div>
              {/* 排行榜占位 */}
              {[1, 2, 3].map(i => (
                <div key={i} className="flex items-center justify-between py-2.5 border-b border-gray-50 last:border-0">
                  <div className="flex items-center gap-3">
                    <div className="skeleton-pulse w-6 h-6 rounded-full"></div>
                    <div className="skeleton-pulse h-4 w-16"></div>
                  </div>
                  <div className="skeleton-pulse h-4 w-12"></div>
                </div>
              ))}
            </div>
            {/* PostSalaryCard 占位 */}
            <div className="bg-white rounded-3xl p-5 shadow-sm">
              <div className="skeleton-pulse h-4 w-28 mb-3"></div>
              <div className="skeleton-pulse h-6 w-36 mb-2"></div>
              <div className="skeleton-pulse h-3 w-48"></div>
            </div>
          </div>
        )}

        {activeTab === 'statistics' && !showStatsSkeleton && (
        <>
          <RemainingMoneyCard onRevealSummary={() => bringStackCardToTop('summary')} />

          {/* 扑克牌式堆叠容器：两张卡片绝对定位叠放，点击底部卡片切换上下层 */}
          <div ref={stackRef} className="card-stack relative mt-3" onClick={handleStackClick}>
          <div
            data-card="summary"
            style={{ '--stack-layer': stackLayerOf('summary') } as React.CSSProperties}
            className={`card-stack-item bg-white rounded-3xl pt-3 pb-1 px-6 ${
              stackLayerOf('summary') === stackOrder.length - 1 ? 'card-stack-top' : 'card-stack-bottom'
            }`}
          >
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-1">
                <h4
                  className={`text-sm font-semibold text-gray-800 transition-colors flex items-center gap-2 ${viewMode === 'monthly' && !exact.active ? 'cursor-pointer hover:text-indigo-600' : ''}`}
                  onClick={() => {
                    // 本期视图下标题不承担展开/收起职责（柱状图已被隐藏，日期控件被标签替换）
                    if (exact.active) return;
                    if (viewMode === 'monthly') {
                      const willClose = isChartOpen;
                      setIsChartOpen(!isChartOpen);
                      if (willClose) {
                        const now = new Date();
                        const year = now.getFullYear();
                        const month = String(now.getMonth() + 1).padStart(2, '0');
                        const day = String(now.getDate()).padStart(2, '0');
                        setChartStartDate(`${year}-${month}-01`);
                        setChartEndDate(`${year}-${month}-${day}`);
                      }
                    }
                  }}
                >
                  {viewMode === 'monthly' ? '本月小结' : '今日小结'}
                  {viewMode === 'monthly' && (
                    <i className={`fas fa-chevron-${isChartOpen ? 'up' : 'down'} text-xs text-gray-400`}></i>
                  )}
                </h4>
                <button
                  onClick={() => {
                    // 本期视图锁定为区间口径，切到「今日」会与之语义冲突，先退出再切换
                    if (exact.active) exact.clear();
                    setViewMode(prev => prev === 'monthly' ? 'daily' : 'monthly');
                    setSelectedChartDate(null);
                  }}
                  className="w-6 h-6 flex items-center justify-center rounded-full hover:bg-gray-100 active:bg-gray-200 transition-colors"
                  title={viewMode === 'monthly' ? '切换到今日视图' : '切换到本月视图'}
                >
                  <i className={`fas fa-exchange-alt text-xs text-gray-500`}></i>
                </button>
              </div>
              <div className="flex gap-6 text-sm items-center">
                {(exact.active ? exact.status : summaryStatus) === 'loading' && (
                  <span className="text-[10px] text-gray-400 flex items-center gap-1">
                    <i className="fas fa-circle-notch fa-spin"></i>加载中
                  </span>
                )}
                {!exact.active && summaryStatus === 'error' && (
                  <button
                    onClick={() => {
                      console.log('[本月小结] 用户点击重试加载');
                      invalidateLocalStorage('statsAggregate');
                      fetchSummaryData();
                    }}
                    className="text-[10px] text-amber-600 flex items-center gap-1 hover:underline"
                    title={summaryError || '统计数据加载失败'}
                  >
                    <i className="fas fa-rotate-right"></i>加载失败，点击重试
                  </button>
                )}
                {exact.active && exact.status === 'error' && (
                  <button
                    onClick={exact.retry}
                    className="text-[10px] text-amber-600 flex items-center gap-1 hover:underline"
                    title={summaryError || '本期统计数据加载失败'}
                  >
                    <i className="fas fa-rotate-right"></i>本期加载失败，点击重试
                  </button>
                )}
                <div className="text-center">
                  <div className="text-xs text-gray-500">对应支出(现/非现)</div>
                  <div className="font-bold text-gray-800">
                    {`¥${(exact.active ? exact.summary?.cashExpense ?? 0 : totalCash).toFixed(0)} | ¥${(exact.active ? exact.summary?.nonCashExpense ?? 0 : totalNonCash).toFixed(0)}`}
                  </div>
                </div>
                <div
                  className="text-center cursor-pointer hover:opacity-80 transition-opacity"
                  onClick={() => {
                    if (exact.active) {
                      // 本期视图：收入明细跟随精确区间（endTime 为空表示开放至此刻），
                      // 且必须计入「消费撤回」，与顶部「对应收入」口径保持一致
                      handleShowIncomeDetailInRange(
                        exact.queryBounds.startTime,
                        exact.queryBounds.endTime,
                        '本期收入明细',
                        true
                      );
                      return;
                    }
                    if (viewMode === 'daily') {
                      const now = new Date();
                      const year = now.getFullYear();
                      const month = String(now.getMonth() + 1).padStart(2, '0');
                      const day = String(now.getDate()).padStart(2, '0');
                      const todayStr = `${year}-${month}-${day}`;
                      const startTimeStr = `${todayStr}T00:00:00`;
                      const endTimeStr = `${todayStr}T23:59:59`;
                      handleShowIncomeDetailInRange(startTimeStr, endTimeStr, '今日收入明细');
                    } else {
                      if (selectedChartDate) {
                        const startTimeStr = `${selectedChartDate}T00:00:00`;
                        const endTimeStr = `${selectedChartDate}T23:59:59`;
                        handleShowIncomeDetailInRange(startTimeStr, endTimeStr, '选中日期收入明细');
                      } else if (chartStartDate && chartEndDate) {
                        const startTimeStr = `${chartStartDate}T00:00:00`;
                        const endTimeStr = `${chartEndDate}T23:59:59`;
                        handleShowIncomeDetailInRange(startTimeStr, endTimeStr, '区间收入明细');
                      } else {
                        handleShowIncomeDetail();
                      }
                    }
                  }}
                >
                  <div className="text-xs text-gray-500">对应收入</div>
                  <div className="font-bold text-gray-800 underline">
                    {`¥${(exact.active ? exact.summary?.income ?? 0 : totalIncome).toFixed(0)}`}
                  </div>
                </div>
              </div>
            </div>

            {/* 本期精确区间标签条：替代「看上月 + 两个日期输入框」的纯文字视图。
                精确区间只能由历史记录自动填入、只能一键清除，不提供手动编辑时刻的入口。 */}
            {exact.active && (
              <div className="mb-4 pb-4 border-b border-gray-100">
                <div className="flex items-center justify-between gap-2 rounded-xl bg-indigo-50 border border-indigo-100 px-3 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <i className="fas fa-clock text-[10px] text-indigo-500 flex-shrink-0"></i>
                    <span className="text-xs font-semibold text-indigo-700 flex-shrink-0">本期</span>
                    <span className="text-xs text-indigo-600 font-mono truncate">
                      {exact.label}
                    </span>
                  </div>
                  <button
                    onClick={exact.exit}
                    className="flex-shrink-0 px-2 py-1 rounded-lg text-[11px] font-medium text-indigo-500 hover:bg-indigo-100 active:bg-indigo-200 transition-colors"
                    title="退出本期视图，恢复日期筛选"
                  >
                    <i className="fas fa-times text-[10px] mr-1"></i>退出
                  </button>
                </div>
                <p className="mt-1.5 text-[10px] text-gray-400">
                  本期视图仅统计该区间内的收支，柱状图按天分桶无法表达时刻，故已隐藏。
                </p>
              </div>
            )}

            {viewMode === 'monthly' && isChartOpen && !exact.active && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                onAnimationComplete={() => {
                  // 展开动画落定后再测一次，确保容器高度等于「标题行 + 图表 + 排行榜」的真实高度
                  console.log('[card-stack] 柱状图动画完成，触发重测');
                  setStackMeasureTick(t => t + 1);
                }}
                className="mb-4 pb-4 border-b border-gray-100"
              >
                <div className="flex items-center gap-2 mb-3">
                  <button
                    onClick={() => {
                      const currentStart = chartStartDate ? new Date(chartStartDate) : new Date();
                      const lastMonth = new Date(currentStart.getFullYear(), currentStart.getMonth() - 1, 1);
                      const lastMonthEnd = new Date(currentStart.getFullYear(), currentStart.getMonth(), 0);
                      const year = lastMonth.getFullYear();
                      const month = String(lastMonth.getMonth() + 1).padStart(2, '0');
                      const endYear = lastMonthEnd.getFullYear();
                      const endMonth = String(lastMonthEnd.getMonth() + 1).padStart(2, '0');
                      const endDay = String(lastMonthEnd.getDate()).padStart(2, '0');
                      setChartStartDate(`${year}-${month}-01`);
                      setChartEndDate(`${endYear}-${endMonth}-${endDay}`);
                    }}
                    className="shrink-0 px-3 py-2 bg-indigo-50 text-indigo-600 rounded-xl text-xs font-medium hover:bg-indigo-100 active:bg-indigo-200 transition-colors whitespace-nowrap"
                  >
                    看上月
                  </button>
                  <div className="relative flex-1 min-w-0">
                    <div className="bg-gray-50 rounded-xl px-2 py-2 text-xs text-gray-800 text-center border border-gray-100 truncate">
                      {chartStartDate ? chartStartDate.replace(/-/g, '/') : '开始日期'}
                    </div>
                    <input
                      type="date"
                      aria-label="开始日期"
                      value={chartStartDate}
                      onChange={(e) => setChartStartDate(e.target.value)}
                      className="absolute inset-0 w-full h-full opacity-0"
                      style={{ fontSize: '16px' }}
                    />
                  </div>
                  <span className="text-xs text-gray-400">至</span>
                  <div className="relative flex-1 min-w-0">
                    <div className="bg-gray-50 rounded-xl px-2 py-2 text-xs text-gray-800 text-center border border-gray-100 truncate">
                      {chartEndDate ? chartEndDate.replace(/-/g, '/') : '结束日期'}
                    </div>
                    <input
                      type="date"
                      aria-label="结束日期"
                      value={chartEndDate}
                      onChange={(e) => setChartEndDate(e.target.value)}
                      className="absolute inset-0 w-full h-full opacity-0"
                      style={{ fontSize: '16px' }}
                    />
                  </div>
                </div>

                {chartData.length > 0 ? (
                  <div className="relative bg-gray-50 rounded-xl p-3 overflow-x-auto" style={{ minHeight: '240px' }}>
                    {(() => {
                      const maxTotal = Math.max(...chartData.map(d => d.cash + d.nonCash));
                      const logMax = maxTotal > 0 ? Math.log10(maxTotal) : 0;
                      const labels = [];
                      for (let i = 0; i <= Math.ceil(logMax); i++) {
                        labels.push(Math.pow(10, i));
                      }
                      const reversedLabels = [...labels].reverse();

                      return (
                        <div className="absolute left-2 top-3 bottom-8 flex flex-col justify-between text-[10px] text-gray-400 z-10 bg-gray-50 pr-1">
                          {reversedLabels.map((val, idx) => (
                            <span key={idx}>¥{val >= 1000 ? (val / 1000).toFixed(0) + 'k' : val.toFixed(0)}</span>
                          ))}
                        </div>
                      );
                    })()}

                    <div className="ml-12 h-full flex items-end gap-1 pb-8 min-w-max">
                      {chartData.map((item, index) => {
                        const total = item.cash + item.nonCash;
                        const maxTotal = Math.max(...chartData.map(d => d.cash + d.nonCash));

                        let heightPercent = 0;
                        if (total > 0 && maxTotal > 0) {
                          const logTotal = Math.log10(total);
                          const logMax = Math.log10(maxTotal);
                          heightPercent = logMax > 0 ? (logTotal / logMax) * 100 : 0;
                        }

                        let cashHeightPercent = 0;
                        let nonCashHeightPercent = 0;
                        if (total > 0) {
                          const logTotal = Math.log10(total);
                          const logMax = Math.log10(maxTotal);
                          if (logMax > 0) {
                            if (item.cash > 0) {
                              const logCash = Math.log10(item.cash);
                              cashHeightPercent = (logCash / logMax) * 100;
                            }
                            if (item.nonCash > 0) {
                              const logNonCash = Math.log10(item.nonCash);
                              nonCashHeightPercent = (logNonCash / logMax) * 100;
                            }
                          }
                        }

                        return (
                          <div
                            key={item.date}
                            className="flex flex-col items-center cursor-pointer hover:opacity-80 transition-opacity"
                            style={{ width: '32px' }}
                            onClick={() => {
                              const next = selectedChartDate === item.date ? null : item.date;
                              console.log('[本月小结] 点击柱子切换单日视图', {
                                date: item.date,
                                prev: selectedChartDate,
                                next,
                                willNarrowTopNumbers: !!next
                              });
                              setSelectedChartDate(next);
                            }}
                          >
                            {total > 0 && (
                              <div className="mb-1 flex flex-col items-center space-y-0.5">
                                {item.nonCash > 0 && (
                                  <span className={`text-[8px] font-semibold leading-tight ${item.nonCash >= 1000 ? 'text-red-600' : 'text-violet-600'}`}>
                                    {item.nonCash >= 1000 ? (item.nonCash / 1000).toFixed(1) + 'K' : Math.round(item.nonCash)}
                                  </span>
                                )}
                                {item.cash > 0 && (
                                  <span className={`text-[8px] font-semibold leading-tight ${item.cash >= 1000 ? 'text-red-600' : 'text-indigo-600'}`}>
                                    {item.cash >= 1000 ? (item.cash / 1000).toFixed(1) + 'K' : Math.round(item.cash)}
                                  </span>
                                )}
                              </div>
                            )}
                            <div
                              className={`relative w-full ${selectedChartDate === item.date ? 'ring-2 ring-indigo-500 rounded-t-sm' : ''}`}
                              style={{ height: '160px' }}
                            >
                              {total > 0 ? (
                                <div className="absolute bottom-0 w-full flex flex-col-reverse rounded-t-sm overflow-hidden" style={{ height: `${heightPercent}%` }}>
                                  {item.cash > 0 && (
                                    <div
                                      className={`w-full transition-all duration-300 ${selectedChartDate === item.date ? 'bg-indigo-600' : 'bg-indigo-500'}`}
                                      style={{ height: `${cashHeightPercent}%` }}
                                    />
                                  )}
                                  {item.nonCash > 0 && (
                                    <div
                                      className={`w-full transition-all duration-300 ${selectedChartDate === item.date ? 'bg-violet-500' : 'bg-violet-400'}`}
                                      style={{ height: `${nonCashHeightPercent}%` }}
                                    />
                                  )}
                                </div>
                              ) : (
                                <div className="absolute bottom-0 w-full border-b-2 border-dashed border-gray-300" style={{ height: '2px' }}></div>
                              )}
                            </div>
                            <div className={`mt-1 text-[9px] whitespace-nowrap ${selectedChartDate === item.date ? 'text-indigo-600 font-bold' : 'text-gray-500'}`}>
                              {new Date(item.date).getDate()}日
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="absolute bottom-2 right-3 flex items-center gap-3 text-[10px] bg-gray-50 px-2 py-1 rounded-lg">
                      <div className="flex items-center gap-1">
                        <div className="w-2 h-2 bg-indigo-500 rounded-sm"></div>
                        <span className="text-gray-600">现金</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <div className="w-2 h-2 bg-violet-400 rounded-sm"></div>
                        <span className="text-gray-600">非现金</span>
                      </div>
                    </div>

                  </div>
                ) : (
                  <div className="h-48 bg-gray-50 rounded-xl flex flex-col items-center justify-center text-gray-400 text-sm">
                    <i className="fas fa-chart-bar text-3xl mb-2"></i>
                    <div>该时间段内暂无支出数据</div>
                    <div className="text-xs mt-1 text-gray-300">
                      日期范围: {chartStartDate} 至 {chartEndDate}
                    </div>
                  </div>
                )}

              </motion.div>
            )}


            {/* 使用可复用排行榜组件 */}
            <RankingList
              items={exact.active ? exact.ranking : viewMode === 'daily' ? dailyExpenseRanking : expenseRanking}
              sortBy={rankingSortBy}
              onSortChange={setRankingSortBy}
              onItemClick={(categoryId, type) => {
                let startTime: string, endTime: string;
                if (exact.active) {
                  // 本期视图：下钻明细跟随精确区间（endTime 为空表示开放至此刻）
                  startTime = exact.queryBounds.startTime;
                  endTime = exact.queryBounds.endTime;
                } else if (viewMode === 'daily') {
                  const now = new Date();
                  const year = now.getFullYear();
                  const month = String(now.getMonth() + 1).padStart(2, '0');
                  const day = String(now.getDate()).padStart(2, '0');
                  const todayStr = `${year}-${month}-${day}`;
                  startTime = `${todayStr}T00:00:00`;
                  endTime = `${todayStr}T23:59:59`;
                } else if (selectedChartDate) {
                  startTime = `${selectedChartDate}T00:00:00`;
                  endTime = `${selectedChartDate}T23:59:59`;
                } else {
                  startTime = `${chartStartDate}T00:00:00`;
                  endTime = `${chartEndDate}T23:59:59`;
                }
                handleShowDetail(categoryId, type, startTime, endTime);
              }}
              typeNameMap={new Map(expenseTypes.map(t => [t.id, t.name]))}
            />
            </div>

            <PostSalaryCard
              expenseTypes={expenseTypes}
              incomeTypes={incomeTypes}
              onShowDetail={handleShowDetail}
              onShowIncomeDetailInRange={handleShowIncomeDetailInRange}
              stackTop={stackLayerOf('salary') === stackOrder.length - 1}
              stackLayer={stackLayerOf('salary')}
            />

            <BalanceChangeCard
              expenseTypes={expenseTypes}
              onShowDetail={handleShowDetail}
              onShowIncomeDetailInRange={handleShowIncomeDetailInRange}
              stackTop={stackLayerOf('balance') === stackOrder.length - 1}
              stackLayer={stackLayerOf('balance')}
            />
          </div>

          {/* 裁切线以下的「承接带」：把底部卡片被硬切的边沿柔化到页面背景色。
              必须是 .card-stack 的兄弟节点 —— 容器自身的伪元素会被顶部卡片不透明白底盖住 */}
          <div className="card-stack-fade-band" aria-hidden="true"></div>

        </>
      )}


      <AnimatePresence>
        {detailModal.isOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[80] flex items-center justify-center p-4 overscroll-contain"
            onClick={() => setDetailModal({ ...detailModal, isOpen: false })}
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
                <h3 className="text-lg font-semibold text-gray-800">{detailModal.title}</h3>
                <button
                  onClick={() => setDetailModal({ ...detailModal, isOpen: false })}
                  className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-gray-500 hover:bg-gray-200 transition-colors"
                >
                  <i className="fas fa-times"></i>
                </button>
              </div>

              <div className="px-6 py-3 border-b border-gray-100 bg-gray-50/60 flex items-center justify-between gap-2 flex-wrap">
                <SortControls
                  fields={[{ value: 'amount', label: '金额' }, { value: 'time', label: '时间' }]}
                  value={detailSort}
                  onChange={setDetailSort}
                />
                <span className="text-[10px] text-gray-400">共 {sortedDetailTransactions.length} 笔</span>
              </div>

              <div ref={detailModalListRef} className="flex-1 overflow-y-auto p-4 space-y-3">
                {detailModal.transactions.length === 0 ? (
                  <div className="text-center py-12 text-gray-400">
                    <i className="fas fa-inbox text-4xl mb-3"></i>
                    <p>暂无相关明细记录</p>
                  </div>
                ) : (
                  sortedDetailTransactions.map((t) => (
                    <div key={t.id} className="bg-gray-50 rounded-2xl p-4 flex items-center justify-between">
                      <div>
                        <div className="flex items-center gap-1.5 mb-1">
                          <div className="text-xs text-gray-500">
                            {new Date(t.transaction_time).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                          </div>
                          {/* 虚拟收入行的备注形如「原支出数据:…」，不给标签会被误当成普通收入 */}
                          {t.is_virtual && (
                            <span className="text-[10px] leading-none px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-600">
                              {VIRTUAL_WITHDRAWAL_TYPE_NAME}
                            </span>
                          )}
                        </div>
                        {t.note && <div className="text-sm text-gray-700">{t.note}</div>}
                      </div>
                      <div className="flex items-center gap-1">
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${t.is_non_cash ? 'bg-blue-100 text-blue-600' : 'bg-amber-100 text-amber-600'}`}>
                          {t.is_non_cash ? '非现金' : '现金'}
                        </span>
                        <div className={`font-bold ${t.transaction_type === 'income' ? 'text-emerald-600' : 'text-rose-600'}`}>
                          {t.transaction_type === 'income' ? '+' : '-'}{Number(t.amount).toFixed(2)}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {activeTab === 'detail' && (<>

      {isLoadingTransactions && transactions.length === 0 ? (
        // 仅在首次加载且无数据时显示 loading spinner
        <div className="flex items-center justify-center py-16">
          <div className="text-gray-400">
            <i className="fas fa-spinner fa-spin text-3xl mb-2"></i>
            <p className="text-sm">加载中...</p>
          </div>
        </div>
      ) : (
      <>
      {/* ⚠️ 高度必须扣掉「筛选区自身」，不能只按视口算固定值。
          旧写法 calc(100vh - 189px) 只扣了顶部标题与分页栏，筛选区（两行按钮 + 日期 + 搜索，约 90px）
          完全没算进去 → 容器实际比可视区高出 90px，最后一条卡片必然被裁半截（表现为"改小每页条数也还是滚"）。
          现在用 flex-1 + min-h-0 让列表自己吃掉「视口 − 已在文档流里的兄弟节点」的剩余空间，
          筛选区多高都不影响，也不依赖任何魔法数字。 */}
      <div className="flex flex-col" style={{ height: viewportHeight - PAGINATION_BAR_BOTTOM - PAGINATION_BAR_HEIGHT }}>
        {/* 筛选区域 - 两行布局 */}
        <div className="flex-shrink-0 space-y-2 pt-6">
          {/* 第一行：主要筛选按钮 */}
          <div className="flex items-center gap-2">
            {/* 类型筛选 */}
            <div className="relative flex-shrink-0">
              <button
                onClick={() => setShowTypeDropdown(!showTypeDropdown)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 flex items-center gap-1 ${
                  treeFilter === 'all'
                    ? 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    : 'bg-indigo-500 text-white'
                }`}
              >
                {treeFilter === 'all' ? '类型' :
                 treeFilter === 'expense' ? '支出' :
                 treeFilter === 'income' ? '收入' :
                 treeFilter === 'virtual' ? VIRTUAL_WITHDRAWAL_TYPE_NAME :
                 (() => {
                   if (treeFilter.startsWith('expense:')) {
                     const typeId = parseInt(treeFilter.split(':')[1]);
                     return expenseTypes.find(t => t.id === typeId)?.name || '未知';
                   } else if (treeFilter.startsWith('income:')) {
                     const typeId = parseInt(treeFilter.split(':')[1]);
                     return incomeTypes.find(t => t.id === typeId)?.name || '未知';
                   }
                   return '全部';
                 })()}
                <i className="fas fa-chevron-down text-[10px]"></i>
              </button>

            {showTypeDropdown && (
              <div className="type-dropdown-container absolute top-full left-0 mt-1 bg-white rounded-xl shadow-xl border border-gray-200 z-40 min-w-[160px]">
                <button
                  onClick={() => {
                    setTreeFilter('all');
                    setShowTypeDropdown(false);
                  }}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors border-b border-gray-100 ${
                    treeFilter === 'all'
                      ? 'bg-indigo-50 text-indigo-700 font-medium'
                      : 'text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  全部
                </button>
                <div className="relative group/sub">
                  <button
                    onClick={() => {
                      setShowIncomeSubmenu(false);
                      setShowExpenseSubmenu(!showExpenseSubmenu);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-gray-700 hover:bg-gray-50 transition-colors flex items-center justify-between"
                  >
                    <span>支出</span>
                    <i className={`fas fa-chevron-right text-[10px] transition-transform ${showExpenseSubmenu ? 'rotate-90' : ''}`}></i>
                  </button>
                  {showExpenseSubmenu && (
                    <div className="absolute left-full top-0 ml-1 bg-white rounded-xl shadow-xl border border-gray-200 min-w-[140px]">
                      <button
                        onClick={() => {
                          setTreeFilter('expense');
                          setShowTypeDropdown(false);
                          setShowExpenseSubmenu(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs transition-colors ${
                          treeFilter === 'expense'
                            ? 'bg-indigo-50 text-indigo-700 font-medium'
                            : 'text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        全部支出
                      </button>
                      {expenseTypes.map(t => (
                        <button
                          key={t.id}
                          onClick={() => {
                            setTreeFilter(`expense:${t.id}`);
                            setShowTypeDropdown(false);
                            setShowExpenseSubmenu(false);
                          }}
                          className={`w-full text-left px-3 py-2 text-xs transition-colors ${
                            treeFilter === `expense:${t.id}`
                              ? 'bg-indigo-50 text-indigo-700 font-medium'
                              : 'text-gray-700 hover:bg-gray-50'
                          }`}
                        >
                          {t.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="relative group/sub">
                  <button
                    onClick={() => {
                      setShowExpenseSubmenu(false);
                      setShowIncomeSubmenu(!showIncomeSubmenu);
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-gray-700 hover:bg-gray-50 transition-colors flex items-center justify-between"
                  >
                    <span>收入</span>
                    <i className={`fas fa-chevron-right text-[10px] transition-transform ${showIncomeSubmenu ? 'rotate-90' : ''}`}></i>
                  </button>
                  {showIncomeSubmenu && (
                    <div className="absolute left-full top-0 ml-1 bg-white rounded-xl shadow-xl border border-gray-200 min-w-[140px]">
                      <button
                        onClick={() => {
                          setTreeFilter('income');
                          setShowTypeDropdown(false);
                          setShowIncomeSubmenu(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs transition-colors ${
                          treeFilter === 'income'
                            ? 'bg-indigo-50 text-indigo-700 font-medium'
                            : 'text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        全部收入
                      </button>
                      {incomeTypes.map(t => (
                        <button
                          key={t.id}
                          onClick={() => {
                            setTreeFilter(`income:${t.id}`);
                            setShowTypeDropdown(false);
                            setShowIncomeSubmenu(false);
                          }}
                          className={`w-full text-left px-3 py-2 text-xs transition-colors ${
                            treeFilter === `income:${t.id}`
                              ? 'bg-indigo-50 text-indigo-700 font-medium'
                              : 'text-gray-700 hover:bg-gray-50'
                          }`}
                        >
                          {t.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  onClick={() => {
                    setTreeFilter('virtual');
                    setShowTypeDropdown(false);
                    setShowExpenseSubmenu(false);
                    setShowIncomeSubmenu(false);
                  }}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors ${
                    treeFilter === 'virtual'
                      ? 'bg-indigo-50 text-indigo-700 font-medium'
                      : 'text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  {VIRTUAL_WITHDRAWAL_TYPE_NAME}
                </button>
              </div>
            )}
          </div>

          <button
            onClick={() => {
              if (filterPaymentType === 'all') {
                setFilterPaymentType('cash');
              } else if (filterPaymentType === 'cash') {
                setFilterPaymentType('nonCash');
              } else {
                setFilterPaymentType('all');
              }
            }}
            className={`flex-shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 flex items-center gap-1 ${
              filterPaymentType === 'all'
                ? 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                : 'bg-indigo-500 text-white'
            }`}
          >
            <i className="fas fa-exchange-alt text-[10px]"></i>
            {filterPaymentType === 'all' ? '渠道' :
             filterPaymentType === 'cash' ? '现金' : '非现金'}
          </button>

          <div className="relative flex-shrink-0">
            <button
              onClick={() => {
                // 金额筛选只有「模糊等于」一种模式：有值即视为启用，清空即回到不限
                if (hasAmountFilter) {
                  setFilterAmountMin('');
                  setFilterAmountMode('none');
                  setShowAmountDropdown(false);
                } else {
                  setShowAmountDropdown(!showAmountDropdown);
                }
              }}
              title={hasAmountFilter ? '点击清除金额筛选' : '按金额模糊筛选'}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 flex items-center gap-1 ${
                hasAmountFilter
                  ? 'bg-indigo-500 text-white'
                  : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
            >
              {hasAmountFilter ? `=${filterAmountMin}` : '金额'}
              <i className={`fas ${hasAmountFilter ? 'fa-times' : 'fa-chevron-down'} text-[10px]`}></i>
            </button>

            {showAmountDropdown && (
              <div className="amount-dropdown-container absolute top-full right-0 mt-1 bg-white rounded-xl shadow-xl border border-gray-200 z-40 p-3 min-w-[200px]">
                <input
                  type="text"
                  inputMode="decimal"
                  autoFocus
                  value={filterAmountMin}
                  onChange={(e) => {
                    const next = e.target.value.replace(/[^0-9.]/g, '');
                    // ⚠️ 必须同步 filterAmountMode：服务端与客户端两处金额分支都以
                    // amountFilterMode === 'eq' 为总开关，只写 filterAmountMin 会让
                    // mode 永远停在 'none' → 两处同时短路 → 输入后列表毫无反应
                    setFilterAmountMin(next);
                    const nextMode = normalizeAmountKeyword(next) ? 'eq' : 'none';
                    setFilterAmountMode(nextMode);
                    console.log('[DetailPage] 金额筛选输入', {
                      raw: e.target.value,
                      next,
                      nextMode,
                      willTriggerQuery: nextMode === 'eq' && !!normalizeAmountKeyword(next)
                    });
                  }}
                  placeholder="如 16 → 16/16.5/165"
                  className="w-full bg-gray-50 rounded-lg px-2 py-1.5 text-base text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                />
              </div>
            )}
          </div>

          <DateRangePicker
            startDate={startDate}
            endDate={endDate}
            onChange={(start, end) => {
              setStartDate(start);
              setEndDate(end);
            }}
          />
          {(startDate || endDate) && (
            <button
              onClick={() => { setStartDate(''); setEndDate(''); }}
              className="text-xs text-gray-500 hover:text-gray-700"
              title="清除日期范围"
            >
              <i className="fas fa-times"></i>
            </button>
          )}
        </div>

        {/* 第二行：搜索框 + 重置按钮 */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <input
              type="text"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setActiveSearchKeyword(searchKeyword);
                }
              }}
              placeholder="搜索备注"
              className="w-full bg-gray-50 rounded-lg pl-3 pr-8 py-1.5 text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
            />
            <button
              onClick={() => setActiveSearchKeyword(searchKeyword)}
              className="absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-indigo-500 transition-colors"
              title="搜索"
            >
              <i className="fas fa-search text-xs"></i>
            </button>
          </div>

          <button
            onClick={() => {
              setTreeFilter('all');
              setFilterPaymentType('all');
              setFilterAmountMode('none');
              setFilterAmountMin('');
              setFilterAmountMax('');
              setStartDate('');
              setEndDate('');
              setSearchKeyword('');
              setActiveSearchKeyword('');
            }}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 flex items-center gap-1 ${
              (treeFilter !== 'all' || filterPaymentType !== 'all' || hasAmountFilter || startDate || endDate || activeSearchKeyword)
                ? 'bg-indigo-500 text-white hover:bg-indigo-600'
                : 'bg-gray-100 text-gray-400 cursor-not-allowed'
            }`}
            title="重置所有筛选"
            disabled={treeFilter === 'all' && filterPaymentType === 'all' && !hasAmountFilter && !startDate && !endDate && !activeSearchKeyword}
          >
            <i className="fas fa-redo-alt text-xs"></i>
            重置
          </button>
        </div>
      </div>

      <div ref={detailListRef} className="flex-1 overflow-y-auto min-h-0 pb-[12px]">
        {filteredTransactions.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-gray-300 text-6xl mb-4">
              <i className="fas fa-inbox"></i>
            </div>
            <p className="text-gray-400 text-base">暂无数据</p>
          </div>
        ) : (
          /* 用 flex + gap 取代 space-y-3：分隔线改成绝对定位后高度为 0，
             space-y-* 靠 margin-top 生效会给它也加间距、且无法让卡片严格等分剩余空间。
             pb-[12px] 落在滚动容器自身 → detailListRef 量到的 clientHeight 含它，
             measure 里已同步减去 CARD_GAP（padding 在内侧，不会撑出滚动条）。
             ⚠️ 这里保持 min-height:100%（不是 height）：卡片总高一旦超过可视高需要能撑开滚动；
             等高完全交给卡片自身的 flex-basis / grow / shrink，不依赖本节点高度。 */
          <div
            className="flex flex-col"
            style={{ minHeight: '100%', gap: `${CARD_GAP}px` }}
          >
          {filteredTransactions.map((t, i) => {
            let showDivider = false;
            let isMonthDivider = false;

            if (i > 0) {
              const prevTransaction = filteredTransactions[i - 1];
              const currentDate = new Date(t.transaction_time);
              const prevDate = new Date(prevTransaction.transaction_time);

              const currentYear = currentDate.getFullYear();
              const currentMonth = currentDate.getMonth();
              const currentDay = currentDate.getDate();

              const prevYear = prevDate.getFullYear();
              const prevMonth = prevDate.getMonth();
              const prevDay = prevDate.getDate();

              if (currentYear !== prevYear || currentMonth !== prevMonth) {
                showDivider = true;
                isMonthDivider = true;
              }
              else if (currentDay !== prevDay) {
                showDivider = true;
              }
            }

            return (
              /* 卡片根节点：固定等高（由列表容器可视高推导）+ flex 列布局。
                 ⚠️ 不能加 overflow-hidden —— 备注「展开」时要能溢出到卡片之外（用户明确要求），
                 收起态的卡内折叠靠备注自身 line-clamp + 卡片固定高度共同实现。 */
              <div
                key={t.id}
                className="tx-card flex flex-col bg-white rounded-2xl shadow-lg shadow-gray-200/50 p-4 pr-[92px] hover:shadow-xl transition-shadow duration-200 relative"
                style={cardStyle}
              >
                {/* 分隔线：绝对定位在卡片「上边缘」，靠负 top + translateY(-100%) 整体抬到
                    gap 空隙里 → 完全不占纵向空间（固定高度下若仍进文档流，跨日/跨月那页必然挤掉最后一条）。
                    ⚠️ 不能只写 -top-[Npx]：border-top 的边框本体位于元素盒子上边缘「之外」
                    （向上占 border-width），只偏移半个 gap 会让线条跑到上一条卡片的下边缘去。
                    月份名做成右上角小标签（同样脱离文档流），pointer-events-none 保证不挡点击。 */}
                {showDivider && (
                  <>
                    <div
                      className={`pointer-events-none absolute left-0 right-0 -top-[6px] -translate-y-full ${
                        isMonthDivider ? 'border-t-[3px] border-indigo-300' : 'border-t-2 border-gray-200'
                      }`}
                    />
                    {isMonthDivider && (
                      <div className="pointer-events-none absolute top-1 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] leading-none font-medium text-indigo-500">
                        {new Date(t.transaction_time).toLocaleString('zh-CN', { year: 'numeric', month: 'long' })}
                      </div>
                    )}
                  </>
                )}

                {/* 内容行：卡片是 flex-col，本行 flex-1 吃掉固定等高后剩下的全部空间。
                    ⚠️ items-center（不是 items-start）：卡片高度由可视高推导、与内容无关，
                    无备注时内容只有标签+时间两行，贴顶会在底部留一大片空白。
                    让信息块在卡片内垂直居中，上下留白对称；金额/按钮本就相对卡片根
                    top-1/2 居中，居中后左右两块处于同一水平带。 */}
                <div className="flex flex-1 min-h-0 justify-between items-center">
                  <div className="flex flex-col flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-nowrap overflow-x-auto scrollbar-hide">
                      <span className={`inline-block px-2.5 py-0.5 text-[10px] font-medium rounded-full whitespace-nowrap ${
                        t.is_virtual
                          ? 'bg-violet-100 text-violet-600'
                          : t.transaction_type === 'expense'
                            ? 'bg-rose-100 text-rose-600'
                            : 'bg-emerald-100 text-emerald-600'
                      }`}>
                        {t.is_virtual ? VIRTUAL_WITHDRAWAL_TYPE_NAME : (t.transaction_type === 'expense' ? '支出' : '收入')}
                      </span>
                      {!t.is_virtual && (() => {
                        const typeName = getTypeName(t);
                        const typeList = t.transaction_type === 'expense' ? expenseTypes : incomeTypes;
                        const typeInfo = typeList.find(tp => tp.name === typeName);
                        const colorInfo = typeInfo?.color ? PASTEL_COLORS.find(c => c.bg === typeInfo.color) : null;
                        return (
                          <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-medium whitespace-nowrap ${
                            colorInfo ? `${colorInfo.bg} ${colorInfo.text}` : 'bg-gray-100 text-gray-600'
                          }`}>
                            {typeName}
                          </span>
                        );
                      })()}
                      {!t.is_virtual && (
                        <span className={`text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap ${
                          t.is_non_cash
                            ? 'bg-blue-100 text-blue-600'
                            : 'bg-amber-100 text-amber-600'
                        }`}>
                          {t.is_non_cash ? '非现金' : '现金'}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-gray-400 mt-1.5">
                      {new Date(t.transaction_time).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </div>
                    {/* 备注单行截断，无「展开」交互：看全文走浮层或编辑弹窗。
                        ⚠️ 截断用 truncate（nowrap + overflow:hidden + ellipsis），不用 line-clamp-1 ——
                        后者靠 display:-webkit-box 生效，在 flex 列子项里对可用宽的解析会失真。
                        仅当实测确实被截断时，hover / 点击才弹完整备注浮层（2 秒自动消失）。 */}
                    {t.note && (
                      <div
                        ref={bindNoteRef(t.id)}
                        onMouseEnter={() => showNotePopup(t)}
                        onMouseLeave={hideNotePopup}
                        onClick={() => showNotePopup(t)}
                        className={`mt-1 w-full min-w-0 truncate text-xs text-gray-500 leading-relaxed ${
                          notePopup?.id === t.id ? 'text-gray-700' : ''
                        }`}
                      >
                        {t.note}
                      </div>
                    )}
                  </div>
                  <div className="absolute right-16 top-1/2 -translate-y-1/2">
                    <div className={`font-bold text-lg whitespace-nowrap ${t.transaction_type === 'expense' ? 'text-rose-600' : 'text-emerald-600'}`}>
                      {t.transaction_type === 'expense' ? '-' : '+'}{Number(t.amount).toFixed(2)}
                    </div>
                  </div>
                </div>

                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex flex-col gap-1">
                  {!t.is_virtual && (
                    <button
                      onClick={() => openEditModal(t)}
                      onTouchStart={(e) => e.stopPropagation()}
                      className="w-8 h-8 rounded-full bg-indigo-50 text-indigo-600 hover:bg-indigo-100 flex items-center justify-center transition-colors touch-manipulation"
                    >
                      <i className="fas fa-edit text-xs"></i>
                    </button>
                  )}
                  <button
                    onClick={() => deleteTransaction(t.id)}
                    onTouchStart={(e) => e.stopPropagation()}
                    className="w-8 h-8 rounded-full bg-rose-50 text-rose-600 hover:bg-rose-100 flex items-center justify-center transition-colors touch-manipulation"
                  >
                    <i className="fas fa-trash text-xs"></i>
                  </button>
                </div>
              </div>
            );
          })}
          </div>
        )}
        </div>
      </div>

      {/* 分页栏 - 固定在导航栏上方，不随列表滚动 */}
      {filteredTransactions.length > 0 && (
        <div
          className="fixed left-0 right-0 z-40 bg-white/95 backdrop-blur-sm border-t border-gray-100 shadow-[0_-2px_12px_rgba(0,0,0,0.05)]"
          style={{ bottom: PAGINATION_BAR_BOTTOM }}
        >
          <div className="max-w-md mx-auto px-4 py-2 flex items-center justify-center gap-4">
            <button
              onClick={() => fetchTransactions(transactionPage - 1, false)}
              disabled={transactionPage === 0}
              className="px-3.5 py-1.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-indigo-50 text-indigo-600 hover:bg-indigo-100 disabled:hover:bg-indigo-50"
            >
              <i className="fas fa-chevron-left mr-1"></i>
              上一页
            </button>
            <span className="text-sm text-gray-500 whitespace-nowrap">
              第 {transactionPage + 1} / {Math.ceil(totalTransactionCount / TRANSACTIONS_PER_PAGE) || 1} 页
            </span>
            <button
              onClick={() => fetchTransactions(transactionPage + 1, false)}
              disabled={!paginationRef.current.hasMore}
              className="px-3.5 py-1.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed bg-indigo-50 text-indigo-600 hover:bg-indigo-100 disabled:hover:bg-indigo-50"
            >
              下一页
              <i className="fas fa-chevron-right ml-1"></i>
            </button>
          </div>
        </div>
      )}
      </>
      )}
      </>
      )}

      {/* 长备注浮层：fixed 定位到被截断的备注正下方，2 秒自动消失；
          滚动 / 切 Tab / 鼠标移出都会提前收起（见 showNotePopup / hideNotePopup）。
          pointer-events-none 保证它不挡住卡片上的编辑、删除按钮。 */}
      <AnimatePresence>
        {notePopup && (
          <motion.div
            key={notePopup.id}
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
            className="pointer-events-none fixed z-[80] rounded-xl bg-gray-900/90 px-3 py-2 text-xs leading-relaxed text-white shadow-xl backdrop-blur-sm"
            style={{
              top: notePopup.top,
              left: notePopup.left,
              maxWidth: `min(${Math.max(notePopup.width, 260)}px, calc(100vw - 24px))`,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {notePopup.text}
          </motion.div>
        )}
      </AnimatePresence>

      <EditModal
        transaction={editingTransaction}
        isOpen={isEditModalOpen}
        onClose={closeEditModal}
        onSave={handleSave}
        expenseTypes={expenseTypes}
        incomeTypes={incomeTypes}
      />

      <AnimatePresence>
        {deletingId && (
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
                <p className="text-gray-500">确定要删除这条记录吗?此操作无法撤销。</p>
              </div>
              <div className="flex gap-3">
                <button
                  onClick={() => setDeletingId(null)}
                  className="flex-1 py-3 bg-gray-100 text-gray-600 font-semibold rounded-2xl hover:bg-gray-200 transition-colors"
                >
                  取消
                </button>
                <button
                  onClick={() => {
                    if (deletingId) confirmDeleteDirect(deletingId);
                    setDeletingId(null);
                  }}
                  className="flex-1 py-3 bg-rose-500 text-white font-semibold rounded-2xl shadow-lg shadow-rose-500/30 hover:bg-rose-600 transition-colors"
                >
                  删除
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      </div>
    </div>
  );
};

export default DetailPage;
