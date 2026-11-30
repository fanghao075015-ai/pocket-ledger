import React from 'react';
import { VIRTUAL_WITHDRAWAL_TYPE_ID, VIRTUAL_WITHDRAWAL_TYPE_NAME } from '../types';

interface RankingItem {
  category_id: number;
  cash: number;
  nonCash: number;
  total: number;
}

interface RankingListProps {
  items: RankingItem[];
  sortBy: 'total' | 'cash' | 'nonCash';
  onSortChange: (sortBy: 'total' | 'cash' | 'nonCash') => void;
  onItemClick?: (categoryId: number, type: 'cash' | 'nonCash' | 'total') => void;
  emptyMessage?: string;
  typeNameMap?: Map<number, string>; // 类型ID到名称的映射
}

const RankingList: React.FC<RankingListProps> = ({
  items,
  sortBy,
  onSortChange,
  onItemClick,
  emptyMessage = '暂无数据',
  typeNameMap,
}) => {
  // 排序逻辑
  const sortedItems = [...items].sort((a, b) => {
    return b[sortBy] - a[sortBy];
  });

  if (sortedItems.length === 0) {
    return (
      <div className="mb-3">
        <div className="grid grid-cols-[1fr_64px_64px_64px] gap-2 mb-3 items-center px-2">
          <div className="opacity-0 pointer-events-none">
            <div className="flex items-center gap-3">
              <div className="w-6 h-6 rounded-full bg-gray-200"></div>
              <div className="text-xs text-gray-600">占位符</div>
            </div>
          </div>
          <div className="flex justify-center">
            <button
              onClick={() => onSortChange('cash')}
              className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
                sortBy === 'cash'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
              }`}
            >
              现金
            </button>
          </div>
          <div className="flex justify-center">
            <button
              onClick={() => onSortChange('nonCash')}
              className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
                sortBy === 'nonCash'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
              }`}
            >
              非现金
            </button>
          </div>
          <div className="flex justify-center">
            <button
              onClick={() => onSortChange('total')}
              className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
                sortBy === 'total'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
              }`}
            >
              总金额
            </button>
          </div>
        </div>
        <div className="text-center py-8 text-gray-400 text-sm">{emptyMessage}</div>
      </div>
    );
  }

  return (
    <div className="mb-3">
      {/* 排序按钮 */}
      <div className="grid grid-cols-[1fr_64px_64px_64px] gap-2 mb-3 items-center px-2">
        <div className="opacity-0 pointer-events-none">
          <div className="flex items-center gap-3">
            <div className="w-6 h-6 rounded-full bg-gray-200"></div>
            <div className="text-xs text-gray-600">占位符</div>
          </div>
        </div>
        <div className="flex justify-center">
          <button
            onClick={() => onSortChange('cash')}
            className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
              sortBy === 'cash'
                ? 'bg-indigo-500 text-white shadow-sm'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            现金
          </button>
        </div>
        <div className="flex justify-center">
          <button
            onClick={() => onSortChange('nonCash')}
            className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
              sortBy === 'nonCash'
                ? 'bg-indigo-500 text-white shadow-sm'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            非现金
          </button>
        </div>
        <div className="flex justify-center">
          <button
            onClick={() => onSortChange('total')}
            className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-[10px] font-medium transition-colors ${
              sortBy === 'total'
                ? 'bg-indigo-500 text-white shadow-sm'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
            }`}
          >
            总金额
          </button>
        </div>
      </div>

      {/* 排行榜列表 */}
      <div className="space-y-1">
        {sortedItems.map((item, index) => {
          const typeName = item.category_id === VIRTUAL_WITHDRAWAL_TYPE_ID
            ? VIRTUAL_WITHDRAWAL_TYPE_NAME
            : typeNameMap?.get(item.category_id) || '未知类型';
          
          return (
            <div
              key={item.category_id}
              className="grid grid-cols-[1fr_64px_64px_64px] gap-2 items-center py-2 px-2 rounded-xl hover:bg-gray-50 transition-colors duration-200"
            >
              {/* 排名和名称 */}
              <div className="flex items-center gap-1 min-w-0">
                <div
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                    index < 3 ? 'bg-indigo-500 text-white' : 'bg-gray-200 text-gray-500'
                  }`}
                >
                  {index + 1}
                </div>
                <div className="text-xs text-gray-600 truncate" title={typeName}>
                  {typeName}
                </div>
              </div>

              {/* 现金金额 */}
              <div className="flex justify-center">
                <div
                  onClick={() => onItemClick?.(item.category_id, 'cash')}
                  className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-xs font-mono tabular-nums cursor-pointer hover:scale-105 transition-transform ${
                    sortBy === 'cash' ? 'bg-indigo-100 text-indigo-700 font-bold' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  {item.cash.toFixed(0)}
                </div>
              </div>

              {/* 非现金金额 */}
              <div className="flex justify-center">
                <div
                  onClick={() => onItemClick?.(item.category_id, 'nonCash')}
                  className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-xs font-mono tabular-nums cursor-pointer hover:scale-105 transition-transform ${
                    sortBy === 'nonCash' ? 'bg-indigo-100 text-indigo-700 font-bold' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  {item.nonCash.toFixed(0)}
                </div>
              </div>

              {/* 总金额 */}
              <div className="flex justify-center">
                <div
                  onClick={() => onItemClick?.(item.category_id, 'total')}
                  className={`w-[64px] h-6 flex items-center justify-center rounded-lg text-xs font-mono tabular-nums cursor-pointer hover:scale-105 transition-transform ${
                    sortBy === 'total' ? 'bg-indigo-100 text-indigo-700 font-bold' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  {item.total.toFixed(0)}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default RankingList;
