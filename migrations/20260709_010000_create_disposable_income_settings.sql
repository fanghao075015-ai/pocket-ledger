-- 创建可支配收入设置表
CREATE TABLE IF NOT EXISTS disposable_income_settings (
  id BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  monthly_expenses JSONB DEFAULT '[]'::jsonb, -- [{type_id: number, amount: number}]
  annual_one_time_expenses JSONB DEFAULT '[]'::jsonb, -- [{name: string, amount: number}]
  view_mode TEXT DEFAULT 'monthly', -- 'monthly' or 'annual'
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 启用 RLS
ALTER TABLE disposable_income_settings ENABLE ROW LEVEL SECURITY;

-- 允许所有用户读写（包括匿名用户）
CREATE POLICY "Enable all operations for all users" ON disposable_income_settings
  FOR ALL
  USING (true)
  WITH CHECK (true);

-- 插入默认记录
INSERT INTO disposable_income_settings (monthly_expenses, annual_one_time_expenses, view_mode)
VALUES ('[]'::jsonb, '[]'::jsonb, 'monthly')
ON CONFLICT DO NOTHING;
