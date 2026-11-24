-- 129_energy_callback_outbox.sql
-- 优服家 → 能源平台状态回调 outbox。
--
-- 机制：
--   - 不在业务事务内直接 HTTP；work_orders 状态变化先落 outbox；
--   - enqueue 触发器只对 business_type='energy_collection' 且 ext.energy_task_ref 存在的单生效；
--   - 投递器按 pending/retry 领取，HMAC 回传能源平台 /integrations/work-orders/events；
--   - event_id 幂等、失败重试、发送中超时回收。
BEGIN;

CREATE TABLE IF NOT EXISTS energy_callback_outbox (
  event_id        text PRIMARY KEY,
  tenant_id       text NOT NULL,
  work_order_id   text NOT NULL,
  task_ref        text NOT NULL,
  link_id         text,
  status          text NOT NULL,
  payload         jsonb NOT NULL,
  delivery_status text NOT NULL DEFAULT 'pending'
                  CHECK (delivery_status IN ('pending','sending','sent','retry','dead_letter')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_energy_callback_outbox_due
  ON energy_callback_outbox(delivery_status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_energy_callback_outbox_work_order
  ON energy_callback_outbox(work_order_id, created_at);

ALTER TABLE energy_callback_outbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS energy_callback_outbox_tenant_isolation ON energy_callback_outbox;
CREATE POLICY energy_callback_outbox_tenant_isolation ON energy_callback_outbox
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON energy_callback_outbox TO youfu_app;

CREATE OR REPLACE FUNCTION enqueue_energy_callback()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_task_ref text;
  v_link_id text;
  v_event_id text;
BEGIN
  IF NEW.business_type IS DISTINCT FROM 'energy_collection' THEN
    RETURN NEW;
  END IF;
  v_task_ref := NULLIF(btrim(COALESCE(NEW.ext->>'energy_task_ref', '')), '');
  IF v_task_ref IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;

  v_link_id := NULLIF(btrim(COALESCE(NEW.ext->>'energy_link_id', '')), '');
  v_event_id := 'EV-' || substr(
    md5(NEW.id || ':' || NEW.status || ':' || clock_timestamp()::text), 1, 32
  );

  INSERT INTO energy_callback_outbox
    (event_id, tenant_id, work_order_id, task_ref, link_id, status, payload)
  VALUES
    (v_event_id, NEW.tenant_id, NEW.id, v_task_ref, v_link_id, NEW.status,
     jsonb_build_object(
       'event_id', v_event_id,
       'topic', 'work_order.status',
       'source_system', 'youfu',
       'link_id', v_link_id,
       'work_order_id', NEW.id,
       'work_order_no', NEW.order_no,
       'status', NEW.status,
       'occurred_at', NEW.updated_at,
       'payload_hash', NULL
     ));

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_work_orders_energy_callback ON work_orders;
CREATE TRIGGER trg_work_orders_energy_callback
AFTER INSERT OR UPDATE OF status ON work_orders
FOR EACH ROW EXECUTE FUNCTION enqueue_energy_callback();

COMMIT;
