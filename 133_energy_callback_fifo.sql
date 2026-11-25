-- 133_energy_callback_fifo.sql
-- P2-C3 审查补强：优服家 → 能源回调必须按工单严格 FIFO。
--
-- 背景：投递器按 due 时间取行；同一工单的 assigned 失败重试时，后一条 closed
-- 仍可能先发成功。能源先把 link 推到 completed，随后 assigned 变成 stale，
-- task_claim/assignee 永久缺失。
--
-- 口径：每个 work_order_id 只有最早一条未终结事件（pending/retry/sending）
-- 可以被领取；该条 dead_letter 或 sent 后，下一条才成为 head。
BEGIN;

ALTER TABLE energy_callback_outbox ADD COLUMN IF NOT EXISTS seq bigserial;

DO $$
DECLARE
  v_seq text;
BEGIN
  SELECT pg_get_serial_sequence('energy_callback_outbox', 'seq') INTO v_seq;
  IF v_seq IS NOT NULL THEN
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO youfu_app', v_seq);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_energy_callback_outbox_fifo
  ON energy_callback_outbox(work_order_id, seq);

CREATE OR REPLACE FUNCTION energy_callback_due(p_limit int)
RETURNS TABLE(
  out_event_id       text,
  out_work_order_id  text,
  out_seq            bigint,
  out_status         text,
  out_next_attempt_at timestamptz
)
LANGUAGE sql STABLE
AS $$
  WITH head AS (
    SELECT DISTINCT ON (work_order_id)
           event_id,
           work_order_id,
           seq,
           delivery_status,
           next_attempt_at
      FROM energy_callback_outbox
     WHERE delivery_status IN ('pending','retry','sending')
     ORDER BY work_order_id, seq
  )
  SELECT event_id, work_order_id, seq, delivery_status, next_attempt_at
    FROM head
   WHERE delivery_status IN ('pending','retry')
     AND next_attempt_at <= now()
   ORDER BY next_attempt_at, seq
   LIMIT GREATEST(p_limit, 0)
$$;

COMMIT;
