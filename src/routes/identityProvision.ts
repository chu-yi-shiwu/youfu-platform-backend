// 能源平台 -> 优服家 app-local profile provisioning。
// 服务间鉴权：x-internal-secret = YOUFU_IDENTITY_SECRET（fail-closed）。
// 幂等：idempotency_key = identity_request.request_id；重复调用返回同一 external_user_id/worker_ref。
import { Router } from 'express';
import crypto, { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { hashPassword } from '../account.js';
import { AppError } from '../middleware/error.js';

const router = Router();

const Body = z.object({
  request_id: z.string().min(1).max(64),
  tenant_id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(64),
  phone: z.string().regex(/^\+?[0-9]{6,20}$/),
  role: z.enum(['admin', 'operator']).default('operator'),
  identity_type: z.string().max(32).optional(),
  worker_required: z.boolean().default(false),
  worker_ref: z.string().min(1).max(64).optional(),
  energy_user_id: z.string().min(1).max(64),
  energy_tenant_id: z.string().min(1).max(64),
  idempotency_key: z.string().min(1).max(128),
}).strict();

function checkSecret(req: any): void {
  const secret = process.env.YOUFU_IDENTITY_SECRET;
  const provided = String(req.header('x-internal-secret') || '');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(secret || '', 'utf8');
  if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError('UNAUTHORIZED', 'invalid internal secret', 401);
  }
}

function newWorkerId(): string {
  return `W-${crypto.randomBytes(12).toString('hex')}`;
}

router.post('/internal/identity/provision', async (req: any, res: any, next: any) => {
  try {
    checkSecret(req);
    const body = Body.parse(req.body);

    const result = await withTenantClient(body.tenant_id, async (client: any) => {
      const registry = await client.query(
        'select status from tenant_registry where tenant_id = $1',
        [body.tenant_id],
      );
      if (!registry.rows[0] || registry.rows[0].status !== 'active') {
        throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${body.tenant_id}`, 422);
      }

      const existing = await client.query(
        `select external_user_id, worker_ref, tenant_id,
                energy_user_id, energy_tenant_id
           from identity_provision
          where idempotency_key = $1`,
        [body.idempotency_key],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].tenant_id !== body.tenant_id) {
          throw new AppError('IDEMPOTENCY_CONFLICT', 'idempotency key belongs to another tenant', 409);
        }
        if (
          (existing.rows[0].energy_user_id && existing.rows[0].energy_user_id !== body.energy_user_id)
          || (existing.rows[0].energy_tenant_id && existing.rows[0].energy_tenant_id !== body.energy_tenant_id)
        ) {
          throw new AppError('IDEMPOTENCY_CONFLICT', 'idempotency key belongs to another platform identity', 409);
        }
        if (!existing.rows[0].energy_user_id || !existing.rows[0].energy_tenant_id) {
          await client.query(
            `update identity_provision
                set energy_user_id = $2,
                    energy_tenant_id = $3,
                    updated_at = now()
              where idempotency_key = $1`,
            [body.idempotency_key, body.energy_user_id, body.energy_tenant_id],
          );
        }
        return {
          external_user_id: existing.rows[0].external_user_id,
          worker_ref: existing.rows[0].worker_ref,
        };
      }

      let account = (await client.query(
        `select id, role, active
           from account_user
          where tenant_id = $1 and username = $2`,
        [body.tenant_id, body.phone],
      )).rows[0] ?? null;

      if (account && !account.active) {
        throw new AppError('ACCOUNT_DISABLED', 'youfu account exists but disabled', 409);
      }
      if (!account) {
        const inserted = await client.query(
          `insert into account_user
             (tenant_id, username, password_hash, display_name, role, active)
           values ($1, $2, $3, $4, $5, true)
           returning id, role, active`,
          [
            body.tenant_id,
            body.phone,
            hashPassword(crypto.randomBytes(18).toString('base64url')),
            body.name,
            body.role,
          ],
        );
        account = inserted.rows[0];
      }

      let workerRef: string | null = null;
      if (body.worker_required) {
        if (body.worker_ref) {
          const worker = (await client.query(
            `select id, account_id, active
               from worker
              where tenant_id = $1 and id = $2
              for update`,
            [body.tenant_id, body.worker_ref],
          )).rows[0] ?? null;
          if (worker) {
            if (worker.account_id && worker.account_id !== account.id) {
              throw new AppError('WORKER_CONFLICT', 'worker already bound to another account', 409);
            }
            await client.query(
              `update worker
                  set account_id = $3,
                      phone = COALESCE(phone, $4),
                      active = true
                where tenant_id = $1 and id = $2`,
              [body.tenant_id, body.worker_ref, account.id, body.phone],
            );
            workerRef = body.worker_ref;
          } else {
            try {
              await client.query(
                `insert into worker
                   (id, tenant_id, name, skill_tags, load, active, phone, account_id)
                 values ($1, $2, $3, '{}', 0, true, $4, $5)`,
                [body.worker_ref, body.tenant_id, body.name, body.phone, account.id],
              );
              workerRef = body.worker_ref;
            } catch (e: any) {
              if (e?.code === '23505') {
                throw new AppError('WORKER_CONFLICT', 'worker_ref already exists in another tenant', 409);
              }
              throw e;
            }
          }
        } else {
          const existingWorker = (await client.query(
            `select id
               from worker
              where tenant_id = $1 and account_id = $2 and active = true
              limit 1`,
            [body.tenant_id, account.id],
          )).rows[0] ?? null;
          if (existingWorker) {
            workerRef = existingWorker.id;
          } else {
            workerRef = newWorkerId();
            await client.query(
              `insert into worker
                 (id, tenant_id, name, skill_tags, load, active, phone, account_id)
               values ($1, $2, $3, '{}', 0, true, $4, $5)`,
              [workerRef, body.tenant_id, body.name, body.phone, account.id],
            );
          }
        }
      }

      try {
        await client.query(
          `insert into identity_provision
             (idempotency_key, tenant_id, external_user_id, worker_ref, request_id,
              energy_user_id, energy_tenant_id)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            body.idempotency_key, body.tenant_id, account.id, workerRef, body.request_id,
            body.energy_user_id, body.energy_tenant_id,
          ],
        );
      } catch (e: any) {
        if (e?.code === '23505') {
          const raced = (await client.query(
            `select external_user_id, worker_ref, tenant_id, energy_user_id, energy_tenant_id
               from identity_provision
              where idempotency_key = $1`,
            [body.idempotency_key],
          )).rows[0];
          if (!raced || raced.tenant_id !== body.tenant_id) {
            throw new AppError('IDEMPOTENCY_CONFLICT', 'idempotency key conflict', 409);
          }
          return {
            external_user_id: raced.external_user_id,
            worker_ref: raced.worker_ref,
          };
        }
        throw e;
      }

      return {
        external_user_id: account.id,
        worker_ref: workerRef,
      };
    }, { system: true });

    res.json({
      ok: true,
      external_user_id: result.external_user_id,
      worker_ref: result.worker_ref,
      status: 'active',
    });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return next(new AppError('BAD_REQUEST', e.issues.map((i) => i.message).join(';'), 400));
    }
    next(e);
  }
});

export default router;
