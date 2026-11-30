/**
 * 备注历史候选 Edge Function
 *
 * 记账页「备注」输入框聚焦时，按【交易类型 + 分类】返回可复用的历史备注候选：
 * - 出现次数 ≥2 的备注优先（用户的重复习惯），按次数降序、次数相同按最近使用降序
 * - 不足 limit 条时，用该分类「最近用过的」单次备注补齐，避免浮层大面积空白
 *   （实测：全库仅 13 个「同类型 + ≥2 次」组合分布在 7 个类型上，不补齐则多数类型点开是空的）
 * - 强制排除 is_virtual = true 的消费撤回记录：其 note 是程序拼装的
 *   「原支出数据:2026/9/4、餐饮、...」长文本，一旦进候选池，用户误点就成了正常支出的备注
 *
 * 只回传聚合结果、不回传原始流水，避免重演 get-stats 早期 select('*') 响应体膨胀导致超时的问题。
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const functionName = 'get-note-suggestions';

/** 单次扫描上限：按时间倒序取最近的带备注流水，够覆盖候选池，同时给响应体封顶 */
const MAX_SCAN_ROWS = 1000;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
/** 「高频候选」的判定门槛，与产品约定一致 */
const HIGH_FREQ_MIN_COUNT = 2;

interface SuggestionItem {
  note: string;
  count: number;
  last_used: string | null;
}

/** 按「高频在前、组内次数降序、次数相同最近使用降序」稳定排序 */
function rankHighFreq(list: SuggestionItem[]): SuggestionItem[] {
  return list.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return (b.last_used ?? '').localeCompare(a.last_used ?? '');
  });
}

/** 补齐段：纯按最近使用时间降序 */
function rankRecent(list: SuggestionItem[]): SuggestionItem[] {
  return list.sort((a, b) => (b.last_used ?? '').localeCompare(a.last_used ?? ''));
}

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
    const transactionType = String(body?.transaction_type ?? '');
    const categoryId = Number(body?.category_id);
    const rawLimit = Number(body?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
      : DEFAULT_LIMIT;

    if (transactionType !== 'expense' && transactionType !== 'income') {
      return new Response(
        JSON.stringify({ error: 'transaction_type must be "expense" or "income"' }),
        { status: 400, headers: corsHeaders },
      );
    }
    if (!Number.isFinite(categoryId) || categoryId <= 0) {
      return new Response(JSON.stringify({ error: 'category_id is required' }), {
        status: 400,
        headers: corsHeaders,
      });
    }

    // 使用 service role key 绕过 RLS，与 get-stats 保持一致
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data, error } = await supabaseAdmin
      .from('transactions')
      .select('note, transaction_time')
      .eq('transaction_type', transactionType)
      .eq('category_id', categoryId)
      .eq('is_virtual', false)
      .not('note', 'is', null)
      .neq('note', '')
      .order('transaction_time', { ascending: false })
      .limit(MAX_SCAN_ROWS);

    if (error) throw new Error(error.message);

    const rows = (data ?? []) as Array<{ note: string | null; transaction_time: string | null }>;

    // 已按 transaction_time 倒序，因此每个 note 首次出现即为它的最近使用时间
    const agg = new Map<string, SuggestionItem>();
    for (const row of rows) {
      const note = (row.note ?? '').trim();
      if (!note) continue;
      const hit = agg.get(note);
      if (hit) {
        hit.count += 1;
      } else {
        agg.set(note, { note, count: 1, last_used: row.transaction_time ?? null });
      }
    }

    const all = Array.from(agg.values());
    const highFreq = rankHighFreq(all.filter((i) => i.count >= HIGH_FREQ_MIN_COUNT));
    const recent = rankRecent(all.filter((i) => i.count < HIGH_FREQ_MIN_COUNT));
    const suggestions = [...highFreq, ...recent].slice(0, limit);

    console.info(
      `[${functionName}] success ${requestId} type=${transactionType} cat=${categoryId} ` +
        `scanned=${rows.length} distinct=${agg.size} highFreq=${highFreq.length} returned=${suggestions.length}`,
    );

    return new Response(
      JSON.stringify({
        suggestions,
        transaction_type: transactionType,
        category_id: categoryId,
        scanned: rows.length,
        distinct: agg.size,
        high_freq_count: highFreq.length,
      }),
      { headers: corsHeaders },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${functionName}] failed ${requestId}: ${message}`);
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: corsHeaders,
    });
  }
});
