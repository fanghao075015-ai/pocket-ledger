/**
 * 统一请求调度层
 * 
 * 核心功能：
 * 1. 请求排队 - 串行执行，避免并发触发限流
 * 2. 请求去重 - 相同请求只执行一次
 * 3. 请求缓存 - 短时间内重复使用结果
 * 4. 429 自动重试 - 指数退避
 * 5. 旧缓存降级 - 失败时优先使用旧数据
 */

// 缓存条目
interface CacheEntry<T> {
  data: T;
  timestamp: number;
  expiresAt: number;
}

// 请求配置
interface RequestConfig {
  key: string;           // 唯一标识
  ttl?: number;          // 缓存时间(ms)，默认 5000
  retryCount?: number;   // 重试次数，默认 3
  baseDelay?: number;    // 基础延迟(ms)，默认 1000
  staleWhileRevalidate?: boolean; // 是否允许使用过期缓存
  priority?: number;     // 优先级：1=记账页(最高) 2=统计页 3=明细页，数字越小越优先
}

// 待处理请求
interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (error: any) => void;
  config: RequestConfig;
}

class RequestQueue {
  private cache = new Map<string, CacheEntry<any>>();
  private pendingRequests = new Map<string, Promise<any>>();
  private queue: Array<{
    key: string;
    execute: () => Promise<any>;
    config: RequestConfig;
    resolve: (value: any) => void;
    reject: (error: any) => void;
  }> = [];
  private isProcessing = false;
  private minInterval = 250; // 最小请求间隔(ms)，按4 req/s规划，避免触发5 req/s限流
  private lastRequestTime = 0;
  private parallelLimit = 4; // 并行请求上限，平台限制5 req/s，留1个余量避免触发限流
  private activeParallelCount = 0;

  /**
   * 执行请求（带队列、缓存、去重、重试）- 串行模式
   */
  async execute<T>(
    key: string,
    fn: () => Promise<T>,
    config: RequestConfig = {}
  ): Promise<T> {
    const {
      ttl = 5000,
      retryCount = 3,
      baseDelay = 1000,
      staleWhileRevalidate = true,
    } = config;

    const fullConfig: RequestConfig = { key, ttl, retryCount, baseDelay, staleWhileRevalidate };

    // 1. 检查缓存
    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      console.log(`[RequestQueue] 命中缓存 key=${key}`);
      return cached.data as T;
    }

    // 2. 检查是否有相同请求正在进行中（去重）
    const pending = this.pendingRequests.get(key);
    if (pending) {
      console.log(`[RequestQueue] 复用进行中请求 key=${key}`);
      return pending as Promise<T>;
    }

    // 3. 按优先级插入队列（数字越小优先级越高，排在前面）
    return new Promise<T>((resolve, reject) => {
      const item = { key, execute: fn, config: fullConfig, resolve, reject };
      const priority = fullConfig.priority ?? 3;
      let insertIndex = this.queue.length;
      for (let i = 0; i < this.queue.length; i++) {
        if ((this.queue[i].config.priority ?? 3) > priority) {
          insertIndex = i;
          break;
        }
      }
      this.queue.splice(insertIndex, 0, item);
      this.processQueue();
    });
  }

  /**
   * 并行执行多个请求（用于初始化等需要快速获取数据的场景）
   * 注意：受平台5 req/s限制，使用并发控制避免超限
   */
  async executeParallel<T>(
    requests: Array<{
      key: string;
      fn: () => Promise<T>;
      config?: RequestConfig;
    }>
  ): Promise<T[]> {
    console.log(`[RequestQueue] 并行执行 ${requests.length} 个请求（并发上限: ${this.parallelLimit}）`);

    const results: T[] = new Array(requests.length);
    let activeCount = 0;
    let nextIndex = 0;

    return new Promise<T[]>((resolve, reject) => {
      const runNext = async () => {
        while (nextIndex < requests.length && activeCount < this.parallelLimit) {
          const currentIndex = nextIndex++;
          const { key, fn, config } = requests[currentIndex];

          activeCount++;

          const {
            ttl = 5000,
            retryCount = 3,
            baseDelay = 1000,
            staleWhileRevalidate = true,
          } = config || {};

          // 检查缓存
          const cached = this.cache.get(key);
          if (cached && Date.now() < cached.expiresAt) {
            console.log(`[RequestQueue] 并行-命中缓存 key=${key}`);
            results[currentIndex] = cached.data as T;
            activeCount--;
            runNext();
            continue;
          }

          // 检查是否有相同请求正在进行中
          const pending = this.pendingRequests.get(key);
          if (pending) {
            console.log(`[RequestQueue] 并行-复用进行中请求 key=${key}`);
            try {
              results[currentIndex] = await pending;
            } catch (error) {
              reject(error);
              return;
            }
            activeCount--;
            runNext();
            continue;
          }

          // 执行请求前：与串行队列共享 lastRequestTime，确保全局不超过 5 req/s
          const now = Date.now();
          const elapsed = now - this.lastRequestTime;
          if (elapsed < this.minInterval) {
            await new Promise(r => setTimeout(r, this.minInterval - elapsed));
          }
          this.lastRequestTime = Date.now();

          this.executeWithRetry(fn, retryCount, baseDelay, key, staleWhileRevalidate)
            .then((result) => {
              // 缓存结果
              this.cache.set(key, {
                data: result,
                timestamp: Date.now(),
                expiresAt: Date.now() + ttl,
              });
              console.log(`[RequestQueue] 并行-完成并缓存 key=${key}`);
              results[currentIndex] = result;
              activeCount--;
              runNext();
            })
            .catch((error) => {
              console.error(`[RequestQueue] 并行-失败 key=${key}`, error);
              reject(error);
            });
        }

        // 所有请求完成
        if (activeCount === 0 && nextIndex >= requests.length) {
          resolve(results);
        }
      };

      runNext();
    });
  }

  /**
   * 处理队列
   */
  private async processQueue() {
    if (this.isProcessing || this.queue.length === 0) return;

    this.isProcessing = true;

    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      
      // 确保最小间隔
      const now = Date.now();
      const elapsed = now - this.lastRequestTime;
      if (elapsed < this.minInterval) {
        await new Promise(r => setTimeout(r, this.minInterval - elapsed));
      }

      try {
        // 标记为进行中（用于去重）
        const promise = this.executeWithRetry(
          item.execute,
          item.config.retryCount!,
          item.config.baseDelay!,
          item.key,
          item.config.staleWhileRevalidate!
        );
        
        this.pendingRequests.set(item.key, promise);
        this.lastRequestTime = Date.now();

        const result = await promise;
        
        // 缓存结果
        this.cache.set(item.key, {
          data: result,
          timestamp: Date.now(),
          expiresAt: Date.now() + item.config.ttl!,
        });

        item.resolve(result);
      } catch (error) {
        item.reject(error);
      } finally {
        this.pendingRequests.delete(item.key);
      }
    }

    this.isProcessing = false;
  }

  /**
   * 带重试的执行
   */
  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    maxRetries: number,
    baseDelay: number,
    key: string,
    staleWhileRevalidate: boolean
  ): Promise<T> {
    let lastError: any;

    for (let i = 0; i <= maxRetries; i++) {
      try {
        const result = await fn();
        
        // 检查 Supabase 风格的错误响应
        const supaError = (result as any)?.error;
        if (supaError && this.isRateLimitError(supaError)) {
          lastError = supaError;
          if (i < maxRetries) {
            const waitMs = baseDelay * Math.pow(2, i);
            console.log(`[RequestQueue] 限流，${waitMs}ms 后重试 (${i + 1}/${maxRetries}) key=${key}`);
            await new Promise(r => setTimeout(r, waitMs));
            continue;
          }
        }
        
        return result;
      } catch (error: any) {
        lastError = error;
        
        if (this.isRateLimitError(error) && i < maxRetries) {
          const waitMs = baseDelay * Math.pow(2, i);
          console.log(`[RequestQueue] 限流，${waitMs}ms 后重试 (${i + 1}/${maxRetries}) key=${key}`);
          await new Promise(r => setTimeout(r, waitMs));
        } else if (!this.isRateLimitError(error)) {
          throw error;
        }
      }
    }

    // 所有重试失败，尝试使用旧缓存
    if (staleWhileRevalidate) {
      const cached = this.cache.get(key);
      if (cached) {
        console.warn(`[RequestQueue] 请求失败，使用旧缓存 key=${key}`);
        return cached.data as T;
      }
    }

    throw lastError;
  }

  /**
   * 判断是否为限流错误
   */
  private isRateLimitError(error: any): boolean {
    if (!error) return false;
    
    const status = error.status || error.code;
    const message = error.message || '';
    
    return status === 429 
      || status === 'PGRST_TOO_MANY_REQUESTS'
      || message.includes('429')
      || message.toLowerCase().includes('too many requests');
  }

  /**
   * 失效指定缓存
   */
  invalidate(key: string | string[] | RegExp) {
    if (typeof key === 'string') {
      this.cache.delete(key);
    } else if (Array.isArray(key)) {
      key.forEach(k => this.cache.delete(k));
    } else {
      // RegExp
      for (const k of this.cache.keys()) {
        if (key.test(k)) {
          this.cache.delete(k);
        }
      }
    }
  }

  /**
   * 失效所有缓存
   */
  invalidateAll() {
    this.cache.clear();
  }

  /**
   * 获取缓存状态（用于调试）
   */
  getCacheStats() {
    const stats: Record<string, { age: number; ttl: number }> = {};
    const now = Date.now();
    
    for (const [key, entry] of this.cache.entries()) {
      stats[key] = {
        age: now - entry.timestamp,
        ttl: entry.expiresAt - entry.timestamp,
      };
    }
    
    return stats;
  }

  /**
   * 设置最小请求间隔
   */
  setMinInterval(ms: number) {
    this.minInterval = ms;
  }

  /**
   * 清除指定缓存键的缓存
   */
  invalidateCache(key: string) {
    this.cache.delete(key);
    this.pendingRequests.delete(key);
  }

  /**
   * 清除所有缓存
   */
  clearAllCache() {
    this.cache.clear();
    this.pendingRequests.clear();
  }
}

// 单例导出
export const requestQueue = new RequestQueue();

// 便捷方法：带缓存的请求
export async function cachedRequest<T>(
  key: string,
  fn: () => Promise<T>,
  options?: {
    ttl?: number;
    retryCount?: number;
    staleWhileRevalidate?: boolean;
    priority?: number;
  }
): Promise<T> {
  return requestQueue.execute(key, fn, {
    key,
    ttl: options?.ttl ?? 5000,
    retryCount: options?.retryCount ?? 3,
    staleWhileRevalidate: options?.staleWhileRevalidate ?? true,
    priority: options?.priority,
  });
}

// 缓存键生成器
export const CacheKeys = {
  // 长缓存数据（变化少）
  expenseTypes: 'types:expense',
  incomeTypes: 'types:income',
  settings: (key: string) => `settings:${key}`,
  
  // 短缓存数据（变化频繁）
  lastExpense: 'transactions:last_expense',
  transactions: (params: string) => `transactions:${params}`,
  summary: (params: string) => `summary:${params}`,
  postSalary: 'stats:postSalary',
  remainingMoney: 'money:remaining',
  monthlyTransactions: 'transactions:monthly',
  
  // 统计聚合
  statsAggregate: (params: string) => `stats:aggregate:${params}`,
};
