-- 130_energy_settlement_callback.sql
-- 能源采集结算确认 → energy_callback_outbox。
--
-- 一个 settlement 可含多个 settlement_item；每个能源工单生成一条
-- settlement.status 事件，金额取 settlement_item.amount。
-- 优服家确认代表执行/收款侧确认，能源侧状态发 payee_confirmed；
-- payer 确认仍由能源平台按投资方/用能单位权限完成。
BEGIN;

CREATE OR REPLACE FUNCTION enqueue_energy_settlement_callback()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_event_id text;
  v_payload jsonb;
  v_currency text;
BEGIN
  IF NEW.status <> 'confirmed' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'confirmed' THEN
    RETURN NEW;
  END IF;

  FOR r IN
    SELECT si.id AS item_id, si.work_order_id, si.amount, wo.ext
      FROM settlement_item si
      JOIN work_orders wo
        ON wo.id = si.work_order_id
       AND wo.tenant_id = si.tenant_id
     WHERE si.settlement_id = NEW.id
       AND wo.business_type = 'energy_collection'
  LOOP
    IF r.ext->>'energy_task_ref' IS NULL
       OR r.ext->>'energy_publisher_tenant_id' IS NULL
       OR r.ext->>'energy_execution_tenant_id' IS NULL THEN
      CONTINUE;
    END IF;

    v_currency := COALESCE(r.ext->'energy_reward_quote'->>'currency', 'CNY');
    v_event_id := 'EV-STL-' || substr(
      md5(r.item_id::text || ':' || NEW.id::text || ':' || clock_timestamp()::text), 1, 32
    );
    v_payload := jsonb_build_object(
      'event_id', v_event_id,
      'topic', 'settlement.status',
      'source_system', 'youfu',
      'task_ref', r.ext->>'energy_task_ref',
      'work_order_id', r.work_order_id,
      'settlement_id', NEW.id::text,
      'settlement_item_id', r.item_id::text,
      'amount', r.amount,
      'currency', v_currency,
      'payer_tenant_id', r.ext->>'energy_publisher_tenant_id',
      'payee_tenant_id', r.ext->>'energy_execution_tenant_id',
      'execution_tenant_id', r.ext->>'energy_execution_tenant_id',
      'status', 'payee_confirmed',
      'occurred_at', now()
    );

    INSERT INTO energy_callback_outbox
      (event_id, tenant_id, work_order_id, task_ref, link_id, status, payload)
    VALUES
      (v_event_id, NEW.tenant_id, r.work_order_id, r.ext->>'energy_task_ref',
       r.ext->>'energy_link_id', 'payee_confirmed', v_payload)
    ON CONFLICT (event_id) DO NOTHING;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_settlement_energy_callback ON settlement;
CREATE TRIGGER trg_settlement_energy_callback
AFTER INSERT OR UPDATE OF status ON settlement
FOR EACH ROW EXECUTE FUNCTION enqueue_energy_settlement_callback();

COMMIT;
