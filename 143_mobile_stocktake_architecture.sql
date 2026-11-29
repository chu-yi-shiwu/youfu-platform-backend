-- 143_mobile_stocktake_architecture.sql — 2026-11-29
-- 移动盘点执行面的领域模型扩展：
--   1) 计划可指定执行科室（dept.id）：科室成员（worker.department_id）可执行；
--      与 assigned_account_id 同时存在时账号优先（个人计划不被同科室其他人扫）。
--   2) 扫描流水增加 client_scan_id：移动端离线队列重试幂等，不重复计数/重复写流水。
--   3) 扫描流水增加 channel：记录 pc/mp/h5，便于审计“哪一端扫的”。
BEGIN;

ALTER TABLE asset_stocktake
  ADD COLUMN IF NOT EXISTS assigned_department_id uuid
  REFERENCES dept(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_asset_stocktake_assignee_dept
  ON asset_stocktake (tenant_id, assigned_department_id);

ALTER TABLE asset_stocktake_scan_log
  ADD COLUMN IF NOT EXISTS client_scan_id uuid;

ALTER TABLE asset_stocktake_scan_log
  ADD COLUMN IF NOT EXISTS channel text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'asset_stocktake_scan_log_channel_check'
  ) THEN
    ALTER TABLE asset_stocktake_scan_log
      ADD CONSTRAINT asset_stocktake_scan_log_channel_check
      CHECK (channel IS NULL OR channel IN ('pc','mp','h5'));
  END IF;
END $$;

-- 同一计划下 client_scan_id 全局唯一：离线队列重试只认第一次。
CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_stocktake_scan_log_client
  ON asset_stocktake_scan_log (tenant_id, stocktake_id, client_scan_id)
  WHERE client_scan_id IS NOT NULL;

-- 移动端“我的最近扫描”按人查。
CREATE INDEX IF NOT EXISTS idx_asset_stocktake_scan_log_actor
  ON asset_stocktake_scan_log (tenant_id, stocktake_id, scanned_by, scanned_at DESC);

COMMIT;
