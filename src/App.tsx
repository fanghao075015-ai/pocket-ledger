import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import { HashRouter, Link, useLocation, useNavigate } from 'react-router-dom';
const PlaceholderPage = lazy(() => import('./pages/PlaceholderPage'));
const DetailPage = lazy(() => import('./pages/DetailPage'));
import { motion, AnimatePresence } from 'framer-motion';
import type { Database } from './supabase/types';
import { toUTCISOString, formatLocalDate, sortRanking, excludeVirtual } from './utils/dateUtils';
import SalaryComparisonCard from './components/SalaryComparisonCard';
import AnnualIncomeCard from './components/AnnualIncomeCard';
import EmailBackupCard from './components/EmailBackupCard';
import NoteSuggestions from './components/NoteSuggestions';
// 统一数据服务层
import {
  fetchExpenseTypes,
  fetchIncomeTypes,
  fetchAllTypesParallel,
  fetchLastExpense,
  fetchStatsAggregate,
  fetchMonthlyTransactions,
  fetchTransactions as fetchTransactionsService,
  buildTransactionParamsKey,
  fetchSummaryData as fetchSummaryDataService,
  fetchRemainingMoney,
  computeLatestEstimatedRemaining,
  invalidateTransactionCache,
  invalidateTypesCache,
  invalidateLocalStorage,
  // 新增：写操作封装
  insertTransaction,
  primeLastExpenseCache,
  subscribeLastExpense,
  refreshLastExpenseState,
  deleteTransaction as deleteTransactionFromDB,
  fetchAllTransactionsForExport,
  updateTypeColor,
  insertType,
  updateTypeName,
  deactivateType,
  fetchActiveExpenseTypes,
  fetchAllExpenseTypes,
  fetchAllIncomeTypes,
  fetchAnnualIncomeSettings,
  upsertAnnualIncomeSettings,
  // 备注历史候选
  fetchNoteSuggestions,
  getCachedNoteSuggestions,
  subscribeNoteSuggestions,
  primeNoteSuggestions,
  buildNoteSuggestionParamsKey,
  fetchPostSalaryData as fetchPostSalaryDataService,
  // 预计剩余金额（与统计页 RemainingMoneyCard 同一数据源）
  getCachedEstimatedRemaining,
  subscribeEstimatedRemaining,
  bootstrapLocalMirror,
  subscribeRemoteDataChanged,
  type NoteSuggestion,
} from './services/dataService';
import { bootstrapLocalFirst, subscribeSyncState, hasPendingLocalOps } from './services/syncService';
import { maybeAutoBackupToGithub, markGithubBackupDirty } from './services/githubBackupService';
import { requestQueue } from './services/requestQueue';
import {
  appStore,
} from './services/appStore';

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];

// ==================== 统计默认视图参数（跨文件契约）====================
// DetailPage 的默认 viewMode='monthly'，且 chartStartDate/chartEndDate 初始化为
// 当月首日 / 今日，因此 buildStatsParams() 在默认态下产出的是「显式带上本月区间」的参数。
// 这里的取值必须与之完全一致（字段集合 + undefined 取值），否则 JSON.stringify 出的
// paramsKey 永不相等 → 记账后的预热结果 Store / localStorage 都读不到，白跑一次请求。
function buildDefaultStatsParams() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return {
    viewMode: 'monthly' as const,
    selectedDate: undefined,
    startDate: `${year}-${month}-01`,
    endDate: `${year}-${month}-${day}`,
  };
}

/**
 * 记账成功后主动回源统计聚合（不等用户切 Tab）。
 * get-stats 不走 requestQueue，不会挤占记账链路的限流额度；
 * 结果经 dataService 的广播出口推给已挂载的统计页组件。
 */
async function prewarmStatsAggregate(): Promise<void> {
  await fetchStatsAggregate(buildDefaultStatsParams());
}

/**
 * 记账成功后主动回源「发薪后支出」数据（不等用户切 Tab）。
 * PostSalaryCard 的取数 effect 只依赖 [salaryType]，记账不会让它重跑；
 * invalidateTransactionCache() 虽已清掉两级缓存，但没人去读 → 必须在此主动调用一次，
 * 结果经 dataService 的 subscribePostSalary 广播出口推给已挂载的卡片。
 * salaryTypeId 从类型快照同步读取（与 PostSalaryCard 同一口径：名称含「工资/薪资」），
 * 读不到则静默跳过 —— 卡片下次挂载时仍会自行取数。
 */
async function prewarmPostSalary(): Promise<void> {
  const snapshot = appStore.getSlice('types').data;
  if (!snapshot?.income) {
    console.log('[AccountingForm] 发薪后预热跳过：类型快照未就绪');
    return;
  }
  const salaryType = snapshot.income.find(
    (t: any) => t.name.includes('工资') || t.name.includes('薪资')
  );
  if (!salaryType) {
    console.log('[AccountingForm] 发薪后预热跳过：未找到工资类收入类型');
    return;
  }
  console.log('[AccountingForm] 记账成功，主动回源发薪后数据', { salaryTypeId: salaryType.id });
  await fetchPostSalaryDataService(salaryType.id);
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const Navigation = () => {
  const location = useLocation();

  // local-first：待同步角标 —— 云端写失败/离线时队列积压，静默提示而非打扰
  const [syncState, setSyncState] = useState<{ pending: number; syncing: boolean }>({ pending: 0, syncing: false });
  useEffect(() => subscribeSyncState(setSyncState), []);
  // 多端拉平：前台合并合入其他设备数据后，标脏派生切片，
  // 统计/明细视图下次激活时以最新本地数据重算（local-first 下 loader 零网络）。
  useEffect(
    () =>
      subscribeRemoteDataChanged(() => {
        appStore.markDirty(['stats', 'chart', 'transactions']);
      }),
    []
  );

  const tabs = [
    { path: '/records', label: '统计', icon: 'fa-list' },
    { path: '/detail', label: '明细', icon: 'fa-receipt' },
    { path: '/settings', label: '设置', icon: 'fa-cog' },
  ];

  return (
    <>
      <nav
        className="fixed bottom-0 left-0 right-0 z-50 bg-white border-t border-gray-100"
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      >
        {syncState.pending > 0 && (
          <div className="absolute -top-7 right-3 flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-[11px] text-amber-600">
            <i className={`fas ${syncState.syncing ? 'fa-circle-notch fa-spin' : 'fa-cloud-arrow-up'} text-[10px]`}></i>
            <span>待同步 {syncState.pending} 条</span>
          </div>
        )}
        <div className="flex">
          <Link
            to="/"
            className={`flex-1 flex flex-col items-center justify-center py-3 transition-colors duration-150 ${
              location.pathname === '/'
                ? 'text-indigo-500'
                : 'text-gray-400 hover:text-gray-600'
            }`}
          >
            <i className="fas fa-plus text-lg mb-1"></i>
            <span className="text-xs font-medium">记账</span>
          </Link>

          {tabs.map((tab) => (
            <Link
              key={tab.path}
              to={tab.path}
              className={`flex-1 flex flex-col items-center justify-center py-3 transition-colors duration-150 ${
                location.pathname === tab.path
                  ? 'text-indigo-500'
                  : 'text-gray-400 hover:text-gray-600'
              }`}
            >
              <i className={`fas ${tab.icon} text-lg mb-1`}></i>
              <span className="text-xs font-medium">{tab.label}</span>
            </Link>
          ))}
        </div>
      </nav>
    </>
  );
};

const Toast = ({ message, onClose }: { message: string; onClose: () => void }) => {
  useEffect(() => {
    const timer = setTimeout(onClose, 2000);
    return () => clearTimeout(timer);
  }, [onClose]);

  return (
    <motion.div
      initial={{ opacity: 0, y: -20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -20 }}
      className="fixed top-12 left-1/2 -translate-x-1/2 z-50 bg-gray-800 text-white px-6 py-3 rounded-xl shadow-lg text-sm font-medium pointer-events-none"
    >
      {message}
    </motion.div>
  );
};

const AccountingForm = ({ active = true }: { active?: boolean }) => {
  const navigate = useNavigate();
  const [transactionType, setTransactionType] = useState<'expense' | 'income'>('expense');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [amount, setAmount] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [isNonCash, setIsNonCash] = useState(false);
  const [note, setNote] = useState('');
  const [dateTime, setDateTime] = useState(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
  });
  const [expenseTypes, setExpenseTypes] = useState<ExpenseType[]>([]);
  const [incomeTypes, setIncomeTypes] = useState<IncomeType[]>([]);
  const [message, setMessage] = useState('');
  const [lastExpense, setLastExpense] = useState<{category: string, amount: number} | null>(null);

  // 「预计剩余金额」：与统计页 RemainingMoneyCard 完全同一数据源（dataService 模块级派生缓存）。
  // 首帧同步读缓存立即出数；后台重算完成后经 subscribeEstimatedRemaining 推给本组件。
  // 记账成功后 App 层已调用 computeLatestEstimatedRemaining(true) 主动重算，这里无需重复触发。
  const [estimatedRemaining, setEstimatedRemaining] = useState<number | null>(() => getCachedEstimatedRemaining());

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeEstimatedRemaining((value) => {
      if (cancelled) return;
      // null 是「缓存作废 / 重算失败」的信号，不能把已有数字刷成空 —— 保持原值，
      // 交给下一次成功广播或用户手动刷新统计页时回源。
      if (value !== null) setEstimatedRemaining(value);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  // 合并初始化请求：使用并行请求加速首屏加载
  useEffect(() => {
    // local-first 冷启动：先用 IndexedDB（唯一真相源）秒填 types/transactions 切片首帧，
    // 再后台执行云端同步引导（存量迁移 / 建镜像 / 增量合并 / 推送待同步行）。失败静默。
    bootstrapLocalMirror({
      primeTypes: (data) => appStore.primeTypesFromLocal(data),
      primeTransactions: (snapshot) => appStore.primeTransactionsFromLocal(snapshot),
    })
      .then(() => bootstrapLocalFirst())
      // 同步引导完成后，本地数据可能已被 pullMerge 更新 → 标脏 stats/chart，
      // 下次视图激活时以最新本地流水重算聚合（local-first 下 loader 零网络）。
      .then(() => appStore.markDirty(['stats', 'chart']))
      .catch(() => {});
    // GitHub 自动备份：启动时恢复跨会话遗留脏标并静默补传（失败仅记状态，不打扰）
    maybeAutoBackupToGithub();
    // 自愈：云端仍有本机未推完的操作（上次退出/崩溃时 dirty 内存标志丢失）→ 重新标脏
    hasPendingLocalOps()
      .then((has) => {
        if (has) markGithubBackupDirty();
      })
      .catch(() => {});
    const initLoad = async () => {
      try {
        console.log('[AccountingForm] 开始初始化加载');

        // 类型数据走全局 Store：命中快照则同步返回，不再重复请求
        const typesResult = await appStore.loadTypes(async () => {
          const [expense, income] = await Promise.all([fetchExpenseTypes(), fetchIncomeTypes()]);
          return { expense, income };
        });
        const expenseRecord = await fetchLastExpense();

        // 设置类型
        setExpenseTypes(typesResult.expense);
        setIncomeTypes(typesResult.income);
        const diningType = typesResult.expense.find((t: any) => t.name.includes('餐饮') || t.name.includes('餐'));
        if (diningType && !categoryId) {
          setCategoryId(diningType.id.toString());
        }

        // 设置最近一笔真实支出（占位符展示用）：改走模块级状态，
        // 首次查询结果会经 subscribeLastExpense 广播回填，无需在此直接 setState。
        if (expenseRecord) {
          const categoryName = typesResult.expense.find((t: any) => t.id === expenseRecord.category_id)?.name || '其他';
          setLastExpense({ category: categoryName, amount: expenseRecord.amount });
        }

        console.log('[AccountingForm] 初始化加载完成');
      } catch (error) {
        console.error('[AccountingForm] 初始化加载失败:', error);
      }
    };
    initLoad();
    // 预热「最近支出」模块级状态：若首挂时 fetchLastExpense 命中 localStorage，
    // 这里同步写入模块缓存，后续明细页写操作即可基于真值做乐观比较。
    refreshLastExpenseState().catch(() => {});
  }, []);

  // 提前预热 DetailPage 的代码分包：只下载并解析 JS，不挂载组件、不发业务请求。
  // 懒挂载会让首次点「统计」时先卡在 Suspense 的「加载中...」等 chunk 下载，
  // 这里把这段纯代码下载挪到记账页空闲期，与后端限流队列完全无关。
  //
  // 时机约束（弱网）：必须等首屏 load 完成、且浏览器空闲时才下载这 32KB 分包，
  // 否则会和首屏 CSS/JS 抢同一条带宽，把「冷启动慢」变得更慢；省流模式 / 2G 网络直接跳过。
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const conn = (navigator as any).connection;
    const tooSlow =
      !!conn && (conn.saveData === true || /(^|-)2g$/.test(String(conn.effectiveType || '')));
    if (tooSlow) return;

    const start = () => {
      if (cancelled) return;
      const ric = (window as any).requestIdleCallback;
      if (typeof ric === 'function') {
        const id = ric(() => {
          if (!cancelled) import('./pages/DetailPage').catch(() => {});
        }, { timeout: 4000 });
        timer = id;
      } else {
        timer = window.setTimeout(() => {
          if (!cancelled) import('./pages/DetailPage').catch(() => {});
        }, 2000);
      }
    };

    if (document.readyState === 'complete') {
      start();
    } else {
      window.addEventListener('load', start, { once: true });
    }

    return () => {
      cancelled = true;
      window.removeEventListener('load', start);
      if (timer !== undefined) {
        const cic = (window as any).cancelIdleCallback;
        if (typeof cic === 'function') cic(timer);
        else window.clearTimeout(timer as any);
      }
    };
  }, []);

  // 页面空闲时预加载统计页面需要的数据（写入全局 Store，供 DetailPage 秒开命中）
  useEffect(() => {
    const timer = setTimeout(async () => {
      // 构建与 DetailPage 完全一致的参数格式，确保缓存 paramsKey 匹配
      const defaultStatsParams = buildDefaultStatsParams();
      const { startDate: monthStart, endDate: today } = defaultStatsParams;

      console.log('[AccountingForm] 预加载统计/明细数据:', { monthStart, today });

      // 预加载统计数据（monthly 模式，与 DetailPage 默认 viewMode 一致）。
      // paramsKey 的字段集合与取值必须与 DetailPage.buildStatsParams() 完全一致：
      // selectedDate 用 undefined（JSON.stringify 会省略该键），不能传 null，
      // 否则 DetailPage 永远命中不了这份预加载快照。
      const statsParamsKey = JSON.stringify(defaultStatsParams);
      appStore
        .loadStats(
          statsParamsKey,
          async () => {
            const result = await fetchStatsAggregate(buildDefaultStatsParams());
            if (!result) throw new Error('统计接口返回空结果');
            return {
              income: result.income || 0,
              cashExpense: result.cashExpense || 0,
              nonCashExpense: result.nonCashExpense || 0,
              ranking: result.ranking || [],
              dailyRanking: result.dailyRanking || [],
              expenseTypes: result.expenseTypes,
            };
          },
          { silent: true }
        )
        .catch((error) => {
          console.warn('[AccountingForm] 统计预加载失败，进入页面时会重新请求:', error);
        });

      // 预加载交易列表（默认查询，无筛选条件）——同样写入 Store 快照
      // ⚠️ 切片键必须与 DetailPage / service 落盘键 / 冷启动快照同源，统一由
      //   buildTransactionParamsKey 生成。原先此处手写 {page,pageSize,startDate...}
      //   字面量，与 DetailPage 用的字段集合永不相等 → appStore 那个唯一的
      //   _paramsKey 槽位被两个键来回顶掉，预热结果读不到、每次切页重新拉服务端。
      const listParamsKey = buildTransactionParamsKey({ page: 0, pageSize: 5 });
      appStore
        .loadTransactions(
          listParamsKey,
          async () => await fetchTransactionsService({ page: 0, pageSize: 5 }),
          { silent: true }
        )
        .catch(() => {});

      // 预加载剩余金额列表 + 「预计剩余金额」计算结果。
      // 后者必须一起预热：它依赖 fetchRemainingMoney → fetchEstimatedRemainingData 两跳，
      // 若等统计 Tab 的 RemainingMoneyCard 挂载才开始算，用户首次切过去必然先看到「—」。
      // computeLatestEstimatedRemaining 内部有 pending 合并，组件同时调用也只会发一份请求。
      fetchRemainingMoney()
        .then(() => computeLatestEstimatedRemaining())
        .catch((error) => {
          console.warn('[AccountingForm] 预计剩余金额预热失败，进入统计页时会重新计算:', error);
        });
    }, 2000);
    return () => clearTimeout(timer);
  }, []);

  // 记账成功后：列表切片即时插入（乐观），统计/预算等标脏，等视图激活时静默刷新
  const refreshLastExpense = async (justSaved?: Transaction) => {
    try {
      // 「最近支出」占位符优先复用刚写入数据库的真实记录：
      // 省掉一次串行请求，也避免被队列 minInterval 250ms 拖住按钮解锁时机。
      // 若本次保存的是收入/虚拟记录（不能作占位符），refreshLastExpenseState 会清缓存并回源查库。
      await refreshLastExpenseState(justSaved);
    } catch (error) {
      console.error('刷新最近支出失败:', error);
    }
  };

  // 【关键】订阅模块级「最近支出」状态：Tab 常驻显隐下本组件不会重挂载，
  // 明细页删除/编辑最新一笔支出后由 dataService 广播新值推到这里，占位符才能同步更新。
  // expenseTypes 用 ref 读取，避免类型列表变化时反复退订/重订阅。
  const expenseTypesRef = useRef<ExpenseType[]>([]);
  useEffect(() => {
    expenseTypesRef.current = expenseTypes;
  }, [expenseTypes]);

  useEffect(() => {
    const applyRecord = (record: Transaction | null) => {
      if (record) {
        const categoryName =
          expenseTypesRef.current.find((t: any) => t.id === record.category_id)?.name || '其他';
        console.log('[AccountingForm] 收到最近支出广播', { id: record.id, category: categoryName, amount: record.amount });
        setLastExpense({ category: categoryName, amount: record.amount });
      } else {
        console.log('[AccountingForm] 收到最近支出广播：已无真实支出记录，占位符回落默认');
        setLastExpense(null);
      }
    };
    const unsubscribe = subscribeLastExpense(applyRecord);
    return () => {
      unsubscribe();
    };
  }, []);

  // ==================== 备注历史候选 ====================
  // 候选池按「交易类型 + 分类」分键，缓存在 dataService 模块级；
  // 这里只持有当前键对应的那一份 + 浮层开关，组件自身不保存聚合结果。
  const [noteSuggestions, setNoteSuggestions] = useState<NoteSuggestion[]>([]);
  const [noteSuggestOpen, setNoteSuggestOpen] = useState(false);
  const [noteSuggestLoading, setNoteSuggestLoading] = useState(false);
  const [noteSuggestFailed, setNoteSuggestFailed] = useState(false);
  const [noteSuggestError, setNoteSuggestError] = useState<string | null>(null);

  const noteParamsKey = categoryId
    ? buildNoteSuggestionParamsKey(transactionType, parseInt(categoryId))
    : '';

  // 广播回调要按「当前键」过滤，但订阅 effect 的依赖必须为空（Tab 常驻不重挂载），
  // 所以键值走 ref 读取 —— 与上面 expenseTypesRef 同一个套路。
  const noteParamsKeyRef = useRef('');
  useEffect(() => {
    noteParamsKeyRef.current = noteParamsKey;
  }, [noteParamsKey]);

  useEffect(() => {
    const applyList = (list: NoteSuggestion[], paramsKey: string) => {
      if (paramsKey !== noteParamsKeyRef.current) return;
      console.log('[AccountingForm] 收到备注候选广播', { paramsKey, size: list.length });
      setNoteSuggestions(list);
    };
    const unsubscribe = subscribeNoteSuggestions(applyList);
    return () => {
      unsubscribe();
    };
  }, []);

  const loadNoteSuggestions = useCallback(async () => {
    if (!categoryId) return;
    const id = parseInt(categoryId);
    // 首帧先同步灌入已有缓存（内存 → localStorage 冷启动快照），避免浮层空窗
    const cached = getCachedNoteSuggestions(transactionType, id);
    if (cached) setNoteSuggestions(cached);
    setNoteSuggestLoading(true);
    setNoteSuggestFailed(false);
    try {
      const list = await fetchNoteSuggestions(transactionType, id);
      console.log('[AccountingForm] 备注候选加载成功', { paramsKey: noteParamsKey, size: list.length });
      setNoteSuggestions(list);
      setNoteSuggestFailed(false);
      setNoteSuggestError(null);
    } catch (error: any) {
      console.error('[AccountingForm] 备注候选加载失败:', error);
      setNoteSuggestFailed(true);
      // 把失败原因透出到浮层：用户手测时看不到控制台，
      // 「请求失败」和「真没数据」必须能在界面上直接区分。
      setNoteSuggestError(String(error?.message || '未知错误').slice(0, 120));
    } finally {
      setNoteSuggestLoading(false);
    }
  }, [transactionType, categoryId]);

  useEffect(() => {
    // 换类型/换分类后旧候选不再适用，先清空；下次聚焦按新键重新灌入
    setNoteSuggestions([]);
    setNoteSuggestFailed(false);
  }, [noteParamsKey]);

  // 失焦延迟关闭：Safari/iOS 上 input 的 blur 早于候选项的 pointerup/click，
  // 立即卸载浮层会让点击落空（表现为「点了没反应」）。timer 用 ref 持有，避免闭包读到过期值。
  const noteCloseTimerRef = useRef<number | null>(null);
  const clearNoteCloseTimer = () => {
    if (noteCloseTimerRef.current !== null) {
      window.clearTimeout(noteCloseTimerRef.current);
      noteCloseTimerRef.current = null;
    }
  };

  /** 备注框 + 候选列表的整体容器，聚焦后用它做「滚入可视区」 */
  const noteWrapRef = useRef<HTMLDivElement>(null);

  // 【按需最小滚动：不重复定位、不抢系统的活】
  // iOS Safari 聚焦输入框时会自己把输入框顶到键盘上方（第二次起量算得准，首次弹键盘
  // 可能算不出键盘高度而不上推）。原先的补偿是候选区渲染后固定 320ms 调一次
  // scrollIntoView({block:'center'})，有两个毛病：
  //   1) 无条件把「备注框 + 候选列表」拽到屏幕正中 —— 系统已经顶好时也照拽一遍，
  //      观感就是「先被系统定位一次，再按列表重新定位一次」；
  //   2) 它触发时列表高度还在变（先空态 → 再真实候选），smooth 滚动的目标点中途飘。
  // 现在改为：候选区一出现就按「展开完成后的最终高度」算一次，只判断这一块有没有真的
  // 被可视区（含键盘）裁掉；被裁才滚、且只滚刚好够用的距离，位移和展开同时发生；
  // 没被裁就一个像素都不动（系统已经顶好时，绝不会再补一次「重新定位」）。
  const noteSuggestOpenRef = useRef(false);
  /** 平滑滚动在途标记：防止展开动画逐帧触发多次滚动 */
  const noteScrollLockRef = useRef(false);
  useEffect(() => {
    noteSuggestOpenRef.current = noteSuggestOpen;
  }, [noteSuggestOpen]);

  const ensureNoteAreaVisible = useCallback(() => {
    // 平滑滚动在途时不再叠加第二次位移（否则会一帧一帧地"追加"定位）
    if (noteScrollLockRef.current) return;
    const el = noteWrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const visibleTop = vv ? vv.offsetTop : 0;
    // 键盘弹起时 visualViewport.height 变小，这个底边就是「键盘上沿」
    const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    // 候选区正在做高度展开动画时，rect.bottom 只是中间值；改用它的 scrollHeight
    // （内容自然高度）推算「展开完成后」的底边，滚动量一次算准，不必等动画结束再补一次，
    // 这样位移和展开是同一段时间里发生的，不会读成「展开了两次」。
    const listEl = el.querySelector<HTMLElement>('[data-note-suggest]');
    const finalBottom = listEl
      ? Math.max(rect.bottom, listEl.getBoundingClientRect().top + listEl.scrollHeight)
      : rect.bottom;
    const margin = 12;
    let delta = 0;
    if (finalBottom > visibleBottom - margin) {
      delta = finalBottom - (visibleBottom - margin);
    } else if (rect.top < visibleTop + margin) {
      delta = rect.top - (visibleTop + margin);
    }
    if (!delta) return;
    noteScrollLockRef.current = true;
    console.log('[AccountingForm] 备注区被可视区裁掉，按需最小滚动', {
      delta,
      finalBottom,
      visibleBottom,
      scrollYBefore: window.scrollY,
    });
    window.scrollBy({ top: delta, behavior: 'smooth' });
    window.setTimeout(() => {
      noteScrollLockRef.current = false;
    }, 450);
  }, []);

  // 只在两种时机重新判定，且都带防抖，避免展开动画逐帧触发滚动：
  //   1) 备注区自身高度变化（候选展开/收起、条数变化）→ 首帧就按最终高度算，滚动与展开同框；
  //   2) 键盘弹起/收起改变可视区高度 → 等键盘稳定后再判一次（系统已顶好时不会产生任何滚动）。
  useEffect(() => {
    const el = noteWrapRef.current;
    if (!el) return;
    let timer: number | null = null;
    const schedule = (delay: number) => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (noteSuggestOpenRef.current) ensureNoteAreaVisible();
      }, delay);
    };
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => schedule(0))
        : null;
    ro?.observe(el);
    const vv = window.visualViewport;
    const onViewportResize = () => schedule(150);
    vv?.addEventListener('resize', onViewportResize);
    return () => {
      ro?.disconnect();
      vv?.removeEventListener('resize', onViewportResize);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [ensureNoteAreaVisible]);

  const handleNoteFocus = () => {
    clearNoteCloseTimer();
    setNoteSuggestOpen(true);
    loadNoteSuggestions();
  };

  const handleNoteBlur = () => {
    clearNoteCloseTimer();
    // 220ms：候选项选中完全依赖 click，而 iOS 上 input 的 blur 早于 click 到达，
    // 这段延迟就是保证「点击能落到候选项」的唯一兜底（blur→click 间隔通常 <100ms）。
    noteCloseTimerRef.current = window.setTimeout(() => {
      noteCloseTimerRef.current = null;
      setNoteSuggestOpen(false);
      console.log('[AccountingForm] 失焦延迟到点，关闭备注候选');
    }, 220);
  };

  const handleNoteSelect = (selected: string) => {
    clearNoteCloseTimer();
    setNote(selected);
    setNoteSuggestOpen(false);
  };

  useEffect(
    () => () => {
      clearNoteCloseTimer();
    },
    []
  );

  // 继续输入时按包含关系收窄候选（纯本地过滤，不再发请求）
  const visibleNoteSuggestions = useMemo(() => {
    const kw = note.trim().toLowerCase();
    if (!kw) return noteSuggestions;
    return noteSuggestions.filter((s) => s.note.toLowerCase().includes(kw));
  }, [note, noteSuggestions]);

  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amount || !categoryId || isSubmitting) return;

    setIsSubmitting(true);
    try {
      // 【修复核心】：直接读取当前的 dateTime
      // 如果用户没改，它是初始的当前时间
      // 如果用户改了，它就是用户修改的时间
      const targetTimeStr = dateTime;

      // 转换时区为 UTC ISO 字符串
      const localDate = new Date(targetTimeStr);
      const localISOString = toUTCISOString(localDate);

      const record = await insertTransaction({
        transaction_time: localISOString,
        transaction_type: transactionType,
        amount: parseFloat(amount),
        category_id: parseInt(categoryId),
        category_type: transactionType,
        is_non_cash: isNonCash,
        note: note || undefined,
      });

      // 写操作统一契约：insertTransaction 失败即 throw，不再解构 { error }
      showToast('保存成功');
      markGithubBackupDirty();

      // 表单立即重置并解锁按钮 —— 后续收尾请求不再阻塞用户记下一笔
      setAmount('');
      setNote('');
      setIsNonCash(false);
      setIsSubmitting(false);

      // 【关键】：只有在保存成功后，才将时间重置为"当前时间"，为下一笔记账做准备
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      const h = String(now.getHours()).padStart(2, '0');
      const min = String(now.getMinutes()).padStart(2, '0');
      const s = String(now.getSeconds()).padStart(2, '0');
      setDateTime(`${y}-${m}-${d}T${h}:${min}:${s}`);

      // 恢复默认分类
      const diningType = expenseTypes.find(t => t.name.includes('餐饮') || t.name.includes('餐'));
      if (diningType) {
        setCategoryId(diningType.id.toString());
      } else {
        setCategoryId('');
      }

      // --- 后台收尾（不 await，避免拖住交互）---
      // 列表切片用数据库真实返回值即时更新；统计/预算标脏，视图激活时静默刷新。
      // 派生缓存的作废已在 insertTransaction 内部完成；这里再清一次两级读缓存，
      // 保证 requestQueue / localStorage 里的旧统计与旧列表不会在切页时被命中。
      invalidateTransactionCache();
      // 候选池随流水变化，invalidateTransactionCache 已整体作废；
      // 这里马上把本次备注乐观计回它所属的「类型+分类」，
      // 用户记完账再点备注框时首帧就有候选，不必干等一次网络往返。
      primeNoteSuggestions(record);
      appStore.prependTransaction(record);
      // 乐观插入已将新记录写入内存快照，切回明细页时直接命中，无需再发网络请求。
      // 不再调用 invalidateTransactionsServerSync()：该调用会清空服务端校准时间戳，
      // 导致 loadTransactions 的 staleSync 判定为 true、强制全量重载 → 用户感知"加载一会儿"。
      // 乐观插入的数据即用户刚提交的记录，与服务端一致；若后续有编辑/删除操作，
      // 那些写入口会调用 invalidateTransactionCache() 清缓存，下次加载自然拉新数据。
      appStore.markDirty(['stats', 'chart']);
      // local-first：统计/图表切片的数据源就是本地流水，markDirty 后视图激活即重算，
      // 不再需要作废「服务端校准时间戳」（该机制属于 cloud-first 过渡架构）。
      refreshLastExpense(record).catch(() => {});
      // 记账页保存后主动重算「预计剩余金额」：统计卡是懒挂载的，若不在此回填，
      // 用户要等到下次进统计页才看得到新值。此处 force 重算走串行队列，不影响限流。
      console.log('[AccountingForm] 记账成功，触发预计剩余金额重算');
      computeLatestEstimatedRemaining(true).catch(() => {});
      // 记账成功后立刻回源一次统计聚合（不等用户切 Tab）。
      // get-stats 不走 requestQueue，不会挤占记账链路的限流额度；
      // 结果经 dataService 的广播出口推给已挂载的统计页，切过去首帧就是新值。
      prewarmStatsAggregate().catch(() => {});
      // 「发薪后支出」卡片同理：它的取数 effect 只依赖 [salaryType]，记账不会触发重跑，
      // 光靠 invalidateTransactionCache() 清缓存没人去读 → 必须主动回源一次，
      // 结果经 subscribePostSalary 广播推给已挂载的卡片。走 requestQueue（priority 2），
      // 与上面的统计预热互不阻塞。
      prewarmPostSalary().catch(() => {});
    } catch (error) {
      console.error('[AccountingForm] 保存失败:', error);
      showToast('保存失败，请重试');
    } finally {
      setIsSubmitting(false);
    }
  };

  const currentTypes = transactionType === 'expense' ? expenseTypes : incomeTypes;

  return (
    <>
      <div className="pb-40 px-4 pt-8 max-w-md mx-auto">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-2xl font-semibold text-gray-800">记一笔</h1>
          <div className="relative">
            <input
              type="datetime-local"
              value={dateTime}
              onChange={(e) => setDateTime(e.target.value)}
              className="h-10 px-3 text-sm text-gray-800 focus:outline-none border-0 bg-transparent relative z-10"
              required
            />
            <div className="absolute inset-0 bg-white pointer-events-none"></div>
          </div>
        </div>

        <AnimatePresence>
          {toast && <Toast message={toast} onClose={() => setToast(null)} />}
        </AnimatePresence>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div>
            <div className="flex gap-1 mb-4 bg-gray-100 rounded-2xl p-1">
              <button
                type="button"
                onClick={() => { setTransactionType('expense'); setCategoryId(''); }}
                className={`flex-1 py-2.5 rounded-xl font-medium transition-all duration-200 ${
                  transactionType === 'expense'
                    ? 'bg-white text-indigo-600 shadow-sm'
                    : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                支出
              </button>
              <button
                type="button"
                onClick={() => { setTransactionType('income'); setCategoryId(''); }}
                className={`flex-1 py-2.5 rounded-xl font-medium transition-all duration-200 ${
                  transactionType === 'income'
                    ? 'bg-white text-indigo-600 shadow-sm'
                    : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                收入
              </button>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex-1">
              <input
                type="number"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder={lastExpense ? `最近支出：${lastExpense.category}-${lastExpense.amount}元` : '0.00'}
                className="w-full h-[54px] bg-gray-50 rounded-2xl px-4 text-base font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100 placeholder:text-gray-400"
                required
              />
            </div>
            <div className="w-[30%]">
              <div className="relative inline-flex bg-gray-100 rounded-full p-1 w-full h-10">
                <div
                  className={`absolute top-1 left-1 w-[calc(50%-4px)] h-8 bg-white rounded-full shadow-sm transition-transform duration-300 ease-out ${
                    isNonCash ? 'translate-x-full' : 'translate-x-0'
                  }`}
                ></div>
                <button
                  type="button"
                  onClick={() => setIsNonCash(false)}
                  className={`relative flex-1 h-8 rounded-full text-xs font-medium transition-colors duration-300 z-10 ${
                    !isNonCash ? 'text-gray-800' : 'text-gray-400'
                  }`}
                >
                  现金
                </button>
                <button
                  type="button"
                  onClick={() => setIsNonCash(true)}
                  className={`relative flex-1 h-8 rounded-full text-xs font-medium transition-colors duration-300 z-10 ${
                    isNonCash ? 'text-gray-800' : 'text-gray-400'
                  }`}
                >
                  非现
                </button>
              </div>
            </div>
          </div>

          <div>
            <div className="grid grid-cols-3 gap-3">
              {currentTypes.map((type) => {
                const colorInfo = type.color ? PASTEL_COLORS.find(c => c.bg === type.color) : null;
                const isSelected = categoryId === type.id.toString();
                return (
                  <button
                    key={type.id}
                    type="button"
                    onClick={() => {
                      setCategoryId(type.id.toString());
                      if (type.name.includes('亲情卡')) {
                        setIsNonCash(true);
                      } else {
                        setIsNonCash(false);
                      }
                    }}
                    className={`py-2.5 px-3 rounded-2xl text-sm font-medium transition-all duration-200 ${
                      isSelected
                        ? 'bg-indigo-500 text-white shadow-lg shadow-indigo-500/30'
                        : colorInfo
                          ? `${colorInfo.bg} ${colorInfo.text} hover:opacity-80`
                          : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    }`}
                  >
                    {type.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            <div className="relative w-full" ref={noteWrapRef}>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onFocus={handleNoteFocus}
                onBlur={handleNoteBlur}
                placeholder="可选，点击可查看历史备注"
                className="w-full bg-gray-50 rounded-2xl px-4 py-3 text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              />
              <NoteSuggestions
                suggestions={visibleNoteSuggestions}
                // 【不能在 loading 且 0 条时就展开】
                // 否则先按「该类型还没有可复用的备注」的空态高度展开一次（约 100px），
                // 数据到达后内容替换、高度再跳到真实值（约 163px）——观感即「展开了两次」。
                // 现改为：有候选（缓存命中）立刻展开；无候选时等这一轮加载出结果再展开，
                // 展开动画只有一次、且目标高度从一开始就是最终高度。
                // 加载结束但既无候选也无失败时仍要弹提示，否则用户会以为「点了个寂寞」。
                visible={
                  noteSuggestOpen &&
                  (visibleNoteSuggestions.length > 0 ||
                    noteSuggestFailed ||
                    !noteSuggestLoading)
                }
                loading={noteSuggestLoading}
                failed={noteSuggestFailed}
                errorMessage={noteSuggestError}
                onSelect={handleNoteSelect}
                onRetry={loadNoteSuggestions}
              />
            </div>
            {/* 预计剩余金额：口径与统计页「本期剩余」完全一致，直接复用同一派生缓存 */}
            <div className="flex items-center gap-2 px-1 py-2">
              <span className="text-sm text-gray-500">预计剩余金额</span>
              <span
                className={`text-base font-semibold tabular-nums ${
                  estimatedRemaining === null
                    ? 'text-gray-300'
                    : estimatedRemaining >= 0
                      ? 'text-emerald-600'
                      : 'text-rose-500'
                }`}
              >
                {estimatedRemaining === null ? '计算中…' : `¥${estimatedRemaining.toFixed(2)}`}
              </span>
            </div>
            <button
              type="submit"
              disabled={isSubmitting}
              className={`w-full py-3 bg-indigo-500 text-white font-semibold text-base rounded-2xl shadow-lg shadow-indigo-500/30 hover:shadow-xl hover:shadow-indigo-500/40 hover:-translate-y-0.5 transition-all duration-200 ${isSubmitting ? 'opacity-50 cursor-not-allowed' : ''}`}
            >
              {isSubmitting ? '保存中...' : '保存'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
};

const PASTEL_COLORS = [
  { bg: 'bg-rose-50', text: 'text-rose-600', border: 'border-rose-100', hsl: 'hsl(350, 60%, 96%)' },
  { bg: 'bg-orange-50', text: 'text-orange-600', border: 'border-orange-100', hsl: 'hsl(25, 60%, 96%)' },
  { bg: 'bg-amber-50', text: 'text-amber-600', border: 'border-amber-100', hsl: 'hsl(45, 60%, 96%)' },
  { bg: 'bg-lime-50', text: 'text-lime-600', border: 'border-lime-100', hsl: 'hsl(85, 60%, 96%)' },
  { bg: 'bg-emerald-50', text: 'text-emerald-600', border: 'border-emerald-100', hsl: 'hsl(150, 60%, 96%)' },
  { bg: 'bg-teal-50', text: 'text-teal-600', border: 'border-teal-100', hsl: 'hsl(170, 60%, 96%)' },
  { bg: 'bg-cyan-50', text: 'text-cyan-600', border: 'border-cyan-100', hsl: 'hsl(190, 60%, 96%)' },
  { bg: 'bg-sky-50', text: 'text-sky-600', border: 'border-sky-100', hsl: 'hsl(200, 60%, 96%)' },
  { bg: 'bg-blue-50', text: 'text-blue-600', border: 'border-blue-100', hsl: 'hsl(220, 60%, 96%)' },
  { bg: 'bg-indigo-50', text: 'text-indigo-600', border: 'border-indigo-100', hsl: 'hsl(240, 60%, 96%)' },
  { bg: 'bg-violet-50', text: 'text-violet-600', border: 'border-violet-100', hsl: 'hsl(260, 60%, 96%)' },
  { bg: 'bg-purple-50', text: 'text-purple-600', border: 'border-purple-100', hsl: 'hsl(280, 60%, 96%)' },
  { bg: 'bg-fuchsia-50', text: 'text-fuchsia-600', border: 'border-fuchsia-100', hsl: 'hsl(300, 60%, 96%)' },
  { bg: 'bg-pink-50', text: 'text-pink-600', border: 'border-pink-100', hsl: 'hsl(330, 60%, 96%)' },
  { bg: 'bg-slate-50', text: 'text-slate-600', border: 'border-slate-100', hsl: 'hsl(215, 20%, 96%)' },
];

type RemainingMoney = Database['public']['Tables']['remaining_money']['Row'];

// RecordsList 组件已拆分至 src/pages/DetailPage.tsx


const TypeManager = ({ active = true }: { active?: boolean }) => {
  const [expenseTypes, setExpenseTypes] = useState<any[]>([]);
  const [incomeTypes, setIncomeTypes] = useState<any[]>([]);
  const [newTypeKind, setNewTypeKind] = useState<'expense' | 'income'>('expense');
  const [loading, setLoading] = useState(true);
  // 编辑态用 `${kind}-${id}` 作键：支出/收入两张表 id 各自独立，同页展示时避免互相串台
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTypeName, setNewTypeName] = useState('');
  const [adding, setAdding] = useState(false);

  // 常驻挂载后 useEffect([]) 只跑一次，需在每次进入设置页时按脏标记刷新类型数据
  useEffect(() => {
    if (!active) return;
    if (!appStore.needsLoad('types')) {
      const snap = appStore.getSlice('types').data;
      setExpenseTypes(snap.expense);
      setIncomeTypes(snap.income);
      setLoading(false);
      return;
    }
    loadTypes();
  }, [active]);

  const loadTypes = async () => {
    setLoading(true);
    try {
      // 走全局 Store + dataService，保证与记账页数据源一致（含缓存和颜色补全）
      const result = await appStore.loadTypes(async () => {
        const [expense, income] = await Promise.all([fetchExpenseTypes(), fetchIncomeTypes()]);
        return { expense, income };
      }, true);
      setExpenseTypes(result.expense);
      setIncomeTypes(result.income);
    } catch (e) {
      console.error('加载类型失败:', e);
    } finally {
      setLoading(false);
    }
  };

  const handleAddType = async () => {
    if (!newTypeName.trim()) return;
    setAdding(true);
    try {
      const table = newTypeKind === 'expense' ? 'expense_types' : 'income_types';
      const existingTypes = newTypeKind === 'expense' ? expenseTypes : incomeTypes;
      const maxSort = Math.max(0, ...existingTypes.map(t => t.sort_order || 0));
      // 新增类型随机分配颜色，已有类型颜色保持不变
      const randomIndex = Math.floor(Math.random() * PASTEL_COLORS.length);
      const colorClass = PASTEL_COLORS[randomIndex].bg;

      await insertType(table, newTypeName.trim(), maxSort + 1, colorClass);
      markGithubBackupDirty();

      setNewTypeName('');
      setShowAddForm(false);
      invalidateLocalStorage(newTypeKind === 'expense' ? 'expenseTypes' : 'incomeTypes');
      await loadTypes();
    } catch (e) {
      console.error('新增类型失败:', e);
      alert('新增失败，请检查名称是否重复');
    } finally {
      setAdding(false);
    }
  };

  const handleUpdateName = async (id: number, kind: 'expense' | 'income') => {
    if (!editName.trim()) return;
    try {
      await updateTypeName(kind === 'expense' ? 'expense_types' : 'income_types', id, editName.trim());
      markGithubBackupDirty();
      setEditing(null);
      setEditName('');
      invalidateLocalStorage(kind === 'expense' ? 'expenseTypes' : 'incomeTypes');
      await loadTypes();
    } catch (e) {
      console.error('更新类型失败:', e);
      alert('更新失败，请检查名称是否重复');
    }
  };

  const handleDeleteType = async (id: number, name: string, kind: 'expense' | 'income') => {
    if (!confirm(`确定要删除「${name}」吗？已有该类型的记录不会被删除，但类型将不再显示。`)) return;
    try {
      await deactivateType(kind === 'expense' ? 'expense_types' : 'income_types', id);
      markGithubBackupDirty();
      invalidateLocalStorage(kind === 'expense' ? 'expenseTypes' : 'incomeTypes');
      await loadTypes();
    } catch (e) {
      console.error('删除类型失败:', e);
    }
  };

  // 支出与收入改为 tab 切换：只渲染当前选中一类，避免上下平铺把页面拉得过长
  const [typeTab, setTypeTab] = useState<'expense' | 'income'>('expense');
  const rows: any[] = (typeTab === 'expense' ? expenseTypes : incomeTypes).map((t) => ({
    rowType: 'type',
    key: `${typeTab}-${t.id}`,
    kind: typeTab,
    ...t,
  }));

  if (loading) {
    return <div className="text-center py-12 text-gray-400">加载中...</div>;
  }

  return (
    <div>
      {/* 支出 / 收入 tab 切换 */}
      <div className="flex gap-1 bg-gray-100 rounded-xl p-1 mb-4">
        <button
          type="button"
          onClick={() => { setTypeTab('expense'); setEditing(null); }}
          className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
            typeTab === 'expense' ? 'bg-white text-rose-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          支出类型
          <span className="ml-1 text-xs text-gray-400">{expenseTypes.length}</span>
        </button>
        <button
          type="button"
          onClick={() => { setTypeTab('income'); setEditing(null); }}
          className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
            typeTab === 'income' ? 'bg-white text-emerald-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          收入类型
          <span className="ml-1 text-xs text-gray-400">{incomeTypes.length}</span>
        </button>
      </div>

      {/* 新增表单 */}
      {showAddForm ? (
        <div className="bg-white rounded-xl p-4 shadow-sm border border-gray-100 mb-4">
          <div className="text-xs text-gray-500 mb-2">先选择要新增哪一类类型</div>
          <div className="flex gap-2 mb-3">
            <button
              onClick={() => setNewTypeKind('expense')}
              className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
                newTypeKind === 'expense' ? 'bg-rose-50 text-rose-600 ring-1 ring-rose-200' : 'bg-gray-50 text-gray-500 hover:bg-gray-100'
              }`}
            >
              支出类型
            </button>
            <button
              onClick={() => setNewTypeKind('income')}
              className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
                newTypeKind === 'income' ? 'bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200' : 'bg-gray-50 text-gray-500 hover:bg-gray-100'
              }`}
            >
              收入类型
            </button>
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={newTypeName}
              onChange={e => setNewTypeName(e.target.value)}
              placeholder={`输入${newTypeKind === 'expense' ? '支出' : '收入'}类型名称`}
              className="flex-1 px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:border-indigo-400"
              autoFocus
              onKeyDown={e => e.key === 'Enter' && handleAddType()}
            />
            <button
              onClick={handleAddType}
              disabled={adding || !newTypeName.trim()}
              className="px-4 py-2 bg-indigo-500 text-white rounded-lg text-sm font-medium disabled:opacity-50"
            >
              {adding ? '...' : '添加'}
            </button>
            <button
              onClick={() => { setShowAddForm(false); setNewTypeName(''); }}
              className="px-3 py-2 text-gray-500 text-sm"
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => { setNewTypeKind('expense'); setShowAddForm(true); setEditing(null); }}
          className="w-full py-3 mb-4 border-2 border-dashed border-gray-200 rounded-xl text-gray-400 text-sm font-medium hover:border-indigo-300 hover:text-indigo-500 transition-all"
        >
          + 新增类型
        </button>
      )}

      {/* 类型网格 */}
      <div className="grid grid-cols-3 gap-2">
        {rows.map((type) => {
          const colorInfo = type.color ? PASTEL_COLORS.find(c => c.bg === type.color) : null;
          const isEditing = editing === type.key;

          return (
            <div key={type.key} className={`relative group bg-white rounded-xl p-3 shadow-sm border transition-all ${isEditing ? 'border-indigo-300 ring-1 ring-indigo-200' : 'border-gray-100'}`}>
              {/* 颜色指示器 */}
              <div className={`w-10 h-10 rounded-full mx-auto mb-2 flex items-center justify-center text-base font-bold ${type.color || 'bg-gray-100 text-gray-500'}`}>
                {type.name?.charAt(0) || '?'}
              </div>

              {/* 名称 */}
              {isEditing ? (
                <div className="flex flex-col gap-1">
                  <input
                    type="text"
                    value={editName}
                    onChange={e => setEditName(e.target.value)}
                    className="w-full px-2 py-1 border border-indigo-300 rounded text-xs text-center focus:outline-none"
                    autoFocus
                    onKeyDown={e => {
                      if (e.key === 'Enter') handleUpdateName(type.id, type.kind);
                      if (e.key === 'Escape') { setEditing(null); setEditName(''); }
                    }}
                  />
                  <div className="flex gap-1 justify-center">
                    <button onClick={() => handleUpdateName(type.id, type.kind)} className="text-[10px] px-2 py-0.5 bg-indigo-500 text-white rounded">保存</button>
                    <button onClick={() => { setEditing(null); setEditName(''); }} className="text-[10px] px-2 py-0.5 bg-gray-200 text-gray-600 rounded">取消</button>
                  </div>
                </div>
              ) : (
                <div className="text-center">
                  <div className="text-xs font-medium text-gray-700 truncate">{type.name}</div>
                </div>
              )}

              {/* 操作按钮（hover 显示） */}
              {!isEditing && (
                <div className="absolute top-1 right-1 flex gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button
                    onClick={() => { setEditing(type.key); setEditName(type.name); }}
                    className="w-5 h-5 flex items-center justify-center rounded bg-gray-100 text-gray-500 text-[10px] hover:bg-indigo-100 hover:text-indigo-600"
                    title="编辑"
                  >
                    ✎
                  </button>
                  <button
                    onClick={() => handleDeleteType(type.id, type.name, type.kind)}
                    className="w-5 h-5 flex items-center justify-center rounded bg-gray-100 text-gray-500 text-[10px] hover:bg-red-100 hover:text-red-600"
                    title="删除"
                  >
                    ×
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {expenseTypes.length === 0 && incomeTypes.length === 0 && (
        <div className="text-center py-8 text-gray-400 text-sm">暂无类型，点击上方按钮新增</div>
      )}
    </div>
  );
};

/**
 * 设置页：原「类型管理 / 其他」两个 tab 已融合为单列卡片流。
 * 类型管理默认折叠，仅一行标题 + 数量摘要，点击展开后才可维护。
 */
const Settings = ({ active = true }: { active?: boolean }) => {
  const [typesOpen, setTypesOpen] = useState(false);

  // 折叠态的摘要文字：优先读全局 Store 快照（与记账页同源），未加载则留空
  const typeSummary = useMemo(() => {
    const snap = appStore.getSlice('types').data as
      | { expense: any[]; income: any[] }
      | undefined;
    if (!snap?.expense?.length && !snap?.income?.length) return '';
    return `支出 ${snap?.expense?.length || 0} · 收入 ${snap?.income?.length || 0}`;
  }, [typesOpen]);

  return (
    <div className="pb-28 max-w-md mx-auto">
      <div className="px-4 pt-8 space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <SalaryComparisonCard />
        </div>

        {/* 年收入预估：AnnualIncomeCard 自带标题与 1s 防抖自动保存，保持独立挂载 */}
        <div className="bg-white rounded-2xl shadow-lg shadow-gray-200/50 p-6">
          <AnnualIncomeCard />
        </div>

        {/* 数据备份：WebDAV/EmailJS 免费方案均不可行，改为浏览器下载 JSON 快照 + 同源导入还原；CSV 明细导出已并入本卡片 */}
        <EmailBackupCard />

        {/* 类型管理：默认折叠，仅一行标识；展开后才渲染维护界面 */}
        <div className="bg-white rounded-2xl shadow-lg shadow-gray-200/50 overflow-hidden">
          <button
            type="button"
            onClick={() => setTypesOpen((v) => !v)}
            className="w-full flex items-center justify-between gap-3 px-6 py-5 text-left active:bg-gray-50 transition-colors"
          >
            <span className="flex items-baseline gap-2 min-w-0">
              <span className="text-lg font-semibold text-gray-800 shrink-0">类型管理</span>
              {!typesOpen && typeSummary && (
                <span className="text-xs text-gray-400 truncate">{typeSummary}</span>
              )}
            </span>
            <span className="flex items-center gap-2 shrink-0">
              <span className="text-xs text-gray-400">
                {typesOpen ? '收起' : '展开维护'}
              </span>
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`w-4 h-4 text-gray-400 transition-transform duration-300 ${typesOpen ? 'rotate-180' : ''}`}
              >
                <path d="M5 8l5 5 5-5" />
              </svg>
            </span>
          </button>
          {typesOpen && (
            <div className="px-6 pb-6 border-t border-gray-50">
              <TypeManager active={active} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * Tab 常驻挂载外壳
 *
 * 所有 tab 视图同时存在于 DOM 中，仅用 CSS 控制显隐：
 * - 切换 tab 不触发组件卸载 → useEffect 不会重跑、state 不会归零
 * - 配合 appStore 的模块级快照，实现「切页秒开、无重新加载」
 *
 * URL 仍保留（可分享、前进后退可用），但只作为 activeTab 的来源，不再驱动组件树重建。
 */
const TAB_PATHS = ['/', '/records', '/settings', '/placeholder'] as const;

const normalizePath = (pathname: string) => {
  // /detail 与 /records 是同一个 DetailPage 的两种视图形态，统一归到 /records
  if (pathname === '/detail') return '/records';
  return pathname;
};

const AppContent = () => {
  const location = useLocation();
  const activePath = normalizePath(location.pathname);
  const showNavigation = activePath !== '/placeholder';

  // 每个 tab 首次被访问后才挂载：避免 App 启动即向限流后端打满请求
  const [mounted, setMounted] = useState<Record<string, boolean>>({ '/': true });

  useEffect(() => {
    if (!TAB_PATHS.includes(activePath as any)) return;
    setMounted((prev) => (prev[activePath] ? prev : { ...prev, [activePath]: true }));
  }, [activePath]);

  const tabClass = (path: string) => (activePath === path ? '' : 'hidden');

  return (
    <>
      <div className={tabClass('/')}>
        <AccountingForm active={activePath === '/'} />
      </div>
      {mounted['/records'] && (
        <div className={tabClass('/records')}>
          <Suspense fallback={<div className="flex items-center justify-center min-h-screen text-gray-400">加载中...</div>}>
            <DetailPage />
          </Suspense>
        </div>
      )}
      {mounted['/settings'] && (
        <div className={tabClass('/settings')}>
          <Settings active={activePath === '/settings'} />
        </div>
      )}
      {mounted['/placeholder'] && (
        <div className={tabClass('/placeholder')}>
          <Suspense fallback={<div className="flex items-center justify-center min-h-screen text-gray-400">加载中...</div>}>
            <PlaceholderPage />
          </Suspense>
        </div>
      )}
      {showNavigation && <Navigation />}
    </>
  );
};

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary] 渲染崩溃:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex flex-col items-center justify-center p-6 text-center">
          <div className="text-4xl mb-4">😵</div>
          <h2 className="text-lg font-semibold text-gray-800 mb-2">页面出错了</h2>
          <p className="text-sm text-gray-500 mb-4 max-w-xs break-all">{this.state.error?.message}</p>
          <button
            onClick={() => { this.setState({ hasError: false, error: null }); window.location.reload(); }}
            className="px-6 py-2 bg-indigo-500 text-white rounded-xl text-sm font-medium"
          >
            刷新页面
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const App = () => {
  return (
    <ErrorBoundary>
      <HashRouter>
        <div className="min-h-screen bg-white text-gray-800">
          <AppContent />
        </div>
      </HashRouter>
    </ErrorBoundary>
  );
};

export default App;
