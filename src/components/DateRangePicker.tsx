import React, { useState, useEffect, useRef } from 'react';

interface DateRangePickerProps {
  startDate: string;
  endDate: string;
  onChange: (start: string, end: string) => void;
}

// 日历单元格：date 为空表示占位（月初前的空白）或「其他月份」的补位日
interface CalendarCell {
  date: string;
  label: number;
  inMonth: boolean;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

const toKey = (y: number, m: number, d: number) => `${y}-${pad2(m + 1)}-${pad2(d)}`;

/** 解析 YYYY-MM-DD；非法时返回 null */
function parseDateKey(key: string): { y: number; m: number; d: number } | null {
  const parts = key.split('-');
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  return { y, m, d };
}

/** 把年月向前/向后移动 n 个月，自动跨年 */
function shiftMonth(y: number, m: number, delta: number) {
  const total = y * 12 + m + delta;
  return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 };
}

const DateRangePicker: React.FC<DateRangePickerProps> = ({
  startDate,
  endDate,
  onChange,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [tempStart, setTempStart] = useState(startDate);
  const [tempEnd, setTempEnd] = useState(endDate);
  const [selectingEnd, setSelectingEnd] = useState(false);
  // 当前展示的年月：可翻月，不再固定为系统当前月
  const [viewYear, setViewYear] = useState(() => new Date().getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date().getMonth());
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  /**
   * 打开时把日历定位到已有区间的起始月；
   * 若已选区间跨月，则定位到结束月，保证两端都可见
   */
  const handleOpen = () => {
    setTempStart(startDate);
    setTempEnd(endDate);
    setSelectingEnd(false);

    const anchor = endDate || startDate;
    const parsed = anchor ? parseDateKey(anchor) : null;
    if (parsed) {
      setViewYear(parsed.y);
      setViewMonth(parsed.m);
    } else {
      const now = new Date();
      setViewYear(now.getFullYear());
      setViewMonth(now.getMonth());
    }

    setIsOpen(true);
  };

  const goPrevMonth = () => {
    const next = shiftMonth(viewYear, viewMonth, -1);
    setViewYear(next.year);
    setViewMonth(next.month);
  };

  const goNextMonth = () => {
    const next = shiftMonth(viewYear, viewMonth, 1);
    setViewYear(next.year);
    setViewMonth(next.month);
  };

  const goToday = () => {
    const now = new Date();
    setViewYear(now.getFullYear());
    setViewMonth(now.getMonth());
  };

  const handleDateClick = (date: string) => {
    if (!selectingEnd) {
      setTempStart(date);
      setTempEnd('');
      setSelectingEnd(true);
    } else {
      if (date >= tempStart) {
        setTempEnd(date);
        onChange(tempStart, date);
        setIsOpen(false);
        setSelectingEnd(false);
      } else {
        setTempStart(date);
        setTempEnd(tempStart);
        onChange(date, tempStart);
        setIsOpen(false);
        setSelectingEnd(false);
      }
    }
  };

  const clearRange = () => {
    setTempStart('');
    setTempEnd('');
    setSelectingEnd(false);
    onChange('', '');
  };

  // 生成展示月的网格：前后补满整周，其他月份的日期也可点击（支持连续翻月选区间）
  const firstDay = new Date(viewYear, viewMonth, 1);
  const startOffset = firstDay.getDay();
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const prevMonthDays = new Date(viewYear, viewMonth, 0).getDate();
  const cells: CalendarCell[] = [];

  for (let i = startOffset - 1; i >= 0; i--) {
    const d = prevMonthDays - i;
    const pm = shiftMonth(viewYear, viewMonth, -1);
    cells.push({ date: toKey(pm.year, pm.month, d), label: d, inMonth: false });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ date: toKey(viewYear, viewMonth, d), label: d, inMonth: true });
  }
  while (cells.length % 7 !== 0) {
    const d = cells.length - (startOffset + daysInMonth) + 1;
    const nm = shiftMonth(viewYear, viewMonth, 1);
    cells.push({ date: toKey(nm.year, nm.month, d), label: d, inMonth: false });
  }

  const monthNames = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
  const weekDays = ['日', '一', '二', '三', '四', '五', '六'];

  const todayKey = (() => {
    const n = new Date();
    return toKey(n.getFullYear(), n.getMonth(), n.getDate());
  })();

  const isViewingCurrentMonth = (() => {
    const n = new Date();
    return n.getFullYear() === viewYear && n.getMonth() === viewMonth;
  })();

  // 格式化日期为 MM-DD 格式
  const formatShortDate = (dateStr: string) => {
    if (!dateStr) return '';
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      return `${parts[1]}-${parts[2]}`;
    }
    return dateStr;
  };

  const displayText = startDate && endDate
    ? `${formatShortDate(startDate)} 至 ${formatShortDate(endDate)}`
    : startDate
    ? `${formatShortDate(startDate)} 至 ...`
    : '日期';

  return (
    <div ref={containerRef} className="relative" style={{ flex: '1 1 0%', minWidth: 0 }}>
      <button
        onClick={handleOpen}
        className="w-full bg-gray-50 rounded-lg px-3 py-1.5 text-xs text-gray-800 border border-gray-100 flex items-center justify-center gap-1 hover:bg-gray-100 transition-colors"
      >
        <i className="fas fa-calendar-alt text-gray-400"></i>
        <span>{displayText}</span>
      </button>

      {isOpen && (
        <div className="absolute top-full right-0 mt-2 bg-white rounded-xl shadow-xl border border-gray-200 p-3 z-50 w-72">
          <div className="text-xs text-gray-500 mb-2 text-center">
            {!selectingEnd ? '请选择开始日期' : '请选择结束日期'}
          </div>

          {/* 月份导航：可跨月浏览并选择任意月份的日期 */}
          <div className="flex items-center justify-between mb-2">
            <button
              onClick={goPrevMonth}
              aria-label="上一月"
              className="w-7 h-7 flex items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 active:bg-gray-200 transition-colors"
            >
              <i className="fas fa-chevron-left text-xs"></i>
            </button>
            <div className="text-sm font-medium text-gray-800 select-none">
              {viewYear}年 {monthNames[viewMonth]}
            </div>
            <button
              onClick={goNextMonth}
              aria-label="下一月"
              className="w-7 h-7 flex items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 active:bg-gray-200 transition-colors"
            >
              <i className="fas fa-chevron-right text-xs"></i>
            </button>
          </div>

          <div className="grid grid-cols-7 gap-1 mb-1">
            {weekDays.map((day) => (
              <div key={day} className="text-center text-xs text-gray-400 py-1">
                {day}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {cells.map((cell, idx) => {
              const isSelectedStart = cell.date === tempStart;
              const isSelectedEnd = cell.date === tempEnd;
              const isInRange =
                !!tempStart && !!tempEnd && cell.date >= tempStart && cell.date <= tempEnd;
              const isToday = cell.date === todayKey;

              let bgColor = '';
              let textColor = cell.inMonth ? 'text-gray-800' : 'text-gray-300';

              if (isSelectedStart || isSelectedEnd) {
                bgColor = 'bg-indigo-500';
                textColor = 'text-white';
              } else if (isInRange) {
                bgColor = 'bg-indigo-100';
              } else if (isToday && cell.inMonth) {
                bgColor = 'bg-indigo-50';
                textColor = 'text-indigo-600';
              }

              return (
                <button
                  key={`${cell.date}-${idx}`}
                  onClick={() => handleDateClick(cell.date)}
                  className={`h-8 rounded-lg text-xs font-medium transition-colors hover:bg-indigo-200 ${bgColor} ${textColor}`}
                >
                  {cell.label}
                </button>
              );
            })}
          </div>

          <div className="mt-3 pt-2 border-t border-gray-100 flex items-center justify-between gap-2">
            <button
              onClick={clearRange}
              className="text-xs text-gray-500 px-2 py-1 rounded-lg hover:bg-gray-100 transition-colors"
            >
              清除
            </button>
            <div className="text-xs text-gray-600 truncate">
              {tempStart && tempEnd
                ? `${tempStart} 至 ${tempEnd}`
                : tempStart
                ? `开始: ${tempStart}`
                : ''}
            </div>
            {!isViewingCurrentMonth && (
              <button
                onClick={goToday}
                className="text-xs text-indigo-600 px-2 py-1 rounded-lg hover:bg-indigo-50 transition-colors whitespace-nowrap"
              >
                回到本月
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default DateRangePicker;
