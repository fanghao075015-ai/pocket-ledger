import React from 'react';

interface BarData {
  label: string;
  value: number;
  color?: string;
}

interface BarChartProps {
  data: BarData[];
  maxValue: number;
  onBarClick?: (index: number) => void;
  selectedIndex?: number | null;
  useLogScale?: boolean;
}

export const PASTEL_COLORS = [
  { bg: 'bg-rose-50', text: 'text-rose-600', border: 'border-rose-100', hsl: 'hsl(350, 60%, 96%)' },
  { bg: 'bg-orange-50', text: 'text-orange-600', border: 'border-orange-100', hsl: 'hsl(25, 60%, 96%)' },
  { bg: 'bg-amber-50', text: 'text-amber-600', border: 'border-amber-100', hsl: 'hsl(45, 60%, 96%)' },
  { bg: 'bg-lime-50', text: 'text-lime-600', border: 'border-lime-100', hsl: 'hsl(85, 60%, 96%)' },
  { bg: 'bg-emerald-50', text: 'text-emerald-600', border: 'border-emerald-100', hsl: 'hsl(150, 60%, 96%)' },
  { bg: 'bg-teal-50', text: 'text-teal-600', border: 'border-teal-100', hsl: 'hsl(170, 60%, 96%)' },
  { bg: 'bg-cyan-50', text: 'text-cyan-600', border: 'border-cyan-100', hsl: 'hsl(190, 60%, 96%)' },
  { bg: 'bg-sky-50', text: 'text-sky-600', border: 'border-sky-100', hsl: 'hsl(200, 60%, 96%)' },
  { bg: 'bg-blue-50', text: 'text-blue-600', border: 'border-blue-100', hsl: 'hsl(220, 60%, 96%)' },
  { bg: 'bg-indigo-50', text: 'text-indigo-600', border: 'border-indigo-100', hsl: 'hsl(240, 60%, 96%)' },
  { bg: 'bg-violet-50', text: 'text-violet-600', border: 'border-violet-100', hsl: 'hsl(260, 60%, 96%)' },
  { bg: 'bg-purple-50', text: 'text-purple-600', border: 'border-purple-100', hsl: 'hsl(280, 60%, 96%)' },
  { bg: 'bg-fuchsia-50', text: 'text-fuchsia-600', border: 'border-fuchsia-100', hsl: 'hsl(300, 60%, 96%)' },
  { bg: 'bg-pink-50', text: 'text-pink-600', border: 'border-pink-100', hsl: 'hsl(330, 60%, 96%)' },
  { bg: 'bg-slate-50', text: 'text-slate-600', border: 'border-slate-100', hsl: 'hsl(215, 20%, 96%)' },
];

const BarChart: React.FC<BarChartProps> = ({
  data,
  maxValue,
  onBarClick,
  selectedIndex,
  useLogScale = false,
}) => {
  const calculateHeight = (value: number) => {
    if (maxValue === 0) return 0;
    if (useLogScale) {
      const logMax = Math.log10(maxValue + 1);
      const logValue = Math.log10(value + 1);
      return (logValue / logMax) * 100;
    }
    return (value / maxValue) * 100;
  };

  return (
    <div className="flex items-end justify-between gap-2 h-48 px-2">
      {data.map((item, index) => {
        const height = calculateHeight(item.value);
        const colorIndex = index % PASTEL_COLORS.length;
        const color = PASTEL_COLORS[colorIndex];
        const isSelected = selectedIndex === index;

        return (
          <div
            key={index}
            className="flex-1 flex flex-col items-center cursor-pointer group"
            onClick={() => onBarClick?.(index)}
          >
            <div className="relative w-full flex justify-center">
              <div
                className={`w-full max-w-[40px] rounded-t-lg transition-all duration-300 ${
                  isSelected ? 'opacity-100 scale-105' : 'opacity-80 group-hover:opacity-100'
                } ${color.bg} ${color.border} border`}
                style={{ height: `${Math.max(height, 4)}px` }}
              />
              {item.value > 0 && (
                <div className="absolute -top-6 left-1/2 transform -translate-x-1/2 text-xs font-medium text-gray-600 whitespace-nowrap">
                  ¥{item.value.toLocaleString()}
                </div>
              )}
            </div>
            <div className="mt-2 text-xs text-gray-500 text-center truncate w-full">
              {item.label}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default BarChart;
