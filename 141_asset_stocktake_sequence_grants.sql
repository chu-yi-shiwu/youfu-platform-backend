-- 141_asset_stocktake_sequence_grants.sql — 2026-11-29
-- 136 创建 asset_stocktake_scan_log 时只 GRANT 了表权限，没有给 bigserial 序列
-- USAGE；youfu_app 写入扫描流水时 PostgreSQL 返回 42501，API 被映射为 403。
-- 本迁移补齐该序列授权，并为 postgres 今后在 public 创建的序列设置默认授权。
BEGIN;

DO $$
DECLARE
  v_seq text;
BEGIN
  v_seq := pg_get_serial_sequence('public.asset_stocktake_scan_log', 'id');
  IF v_seq IS NOT NULL THEN
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO youfu_app', v_seq);
  END IF;
END;
$$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO youfu_app;

COMMIT;
