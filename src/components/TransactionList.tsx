import React from 'react';
import type { Database } from '../supabase/types';
import { resolveTransactionTypeName } from '../services/dataService';
import { VIRTUAL_WITHDRAWAL_TYPE_NAME } from '../types';

type Transaction = Database['public']['Tables']['transactions']['Row'];

interface TransactionListProps {
  transactions: Transaction[];
  expenseTypeMap: Record<number, string>;
  incomeTypeMap: Record<number, string>;
  onEdit: (transaction: Transaction) => void;
  onDelete: (transaction: Transaction) => void;
  loading?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  currentPage?: number;
  totalPages?: number;
  onPrevPage?: () => void;
  onNextPage?: () => void;
}

const TransactionList: React.FC<TransactionListProps> = ({
  transactions,
  expenseTypeMap,
  incomeTypeMap,
  onEdit,
  onDelete,
  loading = false,
  hasMore = false,
  onLoadMore,
  currentPage = 0,
  totalPages = 0,
  onPrevPage,
  onNextPage,
}) => {
  if (transactions.length === 0 && !loading) {
    return (
      <div className="text-center text-gray-400 text-sm py-12">
        暂无交易记录
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {transactions.map((transaction) => {
        const typeName = resolveTransactionTypeName(
          transaction,
          id => transaction.transaction_type === 'expense' ? expenseTypeMap[id] : incomeTypeMap[id]
        );

        const typeLabel = transaction.is_virtual
          ? VIRTUAL_WITHDRAWAL_TYPE_NAME
          : transaction.transaction_type === 'expense'
          ? '支出'
          : '收入';

        const amountColor = transaction.transaction_type === 'expense'
          ? 'text-red-600'
          : 'text-green-600';

        const amountPrefix = transaction.transaction_type === 'expense' ? '-' : '+';

        return (
          <div
            key={transaction.id}
            className="bg-white rounded-xl p-4 shadow-sm hover:shadow-md transition-shadow cursor-pointer"
            onClick={() => onEdit(transaction)}
          >
            <div className="flex items-center justify-between">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
                    {typeLabel}
                  </span>
                  <span className="text-sm font-medium text-gray-800 truncate">
                    {typeName || '未知'}
                  </span>
                </div>
                {transaction.note && (
                  <div className="text-xs text-gray-500 truncate">{transaction.note}</div>
                )}
                <div className="text-xs text-gray-400 mt-1">
                  {new Date(transaction.transaction_time).toLocaleString('zh-CN')}
                </div>
              </div>
              <div className="text-right ml-4">
                <div className={`text-lg font-semibold ${amountColor}`}>
                  {amountPrefix}¥{Math.abs(transaction.amount).toFixed(2)}
                </div>
                <div className="text-xs text-gray-400 mt-1">
                  {transaction.is_non_cash ? '非现金' : '现金'}
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-gray-100 flex justify-end gap-2">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit(transaction);
                }}
                className="text-xs text-blue-600 hover:text-blue-800 px-2 py-1 rounded hover:bg-blue-50 transition-colors"
              >
                编辑
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(transaction);
                }}
                className="text-xs text-red-600 hover:text-red-800 px-2 py-1 rounded hover:bg-red-50 transition-colors"
              >
                删除
              </button>
            </div>
          </div>
        );
      })}

      {loading && (
        <div className="text-center text-gray-400 text-sm py-4">加载中...</div>
      )}

      {!loading && transactions.length > 0 && (
        <div className="flex items-center justify-between pt-4 border-t border-gray-100">
          <button
            onClick={onPrevPage}
            disabled={currentPage === 0}
            className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-200 transition-colors"
          >
            上一页
          </button>
          <div className="text-sm text-gray-500">
            第 {currentPage + 1} / {totalPages} 页
          </div>
          <button
            onClick={onNextPage}
            disabled={!hasMore}
            className="px-4 py-2 text-sm rounded-lg bg-gray-100 text-gray-600 disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-200 transition-colors"
          >
            下一页
          </button>
        </div>
      )}
    </div>
  );
};

export default TransactionList;
