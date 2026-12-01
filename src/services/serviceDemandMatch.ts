// 服务-需求匹配率（首次派单准确率）——W-24 / D-015 口径 A。
//
// 口径（与 Prism D-015 一致）：
//   分母 = 统计周期内首次派单、且目录配置了技能标签的工单数；
//   分子 = 首次派单受理人具备目录要求的全部技能标签，且后续没有“技能原因”退回的工单数。
//
// 为什么按 ticket_event 的首次 assign 取人：
//   work_orders.assignee_id 会被改派覆盖，不能代表“首次”派给了谁；
//   ticket_event.payload.fields.assignee 是首次派单时的真实受理人。
//
// 为什么目录要同时匹配 id / code / name：
//   公开报修链路把 fault_category.id（UUID）写进 work_orders.catalog；
//   PC 建单链路写 code；历史导入可能写 name。三套口径都要能解析，
//   否则技能标签会静默为空，自动派单退化成 least_load。
import type { PoolClient } from 'pg';

export interface ServiceDemandMatchMetrics {
  days: number;
  dispatched_total: number;
  skill_required_total: number;
  first_dispatch_hit: number;
  hit_without_skill_return: number;
  skill_mismatch_return: number;
  match_rate: number | null;
  adjusted_match_rate: number | null;
}

function rate(numerator: number, denominator: number): number | null {
  if (!denominator) return null;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

export async function serviceDemandMatchMetrics(
  client: PoolClient,
  tenantId: string,
  opts?: { days?: number },
): Promise<ServiceDemandMatchMetrics> {
  const days = Math.min(Math.max(Number(opts?.days) || 30, 1), 365);

  const r = await client.query(
    `WITH first_assign AS (
       SELECT DISTINCT ON (te.work_order_id)
         te.work_order_id,
         COALESCE(
           te.payload->'fields'->>'assignee',
           te.payload->>'worker_id',
           te.payload->>'assignee'
         ) AS worker_id,
         te.created_at AS first_assigned_at
       FROM ticket_event te
       WHERE te.tenant_id = $1
         AND te.created_at >= now() - ($2::text || ' days')::interval
         AND (
           te.type = 'assign'
           OR te.payload->'fields'->>'assignee' IS NOT NULL
         )
       ORDER BY te.work_order_id, te.created_at ASC, te.id ASC
     ),
     base AS (
       SELECT fa.work_order_id,
              fa.worker_id,
              fa.first_assigned_at,
              COALESCE(fc.skill_tags, '[]'::jsonb) AS skill_tags,
              w.skill_tags AS worker_skills
       FROM first_assign fa
       JOIN work_orders wo ON wo.id = fa.work_order_id AND wo.tenant_id = $1
       LEFT JOIN LATERAL (
         SELECT c.skill_tags
         FROM fault_category c
         WHERE c.tenant_id = $1
           AND c.enabled = true
           AND (c.id::text = wo.catalog OR c.code = wo.catalog OR c.name = wo.catalog)
         ORDER BY CASE WHEN c.id::text = wo.catalog THEN 0 WHEN c.code = wo.catalog THEN 1 ELSE 2 END
         LIMIT 1
       ) fc ON true
       LEFT JOIN worker w ON w.id = fa.worker_id AND w.tenant_id = $1
     ),
     scored AS (
       SELECT *,
              jsonb_array_length(skill_tags) > 0 AS skill_required,
              CASE
                WHEN jsonb_array_length(skill_tags) = 0 THEN true
                ELSE COALESCE(
                  worker_skills @> ARRAY(SELECT jsonb_array_elements_text(skill_tags))::text[],
                  false
                )
              END AS hit
       FROM base
     ),
     skill_returns AS (
       SELECT te.work_order_id, MIN(te.created_at) AS returned_at
       FROM ticket_event te
       WHERE te.tenant_id = $1
         AND te.created_at >= now() - ($2::text || ' days')::interval
         AND COALESCE(
               te.payload->'fields'->>'return_reason',
               te.payload->>'return_reason',
               ''
             ) ~ '(技能|不会|不匹配|专业|工种|资质)'
       GROUP BY te.work_order_id
     )
     SELECT
       COUNT(*)::int AS dispatched_total,
       COUNT(*) FILTER (WHERE s.skill_required)::int AS skill_required_total,
       COUNT(*) FILTER (WHERE s.skill_required AND s.hit)::int AS first_dispatch_hit,
       COUNT(*) FILTER (WHERE s.skill_required AND s.hit AND r.returned_at IS NULL)::int AS hit_without_skill_return,
       COUNT(*) FILTER (WHERE s.skill_required AND r.returned_at IS NOT NULL)::int AS skill_mismatch_return
     FROM scored s
     LEFT JOIN skill_returns r
       ON r.work_order_id = s.work_order_id
      AND r.returned_at > s.first_assigned_at`,
    [tenantId, days],
  );

  const row = r.rows[0] ?? {};
  const num = (key: string): number => (row[key] == null ? 0 : Number(row[key]));
  const dispatched_total = num('dispatched_total');
  const skill_required_total = num('skill_required_total');
  const first_dispatch_hit = num('first_dispatch_hit');
  const hit_without_skill_return = num('hit_without_skill_return');
  const skill_mismatch_return = num('skill_mismatch_return');

  return {
    days,
    dispatched_total,
    skill_required_total,
    first_dispatch_hit,
    hit_without_skill_return,
    skill_mismatch_return,
    match_rate: rate(first_dispatch_hit, skill_required_total),
    adjusted_match_rate: rate(hit_without_skill_return, skill_required_total),
  };
}
