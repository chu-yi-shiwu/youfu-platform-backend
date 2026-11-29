-- 136_asset_stocktake.sql — 2026-11-29 固定资产盘点 + 标签生命周期
-- 1) asset_tag：二维码/NFC/UHF/BLE 标签绑定与解绑审计；标签只做识别，不做权限凭证。
-- 2) asset_stocktake：盘点计划；启动时生成基线快照，避免边盘边变。
-- 3) asset_stocktake_item：每个资产的预期/实际/差异；未知标签记为 surplus。
-- 4) asset_stocktake_scan_log：原始扫描流水，支持重复扫码审计与后续 RFID 批量回放。

CREATE TABLE IF NOT EXISTS asset_tag (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL,
  asset_id      uuid NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  tag_type      text NOT NULL CHECK (tag_type IN ('qr','nfc','uhf','ble')),
  tag_value     text NOT NULL,
  epc           text,
  tid           text,
  is_primary    boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','void','replaced')),
  bound_at      timestamptz NOT NULL DEFAULT now(),
  bound_by      text,
  unbound_at    timestamptz,
  unbound_by    text,
  last_seen_at  timestamptz,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_tag_active_value
  ON asset_tag (tenant_id, tag_type, tag_value)
  WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_tag_active_epc
  ON asset_tag (tenant_id, epc)
  WHERE status = 'active' AND epc IS NOT NULL AND epc <> '';
CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_tag_active_primary
  ON asset_tag (tenant_id, asset_id)
  WHERE status = 'active' AND is_primary = true;
CREATE INDEX IF NOT EXISTS idx_asset_tag_asset
  ON asset_tag (tenant_id, asset_id, status);
CREATE INDEX IF NOT EXISTS idx_asset_tag_lookup
  ON asset_tag (tenant_id, tag_value);

ALTER TABLE asset_tag ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_tag_tenant_isolation ON asset_tag;
CREATE POLICY asset_tag_tenant_isolation ON asset_tag
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_tag TO youfu_app;

CREATE TABLE IF NOT EXISTS asset_stocktake (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL,
  code           text NOT NULL,
  name           text NOT NULL,
  scope_type     text NOT NULL CHECK (scope_type IN ('all','department','location','category')),
  scope          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status         text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','running','submitted','approved','rejected','cancelled')),
  snapshot_at    timestamptz,
  started_at     timestamptz,
  submitted_at   timestamptz,
  decided_at     timestamptz,
  decided_by     text,
  decision_note  text,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_asset_stocktake_tenant_status
  ON asset_stocktake (tenant_id, status, created_at DESC);

ALTER TABLE asset_stocktake ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_stocktake_tenant_isolation ON asset_stocktake;
CREATE POLICY asset_stocktake_tenant_isolation ON asset_stocktake
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_stocktake TO youfu_app;

CREATE TABLE IF NOT EXISTS asset_stocktake_item (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            text NOT NULL,
  stocktake_id         uuid NOT NULL REFERENCES asset_stocktake(id) ON DELETE CASCADE,
  asset_id             uuid REFERENCES asset(id) ON DELETE SET NULL,
  asset_no             text,
  asset_name           text,
  expected_location    text,
  expected_department  text,
  expected_status      text,
  expected_responsible text,
  actual_location      text,
  actual_status        text,
  actual_responsible   text,
  scan_method          text CHECK (scan_method IN ('qr','nfc','uhf','ble','manual')),
  scanned_at           timestamptz,
  scanned_by           text,
  result               text NOT NULL DEFAULT 'pending'
                         CHECK (result IN ('pending','normal','location_mismatch','status_mismatch',
                                           'responsible_mismatch','surplus','missing')),
  surplus_tag          text,
  note                 text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_stocktake_item_asset
  ON asset_stocktake_item (stocktake_id, asset_id)
  WHERE asset_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_stocktake_item_surplus
  ON asset_stocktake_item (stocktake_id, surplus_tag)
  WHERE surplus_tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_asset_stocktake_item_plan
  ON asset_stocktake_item (tenant_id, stocktake_id, result);

ALTER TABLE asset_stocktake_item ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_stocktake_item_tenant_isolation ON asset_stocktake_item;
CREATE POLICY asset_stocktake_item_tenant_isolation ON asset_stocktake_item
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_stocktake_item TO youfu_app;

CREATE TABLE IF NOT EXISTS asset_stocktake_scan_log (
  id            bigserial PRIMARY KEY,
  tenant_id     text NOT NULL,
  stocktake_id  uuid NOT NULL REFERENCES asset_stocktake(id) ON DELETE CASCADE,
  asset_id      uuid,
  tag_value     text,
  scan_method   text,
  scanned_by    text,
  scanned_at    timestamptz NOT NULL DEFAULT now(),
  raw           jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_asset_stocktake_scan_log_plan
  ON asset_stocktake_scan_log (tenant_id, stocktake_id, scanned_at DESC);

ALTER TABLE asset_stocktake_scan_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_stocktake_scan_log_tenant_isolation ON asset_stocktake_scan_log;
CREATE POLICY asset_stocktake_scan_log_tenant_isolation ON asset_stocktake_scan_log
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT ON asset_stocktake_scan_log TO youfu_app;
