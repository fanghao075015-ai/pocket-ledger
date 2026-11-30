import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Database } from '../supabase/types';
import { toUTCISOString } from '../utils/dateUtils';
import { updateTransaction } from '../services/dataService';
import { localUpsert } from '../services/syncService';
import * as local from '../services/localStore';

/** 读本地全量行（排除墓碑）；IDB 不可用返回空数组 */
async function getLocalRows<T = any>(store: local.LocalStoreName): Promise<T[]> {
  const rows = await local.getAllRows<any>(store);
  return (rows ?? []).filter((r) => !r._deleted) as T[];
}

type Transaction = Database['public']['Tables']['transactions']['Row'];
type ExpenseType = Database['public']['Tables']['expense_types']['Row'];
type IncomeType = Database['public']['Tables']['income_types']['Row'];

interface AmountHistoryItem {
  id: number;
  old_amount: number;
  new_amount: number;
  modified_at: string;
}

interface EditModalProps {
  transaction: Transaction | null;
  isOpen: boolean;
  onClose: () => void;
  onSave: (updated?: Transaction) => void;
  expenseTypes: ExpenseType[];
  incomeTypes: IncomeType[];
}

const PASTEL_COLORS = [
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

export default function EditModal({ transaction, isOpen, onClose, onSave, expenseTypes, incomeTypes }: EditModalProps) {
  const [transactionType, setTransactionType] = useState<'expense' | 'income'>('expense');
  const [amount, setAmount] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [isNonCash, setIsNonCash] = useState<boolean>(false);
  const [note, setNote] = useState('');
  const [dateTime, setDateTime] = useState('');
  const [originalAmount, setOriginalAmount] = useState<number>(0);
  const [amountHistory, setAmountHistory] = useState<AmountHistoryItem[]>([]);

  useEffect(() => {
    if (transaction) {
      setTransactionType(transaction.transaction_type as 'expense' | 'income');
      setAmount(transaction.amount.toString());
      setOriginalAmount(Number(transaction.amount));
      setCategoryId(transaction.category_id.toString());
      setIsNonCash(transaction.is_non_cash ?? false);
      setNote(transaction.note || '');
      const date = new Date(transaction.transaction_time);
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      const hours = String(date.getHours()).padStart(2, '0');
      const minutes = String(date.getMinutes()).padStart(2, '0');
      const seconds = String(date.getSeconds()).padStart(2, '0');
      setDateTime(`${year}-${month}-${day}T${hours}:${minutes}:${seconds}`);
      
      // 加载金额修改历史
      fetchAmountHistory(transaction.id);
    }
  }, [transaction]);

  const fetchAmountHistory = async (transactionId: number) => {
    // 云端数据库已退役：读本地 IDB，按修改时间倒序
    try {
      const rows = await getLocalRows<AmountHistoryItem>('amount_history');
      const list = rows
        .filter((r: any) => !r._deleted && r.transaction_id === transactionId)
        .sort((a, b) => new Date(b.modified_at).getTime() - new Date(a.modified_at).getTime());
      setAmountHistory(list);
    } catch { /* IDB 不可用时保持空列表 */ }
  };

  const currentTypes = transactionType === 'expense' ? expenseTypes : incomeTypes;

  const handleSave = async () => {
    if (!transaction || !amount || !categoryId) return;

    const newAmount = parseFloat(amount);
    const oldAmount = originalAmount;

    // 如果金额发生变化，记录修改历史（云端数据库已退役：纯本地写入，负数临时 id）
    if (newAmount !== oldAmount) {
      try {
        const id = await local.nextLocalId();
        await localUpsert('amount_history', {
          id,
          transaction_id: transaction.id,
          old_amount: oldAmount,
          new_amount: newAmount,
          modified_at: new Date().toISOString(),
        });
      } catch { /* IDB 不可用静默跳过 */ }
    }

    const localDate = new Date(dateTime);
    const localISOString = toUTCISOString(localDate);
    // 走服务层统一写接口：返回数据库真实记录（含 amount_text 等派生列），供 Store 局部替换
    const updated = await updateTransaction(transaction.id, {
      transaction_time: localISOString,
      transaction_type: transactionType,
      amount: newAmount,
      category_id: parseInt(categoryId),
      category_type: transactionType,
      is_non_cash: isNonCash,
      note: note || undefined,
    });
    onSave(updated);
  };

  // 格式化金额历史数据，按时间倒序排列（新的在上）
  const formatAmountHistory = () => {
    if (amountHistory.length === 0) return [];

    const result = [];

    // 添加历史记录（修改记录）
    for (let i = 0; i < amountHistory.length; i++) {
      const item = amountHistory[i];
      const prevAmount = i === amountHistory.length - 1 ? item.old_amount : amountHistory[i + 1].new_amount;
      const diff = item.new_amount - prevAmount;

      result.push({
        amount: item.new_amount,
        modified_at: new Date(item.modified_at).toLocaleString('zh-CN'),
        diff: diff,
        isCurrent: i === 0, // 第一条（最新修改）标记为当前
      });
    }

    // 添加最开始的原始记录（使用交易记录的登记时间）
    const lastItem = amountHistory[amountHistory.length - 1];
    result.push({
      amount: lastItem.old_amount,
      modified_at: transaction ? new Date(transaction.transaction_time).toLocaleString('zh-CN') : '-',
      diff: null,
      isCurrent: false,
    });

    return result;
  };

  const formattedHistory = formatAmountHistory();

  if (!isOpen || !transaction) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[60] flex items-center justify-center p-4 overscroll-contain"
        onClick={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
      >
        <motion.div
          initial={{ scale: 0.9, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.9, opacity: 0 }}
          className="bg-white rounded-3xl shadow-2xl w-full max-w-md overflow-hidden max-h-[70vh] flex flex-col overscroll-contain"
          onTouchMove={(e) => e.stopPropagation()}
        >
          <div className="p-6 flex-shrink-0">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-xl font-semibold text-gray-800">编辑记录</h3>
              <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
                <i className="fas fa-times"></i>
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-6 pb-6">
            <div className="space-y-5">
              <div>
                <div className="flex gap-1 mb-4 bg-gray-100 rounded-2xl p-1">
                  <button
                    type="button"
                    onClick={() => { setTransactionType('expense'); setCategoryId(''); }}
                    className={`flex-1 py-2.5 rounded-xl font-medium transition-all duration-200 ${
                      transactionType === 'expense'
                        ? 'bg-white text-indigo-600 shadow-sm'
                        : 'text-gray-500 hover:text-gray-700'
                    }`}
                  >
                    支出
                  </button>
                  <button
                    type="button"
                    onClick={() => { setTransactionType('income'); setCategoryId(''); }}
                    className={`flex-1 py-2.5 rounded-xl font-medium transition-all duration-200 ${
                      transactionType === 'income'
                        ? 'bg-white text-indigo-600 shadow-sm'
                        : 'text-gray-500 hover:text-gray-700'
                    }`}
                  >
                    收入
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <div className="flex-1">
                  <input
                    type="number"
                    step="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="w-full h-[54px] bg-gray-50 rounded-2xl px-4 text-base font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                  />
                </div>
                <div className="w-[30%]">
                  <div className="relative inline-flex bg-gray-100 rounded-full p-1 w-full h-10">
                    <div
                      className={`absolute top-1 left-1 w-[calc(50%-4px)] h-8 bg-white rounded-full shadow-sm transition-transform duration-300 ease-out ${
                        isNonCash ? 'translate-x-full' : 'translate-x-0'
                      }`}
                    ></div>
                    <button
                      type="button"
                      onClick={() => setIsNonCash(false)}
                      className={`relative flex-1 h-8 rounded-full text-xs font-medium transition-colors duration-300 z-10 ${
                        !isNonCash ? 'text-gray-800' : 'text-gray-400'
                      }`}
                    >
                      现金
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsNonCash(true)}
                      className={`relative flex-1 h-8 rounded-full text-xs font-medium transition-colors duration-300 z-10 ${
                        isNonCash ? 'text-gray-800' : 'text-gray-400'
                      }`}
                    >
                      非现
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-600 mb-2">
                  {transactionType === 'expense' ? '支出类型' : '收入类型'}
                </label>
                <div className="grid grid-cols-3 gap-3">
                  {currentTypes.map((type) => {
                    const colorInfo = type.color ? PASTEL_COLORS.find(c => c.bg === type.color) : null;
                    const isSelected = categoryId === type.id.toString();
                    return (
                      <button
                        key={type.id}
                        type="button"
                        onClick={() => setCategoryId(type.id.toString())}
                        className={`py-2.5 px-3 rounded-2xl text-sm font-medium transition-all duration-200 ${
                          isSelected
                            ? 'bg-indigo-500 text-white shadow-lg shadow-indigo-500/30'
                            : colorInfo
                              ? `${colorInfo.bg} ${colorInfo.text} hover:opacity-80`
                              : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                        }`}
                      >
                        {type.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-600 mb-2">时间</label>
                <input
                  type="datetime-local"
                  value={dateTime}
                  onChange={(e) => setDateTime(e.target.value)}
                  className="w-full h-[54px] bg-gray-50 rounded-2xl px-3 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-600 mb-2">备注</label>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="可选"
                  className="w-full bg-gray-50 rounded-2xl px-4 py-3 text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                />
              </div>

              {/* 金额修改历史 */}
              {formattedHistory.length > 0 && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-gray-600 mb-2">金额修改记录</label>
                  <div className="bg-gray-50 rounded-2xl p-4">
                    <div className="grid grid-cols-3 gap-2 mb-2 text-xs text-gray-500">
                      <div>金额</div>
                      <div>修改时间</div>
                      <div>差距</div>
                    </div>
                    <div className="space-y-2">
                      {formattedHistory.map((item, index) => (
                        <div
                          key={index}
                          className={`grid grid-cols-3 gap-2 text-sm py-2 px-2 rounded-lg ${
                            item.isCurrent ? 'bg-indigo-100 text-indigo-700' : 'bg-white'
                          }`}
                        >
                          <div className="font-medium flex items-center gap-1">
                            {item.amount.toFixed(2)}
                            {item.isCurrent && (
                              <span className="text-[10px] px-1.5 py-0.5 bg-indigo-500 text-white rounded-full">当前</span>
                            )}
                          </div>
                          <div className="text-xs text-gray-500">{item.modified_at}</div>
                          <div className={`text-xs ${
                            item.diff === null ? 'text-gray-400' :
                            item.diff > 0 ? 'text-emerald-600' :
                            item.diff < 0 ? 'text-rose-600' : 'text-gray-400'
                          }`}>
                            {item.diff === null ? '-' :
                             item.diff > 0 ? `+${item.diff.toFixed(2)}` :
                             item.diff.toFixed(2)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex border-t border-gray-100 flex-shrink-0 bg-white">
            <button
              onClick={onClose}
              className="flex-1 py-4 text-gray-600 font-medium hover:bg-gray-50 transition-colors"
            >
              取消
            </button>
            <button
              onClick={handleSave}
              className="flex-1 py-4 bg-indigo-500 text-white font-medium hover:bg-indigo-600 transition-colors"
            >
              保存
            </button>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
