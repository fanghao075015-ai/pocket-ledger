/**
 * 统计聚合 Edge Function
 * 
 * 一次性返回统计页所需的核心数据：
 * - 交易汇总（收入、现金支出、非现金支出）
 * - 分类排行榜
 * - 预算设置
 * - 月度总预算
 * - 无预算支出
 * 
 * 将前端多个请求合并为 1 个，大幅减少 API 调用次数
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const functionName = 'get-stats';

Deno.serve(async (req) => {
  const requestId = crypto.randomUUID().slice(0, 8);

  // CORS 预检
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
      },
    });
  }

  const corsHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  };

  try {
    const body = await req.json();
    const { viewMode, selectedDate, startDate, endDate, startTime: exactStartTime, endTime: exactEndTime } = body;

    console.info(`[${functionName}] request ${requestId} viewMode=${viewMode}`);

    // 使用 service role key 绕过 RLS
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    // 计算时间范围
    const now = new Date();
    let startTime: string;
    let endTime: string;

    // 优先使用前端传入的 startDate/endDate，避免服务器时区与用户本地时区不一致导致数据错误
    if (exactStartTime) {
      // 「本期精确区间」：前端已给出精确到秒的本地时间字符串，原样使用、绝不重拼日边界。
      // endTime 缺省表示最新一期，开放至当前时刻（用 NOW 上界，避免把未来脏数据算进来）。
      startTime = exactStartTime;
      endTime = exactEndTime || '9999-12-31T23:59:59';
      console.info(`[${functionName}] using exact period: startTime=${startTime}, endTime=${endTime}`);
    } else if (startDate && endDate) {
      startTime = `${startDate}T00:00:00`;
      endTime = `${endDate}T23:59:59`;
      console.info(`[${functionName}] using frontend dates: startTime=${startTime}, endTime=${endTime}`);
    } else if (viewMode === 'daily') {
      // 仅在未传入日期时使用服务器本地时间（兼容旧版本前端）
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      startTime = `${year}-${month}-${day}T00:00:00`;
      endTime = `${year}-${month}-${day}T23:59:59`;
      console.info(`[${functionName}] daily mode (server time): startTime=${startTime}, endTime=${endTime}`);
    } else if (selectedDate) {
      startTime = `${selectedDate}T00:00:00`;
      endTime = `${selectedDate}T23:59:59`;
    } else {
      const startOfMonthLocal = new Date(now.getFullYear(), now.getMonth(), 1);
      const endOfMonthLocal = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
      startTime = new Date(startOfMonthLocal.getTime() - startOfMonthLocal.getTimezoneOffset() * 60000).toISOString();
      endTime = new Date(endOfMonthLocal.getTime() - endOfMonthLocal.getTimezoneOffset() * 60000).toISOString();
    }

    // 并行查询所有需要的数据
    // 注意：transactions 只取聚合必需的字段。原先 select('*') 会把 note / created_at
    // 等无关列一起返回，整月数据量下响应体可达数百 KB，是「本月小结」加载超时的主因之一。
    //
    // 时间边界口径分两套：
    // - 日粒度（startDate/endDate 拼出的 T23:59:59）沿用 gte/lte，改动会破坏既有视图；
    // - 「本期精确区间」的 endTime 是下一期的提交时刻本身，必须 gte/lt 左闭右开，
    //   否则落在该时刻的那笔交易会被相邻两期重复计入。
    const isExactPeriod = !!exactStartTime;
    let txQuery = supabaseAdmin
      .from('transactions')
      .select('id, transaction_type, category_id, amount, is_non_cash, is_virtual, transaction_time')
      .gte('transaction_time', startTime);
    txQuery = isExactPeriod
      ? txQuery.lt('transaction_time', endTime)
      : txQuery.lte('transaction_time', endTime);

    const [
      transactionsRes,
      budgetsRes,
      settingsRes,
      expenseTypesRes,
    ] = await Promise.all([
      txQuery.order('transaction_time', { ascending: false }),
      supabaseAdmin.from('budgets').select('*'),
      supabaseAdmin
        .from('settings')
        .select('value')
        .eq('key', 'monthly_total_budget')
        .maybeSingle(),
      supabaseAdmin
        .from('expense_types')
        .select('*')
        .eq('is_active', true)
        .order('sort_order'),
    ]);

    const transactions = transactionsRes.data || [];
    const budgets = budgetsRes.data || [];
    const monthlyTotalBudget = parseFloat(settingsRes.data?.value || '0') || 0;
    const expenseTypes = expenseTypesRes.data || [];

    // 计算汇总
    let income = 0;
    let cashExpense = 0;
    let nonCashExpense = 0;
    /** 日粒度视图下被排除的「消费撤回」金额，仅用于日志核对口径 */
    let excludedWithdrawalIncome = 0;

    transactions.forEach((t: any) => {
      if (t.transaction_type === 'income') {
        // 「消费撤回」(is_virtual) 只在精确区间视图计入收入。
        // 日粒度（本月小结）口径原样排除，改动会让既有统计凭空变大。
        if (!t.is_virtual || isExactPeriod) {
          income += Number(t.amount);
        } else {
          excludedWithdrawalIncome += Number(t.amount);
        }
      } else if (t.transaction_type === 'expense' && !t.is_virtual) {
        if (t.is_non_cash) {
          nonCashExpense += Number(t.amount);
        } else {
          cashExpense += Number(t.amount);
        }
      }
    });

    console.info(`[${functionName}] income口径: isExactPeriod=${isExactPeriod}, income=${income.toFixed(2)}, 已排除撤回=${excludedWithdrawalIncome.toFixed(2)}`);

    // 计算排行榜
    const budgetedTypeIds = new Set<number>();
    budgets.forEach((b: any) => {
      (b.type_ids || []).forEach((id: number) => budgetedTypeIds.add(id));
    });

    const typeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
    const unbudgeted: Array<{ category_id: number; cash: number; nonCash: number }> = [];

    transactions.forEach((t: any) => {
      if (t.transaction_type === 'expense' && !t.is_virtual && t.amount > 0) {
        if (!typeStats[t.category_id]) {
          typeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
        }
        if (t.is_non_cash) {
          typeStats[t.category_id].nonCash += Number(t.amount);
        } else {
          typeStats[t.category_id].cash += Number(t.amount);
        }
        typeStats[t.category_id].total += Number(t.amount);

        // 无预算支出
        if (!budgetedTypeIds.has(t.category_id)) {
          const existing = unbudgeted.find(u => u.category_id === t.category_id);
          if (existing) {
            if (t.is_non_cash) {
              existing.nonCash += Number(t.amount);
            } else {
              existing.cash += Number(t.amount);
            }
          } else {
            unbudgeted.push({
              category_id: t.category_id,
              cash: t.is_non_cash ? 0 : Number(t.amount),
              nonCash: t.is_non_cash ? Number(t.amount) : 0,
            });
          }
        }
      }
    });

    const ranking = Object.entries(typeStats)
      .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
      .sort((a, b) => b.total - a.total);

    // 无预算支出按绝对值降序
    unbudgeted.sort((a, b) => (b.cash + b.nonCash) - (a.cash + a.nonCash));

    // 今日数据（用于今日排行榜）
    const today = new Date();
    const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const startOfDayUTC = new Date(startOfDay.getTime() - startOfDay.getTimezoneOffset() * 60000).toISOString();
    const endOfDayUTC = new Date(endOfDay.getTime() - endOfDay.getTimezoneOffset() * 60000).toISOString();

    // 精确区间与「服务器今天」无关：dailyRanking 在日粒度分支只被今日视图消费，
    // 这里返回空数组，避免把区间外的今日数据误当成该期排行。
    const dailyTransactions = isExactPeriod
      ? []
      : transactions.filter((t: any) =>
          t.transaction_time >= startOfDayUTC && t.transaction_time < endOfDayUTC
        );

    const dailyTypeStats: Record<number, { cash: number; nonCash: number; total: number }> = {};
    dailyTransactions.forEach((t: any) => {
      if (t.transaction_type === 'expense' && !t.is_virtual && t.amount > 0) {
        if (!dailyTypeStats[t.category_id]) {
          dailyTypeStats[t.category_id] = { cash: 0, nonCash: 0, total: 0 };
        }
        if (t.is_non_cash) {
          dailyTypeStats[t.category_id].nonCash += Number(t.amount);
        } else {
          dailyTypeStats[t.category_id].cash += Number(t.amount);
        }
        dailyTypeStats[t.category_id].total += Number(t.amount);
      }
    });

    const dailyRanking = Object.entries(dailyTypeStats)
      .map(([id, stats]) => ({ category_id: parseInt(id), ...stats }))
      .sort((a, b) => b.total - a.total);

    const result = {
      // 汇总数据
      income,
      cashExpense,
      nonCashExpense,
      
      // 排行榜
      ranking,
      dailyRanking,
      
      // 预算相关
      budgets,
      monthlyTotalBudget,
      unbudgeted,
      
      // 类型数据
      expenseTypes,

      // 时间范围
      startTime,
      endTime,
    };

    console.info(`[${functionName}] success ${requestId} transactions=${transactions.length} payloadBytes=${JSON.stringify(result).length}`);

    return new Response(JSON.stringify(result), { headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${functionName}] failed ${requestId}: ${message}`);
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: corsHeaders,
    });
  }
});
