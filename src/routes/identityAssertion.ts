// 优服家 → 能源身份断言（P1）。
// 小程序已登录优服家；本端点用当前 youfu JWT 换一个短时 HMAC assertion，
// 能源 /auth/exchange 验签 + 消费 jti 后签发能源 tenant token。
import { Router } from 'express';
import crypto from 'node:crypto';
import { AppError } from '../middleware/error.js';

const router = Router();

const TTL_SECONDS = 120;

function signAssertion(secret: string, payload: Record<string, unknown>): string {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return `${raw.toString('base64url')}.${sig}`;
}

router.post('/internal/identity/assertion', (req: any, res: any, next: any) => {
  try {
    const secret = process.env.YOUFU_IDENTITY_SECRET;
    if (!secret) {
      throw new AppError('IDENTITY_SECRET_MISSING', 'YOUFU_IDENTITY_SECRET 未配置（fail-closed）', 500);
    }
    const auth = res.locals.auth;
    if (!auth?.tenantId || !auth?.userId) {
      throw new AppError('UNAUTHORIZED', '缺少登录身份', 401);
    }
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      source_system: 'youfu',
      external_tenant_id: auth.tenantId,
      external_user_id: auth.userId,
      username: auth.username ?? null,
      role: auth.role ?? null,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + TTL_SECONDS,
    };
    res.json({
      ok: true,
      assertion: signAssertion(secret, payload),
      expires_at: new Date((now + TTL_SECONDS) * 1000).toISOString(),
    });
  } catch (e) {
    next(e);
  }
});

export default router;
