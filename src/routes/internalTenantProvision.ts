// 能源平台 -> 优服家租户开通（内部服务）。
// 服务间鉴权：x-internal-secret = YOUFU_IDENTITY_SECRET（fail-closed）。
// 幂等：tenant_id 已存在且 active -> 返回 existing=true；重复调用不会复制模板。
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import pool from '../db/pool.js';
import { provisionNewTenantContent } from '../repo/tenantProvision.js';
import { recordPlatformAudit } from '../repo/platformAudit.js';
import { AppError } from '../middleware/error.js';

const router = Router();

const Body = z.object({
  request_id: z.string().min(1).max(128),
  tenant_id: z.string().regex(/^[a-z][a-z0-9_-]{2,62}$/i, 'tenant_id 须 3-63 位字母数字下划线'),
  name: z.string().trim().min(2).max(64),
  category: z.enum(['hospital', 'property', 'school', 'municipal', 'other']).default('other'),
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

router.post('/internal/tenant/provision', async (req: any, res: any, next: any) => {
  try {
    checkSecret(req);
    const body = Body.parse(req.body);

    const existing = await pool.query(
      'select status from tenant_registry where tenant_id = $1',
      [body.tenant_id],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].status !== 'active') {
        throw new AppError('TENANT_INACTIVE', 'youfu tenant is not active', 409);
      }
      return res.json({
        ok: true,
        tenant_id: body.tenant_id,
        existing: true,
        status: 'active',
      });
    }

    const client = await pool.connect();
    let provision: Awaited<ReturnType<typeof provisionNewTenantContent>> | null = null;
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO tenant_registry (tenant_id, name, category, quota, status)
         VALUES ($1, $2, $3, $4::jsonb, 'active')`,
        [body.tenant_id, body.name, body.category, JSON.stringify({ repair_daily: 500 })],
      );
      provision = await provisionNewTenantContent(client, {
        tenantId: body.tenant_id,
        name: body.name,
        sourceTenantId: 't-verification',
        category: body.category,
        actor: 'energy-iam',
      });
      await client.query('COMMIT');
    } catch (e: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      // 并发双开：唯一键冲突后按 existing 返回，不产生半成品。
      if (e?.code === '23505') {
        const again = await pool.query(
          'select status from tenant_registry where tenant_id = $1',
          [body.tenant_id],
        );
        if (again.rows[0]?.status === 'active') {
          return res.json({
            ok: true,
            tenant_id: body.tenant_id,
            existing: true,
            status: 'active',
          });
        }
      }
      throw e;
    } finally {
      client.release();
    }

    await recordPlatformAudit(pool, {
      actor: 'energy-iam',
      action: 'tenant.create',
      resource: body.tenant_id,
      targetTenant: body.tenant_id,
      payload: {
        source: 'energy-iam',
        request_id: body.request_id,
        category: body.category,
        admin_username: provision?.adminUsername,
      },
      scope: 'internalTenantProvision',
    });

    res.status(201).json({
      ok: true,
      tenant_id: body.tenant_id,
      existing: false,
      status: 'active',
      admin_username: provision?.adminUsername,
    });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return next(new AppError('BAD_REQUEST', e.issues.map((i) => i.message).join(';'), 400));
    }
    next(e);
  }
});

export default router;
