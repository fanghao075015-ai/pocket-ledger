-- ============================================
-- 添加虚拟收入标记字段到 transactions 表
-- ============================================

-- 添加 is_virtual 字段，用于标记是否为自动生成的虚拟收入
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS is_virtual BOOLEAN DEFAULT false;

-- 添加 source_transaction_id 字段，用于记录虚拟收入对应的原始支出记录
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source_transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL;

-- 更新 RLS 策略（保持原有策略不变，虚拟收入作为普通收入处理）
