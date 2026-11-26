// 能源平台 → 优服家结算付款方确认（P2-C4）。
// 优服家 settlement.confirmed = 执行/收款侧确认；本端点接收能源 payer 确认，
// 落 payer_confirmed_at/settled_at，双方都确认后结算完成。
import { Router } from 'express';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { emitDomainEvent } from '../db/eventBus.js';
import { verifyEnergyWebhook } from './energyCollection.js';
import { AppError } from '../middleware/error.js';

const router = Router();

const PayerConfirmBody = z.object({
  event_id: z.string().min(1).max(64),
  external_tenant_id: z.string().min(1).max(64),
  settlement_id: z.string().uuid(),
  task_ref: z.string().min(1).max(64),
  payer_tenant_id: z.string().min(1).max(64),
  payee_tenant_id: z.string().min(1).max(64),
  execution_tenant_id: z.string().min(1).max(64),
  amount: z.union([z.number(), z.string()]).nullable().optional(),
  currency: z.string().max(8).nullable().optional(),
  confirmed_by: z.string().max(64).nullable().optional(),
  occurred_at: z.string().max(40).nullable().optional(),
}).strict();

router.post('/energy/settlements/payer-confirm', async (req: any, res: any, next: any) => {
  try {
    verifyEnergyWebhook(req);
    const b = PayerConfirmBody.parse(req.body);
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
        'select * from settlement where id = $1 and tenant_id = $2 for update',
        [b.settlement_id, tenantId],
      );
      const row = found.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'settlement not found', 404);
      if (row.status === 'voided') {
        throw new AppError('SETTLEMENT_VOIDED', 'settlement is voided', 409);
      }
      if (row.status !== 'confirmed') {
        throw new AppError(
          'SETTLEMENT_NOT_CONFIRMED',
          `settlement status ${row.status} (payee confirmation required first)`,
          409,
        );
      }

      // 防止拿错结算单：task_ref 必须在该结算单明细中。
      const item = await client.query(
        `select 1
           from settlement_item si
           join work_orders wo
             on wo.id = si.work_order_id
            and wo.tenant_id = si.tenant_id
          where si.settlement_id = $1
            and wo.ext->>'energy_task_ref' = $2
          limit 1`,
        [b.settlement_id, b.task_ref],
      );
      if ((item.rowCount ?? 0) === 0) {
        throw new AppError(
          'TASK_NOT_IN_SETTLEMENT',
          `task ${b.task_ref} is not in settlement ${b.settlement_id}`,
          422,
        );
      }

      if (row.payer_confirmed_at) {
        return { idempotent: true, settlement: row };
      }

      const updated = await client.query(
        `update settlement
            set payer_confirmed_at = now(),
                payer_confirmed_by = 'energy-platform',
                settled_at = COALESCE(settled_at, now()),
                updated_at = now()
          where id = $1 and tenant_id = $2
          returning *`,
        [b.settlement_id, tenantId],
      );

      await emitDomainEvent(client, {
        tenantId,
        entityType: 'settlement',
        entityId: b.settlement_id,
        type: 'settlement_payer_confirmed',
        actor: 'energy-platform',
        payload: {
          event_id: b.event_id,
          task_ref: b.task_ref,
          payer_tenant_id: b.payer_tenant_id,
          payee_tenant_id: b.payee_tenant_id,
          execution_tenant_id: b.execution_tenant_id,
          amount: b.amount ?? null,
          currency: b.currency ?? null,
          confirmed_by: b.confirmed_by ?? null,
        },
      });

      return { idempotent: false, settlement: updated.rows[0] };
    }, { system: true });

    const s = result.settlement;
    res.json({
      ok: true,
      status: s.settled_at ? 'settled' : 'payer_confirmed',
      idempotent: result.idempotent,
      settlement: {
        id: s.id,
        settlement_no: s.settlement_no,
        status: s.status,
        payer_confirmed_at: s.payer_confirmed_at,
        settled_at: s.settled_at,
      },
    });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return next(new AppError(
        'BAD_REQUEST',
        `invalid payer confirm body: ${e.issues.map((i) => i.message).join(';')}`,
        400,
      ));
    }
    next(e);
  }
});

export default router;
