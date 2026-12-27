import React, { useLayoutEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { NoteSuggestion } from '../services/dataService';

interface NoteSuggestionsProps {
  suggestions: NoteSuggestion[];
  visible: boolean;
  loading: boolean;
  /** 请求彻底失败且无任何缓存时的降级出口（不阻断手动输入） */
  failed: boolean;
  /** 失败原因，直接显示给用户：手测时看不到控制台，必须能在界面上区分「请求失败」与「真没数据」 */
  errorMessage?: string | null;
  onSelect: (note: string) => void;
  /** 失败态下的重试回调 */
  onRetry?: () => void;
}

/**
 * 记账页备注框的历史候选列表。
 * 规则：同「交易类型 + 分类」下出现 ≥2 次的备注优先（服务端已排好序），
 * 不足时由该分类「最近用过的」补齐，补齐项标记为「最近」。
 *
 * 【定位方式：文档流内展开，不是浮层】
 * 前两版用 absolute 浮层 + 「测算剩余空间决定朝上还是朝下」，在 iPhone 上连续失败：
 * getBoundingClientRect() 与 visualViewport.height 不属于同一坐标系 —— 键盘弹起时
 * iOS 会把整个页面上推，两者混算出的「下方剩余空间」会偏小甚至为负，于是必然翻到朝上，
 * 朝上又被屏幕顶端裁掉；且测算只在聚焦瞬间跑一次，那时键盘动画还没结束。
 * 结论：不要和软键盘比几何。改成备注框正下方的普通块级元素后，位置只由布局决定，
 * 与键盘高度彻底解耦；内容多时列表内部滚动，整页也可滚动，任何候选项都不可能看不到。
 */
/** 展示条数上限：候选区要的是「一眼选完」，不是完整列表。
 *  数据层仍取回 8 条（NOTE_SUGGESTION_LIMIT）作为候选池，截断只发生在这一层，
 *  所以边输入边筛时仍能在更大的池子里匹配，再把命中的前 3 条显示出来。 */
const DISPLAY_LIMIT = 3;

const NoteSuggestions: React.FC<NoteSuggestionsProps> = ({
  suggestions,
  visible,
  loading,
  failed,
  errorMessage,
  onSelect,
  onRetry,
}) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const items = suggestions.slice(0, DISPLAY_LIMIT);

  // 仅用于运行时确认展开方式与截断是否生效（本组件不做任何视口测算）
  useLayoutEffect(() => {
    if (!visible) return;
    console.log('[NoteSuggestions] 文档流内展开', {
      poolSize: suggestions.length,
      displayed: items.length,
      displayLimit: DISPLAY_LIMIT,
      loading,
      failed,
      scrollHeight: rootRef.current?.scrollHeight ?? 0,
    });
  }, [visible, suggestions.length, loading, failed]);

  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          ref={rootRef}
          data-note-suggest=""
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
          className="mt-2 overflow-hidden rounded-2xl bg-white ring-1 ring-gray-100 shadow-lg shadow-gray-900/5"
        >
          <div className="flex items-center justify-between px-3 py-2 bg-gray-50/80 border-b border-gray-100">
            <span className="text-[11px] font-medium text-gray-500">历史备注</span>
            <span className="text-[11px] text-gray-400">
              {loading ? '更新中…' : `${items.length} 条`}
            </span>
          </div>

          {/* 限高按屏高比例封顶即可，这是一个固定尺寸上限，不是实时测算；
              超出部分列表内部滚动，因此永远不会出现「被键盘吃掉看不到」 */}
          <div className="max-h-[30vh] overflow-y-auto overscroll-contain py-1">
            {items.length === 0 ? (
              <div className="px-3 py-5 text-center text-xs leading-relaxed text-gray-400">
                {failed ? (
                  <>
                    <div>候选加载失败，可继续手动输入备注</div>
                    {errorMessage && (
                      <div className="mt-1 break-all text-[10px] leading-relaxed text-gray-300">
                        {errorMessage}
                      </div>
                    )}
                    {onRetry && (
                      <button
                        type="button"
                        onClick={() => onRetry()}
                        className="mt-2 rounded-full bg-indigo-50 px-3 py-1 text-[11px] font-medium text-indigo-500 active:bg-indigo-100"
                      >
                        重新加载
                      </button>
                    )}
                  </>
                ) : (
                  '该类型还没有可复用的备注，记几笔后这里会出现候选'
                )}
              </div>
            ) : (
              items.map((item) => (
                <button
                  key={item.note}
                  type="button"
                  // 【只绑 onClick】滚动手势不会产生 click，因此列表内下滑不会误选。
                  // 早先在此绑 onPointerDown/onMouseDown + preventDefault 是为了躲
                  // 「input 先 blur、浮层先卸载导致点击落空」，但那等于把「按下」当成「选中」，
                  // 在可滚动列表里就是下滑必误触；该问题已由 App.tsx 的失焦延迟关闭兜住。
                  // 也不能 preventDefault pointerdown —— 那会连带禁掉浏览器原生滚动。
                  onClick={(event) => {
                    // 选中只可能来自 click：滚动/滑动手势不会产生 click，
                    // 所以列表内下滑不会再误选。此日志即真机确认修复生效的证据。
                    console.log('[NoteSuggestions] 候选项被点击选中', {
                      note: item.note,
                      count: item.count,
                      detail: event.detail,
                    });
                    onSelect(item.note);
                  }}
                  className="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-indigo-50 active:bg-indigo-100 transition-colors"
                >
                  <span className="text-sm text-gray-700 truncate">{item.note}</span>
                  {item.count >= 2 ? (
                    <span className="shrink-0 text-[11px] font-semibold text-indigo-500 bg-indigo-50 rounded-full px-2 py-0.5">
                      ×{item.count}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[11px] text-gray-400 bg-gray-100 rounded-full px-2 py-0.5">
                      最近
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default NoteSuggestions;
