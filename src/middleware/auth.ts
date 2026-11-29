// 认证/租户中间件（生产化①：AUTH_MODE=dev|prod）。
//
//  - dev  （默认）：校验 Authorization 头存在；X-Tenant-Id 缺失时落到缺省租户
//          （DEV_DEFAULT_TENANT 环境变量，未设则硬编码 `t-verification`，与种子数据对齐），
//          本地联调/前端令牌探活（只发 Bearer，不发 X-Tenant-Id）直接放行。
//  - prod ：强制校验真实 JWT（HS256，使用 Node 内置 crypto，零依赖），
//          从 token payload 取租户（tid / tenantId，缺省回退 X-Tenant-Id），
//          token 缺失/无效/过期 → 401，JWT_SECRET 未配置 → fail-closed 500。
//
//  登录源（自建账号 / 企业微信 / 微信，见生产化④待拍板项）由外部签发方生成 JWT，
//  本中间件只验不签，不臆造登录系统。
import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { AppError } from './error.js';
import pool, { withTenantClient } from '../db/pool.js';
import { runWithAuthContext } from '../db/authContext.js';
import { resolveDataScope } from './dataScope.js';

export interface AuthLocals {
  tenantId: string;
  requestId: string;
  idempotencyKey?: string;
  userId?: string;
  username?: string;
  role?: string;
  /** 115：新签发 JWT 携带；旧 token 缺省 → 不做版本回查（兼容） */
  tokenVersion?: number;
  authMode: 'dev' | 'prod';
}

declare module 'express-serve-static-core' {
  interface Locals {
    auth: AuthLocals;
  }
}

export let AUTH_MODE: 'dev' | 'prod' = 'prod';

export function resolveJwtSecret(): string | null {
  const secret = process.env.JWT_SECRET;
  if (secret) return secret;
  if (AUTH_MODE === 'dev') {
    console.warn('[auth] JWT_SECRET 未配置，dev 模式使用不安全默认密钥（仅本地调试，生产请设置）');
    return 'dev-only-insecure-secret';
  }
  return null;
}

// 默认租户（与种子数据对齐）。集中一处，避免 't-verification' 字面量散落多处（C-1）。
export const DEFAULT_TENANT_ID = 't-verification';

/**
 * F7（2026-10-19）：AUTH_MODE 改 fail-closed 默认。
 *
 * 【为什么改】此前 `process.env.AUTH_MODE ?? 'dev'`——环境变量忘配就静默降级 dev，
 * dev 模式下所有权限门恒放行（role.ts 同类问题在登录闸 D2 已修过一次：查不到登记行
 * 从 fail-open 改 fail-closed）。新环境漏一个变量 = 全系统无门禁，是埋给未来的雷。
 * 与 D2 同源纪律：**缺省必须是最安全的那一侧**。
 *
 * 【影响面】生产/ECS 的 .env 已显式 AUTH_MODE=prod（2026-10-19 只读核实），不受影响；
 * 本地联调若不配 AUTH_MODE，将从"无门禁"变为"全门禁 + 租户登记校验"——
 * 本地开发需显式 AUTH_MODE=dev（.env 或启动环境变量），dev 模式下会打警告日志。
 */
/**
 * 只有这三个值（trim + 小写后）才进 dev；**其余一律 prod**。
 * T8 回归审查（2026-10-25）改：原写法是 `(raw ?? 'prod').toLowerCase() === 'prod' ? 'prod' : 'dev'`
 * ——「非 prod 即 dev」，与 F7 的 fail-closed 纪律**正好相反**：`.env` 手写成
 * `production` / `prd` / `prod `（尾空格）/ 空串，全都静默落 dev ⇒ **全系统权限门放行**，
 * 只有一行 warn，无指标、无启动自检。dev 是**危险侧**，必须显式白名单才能进。
 */
const DEV_MODE_VALUES: ReadonlySet<string> = new Set(['dev', 'development', 'local']);

export function refreshAuthMode(): void {
  const raw = (process.env.AUTH_MODE ?? '').trim().toLowerCase();
  AUTH_MODE = DEV_MODE_VALUES.has(raw) ? 'dev' : 'prod';
  if (AUTH_MODE === 'dev' && process.env.NODE_ENV !== 'test') {
    console.warn('[auth] AUTH_MODE=dev：权限门禁全部放行（仅限本地联调，生产环境必须显式 AUTH_MODE=prod）');
  }
}

// 默认按当前环境计算一次；server.ts 在 dotenv 加载后会再次刷新
refreshAuthMode();

// 公开路径豁免（登录端点必须公开，否则永远拿不到令牌）。
// 中间件挂在 /api 下，req.path 为挂载后相对路径（如 /v1/auth/login）。
// v5.0 P0：+ /v1/auth/wx-login（微信 openid 免密登录，免登录）
// T303a：+ /v1/energy/webhook/dispatch（能源平台派单，自带 HMAC 验签）
//        + /v1/energy/token-exchange（service_key 换 worker token，自带凭证校验）
// T303b：+ /v1/energy/webhook/status-update（能源平台状态回流，同信任域 HMAC 验签）
const PUBLIC_POST_PATHS = new Set([
  '/v1/auth/login',
  '/v1/auth/wx-login',
  '/v1/auth/platform-exchange',
  // 平台管理员登录：routes/platform.ts:45 注册。原先靠下面的「endsWith('/auth/login')」后缀
  // 分支兜住，白名单化后（2026-10-26 第三个 commit）改由本集合承担。
  //
  // ⚠️ 本条目【今天不承重】——留它是为了把一层隐式耦合钉成明桩，不是为了现在：
  //    真实 HTTP 栈上 platformRouter 挂在鉴权之前（src/server.ts:147，早于 :174 apiGuard
  //    与 :175 authMiddleware），/api/v1/platform/auth/login 在 platformRouter 内部即终止，
  //    **不会流到 authMiddleware** ⇒ 本条目存在与否都不影响该路径放行。
  //    实测（engineer-3 · 2026-10-26）：删掉本条目后该路径仍放行并返回 422；
  //    同时删掉 /v1/auth/login 则立刻变 401 —— 说明白名单机制本身是活的，
  //    只有本条是冗余的。将来若有人把 platformRouter 挪到鉴权之后，
  //    本条目立即转为承重项，届时登录才不会当场挂掉。
  //
  // ⚠️ 不要把下面这条变异测试读反：src/test/auth.test.ts 的 MUT-D1
  //    「从白名单移除本条目 ⇒ 三条断言红」是**中间件契约层**变异，不是事故预告。
  //    它的正确读法是「若将来这条路径经过 authMiddleware，它必须被豁免」，
  //    **不能读成「删掉这行登录会挂」**——真实栈实测删掉它登录照样放行（见上）。
  //    误读会导致下一个人为了「不弄挂登录」而不敢动这行，与保留它的初衷正好相反。
  '/v1/platform/auth/login',
  '/v1/invites/redeem', // 八件增量 BE-1：邀请码公开激活（扫码/手输码建号，loginRateLimit 保护）
  '/v1/energy/webhook/dispatch',
  '/v1/energy/token-exchange',
  '/v1/energy/webhook/status-update',
]);
// 🔒 P1 修复（2026-10-26，三个 commit 的最终形态）：**只按精确成员判定公开路径，不再看 URL 后缀。**
//   至此为止的全部绕过形态（查询串 / fragment / 点段 / 纯文本后缀 / 任意叠加组合）一次性消失，
//   因为判定根本不再读取 originalUrl —— 这是治本，不是给同一个洞叠第三块补丁。
//   —— 历史（保留以防有人想把后缀判定加回来）——
//   ① 原文 isPublicPath 用 (req.originalUrl ?? '').endsWith('/auth/login')，而 Express 的
//      req.originalUrl **包含查询串** ⇒ POST /api/v1/<任意受保护路径>?x=/auth/login 命中该分支 ⇒
//      authMiddleware:236 直接 next()，整段鉴权被跳过。端到端实测：AUTH_MODE=prod、无凭据情况下
//      受保护路由 HTTP 200 直达，且 res.locals.auth === undefined（'/auth/wx-login' 同样可利用）。
//      第一个 commit（cb6453c）的修法是先按 RFC 去掉 ?query 与 #fragment，只留 pathname。
//   ② 仅去查询串不足以收口：/v1/x/../auth/login、/v1/foo/bar/auth/login 等仍能靠纯字符串后缀
//      命中豁免。第二个 commit（cb97564）加了 removeDotSegments 做路径标准化，只堵住含点段那一类。
//      今天不可达的实测证据：
//        POST /api/v1/accounts/../auth/login → 鉴权被跳过，但路由层 404 NO_ROUTE（无处理器可达）；
//        POST /api/v1/foo/bar/auth/login    → apiGuard 先 404 NOT_FOUND（未知首段）。
//      仍然收口的理由：不可达靠的是『今天没有匹配得上这条 URL 的路由』这一隐式耦合，
//      将来谁加一条能把该形态吃进去的路由（或某个中间件先做了规范化），它立刻变成可达的真正绕过。
//   ③ 本 commit 直接取消后缀判定：先把 /v1/platform/auth/login 显式补进上面的 PUBLIC_POST_PATHS
//      （已复核全仓仅 3 处登录注册点：routes/auth.ts:50 /auth/login、routes/auth.ts:255 /auth/wx-login、
//      routes/platform.ts:45 /auth/login；platform 下**没有** /auth/wx-login，无第四处），
//      再把 isPublicPath 退化为纯集合查表。后缀分支失效后 removeDotSegments 随之无用，一并移除。
//   ⚠️ 新增登录端点必须同步登记到 PUBLIC_POST_PATHS，否则登录会在第一跳就被 401 挡掉。
function isPublicPath(req: Request): boolean {
  return req.method === 'POST' && PUBLIC_POST_PATHS.has(req.path);
}

function parseBearer(auth: string | undefined): string | null {
  if (!auth) return null;
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1] : null;
}

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/**
 * 签发 JWT（HS256）。仅供本地测试与未来登录接口参考；
 * 生产环境 JWT 由外部登录系统签发，后端只验不签。
 */
export function signJwt(payload: Record<string, unknown>, secret: string): string {
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const body = b64url(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/**
 * 零依赖 HS256 验证（Node crypto）。
 * 返回 payload 或 null（结构错 / 签名不符 / 已过期）。
 */
export function verifyJwt(token: string, secret: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const exp = payload.exp;
  if (typeof exp === 'number' && exp * 1000 < Date.now()) return null;
  return payload;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

// ---- 八件 QA P3 修复：suspended/pending 租户「已签发 JWT」的在途拦截 ----
// 登录(auth.ts)与 redeem(invite.ts)已拒非 active 租户，但已发 token 在有效期内仍全端点畅通
// （生产实勘：demo_tenant suspended，account_user 零用户——当前无实际在途 token，属增量加固）。
// 实现：authMiddleware 内（仅 prod）校验 tenant_registry.status，60s 内存缓存——
// 每租户至多 60s 一次查库，热路径近零开销。诚实边界：
//   ①停用生效延迟 ≤60s（缓存窗口）；②registry 无记录放行（与 redeem/login 同口径，
//   兼容存量租户 registry 落库前的过渡窗口）。
const TENANT_STATUS_TTL_MS = 60_000;
const tenantStatusCache = new Map<string, { status: string; at: number }>();

// 仅供测试清空状态缓存（不用于生产）
export function __clearTenantStatusCacheForTest(): void {
  tenantStatusCache.clear();
}

export async function assertTenantActive(tenantId: string): Promise<void> {
  const cached = tenantStatusCache.get(tenantId);
  let status: string | undefined = cached?.status;
  if (!cached || Date.now() - cached.at >= TENANT_STATUS_TTL_MS) {
    const r = await pool.query(`SELECT status FROM tenant_registry WHERE tenant_id = $1`, [tenantId]);
    status = (r.rows[0] as { status?: string } | undefined)?.status;
    if (status) tenantStatusCache.set(tenantId, { status, at: Date.now() });
  }
  if (status === 'suspended') {
    throw new AppError('TENANT_SUSPENDED', '机构已被平台停用，如有疑问请联系平台管理员', 403);
  }
  if (status === 'pending') {
    throw new AppError('TENANT_PENDING', '机构尚未激活，请在平台审批开通后使用', 403);
  }
}

/**
 * C-3：统一身份解析纯函数（替代 authMiddleware 内 dev/prod 两条重复分支）。
 * 主流程只调一次；返回成功 AuthLocals 或结构化失败（status/code/message），由调用方转 HTTP。
 * 行为与原内联实现逐字节等价（prod：缺 bearer→401 / 缺密钥→500 / 无效令牌→401 / 缺租户→401；
 * dev：缺 Authorization 头→401，否则落到缺省租户 + X-Role??'admin'）。
 */
type IdentityResult =
  | { ok: true; auth: AuthLocals }
  | { ok: false; status: number; code: string; message: string };

export function resolveIdentity(req: Request): IdentityResult {
  const authorization = req.header('Authorization');
  const bearer = parseBearer(authorization);
  const requestId = req.header('X-Request-Id') ?? crypto.randomUUID();
  const idempotencyKey = req.header('Idempotency-Key') ?? undefined;

  if (AUTH_MODE === 'prod') {
    if (!bearer) {
      return { ok: false, status: 401, code: 'AUTH_001', message: 'missing Authorization bearer token' };
    }
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return { ok: false, status: 500, code: 'AUTH_CFG', message: 'JWT_SECRET not configured on server' };
    }
    const payload = verifyJwt(bearer, secret);
    if (!payload) {
      return { ok: false, status: 401, code: 'AUTH_002', message: 'invalid or expired token' };
    }
    // 审查修复 #735-MEDIUM（根因）：prod 下租户只取自签名 JWT（tid/tenantId），
    // 不接受客户端可伪造的 X-Tenant-Id 头兜底，防越权 / 路径穿越写任意租户目录。
    const tenantId = str(payload.tid) ?? str(payload.tenantId);
    if (!tenantId) {
      return { ok: false, status: 401, code: 'TENANT_001', message: 'missing tenant (token has no tid/tenantId)' };
    }
    return {
      ok: true,
      auth: {
        tenantId,
        requestId,
        idempotencyKey,
        userId: str(payload.sub) ?? str(payload.uid),
        username: str(payload.username) ?? undefined,
        role: str(payload.role) ?? undefined,
        tokenVersion: typeof payload.tv === 'number' ? payload.tv : undefined,
        authMode: 'prod',
      },
    };
  }

  // dev 模式（默认）：仅校验头存在性，Bearer dev 放行（维持 M1 联调兼容）
  if (!authorization) {
    return { ok: false, status: 401, code: 'AUTH_001', message: 'missing Authorization header' };
  }
  // 前端 Login 仅发 Bearer token、不发 X-Tenant-Id（见 client.ts）。
  // pilot 阶段缺省落到种子租户，避免 401；可用 DEV_DEFAULT_TENANT 环境变量覆盖。
  const tenantId = req.header('X-Tenant-Id') ?? process.env.DEV_DEFAULT_TENANT ?? DEFAULT_TENANT_ID;
  return {
    ok: true,
    auth: {
      tenantId,
      requestId,
      idempotencyKey,
      role: req.header('X-Role') ?? 'admin',
      authMode: 'dev',
    },
  };
}

export function authMiddleware(req: Request, res: Response, next: NextFunction) {
  // 公开路径（登录/公开报修）直接放行，不进入任何鉴权分支。
  // 这些路径没有 auth context，调用 withTenantClient 时必须显式 { system: true }；
  // 连接层不会默认放行，避免“忘了设上下文 = 看全租户”。
  if (isPublicPath(req)) return next();

  const result = resolveIdentity(req);
  if (!result.ok) {
    return res.status(result.status).json({ ok: false, code: result.code, message: result.message });
  }
  // P0-12：与 accessLogMiddleware 共享 request_id。accessLog 在 body parser 之前生成/沿用
  // X-Request-Id；这里必须回填，否则同一请求会出现「访问日志一个 id、业务日志另一个 id」。
  const sharedRequestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;
  const auth = sharedRequestId ? { ...result.auth, requestId: sharedRequestId } : result.auth;
  res.locals.auth = auth;

  // 请求级 auth scope：RLS 在连接层读取，不靠每个路由自己写 if。
  const ctx = {
    userId: auth.userId,
    role: auth.role,
    scope: resolveDataScope(auth.role),
  };

  return runWithAuthContext(ctx, () => {
    // P3 守卫：prod 下校验租户 registry 状态（60s 缓存）；dev 联调放行以免干扰本地测试
    if (AUTH_MODE !== 'prod') return next();
    const proceed = () => assertTenantActive(auth.tenantId).then(() => next()).catch(next);

    // 115：新 token 带 tv → 回查账号当前 token_version / active。
    // 旧 token 没有 tv → 跳过，保持兼容（等 TTL 自然过期）。
    if (!auth.userId || auth.tokenVersion === undefined) return proceed();
    return withTenantClient(
      auth.tenantId,
      async (client) => {
        const r = await client.query<{ token_version: number; active: boolean }>(
          'SELECT token_version, active FROM account_user WHERE tenant_id=$1 AND id=$2 LIMIT 1',
          [auth.tenantId, auth.userId],
        );
        return r.rows[0] ?? null;
      },
      { system: true },
    )
      .then((row) => {
        if (!row || !row.active || Number(row.token_version) !== auth.tokenVersion) {
          res.status(401).json({
            ok: false,
            code: 'AUTH_004',
            message: '账号信息已变更，请重新登录',
          });
          return;
        }
        return proceed();
      })
      .catch(next);
  });
}

/**
 * S-2：登录速率限制（内存滑动窗口，单进程部署足够）。
 * 仅 prod 生效；dev 放行以免干扰本地联调。
 */
// 登录限流计数（内存）。上限保护防长期运行内存无限增长（🔴 审查修复 F-D2）。
export const loginAttempts = new Map<string, number[]>();
let MAX_LOGIN_IP_ENTRIES = 100_000;
// 仅供测试注入极小上限以锁定驱逐逻辑；生产默认值不变
export function __setLoginIpCapForTest(n: number): void {
  MAX_LOGIN_IP_ENTRIES = n;
}
// 仅供测试切换认证模式以锁定限流/鉴权分支（不用于生产）。
export function __setAuthModeForTest(mode: 'dev' | 'prod'): void {
  AUTH_MODE = mode;
}
/**
 * F7 配套（2026-10-19）：限流器在测试跑法下默认 inert。
 * 【为什么】AUTH_MODE 改 fail-closed 缺省后，限流器从"dev 缺省跳过"变为恒生效；
 *   存量全量绿一直隐式依赖"dev 缺省 = 限流器不跑"——测试文件内累计的模拟登录
 *   （worker-sim/admin-sim/repair-report 等）会触发 429 误伤（单跑不炸、全量炸）。
 *   测试要的不是"限流器永远不跑"，而是"不被自己的调用量误伤"：默认 inert，
 *   需要锁定限流/驱逐逻辑的测试（securityFixes F-D2）显式打开。
 * 生产/预发（NODE_ENV 非 test）恒真，不受影响。
 */
let rateLimitEnabled = process.env.NODE_ENV !== 'test';
export function __setRateLimitEnabledForTest(on: boolean): void {
  rateLimitEnabled = on;
}
export function loginRateLimit(max = 10, windowMs = 60_000) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (AUTH_MODE !== 'prod' || !rateLimitEnabled) return next();
    const ip = (req.ip || req.socket.remoteAddress || 'unknown') as string;
    const now = Date.now();
    const arr = (loginAttempts.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      return res.status(429).json({ ok: false, code: 'RATE_001', message: 'too many login attempts, please slow down' });
    }
    arr.push(now);
    loginAttempts.set(ip, arr);
    // 内存上限保护：超限时先清理窗口外过期项；仍超则减半（避免 Map 随独立 IP 数无限增长）
    if (loginAttempts.size > MAX_LOGIN_IP_ENTRIES) {
      const cutoff = now - windowMs;
      for (const [k, v] of loginAttempts) {
        if (v.length === 0 || v[v.length - 1] < cutoff) loginAttempts.delete(k);
      }
      if (loginAttempts.size > MAX_LOGIN_IP_ENTRIES) {
        const keys = [...loginAttempts.keys()];
        for (const k of keys.slice(0, keys.length >> 1)) loginAttempts.delete(k);
      }
    }
    next();
  };
}

/**
 * 八件增量 BE-2：试用申请 IP 限流（内存滑动窗口，复用 loginRateLimit 同款模式）。
 * 同 IP 5 次/天；仅 prod 生效；dev 放行以免干扰本地联调与测试。
 * 手机号维度 24h×1 由查库判定（trial_applications 索引 idx_trial_apps_phone），不在此层。
 */
const trialIpAttempts = new Map<string, number[]>();
export function trialRateLimit(max = 5, windowMs = 24 * 3600 * 1000) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (AUTH_MODE !== 'prod' || !rateLimitEnabled) return next();
    const ip = (req.ip || req.socket.remoteAddress || 'unknown') as string;
    const now = Date.now();
    const arr = (trialIpAttempts.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      return res.status(429).json({ ok: false, code: 'RATE_TRIAL', message: '试用申请过于频繁，请明天再试' });
    }
    arr.push(now);
    trialIpAttempts.set(ip, arr);
    // 内存上限保护：与 loginRateLimit 同款清理/减半策略
    if (trialIpAttempts.size > MAX_LOGIN_IP_ENTRIES) {
      const cutoff = now - windowMs;
      for (const [k, v] of trialIpAttempts) {
        if (v.length === 0 || v[v.length - 1] < cutoff) trialIpAttempts.delete(k);
      }
      if (trialIpAttempts.size > MAX_LOGIN_IP_ENTRIES) {
        const keys = [...trialIpAttempts.keys()];
        for (const k of keys.slice(0, keys.length >> 1)) trialIpAttempts.delete(k);
      }
    }
    next();
  };
}

/**
 * 🔒【已删除 · T8 回归审查 E 批（2026-10-26）】`requireRole(auth, ...roles)` 已从本文件移除。
 *
 * 【为什么能删】T8 十七批收敛完成后，本函数**真实调用点归零**
 *   （全仓 grep：除定义行外只剩注释与测试 describe 标题，零 import、零调用）。
 *     · `requireConfigRole(` 74 处 → 0（第 1~15 批，共收敛 71 处）
 *     · `requireRole(`      5 处 → 0（第 16~17 批；最后一处 adminQrcode.ts 收敛到 `qrcode.generate`）
 *   ⇒ 唯一守卫 = `requirePermission(auth, client, '<权限点>')`（157 处）。
 *
 * 【为什么**必须**删，而不是留着当公共 API】留着一个零调用的「按角色名硬判」函数，
 *   下次有人加写端点时会顺手用它 ⇒ 权限又变回写死、租户不可配置，与「权限可言配置」
 *   的产品方向直接冲突。删掉是成本最低的防复发手段。
 *
 * 【决策留痕（勿复原）】本注释原文曾写「取代散落的 requireAdmin / requireConfigRole」——
 *   那是愿望不是事实（三套守卫长期并存），已在 T8 期间如实改写，随本次删除一并归档。
 */
