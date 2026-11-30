import React, { useState, useEffect, useRef } from 'react';
import type { Database } from '../supabase/types';

type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];

interface TreeFilterProps {
  expenseTypes: ExpenseType[];
  incomeTypes: IncomeType[];
  selectedFilter: string;
  onSelect: (filter: string) => void;
}

const TreeFilter: React.FC<TreeFilterProps> = ({
  expenseTypes,
  incomeTypes,
  selectedFilter,
  onSelect,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [showExpenseSubmenu, setShowExpenseSubmenu] = useState(false);
  const [showIncomeSubmenu, setShowIncomeSubmenu] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setShowExpenseSubmenu(false);
        setShowIncomeSubmenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const getFilterLabel = () => {
    if (selectedFilter === 'all') return '全部';
    if (selectedFilter === 'expense') return '全部支出';
    if (selectedFilter === 'income') return '全部收入';
    
    const expenseType = expenseTypes.find(t => t.id.toString() === selectedFilter);
    if (expenseType) return expenseType.name;
    
    const incomeType = incomeTypes.find(t => t.id.toString() === selectedFilter);
    if (incomeType) return incomeType.name;
    
    return '全部';
  };

  const handleSelect = (filter: string) => {
    onSelect(filter);
    setIsOpen(false);
    setShowExpenseSubmenu(false);
    setShowIncomeSubmenu(false);
  };

  return (
    <div ref={containerRef} className="relative type-dropdown-container">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="bg-gray-50 rounded-lg px-3 py-1.5 text-xs text-gray-800 border border-gray-100 flex items-center gap-1 hover:bg-gray-100 transition-colors"
      >
        <i className="fas fa-filter text-gray-400"></i>
        <span>{getFilterLabel()}</span>
        <i className={`fas fa-chevron-down text-gray-400 text-xs transition-transform ${isOpen ? 'rotate-180' : ''}`}></i>
      </button>

      {isOpen && (
        <div className="absolute top-full left-0 mt-2 bg-white rounded-xl shadow-xl border border-gray-200 z-50 w-48">
          <div className="p-2 space-y-1">
            <button
              onClick={() => handleSelect('all')}
              className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors ${
                selectedFilter === 'all' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'
              }`}
            >
              全部
            </button>

            <div className="relative">
              <button
                onClick={() => {
                  setShowExpenseSubmenu(!showExpenseSubmenu);
                  setShowIncomeSubmenu(false);
                }}
                className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors flex items-center justify-between ${
                  selectedFilter === 'expense' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'
                }`}
              >
                <span>支出</span>
                <i className={`fas fa-chevron-right text-xs transition-transform ${showExpenseSubmenu ? 'rotate-90' : ''}`}></i>
              </button>

              {showExpenseSubmenu && (
                <div className="ml-2 mt-1 space-y-1 border-l-2 border-gray-100 pl-2">
                  <button
                    onClick={() => handleSelect('expense')}
                    className={`w-full text-left px-3 py-1.5 rounded-lg text-xs transition-colors ${
                      selectedFilter === 'expense' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-600 hover:bg-gray-50'
                    }`}
                  >
                    全部支出
                  </button>
                  {expenseTypes.map((type) => (
                    <button
                      key={type.id}
                      onClick={() => handleSelect(type.id.toString())}
                      className={`w-full text-left px-3 py-1.5 rounded-lg text-xs transition-colors ${
                        selectedFilter === type.id.toString() ? 'bg-indigo-50 text-indigo-600' : 'text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {type.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="relative">
              <button
                onClick={() => {
                  setShowIncomeSubmenu(!showIncomeSubmenu);
                  setShowExpenseSubmenu(false);
                }}
                className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors flex items-center justify-between ${
                  selectedFilter === 'income' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'
                }`}
              >
                <span>收入</span>
                <i className={`fas fa-chevron-right text-xs transition-transform ${showIncomeSubmenu ? 'rotate-90' : ''}`}></i>
              </button>

              {showIncomeSubmenu && (
                <div className="ml-2 mt-1 space-y-1 border-l-2 border-gray-100 pl-2">
                  <button
                    onClick={() => handleSelect('income')}
                    className={`w-full text-left px-3 py-1.5 rounded-lg text-xs transition-colors ${
                      selectedFilter === 'income' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-600 hover:bg-gray-50'
                    }`}
                  >
                    全部收入
                  </button>
                  {incomeTypes.map((type) => (
                    <button
                      key={type.id}
                      onClick={() => handleSelect(type.id.toString())}
                      className={`w-full text-left px-3 py-1.5 rounded-lg text-xs transition-colors ${
                        selectedFilter === type.id.toString() ? 'bg-indigo-50 text-indigo-600' : 'text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {type.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TreeFilter;
