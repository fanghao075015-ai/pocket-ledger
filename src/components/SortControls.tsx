import React from 'react';
import type { SortState } from '../utils/sortItems';

export interface SortFieldOption {
  value: string;
  label: string;
}

interface SortControlsProps {
  /** 可排序字段列表 */
  fields: SortFieldOption[];
  value: SortState;
  onChange: (next: SortState) => void;
  /** 左侧说明文字，如「排序」 */
  label?: string;
  className?: string;
}

/**
 * 通用排序控件：字段按钮 + 升降序切换。
 * - 点击未选中的字段：切换到该字段，保留当前升降序
 * - 再次点击已选中的字段：翻转升降序
 * - 右侧箭头按钮：显式翻转升降序
 */
const SortControls: React.FC<SortControlsProps> = ({
  fields,
  value,
  onChange,
  label = '排序',
  className = '',
}) => {
  const isDescending = value.direction === 'desc';

  const handleFieldClick = (field: string) => {
    if (field === value.field) {
      onChange({ field, direction: isDescending ? 'asc' : 'desc' });
    } else {
      onChange({ field, direction: value.direction });
    }
  };

  const toggleDirection = () => {
    onChange({ field: value.field, direction: isDescending ? 'asc' : 'desc' });
  };

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <span className="text-[10px] text-gray-400 shrink-0">{label}</span>
      <div className="flex items-center gap-1.5">
        {fields.map((field) => {
          const active = field.value === value.field;
          return (
            <button
              key={field.value}
              type="button"
              onClick={() => handleFieldClick(field.value)}
              className={`h-7 px-2.5 rounded-lg text-[11px] font-medium flex items-center gap-1 transition-colors duration-200 ${
                active
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
              }`}
            >
              {field.label}
              {active && (
                <i className={`fas ${isDescending ? 'fa-arrow-down' : 'fa-arrow-up'} text-[9px]`}></i>
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={toggleDirection}
          title={isDescending ? '当前降序，点击切换为升序' : '当前升序，点击切换为降序'}
          className="w-7 h-7 rounded-lg bg-gray-100 text-gray-500 flex items-center justify-center hover:bg-gray-200 transition-colors duration-200 shrink-0"
        >
          <i className={`fas ${isDescending ? 'fa-arrow-down' : 'fa-arrow-up'} text-[11px]`}></i>
        </button>
      </div>
      <span className="text-[10px] text-gray-400 shrink-0">{isDescending ? '降序' : '升序'}</span>
    </div>
  );
};

export default SortControls;
