import React from 'react';
import type { NoteSuggestion } from '../services/dataService';

interface NoteSuggestionBarProps {
  suggestions: NoteSuggestion[];
  /** 当前备注值，用于把已选中的候选高亮出来 */
  currentNote?: string;
  loading?: boolean;
  failed?: boolean;
  onSelect: (note: string) => void;
  onRetry?: () => void;
}

/**
 * 记账页「历史备注」单行候选条 —— 放在类型选项与备注输入框之间。
 *
 * 【为什么从下拉浮层改成常驻一行】
 * 下拉浮层要跟软键盘抢几何：展开时机、被键盘裁掉后的补滚、失焦与点击的先后，
 * 每一步都依赖 iOS 的时序细节，反复出问题。改成文档流里固定一行后：
 * 位置只由布局决定，与键盘高度彻底解耦，也不存在「展开两次 / 定位两次」。
 * 内容随「交易类型 + 分类」切换自动更新（数据层按这个键分池，缓存命中即同步换）。
 *
 * 一行放不下时横向滚动（隐藏滚动条），不做换行：换行会把下面的备注框推走，
 * 而这一行的定位是「顺手点一下」，不是完整列表。
 */
const NoteSuggestionBar: React.FC<NoteSuggestionBarProps> = ({
  suggestions,
  currentNote,
  loading,
  failed,
  onSelect,
  onRetry,
}) => {
  // 失败且无任何缓存：给一条可点重试的灰条，能区分「请求失败」和「真没数据」
  if (failed && suggestions.length === 0) {
    return (
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-[11px] text-gray-400">历史备注</span>
        {onRetry ? (
          <button
            type="button"
            onClick={() => onRetry()}
            className="shrink-0 rounded-full bg-gray-50 px-3 py-1 text-[11px] text-gray-400 ring-1 ring-gray-100 active:bg-gray-100"
          >
            加载失败，点击重试
          </button>
        ) : (
          <span className="text-[11px] text-gray-300">加载失败</span>
        )}
      </div>
    );
  }

  // 没候选就不占位置：这一行的价值是「有东西可点」，空态留白只会把备注框往下推
  if (suggestions.length === 0) return null;

  return (
    <div className="flex items-center gap-2">
      <span className="shrink-0 text-[11px] text-gray-400">
        {loading ? '历史备注…' : '历史备注'}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto no-scrollbar py-0.5">
        {suggestions.map((item) => {
          const active = currentNote === item.note;
          return (
            <button
              key={item.note}
              type="button"
              // 只绑 onClick：横向滑动手势不产生 click，不会在滑动时误选
              onClick={() => onSelect(item.note)}
              className={`shrink-0 max-w-[68%] truncate rounded-full px-3 py-1.5 text-xs ring-1 transition-colors ${
                active
                  ? 'bg-indigo-500 text-white ring-indigo-500'
                  : 'bg-gray-50 text-gray-600 ring-gray-100 active:bg-indigo-50'
              }`}
            >
              <span className="truncate">{item.note}</span>
              {item.count >= 2 && (
                <span className={`ml-1 text-[10px] ${active ? 'text-indigo-100' : 'text-indigo-400'}`}>
                  ×{item.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default NoteSuggestionBar;
