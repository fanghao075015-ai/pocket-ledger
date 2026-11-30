import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Database } from '../supabase/types';
import { localUpsert, localDelete, tagLocal } from '../services/syncService';
import * as local from '../services/localStore';
import { markGithubBackupDirty } from '../services/githubBackupService';

type SalaryPlanRow = Database['public']['Tables']['salary_plans']['Row'];

interface PlanData {
  id: number;
  salary: number;
  type: 'full' | 'custom';
  sBase: number;
  fBase: number;
  socCom: number;
  socPer: number;
  fundCom: number;
  fundPer: number;
  totalFund: number;
  tax: number;
  afterTax: number;
  takeHomeFull: number;
  cost: number;
  time: string;
}

const CONFIG = {
  socialCompanyRate: 0.262,
  socialPersonalRate: 0.105,
  fundRate: 0.12,
  taxThreshold: 5000,
  specialDeduction: 5000,
  taxRate: 0.03
};

export default function PlaceholderPage() {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<'add' | 'compare'>('add');
  const [salary, setSalary] = useState('');
  const [baseType, setBaseType] = useState<'full' | 'custom'>('full');
  const [socialCustom, setSocialCustom] = useState('');
  const [fundCustom, setFundCustom] = useState('');
  const [plans, setPlans] = useState<PlanData[]>([]);
  const [currentPlanId, setCurrentPlanId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);

  // 从本地 IDB 加载数据（云端数据库已退役）
  useEffect(() => {
    loadPlans();
  }, []);

  /** 读 salary_plans 全量存活行，按创建时间倒序 */
  const readLocalPlans = async (): Promise<SalaryPlanRow[]> => {
    const rows = await local.getAllRows<any>('salary_plans');
    return (rows ?? [])
      .filter((r) => !r._deleted)
      .sort((a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime());
  };

  const loadPlans = async () => {
    setLoading(true);
    try {
      const data = await readLocalPlans();

      if (data && data.length > 0) {
        const mappedPlans: PlanData[] = data.map(row => ({
          id: row.id,
          salary: Number(row.salary),
          type: row.type as 'full' | 'custom',
          sBase: Number(row.s_base),
          fBase: Number(row.f_base),
          socCom: Number(row.soc_com),
          socPer: Number(row.soc_per),
          fundCom: Number(row.fund_com),
          fundPer: Number(row.fund_per),
          totalFund: Number(row.total_fund),
          tax: Number(row.tax),
          afterTax: Number(row.after_tax),
          takeHomeFull: Number(row.take_home_full),
          cost: Number(row.cost),
          time: new Date(row.created_at ?? Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        }));

        setPlans(mappedPlans);

        // 恢复选中状态和基准方案
        const selectedFromDb = data.filter(row => row.is_selected).map(row => row.id);
        const currentBaseFromDb = data.find(row => row.is_current_base)?.id || null;

        if (selectedFromDb.length > 0) {
          setSelectedIds(selectedFromDb);
        } else if (mappedPlans.length > 0) {
          // 如果本地没有选中记录，默认选中第一个
          setSelectedIds([mappedPlans[0].id]);
        }

        if (currentBaseFromDb && selectedFromDb.includes(currentBaseFromDb)) {
          setCurrentPlanId(currentBaseFromDb);
        } else if (mappedPlans.length > 0) {
          setCurrentPlanId(mappedPlans[0].id);
        }
      }
    } catch (err) {
      console.error('加载异常:', err);
    } finally {
      setLoading(false);
    }
  };

  const calculate = (salaryVal: number, type: 'full' | 'custom', sCustomVal: number, fCustomVal: number) => {
    let sBase, fBase;
    if (type === 'full') {
      sBase = salaryVal;
      fBase = salaryVal;
    } else {
      sBase = sCustomVal || 0;
      fBase = fCustomVal || 0;
    }

    const socCom = sBase * CONFIG.socialCompanyRate;
    const socPer = sBase * CONFIG.socialPersonalRate;
    const fundCom = fBase * CONFIG.fundRate;
    const fundPer = fBase * CONFIG.fundRate;
    const totalFund = fundCom + fundPer;

    let taxableIncome = salaryVal - socPer - fundPer - CONFIG.taxThreshold - CONFIG.specialDeduction;
    if (taxableIncome < 0) taxableIncome = 0;
    const tax = taxableIncome * CONFIG.taxRate;
    const afterTax = salaryVal - socPer - fundPer - tax;
    const takeHomeFull = afterTax + totalFund;
    const cost = salaryVal + socCom + fundCom;

    return {
      salary: salaryVal,
      type,
      sBase,
      fBase,
      socCom,
      socPer,
      fundCom,
      fundPer,
      totalFund,
      tax,
      afterTax,
      takeHomeFull,
      cost
    };
  };

  const addPlan = async () => {
    if (!salary) return alert('请输入税前月薪');
    
    const salaryVal = parseFloat(salary);
    if (baseType === 'custom' && (!socialCustom || !fundCustom)) {
      return alert('选择自定义基数时，请填写具体的社保和公积金基数');
    }

    const data = calculate(salaryVal, baseType, parseFloat(socialCustom) || 0, parseFloat(fundCustom) || 0);

    try {
      const isFirstPlan = plans.length === 0;
      // 云端数据库已退役：纯本地写入（负数临时 id）
      const id = await local.nextLocalId();
      const nowIso = new Date().toISOString();
      const insertedRow = {
        id,
        created_at: nowIso,
        salary: data.salary,
        type: data.type,
        s_base: data.sBase,
        f_base: data.fBase,
        soc_com: data.socCom,
        soc_per: data.socPer,
        fund_com: data.fundCom,
        fund_per: data.fundPer,
        total_fund: data.totalFund,
        tax: data.tax,
        after_tax: data.afterTax,
        take_home_full: data.takeHomeFull,
        cost: data.cost,
        is_selected: true,
        is_current_base: isFirstPlan,
      };
      await localUpsert('salary_plans', insertedRow);

      const newPlan: PlanData = {
        ...data,
        id,
        time: new Date(nowIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      };

      markGithubBackupDirty();

      const newPlans = [...plans, newPlan];
      setPlans(newPlans);

      // 如果是第一个方案，自动设为当前基准
      if (plans.length === 0) {
        setCurrentPlanId(newPlan.id);
        setSelectedIds([newPlan.id]);
      }

      // 清空输入
      setSalary('');
      setSocialCustom('');
      setFundCustom('');
    } catch (err) {
      console.error('添加异常:', err);
      alert('添加失败，请重试');
    }
  };

  const deletePlan = async (id: number) => {
    try {
      // 云端数据库已退役：本地墓碑删除
      await localDelete('salary_plans', id);

      const newPlans = plans.filter(p => p.id !== id);
      setPlans(newPlans);

      markGithubBackupDirty();

      // 如果删除了当前基准，重置或选最新的
      if (currentPlanId === id) {
        if (newPlans.length > 0) {
          const newBaseId = newPlans[newPlans.length - 1].id;
          setCurrentPlanId(newBaseId);
          await mirrorFlagUpdates(newBaseId, selectedIds.filter(sid => sid !== id));
        } else {
          setCurrentPlanId(null);
          await mirrorFlagUpdates(null, []);
        }
      }

      // 清理选中列表中的ID
      const newSelectedIds = selectedIds.filter(sid => sid !== id);
      setSelectedIds(newSelectedIds);
    } catch (err) {
      console.error('删除异常:', err);
    }
  };

  const clearAll = async () => {
    if (confirm('确定清空所有方案吗？')) {
      try {
        // 云端数据库已退役：本地逐个墓碑删除
        for (const p of plans) await localDelete('salary_plans', p.id);
        markGithubBackupDirty();

        setPlans([]);
        setCurrentPlanId(null);
        setSelectedIds([]);
      } catch (err) {
        console.error('清空异常:', err);
      }
    }
  };

  /**
   * 置位 is_current_base / is_selected：云端已退役，直接在本地 IDB 全量重写标记行。
   */
  const mirrorFlagUpdates = async (baseId: number | null, selected: number[]) => {
    try {
      const rows = await readLocalPlans();
      const updated = rows.map((r: any) => tagLocal({
        ...r,
        is_current_base: baseId != null && r.id === baseId,
        is_selected: selected.includes(r.id),
      }, { syncState: 'pending' }));
      await Promise.all(updated.map((r) => local.upsertRow('salary_plans', r)));
      markGithubBackupDirty();
    } catch {
      /* 本地写失败仅记录日志 */
      console.error('置位标记失败');
    }
  };

  const handleRowClick = async (id: number) => {
    setCurrentPlanId(id);

    if (!selectedIds.includes(id)) {
      const newSelectedIds = [...selectedIds, id];
      setSelectedIds(newSelectedIds);
      await mirrorFlagUpdates(id, newSelectedIds);
    } else {
      await mirrorFlagUpdates(id, selectedIds);
    }
  };

  const toggleSelection = async (id: number) => {
    if (selectedIds.includes(id)) {
      const newSelectedIds = selectedIds.filter(sid => sid !== id);
      setSelectedIds(newSelectedIds);
      await mirrorFlagUpdates(currentPlanId, newSelectedIds);
    } else {
      const newSelectedIds = [...selectedIds, id];
      setSelectedIds(newSelectedIds);
      await mirrorFlagUpdates(currentPlanId, newSelectedIds);
    }
  };

  // 添加方案 Tab
  const renderAddTab = () => (
    <div className="space-y-4">
      {/* 输入表单 */}
      <div className="bg-white rounded-2xl shadow-lg p-5">
        <div className="space-y-3">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">税前月薪 (元)</label>
            <input
              type="number"
              value={salary}
              onChange={(e) => setSalary(e.target.value)}
              placeholder="例如：10000"
              className="w-full bg-gray-50 rounded-xl px-3 py-2.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">社保/公积金基数</label>
            <div className="flex gap-4 bg-gray-50 p-3 rounded-xl border border-gray-100">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="baseType"
                  value="full"
                  checked={baseType === 'full'}
                  onChange={() => setBaseType('full')}
                  className="accent-indigo-500"
                />
                <span className="text-sm text-gray-700">全额缴纳</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="baseType"
                  value="custom"
                  checked={baseType === 'custom'}
                  onChange={() => setBaseType('custom')}
                  className="accent-indigo-500"
                />
                <span className="text-sm text-gray-700">自定义基数</span>
              </label>
            </div>
          </div>

          {baseType === 'custom' && (
            <div className="bg-gray-50 rounded-xl p-3 border border-dashed border-gray-300 space-y-2">
              <div>
                <label className="block text-xs text-gray-500 mb-1">社保缴纳基数</label>
                <input
                  type="number"
                  value={socialCustom}
                  onChange={(e) => setSocialCustom(e.target.value)}
                  placeholder="如 4000"
                  className="w-full bg-white rounded-lg px-3 py-2 text-sm border border-gray-200"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">公积金缴纳基数</label>
                <input
                  type="number"
                  value={fundCustom}
                  onChange={(e) => setFundCustom(e.target.value)}
                  placeholder="如 2000"
                  className="w-full bg-white rounded-lg px-3 py-2 text-sm border border-gray-200"
                />
              </div>
            </div>
          )}

          <button
            onClick={addPlan}
            disabled={!salary}
            className="w-full py-3 bg-indigo-500 text-white font-medium rounded-xl shadow-lg shadow-indigo-500/30 hover:shadow-xl transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            计算并添加方案
          </button>
        </div>
      </div>

      {/* 方案列表 */}
      <div className="bg-white rounded-2xl shadow-lg p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-lg font-semibold text-gray-800">
            方案列表
            <small className="text-xs text-gray-400 font-normal ml-2">(点击设为基准)</small>
          </h3>
          {plans.length > 0 && (
            <button onClick={clearAll} className="text-xs text-gray-400 hover:text-red-500">
              清空所有
            </button>
          )}
        </div>

        {loading ? (
          <div className="text-center py-8 text-gray-400 text-sm">加载中...</div>
        ) : plans.length === 0 ? (
          <div className="text-center py-8 text-gray-400 text-sm">
            暂无记录，请在上方添加
          </div>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {[...plans].reverse().map((p) => {
              const isCurrent = p.id === currentPlanId;
              const isSelected = selectedIds.includes(p.id);
              
              let itemClass = 'border rounded-xl p-3 cursor-pointer transition-all ';
              if (isCurrent) {
                itemClass += 'bg-blue-50 border-2 border-indigo-500 ';
              } else if (isSelected) {
                itemClass += 'bg-blue-50/50 border border-blue-300 ';
              } else {
                itemClass += 'bg-white border border-gray-200 hover:border-indigo-300 ';
              }

              return (
                <div key={p.id} className={itemClass} onClick={() => handleRowClick(p.id)}>
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) => {
                        e.stopPropagation();
                        toggleSelection(p.id);
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="accent-indigo-500 w-4 h-4"
                    />
                    
                    <div className="flex-1 grid grid-cols-3 gap-2 text-sm">
                      <div>
                        <div className="font-bold text-gray-800">¥{p.salary}</div>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded ${p.type === 'full' ? 'bg-green-100 text-green-700' : 'bg-orange-100 text-orange-700'}`}>
                          {p.type === 'full' ? '全额' : '自定义'}
                        </span>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] text-gray-400">公积金入账</div>
                        <div className="font-semibold text-indigo-600">¥{Math.round(p.totalFund)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-[10px] text-gray-400">税后打卡</div>
                        <div className="font-bold text-green-600">¥{Math.round(p.afterTax)}</div>
                      </div>
                    </div>

                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        deletePlan(p.id);
                      }}
                      className="text-gray-300 hover:text-red-500 text-xl leading-none"
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {plans.length >= 2 && (
          <button
            onClick={() => setActiveTab('compare')}
            className="w-full mt-3 py-2.5 bg-emerald-500 text-white font-medium rounded-xl shadow-lg shadow-emerald-500/30 hover:shadow-xl transition-all"
          >
            去对比 ({selectedIds.length}个方案)
          </button>
        )}
      </div>
    </div>
  );

  // 方案对比 Tab
  const renderCompareTab = () => {
    const validPlansMap = new Map(plans.map(p => [p.id, p]));
    const validSelectedIds = selectedIds.filter(id => validPlansMap.has(id));

    let plansToRender: PlanData[] = [];
    
    // 首先放入当前基准方案
    if (currentPlanId && validSelectedIds.includes(currentPlanId)) {
      const basePlan = validPlansMap.get(currentPlanId);
      if (basePlan) plansToRender.push(basePlan);
    } else if (validSelectedIds.length > 0) {
      const firstId = validSelectedIds[0];
      const tempBase = validPlansMap.get(firstId);
      if (tempBase) plansToRender.push(tempBase);
    }

    // 按顺序放入其余选中的方案
    validSelectedIds.forEach(id => {
      if (id !== plansToRender[0]?.id) {
        const p = validPlansMap.get(id);
        if (p) plansToRender.push(p);
      }
    });

    // 限制最多对比3个方案
    if (plansToRender.length > 3) {
      plansToRender = plansToRender.slice(0, 3);
    }

    if (plansToRender.length < 2) {
      return (
        <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
          <i className="fas fa-chart-bar text-4xl text-gray-300 mb-4"></i>
          <p className="text-gray-500">请至少勾选两个方案</p>
          <p className="text-gray-400 text-sm mt-1">左侧点击方案可设为<b>固定基准</b></p>
          <p className="text-gray-400 text-xs mt-1">最多同时对比3个方案</p>
          <button
            onClick={() => setActiveTab('add')}
            className="mt-4 px-6 py-2 bg-indigo-500 text-white rounded-lg"
          >
            返回添加方案
          </button>
        </div>
      );
    }

    const basePlan = plansToRender[0];

    const rows = [
      { label: '社公扣款', calc: (p: PlanData) => p.socPer + p.fundPer },
      { label: '税后到手', key: 'afterTax' as const },
      { label: '总公积金', key: 'totalFund' as const },
      { label: '到手总和', key: 'takeHomeFull' as const },
      { label: '社保基数', key: 'sBase' as const },
      { label: '公积金基数', key: 'fBase' as const },
      { label: '个人所得税', key: 'tax' as const },
      { label: '公司社保', key: 'socCom' as const },
      { label: '公司公积金', key: 'fundCom' as const },
      { label: '公司总成本', key: 'cost' as const }
    ];

    return (
      <div className="bg-white rounded-2xl shadow-lg p-5">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr>
                <th className="sticky left-0 bg-white z-10 text-left px-2 py-2 border-b border-r border-gray-200 font-semibold text-gray-700 whitespace-nowrap">
                  对比项目
                </th>
                {plansToRender.map((p, idx) => {
                  const isBase = idx === 0;
                  return (
                    <th key={p.id} className={`px-2 py-2 border-b text-center min-w-[80px] ${isBase ? 'bg-blue-50 text-indigo-600' : ''}`}>
                      <div className="font-bold">
                        {isBase ? '✅ ' : ''}{p.salary}-{p.type === 'full' ? '全额' : '自定义'}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx} className={rowIdx % 2 === 0 ? 'bg-gray-50/50' : ''}>
                  <td className="sticky left-0 bg-inherit z-10 px-2 py-2 border-r border-gray-200 font-medium text-gray-700 whitespace-nowrap">
                    {row.label}
                  </td>
                  {plansToRender.map((p, idx) => {
                    const val = row.key ? p[row.key] : row.calc(p);
                    const displayVal = Math.round(val);

                    let diffHtml: React.ReactNode = '';
                    if (idx > 0) {
                      const baseVal = row.key ? basePlan[row.key] : row.calc(basePlan);
                      const diff = val - baseVal;
                      const sign = diff > 0 ? '+' : '';
                      const cls = diff > 0 ? 'text-green-600' : diff < 0 ? 'text-red-500' : 'text-gray-400';
                      diffHtml = <span className={`block text-[10px] ${cls}`}>{sign}{Math.round(diff)}</span>;
                    }

                    return (
                      <td key={p.id} className="px-2 py-2 text-center">
                        <div className="font-semibold">{displayVal}</div>
                        {diffHtml}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <button
          onClick={() => setActiveTab('add')}
          className="mt-4 w-full py-2.5 bg-gray-100 text-gray-700 font-medium rounded-xl hover:bg-gray-200 transition-all"
        >
          返回添加方案
        </button>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 pb-20">
      {/* 顶部导航 */}
      <div className="bg-white border-b border-gray-200 px-4 py-3 flex items-center gap-3 sticky top-0 z-10">
        <button
          onClick={() => navigate('/settings')}
          className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-gray-100 transition-colors"
        >
          <i className="fas fa-arrow-left text-gray-600"></i>
        </button>
        <h2 className="text-lg font-semibold text-gray-800">薪资方案对比</h2>
      </div>

      {/* Tab 切换 */}
      <div className="px-4 pt-4">
        <div className="flex gap-1 bg-gray-100 rounded-xl p-1">
          <button
            onClick={() => setActiveTab('add')}
            className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === 'add' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500'
            }`}
          >
            添加方案
          </button>
          <button
            onClick={() => setActiveTab('compare')}
            className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${
              activeTab === 'compare' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500'
            }`}
          >
            方案对比
          </button>
        </div>
      </div>

      {/* 内容区域 */}
      <div className="px-4 pt-4">
        {activeTab === 'add' ? renderAddTab() : renderCompareTab()}
      </div>
    </div>
  );
}
