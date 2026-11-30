import React, { useState, useEffect } from 'react';
import { fetchActiveExpenseTypes, fetchDisposableIncomeSettings, upsertDisposableIncomeSettings } from '../services/dataService';
import { markGithubBackupDirty } from '../services/githubBackupService';

interface DisposableIncomeCardProps {
  monthlySalary: number;
  housingFund: number;
  yearEndBonus: number;
  allowance: number;
}

const DisposableIncomeCard: React.FC<DisposableIncomeCardProps> = ({
  monthlySalary,
  housingFund,
  yearEndBonus,
  allowance
}) => {
  const [expenseTypes, setExpenseTypes] = useState<any[]>([]);
  const [disposableViewMode, setDisposableViewMode] = useState<'monthly' | 'annual'>('monthly');
  const [monthlyExpenses, setMonthlyExpenses] = useState<Array<{type_id: number; amount: string}>>([]);
  const [annualOneTimeExpenses, setAnnualOneTimeExpenses] = useState<Array<{name: string; amount: string}>>([]);
  const [newAnnualExpenseName, setNewAnnualExpenseName] = useState('');
  const [newAnnualExpenseAmount, setNewAnnualExpenseAmount] = useState('');
  const [isSavingDisposable, setIsSavingDisposable] = useState(false);

  useEffect(() => {
    loadExpenseTypes();
    loadSettings();
  }, []);

  const loadExpenseTypes = async () => {
    try {
      const data = await fetchActiveExpenseTypes();
      if (data) setExpenseTypes(data);
    } catch (error) {
      console.error('加载支出类型失败:', error);
    }
  };

  const loadSettings = async () => {
    try {
      const data = await fetchDisposableIncomeSettings();
      if (data) {
        setDisposableViewMode((data.view_mode as 'monthly' | 'annual') || 'monthly');
        try {
          const monthlyExp = data.monthly_expenses ? JSON.parse(String(data.monthly_expenses)) : [];
          const annualExp = data.annual_one_time_expenses ? JSON.parse(String(data.annual_one_time_expenses)) : [];
          setMonthlyExpenses(Array.isArray(monthlyExp) ? monthlyExp.map((e: any) => ({ ...e, amount: e.amount.toString() })) : []);
          setAnnualOneTimeExpenses(Array.isArray(annualExp) ? annualExp.map((e: any) => ({ ...e, amount: e.amount.toString() })) : []);
        } catch (e) {
          console.error('解析可支配收入设置失败:', e);
          setMonthlyExpenses([]);
          setAnnualOneTimeExpenses([]);
        }
      }
    } catch (error) {
      console.error('加载可支配收入设置失败:', error);
    }
  };

  const saveSettings = async () => {
    if (isSavingDisposable) return;
    setIsSavingDisposable(true);

    try {
      const settings = {
        monthly_expenses: JSON.stringify(monthlyExpenses.map(e => ({ type_id: e.type_id, amount: parseFloat(e.amount) || 0 }))),
        annual_one_time_expenses: JSON.stringify(annualOneTimeExpenses.map(e => ({ name: e.name, amount: parseFloat(e.amount) || 0 }))),
        view_mode: disposableViewMode,
        updated_at: new Date().toISOString()
      };

      await upsertDisposableIncomeSettings(settings);
      markGithubBackupDirty();
    } catch (error) {
      console.error('保存可支配收入设置失败:', error);
    } finally {
      setIsSavingDisposable(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      saveSettings();
    }, 1000);

    return () => clearTimeout(timer);
  }, [monthlyExpenses, annualOneTimeExpenses, disposableViewMode]);

  const addMonthlyExpense = (typeId: number) => {
    if (!monthlyExpenses.find(e => e.type_id === typeId)) {
      setMonthlyExpenses([...monthlyExpenses, { type_id: typeId, amount: '' }]);
    }
  };

  const removeMonthlyExpense = (typeId: number) => {
    setMonthlyExpenses(monthlyExpenses.filter(e => e.type_id !== typeId));
  };

  const updateMonthlyExpenseAmount = (typeId: number, amount: string) => {
    setMonthlyExpenses(monthlyExpenses.map(e => e.type_id === typeId ? { ...e, amount } : e));
  };

  const addAnnualOneTimeExpense = () => {
    if (newAnnualExpenseName.trim() && newAnnualExpenseAmount) {
      setAnnualOneTimeExpenses([...annualOneTimeExpenses, { name: newAnnualExpenseName.trim(), amount: newAnnualExpenseAmount }]);
      setNewAnnualExpenseName('');
      setNewAnnualExpenseAmount('');
    }
  };

  const removeAnnualOneTimeExpense = (index: number) => {
    setAnnualOneTimeExpenses(annualOneTimeExpenses.filter((_, i) => i !== index));
  };

  const totalMonthlyHardExpenses = monthlyExpenses.reduce((sum, e) => sum + (parseFloat(e.amount) || 0), 0);
  const monthlyDisposableIncome = monthlySalary + housingFund - totalMonthlyHardExpenses;

  const estimatedAnnualIncome = (monthlySalary + housingFund) * 12 + yearEndBonus + allowance;
  const totalAnnualOneTimeExpenses = annualOneTimeExpenses.reduce((sum, e) => sum + (parseFloat(e.amount) || 0), 0);
  const annualDisposableIncome = estimatedAnnualIncome - totalMonthlyHardExpenses * 12 - totalAnnualOneTimeExpenses;

  return (
    <>
      <div className="flex justify-end mb-3">
        <div className="flex gap-1 bg-gray-100 rounded-lg p-0.5">
          <button
            onClick={() => setDisposableViewMode('monthly')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
              disposableViewMode === 'monthly' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500'
            }`}
          >
            月度
          </button>
          <button
            onClick={() => setDisposableViewMode('annual')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
              disposableViewMode === 'annual' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500'
            }`}
          >
            年度
          </button>
        </div>
      </div>

      {disposableViewMode === 'monthly' ? (
        <>
          <div className="space-y-3">
            {monthlyExpenses.length > 0 && (
              <div className="grid grid-cols-2 gap-3">
                {monthlyExpenses.map((expense) => {
                  const typeInfo = expenseTypes.find(t => t.id === expense.type_id);
                  return (
                    <div key={expense.type_id} className="relative pr-10">
                      <label className="block text-xs text-gray-500 mb-1">{typeInfo?.name || '未知类型'}</label>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min="0"
                          value={expense.amount}
                          onChange={(e) => updateMonthlyExpenseAmount(expense.type_id, e.target.value)}
                          placeholder="月度硬性支出"
                          className="w-full bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                        />
                        <button
                          onClick={() => removeMonthlyExpense(expense.type_id)}
                          className="absolute right-0 top-1/2 -translate-y-1/2 w-9 h-9 flex items-center justify-center text-gray-400 hover:text-rose-500 transition-colors"
                        >
                          <i className="fas fa-times"></i>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex gap-2">
              <select
                onChange={(e) => {
                  const typeId = parseInt(e.target.value);
                  if (typeId) addMonthlyExpense(typeId);
                  e.target.value = '';
                }}
                className="flex-1 bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                defaultValue=""
              >
                <option value="" disabled>点击添加月度支出</option>
                {expenseTypes
                  .filter(t => !monthlyExpenses.find(e => e.type_id === t.id))
                  .map(t => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
              </select>
            </div>

            <div className="pt-3 border-t border-gray-100">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-600">月可支配收入（含公积金）</span>
                <span className={`text-xl font-bold ${monthlyDisposableIncome >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                  ¥{monthlyDisposableIncome.toFixed(0)}
                </span>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="space-y-3">
            {monthlyExpenses.length > 0 && (
              <div>
                <div className="text-xs text-gray-500 mb-2">月度硬性支出（×12计入年度）</div>
                <div className="grid grid-cols-2 gap-2">
                  {monthlyExpenses.map((expense) => {
                    const typeInfo = expenseTypes.find(t => t.id === expense.type_id);
                    return (
                      <div key={expense.type_id} className="bg-gray-50 rounded-lg px-3 py-2 flex items-center justify-between">
                        <span className="text-xs text-gray-600">{typeInfo?.name}</span>
                        <span className="text-xs font-semibold text-gray-700">¥{(parseFloat(expense.amount) || 0).toFixed(0)}/月</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div>
              <div className="text-xs text-gray-500 mb-2">年度单次硬性支出</div>
              {annualOneTimeExpenses.length > 0 && (
                <div className="grid grid-cols-2 gap-2 mb-2">
                  {annualOneTimeExpenses.map((expense, index) => (
                    <div key={index} className="relative bg-gray-50 rounded-lg px-3 py-2 pr-10">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-gray-600 truncate mr-2">{expense.name}</span>
                        <button
                          onClick={() => removeAnnualOneTimeExpense(index)}
                          className="absolute right-2 top-2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-rose-500 transition-colors"
                        >
                          <i className="fas fa-times text-xs"></i>
                        </button>
                      </div>
                      <div className="text-xs font-semibold text-gray-700 mt-1">¥{parseFloat(expense.amount).toFixed(0)}</div>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newAnnualExpenseName}
                  onChange={(e) => setNewAnnualExpenseName(e.target.value)}
                  placeholder="支出名称"
                  className="w-[56%] bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                />
                <input
                  type="number"
                  min="0"
                  value={newAnnualExpenseAmount}
                  onChange={(e) => setNewAnnualExpenseAmount(e.target.value)}
                  placeholder="金额"
                  className="w-24 bg-gray-50 rounded-xl px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
                />
                <button
                  onClick={addAnnualOneTimeExpense}
                  className="px-4 py-2 bg-indigo-500 text-white text-sm rounded-xl hover:bg-indigo-600 transition-colors"
                >
                  添加
                </button>
              </div>
            </div>

            <div className="pt-3 border-t border-gray-100">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-600">年可支配收入（含公积金）</span>
                <span className={`text-xl font-bold ${annualDisposableIncome >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                  ¥{annualDisposableIncome.toFixed(0)}
                </span>
              </div>
            </div>
          </div>
        </>
      )}
    </>
  );
};

export default DisposableIncomeCard;
