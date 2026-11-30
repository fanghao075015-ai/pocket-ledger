-- 创建金额修改历史表
CREATE TABLE IF NOT EXISTS amount_history (
  id SERIAL PRIMARY KEY,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  old_amount DECIMAL(10, 2) NOT NULL,
  new_amount DECIMAL(10, 2) NOT NULL,
  modified_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 创建索引加速查询
CREATE INDEX IF NOT EXISTS idx_amount_history_transaction_id ON amount_history(transaction_id);
CREATE INDEX IF NOT EXISTS idx_amount_history_modified_at ON amount_history(modified_at);

-- 添加注释
COMMENT ON TABLE amount_history IS '金额修改历史记录表';
COMMENT ON COLUMN amount_history.transaction_id IS '关联的交易记录ID';
COMMENT ON COLUMN amount_history.old_amount IS '修改前的金额';
COMMENT ON COLUMN amount_history.new_amount IS '修改后的金额';
COMMENT ON COLUMN amount_history.modified_at IS '修改时间';
