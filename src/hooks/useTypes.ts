import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../supabase/client';
import type { Tables } from '../supabase/types';

type ExpenseType = Tables<'expense_types'>;
type IncomeType = Tables<'income_types'>;

export function useTypes() {
  const [expenseTypes, setExpenseTypes] = useState<ExpenseType[]>([]);
  const [incomeTypes, setIncomeTypes] = useState<IncomeType[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchTypes = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [expenseRes, incomeRes] = await Promise.all([
        supabase.from('expense_types').select('*').eq('is_active', true).order('sort_order'),
        supabase.from('income_types').select('*').eq('is_active', true).order('sort_order')
      ]);
      if (expenseRes.error) throw expenseRes.error;
      if (incomeRes.error) throw incomeRes.error;
      setExpenseTypes(expenseRes.data || []);
      setIncomeTypes(incomeRes.data || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const addExpenseType = async (name: string) => {
    const { error } = await supabase.from('expense_types').insert({ name, sort_order: expenseTypes.length + 1 });
    if (!error) await fetchTypes();
    return { error };
  };

  const addIncomeType = async (name: string) => {
    const { error } = await supabase.from('income_types').insert({ name, sort_order: incomeTypes.length + 1 });
    if (!error) await fetchTypes();
    return { error };
  };

  const deleteExpenseType = async (id: number) => {
    const { error } = await supabase.from('expense_types').delete().eq('id', id);
    if (!error) await fetchTypes();
    return { error };
  };

  const deleteIncomeType = async (id: number) => {
    const { error } = await supabase.from('income_types').delete().eq('id', id);
    if (!error) await fetchTypes();
    return { error };
  };

  useEffect(() => {
    fetchTypes();
  }, [fetchTypes]);

  return {
    expenseTypes,
    incomeTypes,
    loading,
    error,
    fetchTypes,
    addExpenseType,
    addIncomeType,
    deleteExpenseType,
    deleteIncomeType
  };
}
