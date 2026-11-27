// 内部能力清单（P2-C6）：能源 identity 在登录/切租户时聚合优服家 modules/roles/perms。
// 服务间鉴权：x-internal-secret（fail-closed）；只读，不替代各后端授权。
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { tenantModules, userModuleKeys } from '../modules/service.js';
import { listPerms } from '../middleware/role.js';
import { AppError } from '../middleware/error.js';

const router = Router();

const Query = z.object({
  external_tenant_id: z.string().min(1).max(64),
  external_user_id: z.string().min(1).max(64),
}).strict();

router.get('/internal/capabilities', async (req: any, res: any, next: any) => {
  try {
    const secret = process.env.YOUFU_CAPABILITY_SECRET;
    const provided = String(req.header('x-internal-secret') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(secret || '', 'utf8');
    if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'invalid internal secret' });
    }
    const q = Query.parse(req.query);
    const result = await withTenantClient(q.external_tenant_id, async (client: any) => {
      const registry = await client.query(
        'select status from tenant_registry where tenant_id = $1',
        [q.external_tenant_id],
      );
      if (!registry.rows[0] || registry.rows[0].status !== 'active') {
        throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${q.external_tenant_id}`, 422);
      }
      const user = await client.query(
        'select id, role, active from account_user where tenant_id = $1 and id = $2',
        [q.external_tenant_id, q.external_user_id],
      );
      const row = user.rows[0];
      if (!row || !row.active) {
        throw new AppError('USER_NOT_FOUND', 'account_user not found or inactive', 404);
      }
      const all = await tenantModules(client, q.external_tenant_id);
      const enabled = new Set(await userModuleKeys(client, q.external_tenant_id, row.id, row.role));
      const modules = all
        .filter((m) => enabled.has(m.key))
        .map((m) => ({ key: m.key, label: m.label, enabled: true, surface: m.surface }));
      const permissions = await listPerms(
        { tenantId: q.external_tenant_id, requestId: '', role: row.role, authMode: 'prod' } as any,
        client,
      );
      return {
        tenant_id: q.external_tenant_id,
        user_id: row.id,
        role: row.role,
        modules,
        permissions,
      };
    }, { system: true });
    res.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return next(new AppError('BAD_REQUEST', e.issues.map((i) => i.message).join(';'), 400));
    }
    next(e);
  }
});

export default router;
