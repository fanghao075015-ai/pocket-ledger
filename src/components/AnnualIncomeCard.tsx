import React, { useState, useEffect } from 'react';
import { fetchAnnualIncomeSettings, upsertAnnualIncomeSettings } from '../services/dataService';
import { markGithubBackupDirty } from '../services/githubBackupService';

const AnnualIncomeCard: React.FC = () => {
  const [monthlySalary, setMonthlySalary] = useState<string>('');
  const [housingFund, setHousingFund] = useState<string>('');
  const [yearEndBonus, setYearEndBonus] = useState<string>('');
  const [allowance, setAllowance] = useState<string>('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    loadSettings();
  }, []);

  const loadSettings = async () => {
    try {
      const data = await fetchAnnualIncomeSettings();
      if (data) {
        setMonthlySalary(data.monthly_salary?.toString() || '');
        setHousingFund(data.housing_fund?.toString() || '');
        setYearEndBonus(data.year_end_bonus?.toString() || '');
        setAllowance(data.allowance?.toString() || '');
      }
    } catch (error) {
      console.error('加载年收入设置失败:', error);
    }
  };

  const saveSettings = async () => {
    if (isSaving) return;
    setIsSaving(true);

    try {
      const settings = {
        monthly_salary: parseFloat(monthlySalary) || 0,
        housing_fund: parseFloat(housingFund) || 0,
        year_end_bonus: parseFloat(yearEndBonus) || 0,
        allowance: parseFloat(allowance) || 0,
        updated_at: new Date().toISOString()
      };

      await upsertAnnualIncomeSettings(settings);
      markGithubBackupDirty();
    } catch (error) {
      console.error('保存年收入设置失败:', error);
    } finally {
      setIsSaving(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      if (monthlySalary !== '' || housingFund !== '' || yearEndBonus !== '' || allowance !== '') {
        saveSettings();
      }
    }, 1000);

    return () => clearTimeout(timer);
  }, [monthlySalary, housingFund, yearEndBonus, allowance]);

  const monthlySalaryNum = parseFloat(monthlySalary) || 0;
  const housingFundNum = parseFloat(housingFund) || 0;
  const yearEndBonusNum = parseFloat(yearEndBonus) || 0;
  const allowanceNum = parseFloat(allowance) || 0;
  const estimatedAnnualIncome = (monthlySalaryNum + housingFundNum) * 12 + yearEndBonusNum + allowanceNum;

  return (
    <>
      <h3 className="text-lg font-semibold text-gray-800 mb-4">年收入预估</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-sm text-gray-600 mb-1">月薪</label>
          <input
            type="number"
            min="0"
            value={monthlySalary}
            onChange={(e) => setMonthlySalary(e.target.value)}
            placeholder="输入月薪(含每月津补贴)"
            className="w-full bg-gray-50 rounded-xl px-3 py-2.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
          />
        </div>
        <div>
          <label className="block text-sm text-gray-600 mb-1">每月公积金到手</label>
          <input
            type="number"
            min="0"
            value={housingFund}
            onChange={(e) => setHousingFund(e.target.value)}
            placeholder="输入每月公积金到手"
            className="w-full bg-gray-50 rounded-xl px-3 py-2.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
          />
        </div>
        <div>
          <label className="block text-sm text-gray-600 mb-1">年终奖</label>
          <input
            type="number"
            min="0"
            value={yearEndBonus}
            onChange={(e) => setYearEndBonus(e.target.value)}
            placeholder="输入年终奖"
            className="w-full bg-gray-50 rounded-xl px-3 py-2.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
          />
        </div>
        <div>
          <label className="block text-sm text-gray-600 mb-1">其他年度收入</label>
          <input
            type="number"
            min="0"
            value={allowance}
            onChange={(e) => setAllowance(e.target.value)}
            placeholder="请输入"
            className="w-full bg-gray-50 rounded-xl px-3 py-2.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
          />
        </div>
      </div>
      <div className="pt-3 mt-3 border-t border-gray-100">
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-600">预计年总收入（含公积金）</span>
          <span className="text-xl font-bold text-indigo-600">¥{estimatedAnnualIncome.toFixed(0)}</span>
        </div>
      </div>
    </>
  );
};

export default AnnualIncomeCard;
