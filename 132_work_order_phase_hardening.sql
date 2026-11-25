-- 132_work_order_phase_hardening.sql
-- ADR-007 审查修复：
--   1) 内置状态的 phase 固定，不允许被 workflow_def.config.statePhases 覆盖；
--   2) 同状态改派（assigned → assigned，assignee 变化）也必须发回调，
--      否则能源看不到 reassigned，任务归属会停在旧执行人；
--   3) 回调 outbox 的 previous_phase/milestone/workflow_version 增加 DB 约束。
BEGIN;

-- ------------------------------------------------------------
-- 1. phase 解析：内置默认优先，statePhases 只服务自定义状态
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
  -- 内置状态是引擎契约的一部分；即使 def 被绕过保存校验直接写入，
  -- 也不允许把 assigned 覆盖成 closed。
  v_phase := CASE p_status
    WHEN 'draft'            THEN 'created'
    WHEN 'pending_dispatch' THEN 'created'
    WHEN 'claim_hall'       THEN 'created'
    WHEN 'assigned'         THEN 'assigned'
    WHEN 'arrived'          THEN 'started'
    WHEN 'processing'       THEN 'started'
    WHEN 'paused'           THEN 'started'
    WHEN 'suspended'        THEN 'started'
    WHEN 'pending_review'   THEN 'submitted'
    WHEN 'review_passed'    THEN 'submitted'
    WHEN 'completed'        THEN 'closed'
    WHEN 'closed'           THEN 'closed'
    WHEN 'evaluated'        THEN 'closed'
    WHEN 'cancelled'        THEN 'cancelled'
    ELSE NULL
  END;
  IF v_phase IS NOT NULL THEN
    RETURN v_phase;
  END IF;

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
  RETURN v_phase;
END;
$$;

-- ------------------------------------------------------------
-- 2. 回调 outbox 字段约束
-- ------------------------------------------------------------
ALTER TABLE energy_callback_outbox DROP CONSTRAINT IF EXISTS energy_callback_outbox_previous_phase_check;
ALTER TABLE energy_callback_outbox
  ADD CONSTRAINT energy_callback_outbox_previous_phase_check
  CHECK (
    previous_phase IS NULL
    OR previous_phase IN ('created','assigned','started','submitted','closed','cancelled')
  );

ALTER TABLE energy_callback_outbox DROP CONSTRAINT IF EXISTS energy_callback_outbox_milestone_check;
ALTER TABLE energy_callback_outbox
  ADD CONSTRAINT energy_callback_outbox_milestone_check
  CHECK (
    milestone IS NULL
    OR milestone IN ('created','assigned','started','submitted','accepted','rejected','cancelled','reassigned','closed','updated')
  );

ALTER TABLE energy_callback_outbox DROP CONSTRAINT IF EXISTS energy_callback_outbox_workflow_version_check;
ALTER TABLE energy_callback_outbox
  ADD CONSTRAINT energy_callback_outbox_workflow_version_check
  CHECK (workflow_version IS NULL OR workflow_version >= 0);

-- ------------------------------------------------------------
-- 3. 回调触发器：状态或执行人变化都发；同状态改派 → reassigned
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION enqueue_energy_callback()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_task_ref   text;
  v_link_id    text;
  v_event_id   text;
  v_prev_phase text;
  v_milestone  text;
BEGIN
  IF NEW.business_type IS DISTINCT FROM 'energy_collection' THEN
    RETURN NEW;
  END IF;
  v_task_ref := NULLIF(btrim(COALESCE(NEW.ext->>'energy_task_ref', '')), '');
  IF v_task_ref IS NULL THEN
    RETURN NEW;
  END IF;

  -- 状态与执行人都没变 → 不重复发；任一变化都要发。
  IF TG_OP = 'UPDATE'
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.assignee_id IS NOT DISTINCT FROM NEW.assignee_id THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_prev_phase := NULL;
    v_milestone := CASE NEW.lifecycle_phase
      WHEN 'assigned'  THEN 'assigned'
      WHEN 'started'   THEN 'started'
      WHEN 'submitted' THEN 'submitted'
      WHEN 'closed'    THEN 'closed'
      WHEN 'cancelled' THEN 'cancelled'
      ELSE 'created'
    END;
  ELSE
    v_prev_phase := OLD.lifecycle_phase;
    IF NEW.lifecycle_phase IS NOT DISTINCT FROM OLD.lifecycle_phase THEN
      IF NEW.lifecycle_phase = 'assigned'
         AND NEW.assignee_id IS NOT NULL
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
    md5(NEW.id || ':' || NEW.status || ':' || COALESCE(NEW.assignee_id, '') || ':' || clock_timestamp()::text),
    1, 32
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
AFTER INSERT OR UPDATE OF status, assignee_id ON work_orders
FOR EACH ROW EXECUTE FUNCTION enqueue_energy_callback();

COMMIT;
