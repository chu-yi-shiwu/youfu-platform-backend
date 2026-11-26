-- 134_settlement_payer_confirmation.sql
-- P2-C4：能源付款方确认后，优服家结算单落 payer_confirmed_at/settled_at。
--
-- 优服家 settlement.confirmed 仍代表执行/收款侧确认；payer 确认由能源平台
-- 通过 HMAC 命令写入，双方都确认后 settled_at 非空。
BEGIN;

ALTER TABLE settlement ADD COLUMN IF NOT EXISTS payer_confirmed_at timestamptz;
ALTER TABLE settlement ADD COLUMN IF NOT EXISTS payer_confirmed_by text;
ALTER TABLE settlement ADD COLUMN IF NOT EXISTS settled_at timestamptz;

ALTER TABLE settlement DROP CONSTRAINT IF EXISTS settlement_settled_pair_check;
ALTER TABLE settlement
  ADD CONSTRAINT settlement_settled_pair_check
  CHECK (settled_at IS NULL OR payer_confirmed_at IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_settlement_payer_confirmed
  ON settlement(tenant_id, payer_confirmed_at);

COMMIT;
