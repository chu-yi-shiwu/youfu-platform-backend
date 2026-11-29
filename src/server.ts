// 入口：express 装配中间件与路由，监听 PORT（默认 4001，避开 80/443）。
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { authMiddleware, refreshAuthMode, verifyJwt, AUTH_MODE } from './middleware/auth.js';
import { apiGuardMiddleware } from './middleware/apiGuard.js';// RV-001：未知 /api 路径先 404 再鉴权
import { errorMiddleware } from './middleware/error.js';
import { requestShapeMiddleware } from './middleware/requestShape.js';// 2026-11-14：重复查询参数 / NUL 字节边界拒绝
import { accessLogMiddleware } from './middleware/accessLog.js';// P0-12：结构化访问日志（request_id 贯穿）
import publicReportRouter from './routes/publicReport.js';// P1 需求侧：public 免登录报修（挂 auth 之前）
import publicAiChatRouter from './routes/publicAiChat.js';// L3 对话管家：public 免登录 AI 对话（挂 auth 之前，R36）
import wechatRouter from './routes/wechat.js';// ③ 微信 JSSDK 公开签名端点（挂 auth 之前）
import workOrderRouter from './routes/workOrder.js';
import webhookRouter from './webhook/routes.js';
import authRouter from './routes/auth.js';
import inviteRouter from './routes/invite.js';// 八件增量 BE-1：邀请码域（admin 生成/列表/作废 + 公开 redeem 激活）
import adminQrcodeRouter from './routes/adminQrcode.js';// 八件增量 BE-2：admin 机构级贴码（org 取登录租户上下文）
import configRouter from './routes/config.js';
import departmentRoutesRouter from './routes/departmentRoutes.js';
import moduleAuthRouter from './routes/moduleAuth.js';
import { requireModule } from './middleware/moduleGuard.js';// 部门路由规则（部门自动识别配置面）
import templateContributionsRouter from './routes/templateContributions.js';// UGC 模板贡献（租户侧）
import inspectionRouter from './routes/inspection.js';
import { flushWechatDeliveries } from './services/notify.js'; // R31-Q1：响应后补投递 deferred wechat
import patrolRouter from './routes/patrol.js';
import emergencyRouter from './routes/emergency.js';
import transportRouter from './routes/transport.js';
import volunteerRouter from './routes/volunteer.js';
import feedbackRouter from './routes/feedback.js';
import monitorRouter from './routes/monitor.js';
import materialRouter from './routes/material.js';
import assetRouter from './routes/asset.js';
import assetStocktakeRouter from './routes/assetStocktake.js';
import assetOpsRouter from './routes/assetOps.js';

import statsRouter from './routes/stats.js';
import optimizeRouter from './routes/optimize.js';
import processMiningRouter from './routes/processMining.js';
import autoTuneRouter from './routes/autoTune.js';
import workerRouter from './routes/worker.js';
import catalogRouter from './routes/catalog.js';
import faultCategoryRouter from './routes/faultCategory.js';
import accountsRouter from './routes/accounts.js';
import tenantInfoRouter from './routes/tenantInfo.js';
import workflowDefRouter from './routes/workflowDef.js';
import businessFlowRouter from './routes/businessFlow.js';
import aiPreviewRouter from './routes/aiPreview.js';
import basicDataRouter from './routes/basicData.js';
import adminAiChatRouter from './routes/adminAiChat.js';// 注册制批次一 卡3：管理对话（authed，admin/operator）
import llmUsageRouter from './routes/llmUsage.js';
import equipmentRouter from './routes/equipment.js';
import uploadRouter from './routes/upload.js';// B0 文件上传（H5 拍照落库）
import uploadsRouter from './routes/uploads.js';// R19-005 鉴权上传文件路由（替代零鉴权静态托管）
import settlementRouter from './routes/settlement.js';// 注册制批次三 卡4：结算三凭证（/settlements）
import acceptanceRouter from './routes/acceptance.js';// 注册制批次三 卡4：专用验收端点（/open/work_order/:id/acceptance）
import energyCollectionRouter from './routes/energyCollection.js';// T303a 能耗采集收单（能源平台 webhook + worker token + 只读列表）
import energyWorkOrdersRouter from './routes/energyWorkOrders.js';// P2-B2: 能源平台进入 work_orders 主链路
import energySettlementsRouter from './routes/energySettlements.js';// P2-C4: 能源 payer 确认结算
import internalCapabilitiesRouter from './routes/internalCapabilities.js';// P2-C6: 能源聚合优服家能力清单
import identityProvisionRouter from './routes/identityProvision.js';// P1: 能源平台 -> 优服家 app-local profile
import internalTenantProvisionRouter from './routes/internalTenantProvision.js';// P1: 能源平台 -> 优服家 tenant 开通
import platformExchangeRouter from './routes/platformExchange.js';// P1: 平台 IAM token -> 优服家 app token
import identityAssertionRouter from './routes/identityAssertion.js';// P1: 优服家→能源身份断言
import platformRouter from './routes/platform.js';// 城市级平台层（E_min）
import templateMarketRouter from './routes/templateMarket.js';// E2 模板市场（官方模板库/应用/效果）
import platformWorkflowRouter from './routes/platformWorkflow.js';// 097：平台运维代客配置流程 + 归属开关
import openApiRouter from './routes/openApi.js';// E0_open 开放 API（app_key 认证）
import metaRouter from './routes/meta.js';// #938 展示标签字典（公开端点，挂 auth 之前）
import intakeOptionsRouter from './routes/intakeOptions.js';// FE Intake 申报页配置聚合（租户级，挂 auth 之后）
import metaTenantLabelRouter from './routes/metaTenantLabel.js';// R1-B：租户覆盖字典**写**端点（必须挂 auth 之后，写侧要 res.locals.auth.tenantId）
import { startInspectionScheduler, stopInspectionScheduler } from './scheduler/inspectionScheduler.js';// G3 真 cron 调度
import { startSlaScheduler, stopSlaScheduler } from './scheduler/slaScheduler.js';// 拆雷三件套②：SLA 定时扫描+升级通知
import { startTemplateEffectsScheduler, stopTemplateEffectsScheduler } from './scheduler/templateEffectScheduler.js';// E2 效果回写 cron
import { startModelTrainScheduler, stopModelTrainScheduler } from './scheduler/modelTrainScheduler.js';// 数据飞轮：每日 03:00 全量重训
import { verifyRoleWhitelist } from './services/roleWhitelist.js';// 070 角色白名单启动自检（架构评审 R1）
import pool from './db/pool.js';// P0-8：/health/ready 探 DB + 优雅停机释放连接池

// 试点/生产：用 ENV_FILE 指定环境文件（默认 .env，production 下默认 .env.pilot），
// 同一份代码可同时跑 dev / pilot，无需改代码。
const envFile =
  process.env.ENV_FILE ?? (process.env.NODE_ENV === 'production' ? '.env.pilot' : '.env');
dotenv.config({ path: envFile });
refreshAuthMode();

// S-1 启动期断言：prod 模式必须配置 JWT_SECRET，否则拒绝启动（避免以不安全默认密钥跑生产）。
if (AUTH_MODE === 'prod' && !process.env.JWT_SECRET) {
  console.error('[fatal] AUTH_MODE=prod 但 JWT_SECRET 未配置，拒绝启动（生产中缺失密钥将导致全量 500/fail-closed）。');
  process.exit(1);
}

// S-1b 启动期断言：生产环境（NODE_ENV=production）严禁以 dev 鉴权模式启动。
// dev 模式 X-Tenant-Id / X-Role 头由客户端任意指定且 role 默认 admin——一旦误留 dev，任意人可越权任意租户。
// 与 S-1 互补：S-1 防"prod 无密钥"，本行防"生产却跑 dev"（代码默认 AUTH_MODE='dev'）。
if (process.env.NODE_ENV === 'production' && AUTH_MODE !== 'prod') {
  console.error('[fatal] NODE_ENV=production 但 AUTH_MODE!==prod，拒绝启动（dev 模式公开可越权，禁止用于生产）。');
  process.exit(1);
}

const app = express();
// 【M0-3 修复】生产经 Nginx 反向代理，trust proxy 固定只信最近 1 跳。
// 原 TRUST_PROXY==='1' 时设 true（信任全部跳），XFF 最左侧 IP 可被客户端伪造，
// 导致限流/审计按伪造 IP 维度失效（R1-004 观察项的根因之一）。固定 1 跳 = 仅采信
// Nginx 追加的那一跳，客户端自带的 XFF 伪造段被忽略。恒定生效，去掉环境开关以防误配漏开。
app.set('trust proxy', 1);
// 【2026-11-08 试点实锤】API 不允许浏览器缓存 / ETag 304：
//   Express 默认给 JSON 响应打 ETag，浏览器二次打开会带 If-None-Match 收到 304；
//   axios 默认 validateStatus 只认 2xx，304 被当成失败 → 工作台/列表数据变「—」。
//   业务数据本来就要求实时，API 统一 no-store，并关闭全局 ETag 生成。
app.set('etag', false);
app.use('/api/', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  // 安全基线：API 响应一律禁止 MIME 嗅探（与 /uploads 的 nosniff 同口径）。
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
// P0-12（2026-11-07）：结构化访问日志。放在 body parser 之前，保证「JSON 解析失败 400」
// 也有 request_id 与耗时；健康探针在中间件内部跳过。
app.use(accessLogMiddleware);
// B0：放宽 JSON body 上限到 10MB（base64 上传图片可能较大）；其余路由均为小 JSON，无影响。
// T303a：verify 钩子捕获原始字节 → /energy/webhook/dispatch 对 raw body 做 HMAC 验签
//（JSON 重序列化不稳定，签名域必须是原始字节；仅捕获不改动解析行为）。
app.use(express.json({ limit: '30mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));

// S-4 显式 CORS 策略：仅放行配置的来源（默认生产域名），禁用通配 *，凭据跨域拒绝。
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? 'https://youfu.banerz.cn')
  .split(',').map((s) => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.header('Origin');
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Tenant-Id,X-Role,X-Request-Id,Idempotency-Key');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// A-1：看板/管理页鉴权（仅 prod）。Accept Bearer 头或登录时种下的 youfu_dash cookie（sameSite，随同域导航自动携带）。
// 底层 /api 数据本就受 JWT 保护；此处再对"页面外壳"加一层，避免未登录即可探得管理界面。
function requireDashboardAuth(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) {
  if (AUTH_MODE !== 'prod') return next();
  const auth = req.header('Authorization');
  const bearer = auth ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
  let token: string | null = bearer ? bearer[1] : null;
  if (!token) {
    const cookie = req.headers.cookie ?? '';
    const m = /(?:^|;\s*)youfu_dash=([^;]+)/.exec(cookie);
    token = m ? decodeURIComponent(m[1]) : null;
  }
  if (!token) return res.status(401).json({ ok: false, code: 'DASH_AUTH', message: 'unauthorized dashboard access' });
  const secret = process.env.JWT_SECRET;
  if (!secret) return res.status(500).json({ ok: false, code: 'AUTH_CFG', message: 'JWT_SECRET not configured' });
  if (!verifyJwt(token, secret)) return res.status(401).json({ ok: false, code: 'DASH_AUTH', message: 'invalid token' });
  return next();
}

// 健康检查（不含 DB，永远 200）—— liveness 语义：进程活着就算 up。
// 注意：它**不**代表能服务业务请求。DB 挂掉时本端点仍 200，因此不能作为唯一探针。
app.get('/health', (_req, res) => {
  res.json({ ok: true, status: 'up' });
});

// 就绪检查（P0-8，2026-11-04）—— readiness 语义：DB 可用才 200，否则 503。
// 修复「DB 已不可用，负载均衡/编排器仍把流量打进来」的假健康问题。
// 连接池 connectionTimeoutMillis=3000，DB 不可达时最多 3s 内失败，不会拖住探针。
app.get('/health/ready', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, status: 'ready', db: 'up' });
  } catch (e) {
    console.error('[health] readiness failed:', (e as Error).message);
    res.status(503).json({ ok: false, status: 'unready', db: 'down' });
  }
});

// R31-Q1：响应完成后补投递 deferred wechat 通知（insertNotification fan-out 入队的）。
// 此刻事务已提交，外部 HTTP 不再占用事务/连接；失败仅记日志，绝不阻塞响应。
app.use((req, res, next) => {
  res.on('finish', () => {
    try { flushWechatDeliveries(); } catch { /* 永不阻塞响应链 */ }
  });
  next();
});

// 请求形状守卫（2026-11-14 深度探针）：重复/嵌套查询参数与 NUL 字节统一 400。
// 必须在**所有** /api 业务路由（含免登录 public/platform/open-api）之前：
// public 路由同样会把 req.query 当标量用（`org` 重复会造成数组直达租户校验）。
// 位置在 health 之后：健康探针不受 body/query 形状逻辑影响。
app.use('/api', requestShapeMiddleware);

// 城市级平台层（E_min）：挂在租户 authMiddleware 之前（G1 平台上下文独立，
// 平台管理员与租户账号两套体系互不干扰；登录公开，其余 platformAdminAuth 保护）。
app.use('/api/v1/platform', platformRouter);
app.use('/api/v1/platform', templateMarketRouter);
app.use('/api/v1/platform', platformWorkflowRouter);

// E0_open 开放 API（第三方/上级平台/ISV 凭 app_key 调聚合）：独立于租户/平台 JWT，
// 走 openApiAuth（app_key+secret 双因子 + scopes + 调用审计）。
app.use('/api/v1/open-api', openApiRouter);

// P1 需求侧 public 报修（免登录，挂 auth 之前；org 显式指定机构 + 限流 + D3 硬拒）
app.use('/api/v1', publicReportRouter);
// T303a 能耗采集：/energy/webhook/dispatch（能源平台 HMAC 验签）、/energy/token-exchange
//（service_key）、/energy/tasks（worker token verifyJwt，prod 语义）——机器/worker 凭证
// 自治，不走租户 authMiddleware（worker token 无 users 行，挂 auth 后会被 401 挡死）。
app.use('/api/v1', energyCollectionRouter);
app.use('/api/v1', energyWorkOrdersRouter);
app.use('/api/v1', energySettlementsRouter);
app.use('/api/v1', internalCapabilitiesRouter);
app.use('/api/v1', identityProvisionRouter);
app.use('/api/v1', internalTenantProvisionRouter);
app.use('/api/v1', platformExchangeRouter);
// L3 对话管家（免登录，挂 auth 之前；org 白名单 + 限流 + I4/LLM 双开关 + consent 硬拒）
app.use('/api/v1', publicAiChatRouter);
// ③ 微信 JSSDK 签名端点（免登录，挂 auth 之前；供 H5 在微信内录音前注入 wx.config）
app.use('/api/v1/wechat', wechatRouter);
// #938 展示标签字典（免登录，挂 auth 之前；展示标签非敏感，apiGuard 白名单已登记 meta）。
// 只有平台字典 GET /meta/labels 在此；租户覆盖字典 GET /meta/labels/me 已迁到
// metaTenantLabelRouter（挂 auth 之后）——它要读 res.locals.auth.tenantId，挂这里会恒 401。
app.use('/api/v1', metaRouter);

// 认证/租户（生产化①：AUTH_MODE=dev|prod，prod 强制 JWT）：仅对 /api 生效，
// 静态首页与 SPA 路由（试点模式公开可访问，无需鉴权）。
// RV-001 修复：apiGuard 先于鉴权——未知 API 路径直接 JSON 404（语义正确），
// 已知路径才进入鉴权（fail-closed 401 语义只留给真实存在的受保护路径）。
// RV-001 修复：apiGuard 先于鉴权——未知 API 路径直接 JSON 404（语义正确），
// 已知路径才进入鉴权（fail-closed 401 语义只留给真实存在的受保护路径）。
app.use('/api', apiGuardMiddleware);
app.use('/api', authMiddleware);

// P1：优服家 JWT → 能源身份断言（必须已登录）
app.use('/api/v1', identityAssertionRouter);

// 业务路由（前缀 /api/v1，与前端/契约一致）
app.use('/api/v1', workOrderRouter);
app.use('/api/v1', webhookRouter);
app.use('/api/v1', authRouter);
app.use('/api/v1', inviteRouter);// 八件增量 BE-1：/invites（admin）+ /invites/redeem（公开豁免）
app.use('/api/v1', adminQrcodeRouter);// 八件增量 BE-2：/admin/mp-qrcode（admin，机构级贴码）
app.use('/api/v1', configRouter);
app.use('/api/v1', departmentRoutesRouter);
app.use('/api/v1', moduleAuthRouter);
app.use('/api/v1', templateContributionsRouter); // UGC 模板贡献（租户侧，requireConfigRole）
app.use('/api/v1/inspection', inspectionRouter);
app.use('/api/v1/patrol', patrolRouter);
// P2 第二刀：应急预案库 + 预警中心 / 运送轨迹
app.use('/api/v1/emergency', emergencyRouter);
app.use('/api/v1/transport', transportRouter);
app.use('/api/v1/volunteer', volunteerRouter);
app.use('/api/v1/feedback', feedbackRouter);
app.use('/api/v1/monitor', monitorRouter);
app.use('/api/v1', materialRouter);
// 盘点/标签/借还/调拨审批路由必须在 assetRouter 之前：assetRouter 末尾有 `/assets/:id`，否则会被截获。
app.use('/api/v1', assetStocktakeRouter);
app.use('/api/v1', assetOpsRouter);
app.use('/api/v1', assetRouter);
app.use('/api/v1', statsRouter); // statsRouter 内部统一挂 requireModule('analytics')
app.use('/api/v1', optimizeRouter);
app.use('/api/v1', requireModule('analytics'), processMiningRouter);
app.use('/api/v1', requireModule('optimize'), autoTuneRouter);
// ② 主数据补全：人员 / 商品目录 / 账号 三类 CRUD（dev 默认 admin 可写）
app.use('/api/v1', workerRouter);
app.use('/api/v1', catalogRouter);
app.use('/api/v1', faultCategoryRouter);
app.use('/api/v1', accountsRouter);
app.use('/api/v1', tenantInfoRouter);
app.use('/api/v1/workflow-defs', workflowDefRouter);
app.use('/api/v1', basicDataRouter);
app.use('/api/v1', intakeOptionsRouter);// FE Intake 申报页配置聚合（租户级，需登录；经 authMiddleware 得 tenantId）
// R1-B 租户覆盖字典**读+写**（GET /meta/labels/me、PUT /meta/labels/me/{scope}/{key}）：
// 必须挂在 authMiddleware **之后**——两者都要 res.locals.auth.tenantId，而 meta.ts 的
// 免鉴权挂载点（GET /meta/labels，FE/mp 启动即拉）在 auth 之前，挂那里恒 401。
app.use('/api/v1', metaTenantLabelRouter);
app.use('/api/v1', adminAiChatRouter);// 管理对话：POST /admin/ai-chat（Bearer JWT + admin/operator）
app.use('/api/v1', requireModule('equipment'), equipmentRouter);// P4 设备管理（设备 / 设备类型 / 设备厂商，主数据 CRUD，对齐 UOne C 族）
app.use('/api/v1/flow', businessFlowRouter);
app.use('/api/v1/ai', aiPreviewRouter);
app.use('/api/v1/llm', llmUsageRouter);
// B0 文件上传（H5 拍照落库）：挂在 /api/v1，自动过 authMiddleware 获得租户隔离。
app.use('/api/v1', uploadRouter);
// 注册制批次三 卡4：结算三凭证 + 专用验收端点（均挂 /api/v1，JWT 鉴权 + RLS 租户隔离）。
app.use('/api/v1', requireModule('settlement'), settlementRouter);
app.use('/api/v1', acceptanceRouter);// 移动端验收执行，不走模块门禁

// R19-005：以鉴权路由取代零鉴权 express.static（详见 routes/uploads.ts）。
// 须注册在 SPA 兜底正则之前，否则 /uploads/* 会被 index.html 兜底吞掉；URL 形态保持不变。
app.use('/uploads', uploadsRouter);

// ⑦P0 过程挖掘看板：顶层公开托管单文件 HTML（pilot 同 SPA 策略；prod 上线前应在反向代理层加鉴权）。
// 必须注册在 SERVE_STATIC 的 SPA 兜底正则之前，否则会被 index.html 兜底拦截。
app.get('/process-mining', requireDashboardAuth, (_req, res) => {
  const file = path.resolve(fileURLToPath(import.meta.url), '../../public/process-mining.html');
  if (fs.existsSync(file)) res.sendFile(file);
  else res.status(404).json({ ok: false, code: 'NO_DASHBOARD', message: 'process-mining dashboard html not found' });
});

// ⑦P1 主数据管理：顶层公开托管单文件 HTML（资产/物料配置页，复用 /process-mining 同模式）。
// 同样须注册在 SERVE_STATIC 的 SPA 兜底正则之前。
app.get('/master-data', requireDashboardAuth, (_req, res) => {
  const file = path.resolve(fileURLToPath(import.meta.url), '../../public/master-data.html');
  if (fs.existsSync(file)) res.sendFile(file);
  else res.status(404).json({ ok: false, code: 'NO_PAGE', message: 'master-data html not found' });
});

// ④ 流程自动优化管理（自动改流程开关）：顶层公开托管单文件 HTML（复用 /master-data 同模式）。
// 同样须注册在 SERVE_STATIC 的 SPA 兜底正则之前。
app.get('/workflow-admin', requireDashboardAuth, (_req, res) => {
  const file = path.resolve(fileURLToPath(import.meta.url), '../../public/workflow-admin.html');
  if (fs.existsSync(file)) res.sendFile(file);
  else res.status(404).json({ ok: false, code: 'NO_PAGE', message: 'workflow-admin html not found' });
});

// RV-001 配套：/api 终端兜底——已知区域内但未命中任何路由（如带合法 token 深路径打错）
// 统一 JSON 404，取代 Express 默认 HTML 404，保持全 API 错误形态一致。
// 位置：所有 /api 路由之后、errorMiddleware 之前；仅匹配 /api/*，不影响 SPA/静态托管。
app.use('/api', (_req, res) => {
  res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'not found' });
});

// 统一错误兜底
app.use(errorMiddleware);

// 试点/生产：单进程部署时可选托管前端 build 产物（避免额外 nginx）。
// 仅 SERVE_STATIC=1 启用；dist 默认位于 ../05_frontend/dist，可用 STATIC_DIR 覆盖。
// 绑定高端口（默认 4080）以满足"不碰 80/443"；独立子域由其上层反向代理（见 deploy/nginx-pilot.conf）负责。
if (process.env.SERVE_STATIC === '1') {
  const staticDir = process.env.STATIC_DIR
    ? path.resolve(process.env.STATIC_DIR)
    : path.resolve(fileURLToPath(import.meta.url), '../../../../05_frontend/dist');
  if (fs.existsSync(staticDir)) {
    app.use(express.static(staticDir));
    // SPA 兜底：非 /api 路由回退 index.html（保证刷新/直链不 404）
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
    console.log(`[pilot] serving frontend static from ${staticDir}`);
  } else {
    console.warn(`[pilot] SERVE_STATIC=1 but dist not found at ${staticDir}; skipping static serving`);
  }
}

const PORT = Number(process.env.PORT ?? 4001);
const SCHEDULERS_DISABLED = ['1', 'true', 'yes'].includes(
  String(process.env.DISABLE_SCHEDULERS ?? '').trim().toLowerCase(),
);
// 容器环境必须监听 0.0.0.0，否则 CloudRun 无法路由进来
const server = app.listen(PORT, '0.0.0.0', async () => {
  console.log(`youfu-backend-m1 listening on 0.0.0.0:${PORT}`);
  // 070 角色白名单启动自检（架构评审 R1）：role_permission CHECK 未放行全部 6 角色 →
  // 拒绝启动（否则新租户开通第④步写权限行必 23514 → 开通事务整体回滚）。
  // DB 不可达时不在此处炸（沿用既有行为）；自检自身异常也只记明确日志不阻断启动。
  try {
    await verifyRoleWhitelist();
  } catch (e) {
    console.error(
      `[startup] 角色白名单自检异常（不阻断启动，首个 DB 请求将自然暴露问题）：${(e as Error).stack ?? e}`,
    );
  }
  // G3 真 cron：后端进程内定时扫描到期巡检计划并自动生成实例（单进程部署，无重复触发）。
  // canary/一次性容器可用 DISABLE_SCHEDULERS=1，避免与主容器重复跑定时任务。
  if (SCHEDULERS_DISABLED) {
    console.log('[scheduler] disabled by DISABLE_SCHEDULERS');
  } else {
    startInspectionScheduler();
    // 拆雷三件套②（2026-08-31）：SLA 每 60s 扫描超时工单 → 升级 + 通知（与 /sla/scan 同一实现）。
    startSlaScheduler();
    // E2 效果回写 cron：每 60s 扫描到期（≥7 天）未回写的模板应用，自动拉取 after 指标并评分。
    startTemplateEffectsScheduler();
    // 数据飞轮：每日 03:00 低峰全量重训（model_state 持续更新，AUTO_TUNE 受控不写回）。
    startModelTrainScheduler();
  }
});

// P0-8（2026-11-04）：优雅停机。
// 此前 SIGTERM 默认直接杀进程：正在处理的请求被截断、scheduler 可能在退出过程中再开事务、
// 连接池不释放。systemd 每次部署/重启都会触发。
// 顺序：停 scheduler（不再产生新任务）→ 停止接新连接 → 等在途请求 → 释放连接池 → 退出。
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] received ${signal}; draining...`);
  // 兜底：10s 内没退干净就强制退出，避免 systemd 等到 TimeoutStopSec 才 SIGKILL。
  const force = setTimeout(() => {
    console.error('[shutdown] drain timeout (10s); forcing exit');
    process.exit(1);
  }, 10_000);
  force.unref();
  stopInspectionScheduler();
  stopSlaScheduler();
  stopTemplateEffectsScheduler();
  stopModelTrainScheduler();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Node 18+：关闭空闲 keep-alive 连接，避免 close() 被闲置连接拖住。
  server.closeIdleConnections?.();
  await closed;
  try {
    await pool.end();
  } catch (e) {
    console.error('[shutdown] pool.end failed:', (e as Error).message);
  }
  clearTimeout(force);
  console.log('[shutdown] complete');
  process.exit(0);
}
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
