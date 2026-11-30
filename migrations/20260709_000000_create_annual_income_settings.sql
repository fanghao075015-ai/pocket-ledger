-- 创建年收入预估设置表
CREATE TABLE IF NOT EXISTS annual_income_settings (
  id BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  monthly_salary NUMERIC(10, 2) DEFAULT 0,
  housing_fund NUMERIC(10, 2) DEFAULT 0,
  year_end_bonus NUMERIC(10, 2) DEFAULT 0,
  allowance NUMERIC(10, 2) DEFAULT 0,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 启用 RLS
ALTER TABLE annual_income_settings ENABLE ROW LEVEL SECURITY;

-- 允许所有用户读写（包括匿名用户）
CREATE POLICY "Enable all operations for all users" ON annual_income_settings
  FOR ALL
  USING (true)
  WITH CHECK (true);

-- 插入默认记录
INSERT INTO annual_income_settings (monthly_salary, housing_fund, year_end_bonus, allowance)
VALUES (0, 0, 0, 0)
ON CONFLICT DO NOTHING;
