-- 139_identity_provision_energy_mapping.sql
-- 能源 user_id/tenant_id -> 优服家 app profile 映射，供 platform token exchange 使用。
BEGIN;

ALTER TABLE identity_provision
  ADD COLUMN IF NOT EXISTS energy_user_id text,
  ADD COLUMN IF NOT EXISTS energy_tenant_id text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_provision_energy
  ON identity_provision(energy_tenant_id, energy_user_id)
  WHERE energy_user_id IS NOT NULL AND energy_tenant_id IS NOT NULL;

CREATE OR REPLACE FUNCTION identity_provision_lookup(
  p_energy_tenant_id text,
  p_energy_user_id   text
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'tenant_id', tenant_id,
    'external_user_id', external_user_id,
    'worker_ref', worker_ref,
    'request_id', request_id
  )
  FROM identity_provision
  WHERE energy_tenant_id = p_energy_tenant_id
    AND energy_user_id = p_energy_user_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION identity_provision_lookup(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_provision_lookup(text, text) TO youfu_app;

COMMIT;
