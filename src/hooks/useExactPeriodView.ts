import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchStatsAggregate,
  getExactPeriodRange,
  setExactPeriodRange,
  subscribeExactPeriodRange,
  type ExactPeriodRange,
} from '../services/dataService';
import { sortRanking } from '../utils/dateUtils';

/** 开放至当前时刻时，明细查询使用的兜底上界（与 get-stats 内部口径一致） */
export const OPEN_ENDED_END_TIME = '9999-12-31T23:59:59';

export interface ExactPeriodSummary {
  income: number;
  cashExpense: number;
  nonCashExpense: number;
}

export interface UseExactPeriodViewOptions {
  /** 排行榜排序方式，变化时只做本地重排、绝不重新请求 */
  rankingSortBy: string;
  /** 区间激活/退出时通知外层（用于把被压住的本月小结卡片翻到顶层） */
  onActiveChange?: (active: boolean) => void;
  /** 退出后由消费方刷新日粒度链路（图表 + 本月小结数字） */
  onExit?: () => void;
  /** 拉数失败时把错误写回外层的错误态，供「加载失败，点击重试」展示 */
  onError?: (message: string | null) => void;
}

export interface ExactPeriodViewState {
  /** 是否处于本期视图；未激活时其余字段均为空值，消费方可直接走日粒度数据源 */
  active: boolean;
  range: ExactPeriodRange | null;
  /** 供 `if (exact.active) return` 这类短路判定同步读取（state 更新是异步的） */
  isCurrent: () => boolean;
  summary: ExactPeriodSummary | null;
  ranking: any[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** 标签条文案：MM-DD HH:mm:ss → MM-DD HH:mm:ss / 至今 */
  label: string;
  /** 明细弹窗下钻用的区间边界，endTime 为空时收口成开放上界 */
  queryBounds: { startTime: string; endTime: string };
  retry: () => void;
  exit: () => void;
  /** 切到「今日」等语义冲突视图前先退出本期 */
  clear: () => void;
}

/**
 * 「本期视图」= 统计页从「预计剩余金额 → 历史记录」点某条提交记录唤起的临时视角，
 * 统计区间为该记录 submitted_at ~ 下一条记录 submitted_at。
 *
 * ⚠️ 绝不复用 chartStartDate/chartEndDate：那两个 state 的消费者全部假设日粒度
 *   （get-stats 硬拼 T00:00:00、按天分桶、ranking 按天 filter、paramsKey），
 *   灌入时分秒会全面污染原有本月小结筛选。区间本身存活在 dataService 模块级状态
 *   （不落盘、无 TTL），本 Hook 只负责它的派生数据与渲染契约。
 */
export function useExactPeriodView({
  rankingSortBy,
  onActiveChange,
  onExit,
  onError,
}: UseExactPeriodViewOptions): ExactPeriodViewState {
  const [range, setRange] = useState<ExactPeriodRange | null>(() => getExactPeriodRange());
  // 同步镜像：短路判定必须读 ref，否则 React state 异步更新会让紧随其后的
  // 日粒度刷新被旧区间短路（观感即「退出后本月小结永远停在本期数字」）。
  const rangeRef = useRef<ExactPeriodRange | null>(range);
  const [summary, setSummary] = useState<ExactPeriodSummary | null>(null);
  const [ranking, setRanking] = useState<any[]>([]);
  /** 独立于日粒度的 summaryStatus，避免两套链路互相覆盖加载态 */
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  /** 竞态防护：快速切换期次 / 退出时，只允许最后一次请求的结果落到 state */
  const requestIdRef = useRef(0);

  // 回调最新引用：effect 依赖里不带它们，避免每次渲染都重挂订阅
  const onActiveChangeRef = useRef(onActiveChange);
  const onExitRef = useRef(onExit);
  const onErrorRef = useRef(onError);
  onActiveChangeRef.current = onActiveChange;
  onExitRef.current = onExit;
  onErrorRef.current = onError;

  useEffect(
    () =>
      subscribeExactPeriodRange((next) => {
        rangeRef.current = next;
        setRange(next);
      }),
    []
  );

  const load = useCallback(
    async (target: ExactPeriodRange) => {
      const requestId = ++requestIdRef.current;
      setStatus('loading');
      try {
        // 走独立 paramsKey（startTime/endTime），与日粒度视图的 LS_PREFIX.statsAggregate
        // 快照物理隔离，切回默认视图不会命中「键相同、语义不同」的陈旧数据。
        const result = await fetchStatsAggregate({
          viewMode: 'monthly',
          startTime: target.startTime,
          endTime: target.endTime ?? undefined,
        });
        if (requestId !== requestIdRef.current) return;
        setSummary({
          income: result.income || 0,
          cashExpense: result.cashExpense || 0,
          nonCashExpense: result.nonCashExpense || 0,
        });
        setRanking(sortRanking(result.ranking || [], rankingSortBy));
        setStatus('ready');
        onErrorRef.current?.(null);
      } catch (e) {
        if (requestId !== requestIdRef.current) return;
        console.error('[useExactPeriodView] 本期统计加载失败:', e);
        setStatus('error');
        onErrorRef.current?.(e instanceof Error ? e.message : '本期统计数据加载失败');
      }
    },
    [rankingSortBy]
  );

  // 区间变更即拉数；退出时自增编号让仍在飞的响应作废并交回日粒度链路
  useEffect(() => {
    if (!range) {
      requestIdRef.current += 1;
      setSummary(null);
      setRanking([]);
      setStatus('idle');
      return;
    }
    load(range);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range?.startTime, range?.endTime, range?.budgetId]);

  // 激活状态变化单向通知外层（弹窗关闭后把本月小结卡片翻到顶层）
  useEffect(() => {
    onActiveChangeRef.current?.(!!range);
  }, [range]);

  // 排序方式变化只做本地重排，绝不重新请求
  useEffect(() => {
    if (range) setRanking((prev) => sortRanking(prev, rankingSortBy));
  }, [rankingSortBy, range]);

  const clear = useCallback(() => {
    rangeRef.current = null;
    setExactPeriodRange(null);
  }, []);

  const exit = useCallback(() => {
    clear();
    onExitRef.current?.();
  }, [clear]);

  const retry = useCallback(() => {
    if (rangeRef.current) load(rangeRef.current);
  }, [load]);

  const label = `${formatTime(range?.startTime ?? null)} → ${formatTime(range?.endTime ?? null)}`;

  return {
    active: !!range,
    range,
    isCurrent: () => !!rangeRef.current,
    summary,
    ranking,
    status,
    label,
    queryBounds: {
      startTime: range?.startTime ?? '',
      endTime: range?.endTime || OPEN_ENDED_END_TIME,
    },
    retry,
    exit,
    clear,
  };
}

/** MM-DD HH:mm:ss；null 显示「至今」 */
function formatTime(value: string | null): string {
  if (!value) return '至今';
  const d = new Date(value);
  if (isNaN(d.getTime())) return value;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
