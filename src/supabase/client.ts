/**
 * 云端数据库已退役（见 services/localStore.ts 的 CLOUD_DB_DISABLED）。
 *
 * 这里只保留一个「空壳客户端」：不包含任何服务地址与密钥、不建立任何网络连接，
 * 仅用于兼容历史调用点，避免为了删除云端分支而改动大量业务代码。
 * 任何调用都会立刻返回 `{ data: null, error }`，不会发出请求。
 */

import type { Database } from './types';

export type { Database };

export const CLOUD_RETIRED_ERROR = {
  message: '云端数据库已退役：数据仅存本地 + GitHub 快照备份',
} as const;

type Result = { data: null; error: typeof CLOUD_RETIRED_ERROR; count: 0 };

const resolveResult = (): Promise<Result> =>
  Promise.resolve({ data: null, error: CLOUD_RETIRED_ERROR, count: 0 });

/** 任意属性访问都返回同一个可链式调用的空壳，await 时解析为已退役结果 */
const stub: any = new Proxy(function noop() {} as any, {
  get(_target, prop) {
    if (prop === 'then') {
      return (onFulfilled: (value: Result) => unknown) => resolveResult().then(onFulfilled);
    }
    return stub;
  },
  apply() {
    return stub;
  },
});

export const supabase: any = stub;

export const supabaseUrl = '';
export const supabaseAnonKey = '';
export function getSupabaseUrl(): string {
  return '';
}
