// 平台 IAM access token -> 优服家 app token。
// 公开入口（不经过租户 JWT），只接受 RS256 平台 token + identity_provision 映射。
import { Router } from 'express';
import { z } from 'zod';
import pool, { withTenantClient } from '../db/pool.js';
import { toPublic, signLoginToken, type AccountRole } from '../account.js';
import { resolveJwtSecret } from '../middleware/auth.js';
import { listPerms } from '../middleware/role.js';
import { AppError } from '../middleware/error.js';
import { PlatformTokenError, verifyPlatformAccessToken } from '../repo/platformToken.js';

const router = Router();

const Body = z.object({
  platform_access_token: z.string().min(20).max(4096),
}).strict();

router.post('/auth/platform-exchange', async (req: any, res: any, next: any) => {
  try {
    const body = Body.parse(req.body);

    let claims;
    try {
      claims = await verifyPlatformAccessToken(body.platform_access_token);
    } catch (e) {
      if (e instanceof PlatformTokenError) {
        return res.status(401).json({
          ok: false,
          code: 'PLATFORM_TOKEN_INVALID',
          message: e.message,
        });
      }
      throw e;
    }

    const mapped = await pool.query(
      'select identity_provision_lookup($1, $2) as result',
      [claims.tid, claims.sub],
    );
    const mapping = mapped.rows[0]?.result;
    if (!mapping || !mapping.tenant_id || !mapping.external_user_id) {
      return res.status(403).json({
        ok: false,
        code: 'IDENTITY_NOT_PROVISIONED',
        message: '平台身份尚未开通优服家应用',
      });
    }

    const tenantId = String(mapping.tenant_id);
    const userId = String(mapping.external_user_id);

    const result = await withTenantClient(tenantId, async (client: any) => {
      const registry = await client.query(
        'select status from tenant_registry where tenant_id = $1',
        [tenantId],
      );
      if (!registry.rows[0] || registry.rows[0].status !== 'active') {
        throw new AppError('TENANT_NOT_FOUND', `youfu tenant not active: ${tenantId}`, 403);
      }
      const user = (await client.query(
        `select id, tenant_id, username, password_hash, display_name, role, active,
                wx_openid, phone, token_version
           from account_user
          where tenant_id = $1 and id = $2`,
        [tenantId, userId],
      )).rows[0];
      if (!user || !user.active) {
        throw new AppError('ACCOUNT_DISABLED', 'youfu account not found or disabled', 403);
      }
      const permissions = await listPerms(
        { tenantId, requestId: '', role: user.role, authMode: 'prod' } as any,
        client,
      );
      return { user, permissions };
    }, { system: true });

    const secret = resolveJwtSecret();
    if (!secret) {
      return res.status(500).json({
        ok: false,
        code: 'AUTH_CFG',
        message: 'JWT_SECRET not configured on server',
      });
    }
    const token = signLoginToken({
      sub: result.user.id,
      tid: tenantId,
      role: result.user.role as AccountRole,
      username: result.user.username,
      tokenVersion: Number(result.user.token_version ?? 0),
    }, secret);

    res.json({
      ok: true,
      code: 0,
      token,
      user: toPublic(result.user),
      permissions: result.permissions,
    });
  } catch (e) {
    if (e instanceof z.ZodError) {
      return next(new AppError('BAD_REQUEST', e.issues.map((i) => i.message).join(';'), 400));
    }
    next(e);
  }
});

export default router;
