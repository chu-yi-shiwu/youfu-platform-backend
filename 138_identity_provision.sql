-- 138_identity_provision.sql
-- 能源平台 -> 优服家 app-local profile provisioning 幂等账本。
BEGIN;

CREATE TABLE IF NOT EXISTS identity_provision (
  idempotency_key  text PRIMARY KEY,
  tenant_id        text NOT NULL,
  external_user_id uuid NOT NULL,
  worker_ref       text,
  request_id       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_identity_provision_tenant
  ON identity_provision(tenant_id, created_at);

ALTER TABLE identity_provision ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS identity_provision_tenant_isolation ON identity_provision;
CREATE POLICY identity_provision_tenant_isolation ON identity_provision
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());

GRANT SELECT, INSERT, UPDATE ON identity_provision TO youfu_app;

COMMIT;
