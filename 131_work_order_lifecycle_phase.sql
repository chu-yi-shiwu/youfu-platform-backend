-- 131_work_order_lifecycle_phase.sql
-- ADR-007：把租户可配置的 work_order.status 映射到固定 6 值生命周期 phase。
--
-- 背景：
--   workflow_def 允许租户新增/改名状态；能源平台/结算/报表不能按原始 status 分支。
--   本迁移增加 work_orders.lifecycle_phase，由触发器按建单时锁定的 def_version 计算；
--   并把 phase/previous_phase/milestone/workflow_version 写入 energy_callback_outbox。
--
-- 红线：
--   - 自定义状态必须在 workflow_def.config.statePhases 声明 phase（保存时 422，见 workflowDef.ts）；
--   - 本迁移的默认映射必须与 src/engine/stateMachine.ts DEFAULT_STATE_PHASES 逐字一致；
--   - energy_collection 工单映射失败即 fail-closed，不允许无 phase 的回调。
BEGIN;

-- ------------------------------------------------------------
-- 1. 工单生命周期 phase 列
-- ------------------------------------------------------------
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS lifecycle_phase text;

ALTER TABLE work_orders DROP CONSTRAINT IF EXISTS work_orders_lifecycle_phase_check;
ALTER TABLE work_orders
  ADD CONSTRAINT work_orders_lifecycle_phase_check
  CHECK (
    lifecycle_phase IS NULL
    OR lifecycle_phase IN ('created','assigned','started','submitted','closed','cancelled')
  );

-- ------------------------------------------------------------
-- 2. 状态 → phase 解析（单一实现，触发器与回填共用）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION youfu_workflow_phase(
  p_tenant_id  text,
  p_entity     text,
  p_version    int,
  p_status     text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_def          jsonb;
  v_live_version int;
  v_phase        text;
BEGIN
  SELECT version INTO v_live_version
    FROM workflow_def
   WHERE tenant_id = p_tenant_id
     AND entity_type = p_entity;

  IF p_version IS NOT NULL AND p_version > 0 AND p_version = v_live_version THEN
    SELECT def INTO v_def
      FROM workflow_def
     WHERE tenant_id = p_tenant_id
       AND entity_type = p_entity;
  ELSIF p_version IS NOT NULL AND p_version > 0 THEN
    SELECT def INTO v_def
      FROM workflow_def_history
     WHERE tenant_id = p_tenant_id
       AND entity_type = p_entity
       AND version = p_version;
  END IF;

  IF v_def IS NULL THEN
    SELECT def INTO v_def
      FROM workflow_def
     WHERE tenant_id = p_tenant_id
       AND entity_type = p_entity;
  END IF;

  IF v_def IS NOT NULL THEN
    v_phase := v_def -> 'config' -> 'statePhases' ->> p_status;
  END IF;
  IF v_phase IS NOT NULL THEN
    RETURN v_phase;
  END IF;

  -- 默认映射：必须与 src/engine/stateMachine.ts DEFAULT_STATE_PHASES 逐字一致。
  RETURN CASE p_status
    WHEN 'draft'          THEN 'created'
    WHEN 'pending_dispatch' THEN 'created'
    WHEN 'claim_hall'     THEN 'created'
    WHEN 'assigned'       THEN 'assigned'
    WHEN 'arrived'        THEN 'started'
    WHEN 'processing'     THEN 'started'
    WHEN 'paused'         THEN 'started'
    WHEN 'suspended'      THEN 'started'
    WHEN 'pending_review' THEN 'submitted'
    WHEN 'review_passed'  THEN 'submitted'
    WHEN 'completed'      THEN 'closed'
    WHEN 'closed'         THEN 'closed'
    WHEN 'evaluated'      THEN 'closed'
    WHEN 'cancelled'      THEN 'cancelled'
    ELSE NULL
  END;
END;
$$;

-- ------------------------------------------------------------
-- 3. 工单写入时计算 phase（覆盖 transition 以外的自动派单/抢单旁路）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_work_order_lifecycle_phase()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_phase text;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.def_version IS NOT DISTINCT FROM NEW.def_version THEN
    RETURN NEW;
  END IF;

  v_phase := youfu_workflow_phase(
    NEW.tenant_id,
    'work_order',
    COALESCE(NEW.def_version, 0),
    NEW.status
  );

  IF v_phase IS NULL AND NEW.business_type = 'energy_collection' THEN
    RAISE EXCEPTION
      'energy work order % status "%" has no lifecycle phase; declare it in workflow_def.config.statePhases',
      NEW.id, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.lifecycle_phase := v_phase;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_work_orders_lifecycle_phase ON work_orders;
CREATE TRIGGER trg_work_orders_lifecycle_phase
BEFORE INSERT OR UPDATE ON work_orders
FOR EACH ROW EXECUTE FUNCTION set_work_order_lifecycle_phase();

-- ------------------------------------------------------------
-- 4. 回填 + 能源单 fail-closed
-- ------------------------------------------------------------
UPDATE work_orders
   SET lifecycle_phase = youfu_workflow_phase(
         tenant_id, 'work_order', COALESCE(def_version, 0), status
       )
 WHERE lifecycle_phase IS NULL;

DO $$
DECLARE
  v_bad int;
BEGIN
  SELECT count(*) INTO v_bad
    FROM work_orders
   WHERE business_type = 'energy_collection'
     AND lifecycle_phase IS NULL;
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      '% energy work order(s) have unmapped lifecycle phase; fix workflow_def.config.statePhases before migrating',
      v_bad;
  END IF;
END;
$$;

-- ------------------------------------------------------------
-- 5. 回调 outbox：phase / previous_phase / milestone / workflow_version
-- ------------------------------------------------------------
ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS phase text;
ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS previous_phase text;
ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS milestone text;
ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS workflow_version int;
ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS raw_status text;

ALTER TABLE energy_callback_outbox DROP CONSTRAINT IF EXISTS energy_callback_outbox_phase_check;
ALTER TABLE energy_callback_outbox
  ADD CONSTRAINT energy_callback_outbox_phase_check
  CHECK (
    phase IS NULL
    OR phase IN ('created','assigned','started','submitted','closed','cancelled')
  );

CREATE OR REPLACE FUNCTION enqueue_energy_callback()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_task_ref    text;
  v_link_id     text;
  v_event_id    text;
  v_prev_phase  text;
  v_milestone   text;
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

  IF TG_OP = 'INSERT' THEN
    v_prev_phase := NULL;
    v_milestone := 'created';
  ELSE
    v_prev_phase := OLD.lifecycle_phase;
    IF NEW.lifecycle_phase IS NOT DISTINCT FROM OLD.lifecycle_phase THEN
      IF NEW.lifecycle_phase = 'assigned'
         AND OLD.assignee_id IS DISTINCT FROM NEW.assignee_id THEN
        v_milestone := 'reassigned';
      ELSE
        v_milestone := 'updated';
      END IF;
    ELSIF OLD.lifecycle_phase = 'submitted'
          AND NEW.lifecycle_phase IN ('assigned','started') THEN
      v_milestone := 'rejected';
    ELSIF NEW.lifecycle_phase = 'assigned' THEN
      v_milestone := 'assigned';
    ELSIF NEW.lifecycle_phase = 'started' THEN
      v_milestone := 'started';
    ELSIF NEW.lifecycle_phase = 'submitted' THEN
      v_milestone := 'submitted';
    ELSIF NEW.lifecycle_phase = 'closed' THEN
      v_milestone := CASE WHEN OLD.lifecycle_phase = 'submitted' THEN 'accepted' ELSE 'closed' END;
    ELSIF NEW.lifecycle_phase = 'cancelled' THEN
      v_milestone := 'cancelled';
    ELSE
      v_milestone := 'updated';
    END IF;
  END IF;

  v_link_id := NULLIF(btrim(COALESCE(NEW.ext->>'energy_link_id', '')), '');
  v_event_id := 'EV-' || substr(
    md5(NEW.id || ':' || NEW.status || ':' || clock_timestamp()::text), 1, 32
  );

  INSERT INTO energy_callback_outbox
    (event_id, tenant_id, work_order_id, task_ref, link_id, status,
     phase, previous_phase, milestone, workflow_version, raw_status, payload)
  VALUES
    (v_event_id, NEW.tenant_id, NEW.id, v_task_ref, v_link_id, NEW.status,
     NEW.lifecycle_phase, v_prev_phase, v_milestone,
     COALESCE(NEW.def_version, 0), NEW.status,
     jsonb_build_object(
       'event_id', v_event_id,
       'topic', 'work_order.status',
       'source_system', 'youfu',
       'link_id', v_link_id,
       'work_order_id', NEW.id,
       'work_order_no', NEW.order_no,
       'status', NEW.status,
       'phase', NEW.lifecycle_phase,
       'previous_phase', v_prev_phase,
       'milestone', v_milestone,
       'raw_status', NEW.status,
       'workflow_version', COALESCE(NEW.def_version, 0),
       'assignee_worker_ref', NEW.assignee_id,
       'execution_tenant_id', NEW.tenant_id,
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
