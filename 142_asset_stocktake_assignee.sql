-- 142_asset_stocktake_assignee.sql — 2026-11-29
-- 盘点计划可选指定执行人（account_user.id）。
-- 留空 = 保持现有“有 stocktake.execute 即可扫码”的租户级行为；
-- 指定后仅该账号或 admin 可扫码，解决“任何 worker 可扫任何 running 计划”。
BEGIN;

ALTER TABLE asset_stocktake
  ADD COLUMN IF NOT EXISTS assigned_account_id uuid
  REFERENCES account_user(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_asset_stocktake_assignee
  ON asset_stocktake (tenant_id, assigned_account_id);

COMMIT;
