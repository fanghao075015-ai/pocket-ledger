import React from 'react';
import { useNavigate } from 'react-router-dom';

const SalaryComparisonCard: React.FC = () => {
  const navigate = useNavigate();

  return (
    <div className="bg-white rounded-2xl shadow-lg shadow-gray-200/50 p-3 h-full">
      <button
        onClick={() => navigate('/placeholder')}
        className="w-full h-full px-2 py-3 text-sm leading-tight bg-emerald-500 text-white font-medium rounded-xl shadow-lg shadow-emerald-500/30 hover:shadow-xl hover:shadow-emerald-500/40 transition-all"
      >
        <i className="fas fa-plus-circle mr-2"></i>
        薪资方案对比工具
      </button>
    </div>
  );
};

export default SalaryComparisonCard;
