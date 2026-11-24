// 能源平台 → 优服家 work_orders 建单。
// 与 energyCollection 的 business_flow_tasks 只读任务壳不同：本路由进入 work_orders 主链路，
// 复用 createWithIdem + autoDispatchAfterCreate（派单/抢单大厅/通知/SLA 全走现有引擎）。
// 红线：能源平台结构化采集字段不落优服家；ext 只存任务壳/报价/归因引用。
import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { withTenantScope } from '../db/scope.js';
import { createWithIdem, findOne } from '../repo/ticket.js';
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
  execution_tenant_id: z.string().max(64).nullable().optional(),
  publisher_tenant_id: z.string().max(64).nullable().optional(),
  reward_quote: RewardQuote.nullable().optional(),
}).strict();

router.post('/energy/work-orders', async (req: any, res: any, next: any) => {
  try {
    verifyEnergyWebhook(req);
    const b = EnergyWorkOrderBody.parse(req.body);
    const tenantId = b.external_tenant_id;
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
          energy_deadline: b.deadline ?? null,
          energy_reward_quote: b.reward_quote ?? null,
        },
        idempotencyKey,
      });

      if (!created) {
        const existing = await withTenantScope(client, 'system', () =>
          findOne(client, tenantId, row.id),
        );
        return {
          final: existing,
          created: false,
          autoFlow: existing?.auto_flow ?? false,
          assignee: existing?.assignee_id ?? null,
          reason: 'idempotent replay',
        };
      }

      const dispatch = await autoDispatchAfterCreate(client, tenantId, row, {
        business_type: 'energy_collection',
        // 能源采集是独立技能域；没有匹配的采集工人时进入 claim_hall，不误派维修工。
        skill_tags: ['energy_collection'],
        priority: 'normal',
        catalog: 'energy_collection',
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

export default router;
