-- ============================================
-- 内置「消费撤回」类型：把虚拟记录的 category_id 归一到系统保留值 -1
-- ============================================
--
-- 背景：旧实现让消费撤回记录借用 income_types 按 sort_order 的第一条（实际是「工资」id=1）
-- 作为 category_id，全靠前端对 is_virtual 硬编码返回名称来掩盖。
-- 任何按 category_id 聚合收入却漏掉 !is_virtual 的地方都会虚增工资。
--
-- transactions.category_id 是无外键约束的裸 INTEGER NOT NULL，允许写入负数；
-- 而 income_types / expense_types 的 id 均为 SERIAL 自增正数，-1 不可能与真实类型撞车。
-- 因此 -1 作为「消费撤回」这一内置类型的保留 id，不新增任何用户可见的类型行。

UPDATE public.transactions
   SET category_id = -1
 WHERE is_virtual = true
   AND category_id <> -1;
