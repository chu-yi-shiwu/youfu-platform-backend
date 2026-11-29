-- 137_asset_loan_transfer.sql — 2026-11-29 资产借还 + 调拨审批
-- 1) asset_loan：资产借出/归还，归还后保留完整历史；同一资产同时只能有一条 borrowed。
-- 2) asset_transfer_request：调拨申请/审批/接收；申请时快照 from_location，接收时才改 asset.location。
-- 调拨不再直接 UPDATE asset.location；旧 POST /assets/:id/transfer 改为创建申请，保持 URL 兼容。

CREATE TABLE IF NOT EXISTS asset_loan (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL,
  asset_id        uuid NOT NULL REFERENCES asset(id) ON DELETE RESTRICT,
  borrower_name   text NOT NULL,
  borrower_phone  text,
  department      text,
  purpose         text,
  loan_at         timestamptz NOT NULL DEFAULT now(),
  due_at          timestamptz,
  returned_at     timestamptz,
  returned_by     text,
  condition_out   text,
  condition_in    text,
  status          text NOT NULL DEFAULT 'borrowed'
                    CHECK (status IN ('borrowed','returned','cancelled')),
  note            text,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_loan_active
  ON asset_loan (tenant_id, asset_id)
  WHERE status = 'borrowed';
CREATE INDEX IF NOT EXISTS idx_asset_loan_tenant_status
  ON asset_loan (tenant_id, status, loan_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_loan_asset
  ON asset_loan (tenant_id, asset_id, loan_at DESC);

ALTER TABLE asset_loan ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_loan_tenant_isolation ON asset_loan;
CREATE POLICY asset_loan_tenant_isolation ON asset_loan
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_loan TO youfu_app;

CREATE TABLE IF NOT EXISTS asset_transfer_request (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL,
  asset_id        uuid NOT NULL REFERENCES asset(id) ON DELETE RESTRICT,
  from_location   text,
  to_location     text NOT NULL,
  reason          text,
  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','cancelled','received')),
  requested_by    text,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  decided_by      text,
  decided_at      timestamptz,
  decision_note   text,
  received_by     text,
  received_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_transfer_active
  ON asset_transfer_request (tenant_id, asset_id)
  WHERE status IN ('pending','approved');
CREATE INDEX IF NOT EXISTS idx_asset_transfer_tenant_status
  ON asset_transfer_request (tenant_id, status, requested_at DESC);

ALTER TABLE asset_transfer_request ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_transfer_request_tenant_isolation ON asset_transfer_request;
CREATE POLICY asset_transfer_request_tenant_isolation ON asset_transfer_request
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_transfer_request TO youfu_app;
