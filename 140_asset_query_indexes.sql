-- 140_asset_query_indexes.sql — 2026-11-29 资产列表/盘点范围查询索引
--
-- 背景：
--   GET /assets 支持 location/status/financial_category 过滤，默认按 created_at DESC；
--   GET /assets/scope-options 对 department/location/financial_category 做 DISTINCT 聚合。
--   现有 asset 索引只有 (tenant_id)、(tenant_id, department)、(tenant_id, warranty_until)，
--   资产上量后上述查询会退化为租户内全表扫描 + 排序。
--
-- 口径：
--   只加查询索引，不改数据、不加约束；全部 IF NOT EXISTS，可重复执行。
BEGIN;

CREATE INDEX IF NOT EXISTS idx_asset_tenant_created
  ON asset (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_asset_tenant_location
  ON asset (tenant_id, location);

CREATE INDEX IF NOT EXISTS idx_asset_tenant_category
  ON asset (tenant_id, financial_category);

CREATE INDEX IF NOT EXISTS idx_asset_tenant_status_created
  ON asset (tenant_id, status, created_at DESC);

COMMIT;
