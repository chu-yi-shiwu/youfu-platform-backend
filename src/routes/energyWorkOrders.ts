// 能源平台 → 优服家 work_orders 建单。
// 与 energyCollection 的 business_flow_tasks 只读任务壳不同：本路由进入 work_orders 主链路，
// 复用 createWithIdem + autoDispatchAfterCreate（派单/抢单大厅/通知/SLA 全走现有引擎）。
// 红线：能源平台结构化采集字段不落优服家；ext 只存任务壳/报价/归因引用。
import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { withTenantScope } from '../db/scope.js';
import { createWithIdem, findOne, transition } from '../repo/ticket.js';
import { getWorkflowDefAtVersion, getWorkflowDefVersion } from '../engine/workflowDef.js';
import { DEFAULT_WORK_ORDER_DEF, phaseForState } from '../engine/stateMachine.js';
import { autoDispatchAfterCreate, toCreateRes } from './workOrder.js';
import { dispatchEvent } from '../webhook/dispatch.js';
import { verifyEnergyWebhook } from './energyCollection.js';
import { AppError } from '../middleware/error.js';

const router = Router();

const RewardQuote = z.object({
  quote_id: z.string().max(64).nullable().optional(),
  amount: z.union([z.number(), z.string()]).nullable().optional(),
  currency: z.string().max(8).nullable().optional(),
  quality_bonus: z.union([z.number(), z.string()]).nullable().optional(),
  penalty: z.union([z.number(), z.string()]).nullable().optional(),
}).strict();

const EnergyWorkOrderBody = z.object({
  outbox_id: z.string().min(1).max(64),
  link_id: z.string().min(1).max(64),
  correlation_id: z.string().min(1).max(128),
  task_ref: z.string().min(8).max(64),
  project_ref: z.string().min(1).max(64),
  site: z.string().min(1).max(120),
  title: z.string().min(1).max(120),
  external_tenant_id: z.string().min(1).max(64),
  deadline: z.string().max(40).nullable().optional(),
  template_code: z.string().max(40).nullable().optional(),
  form_url: z.string().max(300).nullable().optional(),
  execution_tenant_id: z.string().max(64).nullable().optional(),
  publisher_tenant_id: z.string().max(64).nullable().optional(),
  reward_quote: RewardQuote.nullable().optional(),
  assignment_source: z.enum(['energy','youfu']).optional(),
  assignee_worker_ref: z.string().max(64).nullable().optional(),
  skill_tags: z.array(z.string().max(64)).max(20).optional(),
  catalog: z.string().max(64).nullable().optional(),
}).strict();

const CancelBody = z.object({
  outbox_id: z.string().min(1).max(64).optional(),
  link_id: z.string().min(1).max(64).nullable().optional(),
  task_ref: z.string().min(8).max(64),
  work_order_id: z.string().min(1).max(64).nullable().optional(),
  external_tenant_id: z.string().min(1).max(64),
  reason: z.string().min(1).max(500),
  occurred_at: z.string().max(40).nullable().optional(),
}).strict();

const AssignBody = z.object({
  outbox_id: z.string().min(1).max(64).optional(),
  link_id: z.string().min(1).max(64).nullable().optional(),
  task_ref: z.string().min(8).max(64),
  work_order_id: z.string().min(1).max(64).nullable().optional(),
  external_tenant_id: z.string().min(1).max(64),
  assignee_worker_ref: z.string().min(1).max(64),
  assignment_seq: z.number().int().nonnegative(),
  reason: z.string().max(500).nullable().optional(),
  occurred_at: z.string().max(40).nullable().optional(),
}).strict();

function assertTaskRefMatches(row: any, taskRef: string): void {
  const ref = row?.ext?.energy_task_ref;
  if (ref && ref !== taskRef) {
    throw new AppError(
      'TASK_REF_MISMATCH',
      `work order ${row.id} belongs to ${ref}, not ${taskRef}`,
      409,
    );
  }
}

router.post('/energy/work-orders', async (req: any, res: any, next: any) => {
  try {
    verifyEnergyWebhook(req);
    const b = EnergyWorkOrderBody.parse(req.body);
    const tenantId = b.external_tenant_id;
    const assignmentSource = b.assignment_source ?? (b.assignee_worker_ref ? 'energy' : 'youfu');
    if (assignmentSource === 'energy' && !b.assignee_worker_ref) {
      throw new AppError('BAD_REQUEST', 'assignment_source=energy 必须带 assignee_worker_ref', 422);
    }
    if (assignmentSource === 'youfu' && b.assignee_worker_ref) {
      throw new AppError('BAD_REQUEST', 'assignment_source=youfu 不允许指定 assignee_worker_ref', 422);
    }
    const dispatchSkillTags = b.skill_tags && b.skill_tags.length > 0
      ? b.skill_tags
      : ['energy_collection'];
    const dispatchCatalog = b.catalog ?? 'energy_collection';
    const registry = await withTenantClient(tenantId, async (client: any) => {
      return client.query(
        'select status from tenant_registry where tenant_id = $1',
        [tenantId],
      );
    }, { system: true });
    if (!registry.rows[0] || registry.rows[0].status !== 'active') {
      throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${tenantId}`, 422);
    }
    const id = 'WO-' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    const idempotencyKey = `energy-work-order:${b.task_ref}`;

    // 本路由挂在 authMiddleware 之前，没有 ALS 租户上下文；HMAC 已裁决来源，
    // 内部查询必须显式 system scope，否则 withTenantClient 抛 MISSING_AUTH_CONTEXT。
    const result = await withTenantClient(tenantId, async (client: any) => {
      let assignEdge: any = null;
      if (assignmentSource === 'energy') {
        const w = await client.query(
          'select id, active, skill_tags from worker where tenant_id = $1 and id = $2',
          [tenantId, b.assignee_worker_ref],
        );
        const worker = w.rows[0];
        if (!worker || !worker.active) {
          throw new AppError('BAD_ASSIGNEE', `worker not found or inactive: ${b.assignee_worker_ref}`, 422);
        }
        const workerSkills = Array.isArray(worker.skill_tags) ? worker.skill_tags : [];
        const missing = (b.skill_tags ?? []).filter((s) => !workerSkills.includes(s));
        if (missing.length > 0) {
          throw new AppError('BAD_ASSIGNEE', `worker missing skills: ${missing.join(',')}`, 422);
        }
        const defVersion = await getWorkflowDefVersion(client, tenantId, 'work_order');
        const def = await getWorkflowDefAtVersion(
          client, tenantId, 'work_order', defVersion, DEFAULT_WORK_ORDER_DEF, false,
        );
        if (phaseForState(def, def.initial) !== 'created') {
          throw new AppError(
            'BAD_WORKFLOW',
            `energy assignment requires initial phase created, got ${phaseForState(def, def.initial)}`,
            422,
          );
        }
        assignEdge = def.transitions.find(
          (t) => t.from === def.initial && phaseForState(def, t.to) === 'assigned',
        ) ?? null;
        if (!assignEdge) {
          throw new AppError(
            'BAD_WORKFLOW',
            `workflow has no assign edge from initial ${def.initial}`,
            422,
          );
        }
      }

      const { row, created } = await createWithIdem(client, {
        id,
        tenantId,
        businessType: 'energy_collection',
        catalog: 'energy_collection',
        priority: 'normal',
        location: b.site,
        title: b.title,
        description: '能源平台采集任务',
        assets: [],
        source: 'energy-platform',
        ext: {
          energy_task_ref: b.task_ref,
          energy_project_ref: b.project_ref,
          energy_link_id: b.link_id,
          energy_correlation_id: b.correlation_id,
          energy_publisher_tenant_id: b.publisher_tenant_id ?? null,
          energy_execution_tenant_id: b.execution_tenant_id ?? null,
          energy_template_code: b.template_code ?? null,
          energy_form_url: b.form_url ?? null,
          energy_deadline: b.deadline ?? null,
          energy_reward_quote: b.reward_quote ?? null,
          energy_assignment_source: assignmentSource,
          energy_assignee_worker_ref: b.assignee_worker_ref ?? null,
          energy_skill_tags: b.skill_tags ?? [],
          energy_catalog: b.catalog ?? null,
        },
        idempotencyKey,
      });

      if (!created) {
        const existing = await withTenantScope(client, 'system', () =>
          findOne(client, tenantId, row.id),
        );
        if (assignmentSource === 'energy' && existing?.assignee_id !== b.assignee_worker_ref) {
          throw new AppError(
            'IDEMPOTENT_ASSIGNEE_MISMATCH',
            `idempotent replay assignee mismatch: existing=${existing?.assignee_id ?? 'null'} requested=${b.assignee_worker_ref}`,
            409,
          );
        }
        return {
          final: existing,
          created: false,
          autoFlow: existing?.auto_flow ?? false,
          assignee: existing?.assignee_id ?? null,
          reason: 'idempotent replay',
        };
      }

      if (assignmentSource === 'energy' && assignEdge) {
        await transition(client, tenantId, row.id, assignEdge.to, {
          actor: 'energy-webhook',
          systemAuto: true,
          autoFlow: false,
          eventOverride: assignEdge.event,
          eventLogType: 'assign',
          fields: { assignee: b.assignee_worker_ref },
          payloadExtra: { assignment_source: 'energy' },
        });
        const final = await withTenantScope(client, 'system', () =>
          findOne(client, tenantId, row.id),
        );
        return {
          final,
          created: true,
          autoFlow: false,
          assignee: b.assignee_worker_ref ?? null,
          reason: 'energy assignment',
        };
      }

      const dispatch = await autoDispatchAfterCreate(client, tenantId, row, {
        business_type: 'energy_collection',
        // 能源采集是独立技能域；没有匹配的采集工人时进入 claim_hall，不误派维修工。
        skill_tags: dispatchSkillTags,
        priority: 'normal',
        catalog: dispatchCatalog,
      });
      const final = await withTenantScope(client, 'system', () =>
        findOne(client, tenantId, row.id),
      );
      return {
        final,
        created: true,
        autoFlow: dispatch.autoFlow,
        assignee: dispatch.assignee,
        reason: dispatch.reason,
      };
    }, { system: true });

    if (!result.final) {
      throw new AppError('NOT_FOUND', 'energy work order not found after create', 404);
    }
    const woId = result.final.id;
    void dispatchEvent(tenantId, {
      type: 'create', workOrderId: woId, fromStatus: null,
      toStatus: result.final.status, actor: 'energy-webhook',
    }).catch(() => {});
    if (result.autoFlow) {
      void dispatchEvent(tenantId, {
        type: 'assign', workOrderId: woId, fromStatus: null,
        toStatus: result.final.status, actor: 'auto_dispatch',
        payload: { worker_id: result.assignee },
      }).catch(() => {});
    }

    return res.status(result.created ? 201 : 200).json({
      ...toCreateRes(result.final, result.autoFlow, result.assignee, result.reason),
      link_id: b.link_id,
      task_ref: b.task_ref,
      idempotent_replay: !result.created,
    });
  } catch (e) {
    next(e);
  }
});

router.post('/energy/work-orders/cancel', async (req: any, res: any, next: any) => {
  try {
    verifyEnergyWebhook(req);
    const b = CancelBody.parse(req.body);
    const tenantId = b.external_tenant_id;

    const result = await withTenantClient(tenantId, async (client: any) => {
      const registry = await client.query(
        'select status from tenant_registry where tenant_id = $1',
        [tenantId],
      );
      if (!registry.rows[0] || registry.rows[0].status !== 'active') {
        throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${tenantId}`, 422);
      }

      const found = await client.query(
        `select * from work_orders
          where tenant_id = $1
            and business_type = 'energy_collection'
            and (id = $2 or ext->>'energy_task_ref' = $3)
          order by created_at desc
          limit 1
          for update`,
        [tenantId, b.work_order_id ?? null, b.task_ref],
      );
      const row = found.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'energy work order not found', 404);
      assertTaskRefMatches(row, b.task_ref);
      if (row.status === 'cancelled') {
        return { row, idempotent: true };
      }
      if (['completed', 'closed', 'evaluated'].includes(row.status)) {
        throw new AppError('WORK_ORDER_COMPLETED', `work order status ${row.status} cannot be cancelled`, 409);
      }

      const def = await getWorkflowDefAtVersion(
        client, tenantId, 'work_order', Number(row.def_version) || 0,
        DEFAULT_WORK_ORDER_DEF, false,
      );
      const edge = def.transitions.find(
        (t) => t.from === row.status
          && t.event === 'cancel'
          && phaseForState(def, t.to) === 'cancelled',
      );
      if (!edge) {
        throw new AppError(
          'NO_CANCEL_EDGE',
          `workflow has no cancel edge from ${row.status}`,
          422,
        );
      }

      const updated = await transition(client, tenantId, row.id, edge.to, {
        actor: 'energy-platform',
        systemAuto: true,
        autoFlow: false,
        eventOverride: 'cancel',
        eventLogType: 'cancel',
        fields: { cancel_reason: b.reason },
        payloadExtra: { source: 'energy-platform', link_id: b.link_id ?? null },
      });
      return { row: updated.row, idempotent: false };
    }, { system: true });

    res.json({
      ok: true,
      id: result.row.id,
      status: result.row.status,
      idempotent: result.idempotent,
    });
  } catch (e) {
    next(e);
  }
});

router.post('/energy/work-orders/assign', async (req: any, res: any, next: any) => {
  try {
    verifyEnergyWebhook(req);
    const b = AssignBody.parse(req.body);
    const tenantId = b.external_tenant_id;

    const result = await withTenantClient(tenantId, async (client: any) => {
      const registry = await client.query(
        'select status from tenant_registry where tenant_id = $1',
        [tenantId],
      );
      if (!registry.rows[0] || registry.rows[0].status !== 'active') {
        throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${tenantId}`, 422);
      }
      const found = await client.query(
        `select * from work_orders
          where tenant_id = $1
            and business_type = 'energy_collection'
            and (id = $2 or ext->>'energy_task_ref' = $3)
          order by created_at desc
          limit 1
          for update`,
        [tenantId, b.work_order_id ?? null, b.task_ref],
      );
      const row = found.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'energy work order not found', 404);
      assertTaskRefMatches(row, b.task_ref);
      if (['cancelled', 'completed', 'closed', 'evaluated'].includes(row.status)) {
        throw new AppError('WORK_ORDER_TERMINAL', `work order status ${row.status} cannot be reassigned`, 409);
      }
      const incomingSeq = b.assignment_seq ?? null;
      const currentSeq = Number(row.ext?.energy_assignment_seq ?? 0);
      if (incomingSeq != null && incomingSeq <= currentSeq) {
        return { row, edge: null, stale: true };
      }
      const worker = await client.query(
        'select id, active from worker where tenant_id = $1 and id = $2',
        [tenantId, b.assignee_worker_ref],
      );
      if (!worker.rows[0] || !worker.rows[0].active) {
        throw new AppError('BAD_ASSIGNEE', `worker not found or inactive: ${b.assignee_worker_ref}`, 422);
      }

      const def = await getWorkflowDefAtVersion(
        client, tenantId, 'work_order', Number(row.def_version) || 0,
        DEFAULT_WORK_ORDER_DEF, false,
      );
      const candidates = def.transitions.filter(
        (t) => t.from === row.status && phaseForState(def, t.to) === 'assigned',
      );
      const edge = ['forward', 'assign', 'dispatch', 'claim']
        .map((event) => candidates.find((t) => t.event === event))
        .find(Boolean) ?? candidates[0];
      if (!edge) {
        throw new AppError(
          'NO_ASSIGN_EDGE',
          `workflow has no assign edge from ${row.status}`,
          422,
        );
      }
      const updated = await transition(client, tenantId, row.id, edge.to, {
        actor: 'energy-platform',
        systemAuto: true,
        autoFlow: false,
        eventOverride: edge.event,
        eventLogType: 'assign',
        fields: { assignee: b.assignee_worker_ref },
        payloadExtra: { source: 'energy-platform', link_id: b.link_id ?? null },
      });
      if (incomingSeq != null) {
        await client.query(
          `update work_orders
              set ext = ext || jsonb_build_object('energy_assignment_seq', $3::bigint)
            where id = $1 and tenant_id = $2`,
          [row.id, tenantId, incomingSeq],
        );
      }
      return { row: updated.row, edge, stale: false };
    }, { system: true });

    res.json({
      ok: true,
      id: result.row.id,
      status: result.row.status,
      assignee: result.row.assignee_id ?? b.assignee_worker_ref,
      event: result.edge?.event ?? null,
      stale: Boolean(result.stale),
    });
  } catch (e) {
    next(e);
  }
});

export default router;
