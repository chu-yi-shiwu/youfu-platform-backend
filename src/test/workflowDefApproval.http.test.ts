// workflowDefApproval.http.test.ts —— 流程配置「提交→审核」一期 8 例（设计 §8 锚定清单）。
//
// harness 同 statsPerm.http.test.ts：真 authMiddleware + 真 JWT 验签（prod 模式），
// DB 连接池 mock 为「有状态内存库」——对 workflow_def / workflow_def_history / workflow_def_change
// 三张表做最小 SQL 语义仿真（INSERT/UPDATE/SELECT/DELETE + RETURNING 行为），
// 断言真实 HTTP 状态码、业务错误码与状态机不变量。
//
// 覆盖（设计 §8）：
//   ① 双权限分离：operator（租户覆盖授 workflow.edit、无 approve）可存草稿/提交，approve/reject/pending 均 403
//   ② 自审自批 403（SELF_APPROVAL）：同一账号提交后自己 approve 被拒——多 admin 租户 admin 也不例外；
//   ②b F16 单 admin 自批豁免：active admin=1 放行，selfApproved=true + platform_audit 强制留痕
//   ③ 通过后：live version 自增、GET /:entityType 立即可见新 def、history 出现 reason='approve'、change 行已删
//   ④ 驳回后：live def 与 version 均不变，草稿保留且带 reject_comment，可改再提
//   ⑤ DRAFT_STALE：提交后 live 被另一路径（rollback）推进版本，approve 返回 409
//   ⑥ 存量兼容：无 change 行的实体，GET /:entityType 与 GET /（列表）照常（零断链）
//   ⑦ rollback：有 workflow.edit 无 approve 的账号回滚 403；有 approve 的直接生效
//   ⑧ generate-from-theme/import 落草稿不落 live；enable-acceptance added=0 幂等直通
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { errorMiddleware } from '../middleware/error.js';
import { ensureAcceptanceEdges } from '../engine/acceptanceEdges.js';
import { DEFAULT_WORK_ORDER_DEF } from '../engine/stateMachine.js';

// ---- mock 掉 DB 连接池：default.query 服务 authMiddleware（tenant_registry），withTenantClient 交有状态 fake client ----
const h = vi.hoisted(() => ({
  registry: [] as Array<{ match: RegExp; rows: any[] }>,
  wfClient: null as unknown,
  reset: () => {
    h.registry.length = 0;
    h.wfClient = null;
  },
  scriptRegistry: (rows: any[]) => h.registry.push({ match: /FROM tenant_registry/, rows }),
}));

vi.mock('../db/pool.js', () => ({
  default: {
    query: async (sql: string, params: unknown[] = []) => {
      for (const s of h.registry) {
        if (s.match.test(sql)) return { rows: s.rows, rowCount: s.rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  },
  assertSafeTenantId: (t: string) => t,
  withTenantClient: async (_tenantId: string, fn: (c: unknown) => unknown) => fn(h.wfClient),
}));

import { authMiddleware, signJwt, __setAuthModeForTest, __clearTenantStatusCacheForTest } from '../middleware/auth.js';
import workflowDefRouter from '../routes/workflowDef.js';

const T = 't-wf-approval';
let server: Server;
let base = '';

function makeToken(role: string, username = `${role}-user`): string {
  return signJwt(
    { tid: T, sub: 'u-' + username, username, role, exp: Math.floor(Date.now() / 1000) + 600 },
    'test-wf-approval-secret',
  );
}

// ================= 有状态内存库（三张表最小 SQL 仿真） =================

interface WfRow {
  version: number;
  def: any;
}
interface ChangeRow {
  id: number;
  tenant_id: string;
  entity_type: string;
  def: any;
  note: string | null;
  status: string;
  base_version: number;
  rev: number; // V3-D6：草稿修订号
  created_by: string | null;
  submitted_by: string | null;
  submitted_at: string | null;
  reject_comment: string | null;
}

function makeWfDb() {
  return {
    defs: new Map<string, WfRow>(), // key: `${tenant}|${entityType}`
    history: [] as Array<{ key: string; version: number; def: any; operator: string | null; reason: string | null }>,
    changes: new Map<string, ChangeRow>(), // key: `${tenant}|${entityType}`（UNIQUE(tenant_id, entity_type)）
    permRows: [] as Array<{ perm: string }>, // requirePermission 租户覆盖行
    adminCount: 2, // F16：本租户 active admin 计数（默认 2=多 admin，自批硬禁；单 admin 场景显式改 1）
    auditLog: [] as Array<{ actor: string; action: string; resource: string; payload: any }>, // F16：platform_audit 落库留痕
  };
}
type WfDb = ReturnType<typeof makeWfDb>;
let changeSeq = 0;

function makeClient(db: WfDb, _tenant: string) {
  return {
    query: async (text: string, params: any[] = []) => {
      // requirePermission / requireAnyPermission 的租户级权限查询
      if (text.includes('FROM role_permission')) {
        return { rows: db.permRows, rowCount: db.permRows.length };
      }
      // F16：单 admin 自批豁免——活跃 admin 计数（approve 端点自批分支）
      if (text.includes('FROM account_user')) {
        return { rows: [{ c: db.adminCount }], rowCount: 1 };
      }
      // F16：强制留痕——platform_audit 同事务 INSERT
      if (text.includes('INSERT INTO platform_audit')) {
        db.auditLog.push({
          actor: params[0],
          action: params[1],
          resource: params[2],
          payload: params[4] ? JSON.parse(params[4]) : null,
        });
        return { rows: [], rowCount: 1 };
      }
      // ---- workflow_def_change（change 仓储 SQL 全集，必须先于 workflow_def 判定）----
      if (text.includes('workflow_def_change')) {
        const key = `${params[0]}|${params[1]}`;
        if (text.startsWith('INSERT INTO workflow_def_change')) {
          // upsert 草稿：params = [tenant, entity, def, note, baseVersion, createdBy(, baseRev)]
          const key = `${params[0]}|${params[1]}`;
          const prev = db.changes.get(key);
          // V3-D6 乐观锁：带 WHERE workflow_def_change.rev = $7 → 原子比对；未命中 0 行（仓储层抛 409）
          const lockRev = /WHERE workflow_def_change\.rev = \$7/.test(text) ? Number(params[6]) : null;
          if (lockRev !== null && (prev?.rev ?? 1) !== lockRev) {
            return { rows: [], rowCount: 0 };
          }
          const newRev = prev ? prev.rev + 1 : 1;
          db.changes.set(key, {
            id: prev?.id ?? ++changeSeq,
            tenant_id: params[0],
            entity_type: params[1],
            def: params[2],
            note: params[3],
            status: 'draft',
            base_version: params[4],
            rev: newRev,
            created_by: params[5],
            submitted_by: prev?.submitted_by ?? null,
            submitted_at: prev?.submitted_at ?? null,
            reject_comment: prev?.reject_comment ?? null,
          });
          return { rows: [{ rev: newRev }], rowCount: 1 };
        }
        if (text.includes("SET status = 'submitted'") || /SET status\s*=\s*'submitted'/.test(text)) {
          // 提交：params = [tenant, entity, submittedBy, baseVersion]；仅 draft 行
          const row = db.changes.get(key);
          if (!row || row.status !== 'draft') return { rows: [], rowCount: 0 };
          row.status = 'submitted';
          row.submitted_by = params[2];
          row.base_version = params[3];
          row.submitted_at = new Date().toISOString();
          return { rows: [row], rowCount: 1 };
        }
        if (/reject_comment\s*=\s*\$3/.test(text)) {
          // 驳回：params = [tenant, entity, comment]；仅 submitted 行
          const row = db.changes.get(key);
          if (!row || row.status !== 'submitted') return { rows: [], rowCount: 0 };
          row.status = 'draft';
          row.reject_comment = params[2];
          return { rows: [row], rowCount: 1 };
        }
        if (/status\s*=\s*'submitted'\s+ORDER BY/.test(text)) {
          // 在审清单
          const rows = [...db.changes.values()].filter((r) => r.tenant_id === params[0] && r.status === 'submitted');
          return { rows, rowCount: rows.length };
        }
        if (text.startsWith('SELECT * FROM workflow_def_change')) {
          const row = db.changes.get(key);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (text.startsWith('DELETE FROM workflow_def_change')) {
          db.changes.delete(key);
          return { rows: [], rowCount: 1 };
        }
      }
      // ---- workflow_def_history ----
      if (text.includes('INSERT INTO workflow_def_history')) {
        db.history.push({
          key: `${params[0]}|${params[1]}`,
          version: params[2],
          def: JSON.parse(params[3]),
          operator: params[4],
          reason: params[5],
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('FROM workflow_def_history')) {
        const key = `${params[0]}|${params[1]}`;
        let rows = db.history
          .filter((x) => x.key === key)
          .map((x) => ({ version: x.version, def: x.def, operator: x.operator, reason: x.reason, created_at: new Date().toISOString() }));
        if (text.includes('AND version = $3')) rows = rows.filter((x) => x.version === params[2]);
        return { rows, rowCount: rows.length };
      }
      // ---- workflow_def ----
      if (/^INSERT INTO workflow_def \(/.test(text)) {
        // saveWorkflowDef upsert / ensureWorkflowDef 首插：版本自增语义（首插=1）
        const key = `${params[0]}|${params[1]}`;
        const cur = db.defs.get(key);
        // T0：单语句条件更新。SQL 形如
        //   ... ON CONFLICT ... DO UPDATE SET ... WHERE ($5::int IS NULL OR workflow_def.version = $5)
        // 桩必须**如实模拟**这个 WHERE：传了 expectVersion 且与当前版本不符 ⇒ 0 行 ⇒ 上层 409 DRAFT_STALE。
        // 不模拟 ⇒ 本文件 ⑤「提交后 live 被 rollback 推进 → approve 409」就变成永远绿或永远红。
        const guarded = /WHERE\s*\(\$5::int IS NULL OR workflow_def\.version = \$5\)/.test(text);
        const expected = params[4] as number | null;
        if (guarded && typeof expected === 'number' && cur && expected !== cur.version) {
          return { rows: [], rowCount: 0 };
        }
        const defObj = typeof params[2] === 'string' ? JSON.parse(params[2]) : params[2];
        db.defs.set(key, { version: cur ? cur.version + 1 : 1, def: defObj });
        return { rows: [], rowCount: 1 };
      }
      if (/^SELECT entity_type, version, def(, updated_at)? FROM workflow_def/.test(text)) {
        // GET / 列表：返回该租户全部 def 行
        const rows = [...db.defs.entries()]
          .filter(([k]) => k.startsWith(`${params[0]}|`))
          .map(([k, v]) => ({
            entity_type: k.split('|')[1],
            version: v.version,
            def: v.def,
            updated_at: new Date().toISOString(),
          }));
        return { rows, rowCount: rows.length };
      }
      if (/^SELECT version, def FROM workflow_def /.test(text)) {
        const cur = db.defs.get(`${params[0]}|${params[1]}`);
        return { rows: cur ? [{ version: cur.version, def: cur.def }] : [], rowCount: cur ? 1 : 0 };
      }
      if (/^SELECT def FROM workflow_def /.test(text)) {
        const cur = db.defs.get(`${params[0]}|${params[1]}`);
        return { rows: cur ? [{ def: cur.def }] : [], rowCount: cur ? 1 : 0 };
      }
      if (/^SELECT version FROM workflow_def /.test(text)) {
        const cur = db.defs.get(`${params[0]}|${params[1]}`);
        return { rows: cur ? [{ version: cur.version }] : [], rowCount: cur ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

let db: WfDb;

function seedLive(entityType: string, def: any, version = 1): void {
  db.defs.set(`${T}|${entityType}`, { version, def });
}
function seedHistory(entityType: string, version: number, def: any): void {
  db.history.push({ key: `${T}|${entityType}`, version, def, operator: 'seed', reason: 'seed' });
}

// ================= 请求工具 =================

const goodDef = {
  initial: 'draft',
  states: ['draft', 'assigned', 'processing', 'completed'],
  transitions: [] as any[],
};

function draftBody(name: string, note = '测试变更') {
  return { name, note, def: JSON.parse(JSON.stringify(goodDef)) };
}

async function api(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${base}/api/v1/workflow-defs${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { ok: false, code: 'NON_JSON', message: `non-json response: ${text.slice(0, 200)}` };
  }
  return { status: r.status, json };
}

let app: express.Express;

beforeAll(async () => {
  process.env.WORKFLOW_CONFIG_OWNER = 'tenant'; // 097：本文件验证的是「归属放开」后的流程语义（审批链/乐观锁/删态硬闸）
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-wf-approval-secret';
  app = express();
  app.use(express.json());
  app.use('/api', authMiddleware); // 与生产 server.ts 同序
  app.use('/api/v1/workflow-defs', workflowDefRouter); // 与生产 server.ts:201 挂载一致
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  delete process.env.WORKFLOW_CONFIG_OWNER; // 097：环境隔离，避免污染同进程其它测试文件
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  __setAuthModeForTest('prod');
  __clearTenantStatusCacheForTest();
  h.reset();
  h.scriptRegistry([{ status: 'active' }]);
  db = makeWfDb();
  h.wfClient = makeClient(db, T);
});

afterEach(() => {
  __setAuthModeForTest('dev');
});

describe('流程配置「提交→审核」一期（设计 §8 八例）', () => {
  it('① 双权限分离：operator（租户覆盖授 workflow.edit、无 approve）可存草稿/提交，approve/reject/pending 均 403', async () => {
    db.permRows = [{ perm: 'workflow.edit' }]; // 租户级覆盖：该角色仅 edit
    const op = makeToken('operator');
    const put = await api('PUT', '/repair/draft', op, draftBody('维修流程'));
    expect(put.status).toBe(200);
    expect(put.json.draft).toBe(true);

    const submit = await api('POST', '/repair/submit', op);
    expect(submit.status).toBe(200);
    expect(submit.json.status).toBe('submitted');

    const approve = await api('POST', '/repair/approve', op);
    expect(approve.status, `期望 403，实际 ${approve.status}`).toBe(403);
    expect(approve.json.code).toBe('FORBIDDEN');
    expect(String(approve.json.message)).toContain('workflow.approve');

    const reject = await api('POST', '/repair/reject', op, { comment: 'x' });
    expect(reject.status).toBe(403);

    const pending = await api('GET', '/pending', op);
    expect(pending.status).toBe(403);
  });

  it('② 自审自批 403（SELF_APPROVAL）：admin 提交后自己 approve 被拒——多 admin 租户 admin 也不豁免', async () => {
    db.adminCount = 2; // 多 admin 租户：审批人池另有他人，维持硬禁
    const adminA = makeToken('admin', 'admin-a');
    await api('PUT', '/repair/draft', adminA, draftBody('维修流程'));
    await api('POST', '/repair/submit', adminA);
    const approve = await api('POST', '/repair/approve', adminA);
    expect(approve.status, `期望 403，实际 ${approve.status}`).toBe(403);
    expect(approve.json.code).toBe('SELF_APPROVAL');
    // live 不被自批触碰：无 change 行被消费（approve 前置校验先于 saveWorkflowDef）
    expect(db.defs.has(`${T}|repair`)).toBe(false);
    // 多 admin 硬禁路径不走豁免留痕
    expect(db.auditLog.length).toBe(0);
  });

  it('②b F16 单 admin 自批豁免：active admin=1 时自批放行，selfApproved=true + platform_audit 强制留痕', async () => {
    db.adminCount = 1; // 单 admin 租户：提交人=唯一审批人，硬禁=死锁（横切③④ 实证）
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    const adminA = makeToken('admin', 'admin-a');
    await api('PUT', '/repair/draft', adminA, draftBody('新名'));
    await api('POST', '/repair/submit', adminA);
    const approve = await api('POST', '/repair/approve', adminA);
    expect(approve.status, `期望 200，实际 ${approve.status}`).toBe(200);
    expect(approve.json.approved).toBe(true);
    expect(approve.json.selfApproved).toBe(true);

    // live 已生效 + history 快照照常（update 路径：version 1→2 + reason='approve' 快照）
    const versions = await api('GET', '/repair/versions', adminA);
    expect(versions.json.currentVersion).toBe(2);
    expect(versions.json.history[0].reason).toBe('approve');
    expect(versions.json.history[0].operator).toBe('admin-a');

    // 强制留痕：platform_audit 出现 self_approve 行，self_approved=true
    expect(db.auditLog.length).toBe(1);
    expect(db.auditLog[0].action).toBe('workflow_def.self_approve');
    expect(db.auditLog[0].actor).toBe('admin-a');
    expect(db.auditLog[0].resource).toBe('repair');
    expect(db.auditLog[0].payload?.self_approved).toBe(true);
    expect(db.auditLog[0].payload?.submitted_by).toBe('admin-a');
  });

  it('③ 通过后：live version 自增、新 def 立即可见、history 出现 reason=approve 快照、change 行已删', async () => {
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    const adminA = makeToken('admin', 'admin-a');
    const adminB = makeToken('admin', 'admin-b');
    await api('PUT', '/repair/draft', adminA, draftBody('新名'));
    await api('POST', '/repair/submit', adminA);
    const approve = await api('POST', '/repair/approve', adminB);
    expect(approve.status).toBe(200);
    expect(approve.json.approved).toBe(true);
    expect(approve.json.version).toBe('incremented');

    const live = await api('GET', '/repair', adminB);
    expect(live.status).toBe(200);
    expect(live.json.def.config.name).toBe('新名');

    const versions = await api('GET', '/repair/versions', adminB);
    expect(versions.json.currentVersion).toBe(2);
    expect(versions.json.history[0].reason).toBe('approve');
    expect(versions.json.history[0].version).toBe(1);

    const draft = await api('GET', '/repair/draft', adminB);
    expect(draft.status, 'approve 后 change 行必须已删').toBe(404);
    expect(draft.json.code).toBe('NO_DRAFT');
  });

  it('③b statePhases 变更：租户侧审批 409 PLATFORM_REVIEW_REQUIRED，live 不变', async () => {
    const live = {
      initial: 'draft',
      states: ['draft', 'done'],
      transitions: [],
      config: { statePhases: { done: 'closed' } },
    };
    seedLive('repair_phase', live);
    const adminA = makeToken('admin', 'admin-a');
    const adminB = makeToken('admin', 'admin-b');
    const next = JSON.parse(JSON.stringify(live));
    next.config.statePhases = { done: 'cancelled' };

    const put = await api('PUT', '/repair_phase/draft', adminA, { def: next });
    expect(put.status, `存草稿应 200，实际 ${put.status}`).toBe(200);
    await api('POST', '/repair_phase/submit', adminA);

    const approve = await api('POST', '/repair_phase/approve', adminB);
    expect(approve.status, `statePhases 变更应 409，实际 ${approve.status}`).toBe(409);
    expect(approve.json.code).toBe('PLATFORM_REVIEW_REQUIRED');

    const after = await api('GET', '/repair_phase', adminB);
    expect(after.json.def.config.statePhases.done).toBe('closed');
    const draft = await api('GET', '/repair_phase/draft', adminB);
    expect(draft.status).toBe(200);
    expect(draft.json.change.status).toBe('submitted');
  });

  it('③c statePhases 语义未变（仅键顺序不同）：租户侧审批仍可生效', async () => {
    const live = {
      initial: 'draft',
      states: ['draft', 'done', 'paused'],
      transitions: [],
      config: { statePhases: { paused: 'assigned', done: 'closed' } },
    };
    seedLive('repair_phase_ok', live);
    const adminA = makeToken('admin', 'admin-a');
    const adminB = makeToken('admin', 'admin-b');
    const next = JSON.parse(JSON.stringify(live));
    next.config.name = '仅改名称';
    next.config.statePhases = { done: 'closed', paused: 'assigned' };

    await api('PUT', '/repair_phase_ok/draft', adminA, { def: next });
    await api('POST', '/repair_phase_ok/submit', adminA);
    const approve = await api('POST', '/repair_phase_ok/approve', adminB);
    expect(approve.status, `statePhases 未变应 200，实际 ${approve.status}`).toBe(200);
    expect(approve.json.approved).toBe(true);
  });

  it('④ 驳回后：live def 与 version 均不变，草稿保留且带 reject_comment，可改再提', async () => {
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    const adminA = makeToken('admin', 'admin-a');
    const adminB = makeToken('admin', 'admin-b');
    await api('PUT', '/repair/draft', adminA, draftBody('改法一'));
    await api('POST', '/repair/submit', adminA);
    const reject = await api('POST', '/repair/reject', adminB, { comment: '缺少回退边，退回改' });
    expect(reject.status).toBe(200);
    expect(reject.json.rejected).toBe(true);
    expect(reject.json.status).toBe('draft');

    // live 不动
    const live = await api('GET', '/repair', adminB);
    expect(live.json.def.config.name).toBe('旧名');
    const versions = await api('GET', '/repair/versions', adminB);
    expect(versions.json.currentVersion).toBe(1);

    // 草稿保留 + 驳回意见可见
    const draft = await api('GET', '/repair/draft', adminA);
    expect(draft.status).toBe(200);
    expect(draft.json.change.status).toBe('draft');
    expect(draft.json.change.rejectComment).toBe('缺少回退边，退回改');

    // 可改再提
    await api('PUT', '/repair/draft', adminA, draftBody('改法二'));
    const resubmit = await api('POST', '/repair/submit', adminA);
    expect(resubmit.status).toBe(200);
    expect(resubmit.json.baseVersion).toBe(1);
  });

  it('⑤ DRAFT_STALE：提交后 live 被 rollback 推进版本，approve 返回 409', async () => {
    const oldDef = { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } };
    seedLive('repair', oldDef);
    seedHistory('repair', 1, oldDef);
    const adminA = makeToken('admin', 'admin-a');
    const adminB = makeToken('admin', 'admin-b');
    await api('PUT', '/repair/draft', adminA, draftBody('改法一'));
    const submit = await api('POST', '/repair/submit', adminA);
    expect(submit.json.baseVersion).toBe(1);

    // 另一路径（rollback）推进 live：1 → 2
    const rollback = await api('POST', '/repair/versions/1/rollback', adminB);
    expect(rollback.status).toBe(200);

    const approve = await api('POST', '/repair/approve', adminB);
    expect(approve.status, `期望 409，实际 ${approve.status}`).toBe(409);
    expect(approve.json.code).toBe('DRAFT_STALE');
    // live 仍是 rollback 后的版本 2，未被脏写
    const versions = await api('GET', '/repair/versions', adminB);
    expect(versions.json.currentVersion).toBe(2);
  });

  it('⑥ 存量兼容：无 change 行的实体，GET /:entityType 与 GET /（列表）照常（零断链）', async () => {
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    const admin = makeToken('admin');
    const one = await api('GET', '/repair', admin);
    expect(one.status).toBe(200);
    expect(one.json.def.config.name).toBe('旧名');
    const list = await api('GET', '/', admin);
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBe(1);
    expect(list.json.items[0].entityType).toBe('repair');
  });

  it('⑦ rollback：有 workflow.edit 无 approve 的账号回滚 403；有 approve 的直接生效', async () => {
    const oldDef = { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } };
    seedLive('repair', oldDef);
    seedHistory('repair', 1, oldDef);
    db.permRows = [{ perm: 'workflow.edit' }];
    const op = makeToken('operator');
    const denied = await api('POST', '/repair/versions/1/rollback', op);
    expect(denied.status, `期望 403，实际 ${denied.status}`).toBe(403);
    expect(String(denied.json.message)).toContain('workflow.approve');

    db.permRows = []; // admin 恒全放行
    const admin = makeToken('admin');
    const ok = await api('POST', '/repair/versions/1/rollback', admin);
    expect(ok.status).toBe(200);
    expect(ok.json.rolledBackTo).toBe(1);
    const live = await api('GET', '/repair', admin);
    expect(live.json.def.config.name).toBe('旧名');
    const versions = await api('GET', '/repair/versions', admin);
    expect(versions.json.currentVersion).toBe(2);
  });

  it('⑧ generate/import 落草稿不落 live；enable-acceptance added=0 幂等直通', async () => {
    const admin = makeToken('admin');
    // generate-from-theme：只落草稿，live 版本仍为 0
    const gen = await api('POST', '/generate-from-theme', admin, { entityType: 'inspection_task' });
    expect(gen.status).toBe(200);
    expect(gen.json.draft).toBe(true);
    const genVersions = await api('GET', '/inspection_task/versions', admin);
    expect(genVersions.json.currentVersion).toBe(0);
    const genDraft = await api('GET', '/inspection_task/draft', admin);
    expect(genDraft.status).toBe(200);
    expect(genDraft.json.change.def.config.name).toBe('巡检');

    // import：落草稿，live 不动
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    const imp = await api('POST', '/repair/import', admin, draftBody('导入名'));
    expect(imp.status).toBe(200);
    expect(imp.json.draft).toBe(true);
    const live = await api('GET', '/repair', admin);
    expect(live.json.def.config.name).toBe('旧名');

    // enable-acceptance added=0：live def 已含验收边 → 幂等直通，不产生草稿
    seedLive('work_order', ensureAcceptanceEdges(DEFAULT_WORK_ORDER_DEF).def);
    const ea = await api('POST', '/work_order/enable-acceptance', admin);
    expect(ea.status).toBe(200);
    expect(ea.json.added_count).toBe(0);
    const eaDraft = await api('GET', '/work_order/draft', admin);
    expect(eaDraft.status, 'added=0 不得产生草稿').toBe(404);
  });
});

// X-13（20260913 E-6 批次）：rollback 404 文案区分——「无历史快照」(NO_HISTORY) vs「版本不存在」(VERSION_NOT_FOUND)。
// 此前统一 `NOT_FOUND version X not found in history`，运维排障无法区分"从没过审"与"版本号填错"。
describe('X-13：rollback 404 文案区分（两例锚定）', () => {
  it('X-13① 零历史快照实体 rollback → 404 NO_HISTORY（live 存在但从未过审）', async () => {
    seedLive('repair', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } });
    // 不 seedHistory：实体无任何历史快照
    const admin = makeToken('admin');
    const r = await api('POST', '/repair/versions/1/rollback', admin);
    expect(r.status).toBe(404);
    expect(r.json.ok).toBe(false);
    expect(r.json.code).toBe('NO_HISTORY');
    expect(String(r.json.message)).toContain('无历史快照');
  });

  it('X-13② 有历史但目标版本越界 → 404 VERSION_NOT_FOUND（版本号填错场景）', async () => {
    const oldDef = { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧名' } };
    seedLive('repair', oldDef);
    seedHistory('repair', 1, oldDef);
    const admin = makeToken('admin');
    const r = await api('POST', '/repair/versions/99/rollback', admin);
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('VERSION_NOT_FOUND');
    expect(String(r.json.message)).toContain('99');
    expect(String(r.json.message)).toContain('不存在');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T3/S7 样板接入的**行为级**验收（roleCap.test.ts 只验了 hasPerm 函数，没验端点真接上了）。
// 场景：租户把 `workflow.approve@transport_task` 只授给某人 ⇒ 他批得了运送流程、批不了巡检。
// 这两条是 T3 的全部业务价值，必须走真 HTTP、真 403，不能停留在单测层面。
// ─────────────────────────────────────────────────────────────────────────────
describe('T3/S7：实例级审批权限（workflow.approve@<entityType>）端到端', () => {
  it('只授 workflow.approve@transport_task ⇒ 运送流程批得过（200），巡检流程批不过（403）', async () => {
    // 第一步：用有 workflow.edit 的账号把两个流程都提交到 submitted
    // （approve 需要对得上 live def 的 base_version，故先 seedLive，与用例③同准备手法）
    db.permRows = [{ perm: 'workflow.edit' }];
    const editor = makeToken('operator', 'op-editor');
    for (const entity of ['transport_task', 'inspection_task']) {
      seedLive(entity, { initial: 'draft', states: ['draft'], transitions: [], config: { name: `旧${entity}` } });
      const put = await api('PUT', `/${entity}/draft`, editor, draftBody(`${entity} 流程`));
      expect(put.status, `PUT /${entity}/draft`).toBe(200);
      const submit = await api('POST', `/${entity}/submit`, editor);
      expect(submit.status, `POST /${entity}/submit`).toBe(200);
    }

    // 第二步：换成只授实例级 approve 的账号（换人 ⇒ 不触发自审自批）
    db.permRows = [{ perm: 'workflow.approve@transport_task' }];
    const scoped = makeToken('operator', 'op-scoped');

    const ok = await api('POST', '/transport_task/approve', scoped);
    expect(ok.status, `期望 200，实际 ${ok.status} / ${JSON.stringify(ok.json)}`).toBe(200);

    const denied = await api('POST', '/inspection_task/approve', scoped);
    expect(denied.status, `期望 403，实际 ${denied.status}`).toBe(403);
    expect(denied.json.code).toBe('FORBIDDEN');
    // 403 消息必须带作用域，否则运维查不出"到底哪个流程批不了"
    expect(String(denied.json.message)).toContain('workflow.approve@inspection_task');
  });

  it('只授 workflow.edit@transport_task ⇒ 改运送草稿 200、改巡检草稿 403（edit 侧也要生效）', async () => {
    db.permRows = [{ perm: 'workflow.edit@transport_task' }];
    const scoped = makeToken('operator', 'op-scoped-edit');

    const ok = await api('PUT', '/transport_task/draft', scoped, draftBody('运送流程'));
    expect(ok.status, `期望 200，实际 ${ok.status} / ${JSON.stringify(ok.json)}`).toBe(200);

    const denied = await api('PUT', '/inspection_task/draft', scoped, draftBody('巡检流程'));
    expect(denied.status, `期望 403，实际 ${denied.status}`).toBe(403);
    expect(String(denied.json.message)).toContain('workflow.edit@inspection_task');
  });

  it('🟢 向后兼容：存量大租户只授全局 workflow.edit ⇒ 任意流程都改得过（行为不变）', async () => {
    db.permRows = [{ perm: 'workflow.edit' }]; // 存量形态：无 @
    const legacy = makeToken('operator', 'op-legacy-edit');
    const r = await api('PUT', '/inspection_task/draft', legacy, draftBody('巡检流程'));
    expect(r.status, `期望 200，实际 ${r.status} / ${JSON.stringify(r.json)}`).toBe(200);
  });

  it('🟢 向后兼容：存量大租户只授全局 workflow.approve ⇒ 任意流程都批得过（行为不变）', async () => {
    // seedLive 必须在 submit 之前：submit 会把当时的 live version 记成 base_version，
    // 之后才播种 ⇒ approve 判定 base_version 对不上（DRAFT_STALE），掩盖真正的权限语义。
    seedLive('inspection_task', { initial: 'draft', states: ['draft'], transitions: [], config: { name: '旧巡检' } });
    db.permRows = [{ perm: 'workflow.edit' }];
    const editor = makeToken('operator', 'op-editor');
    await api('PUT', '/inspection_task/draft', editor, draftBody('巡检流程'));
    await api('POST', '/inspection_task/submit', editor);

    db.permRows = [{ perm: 'workflow.approve' }]; // 存量形态：无 @
    const legacy = makeToken('operator', 'op-legacy');
    const r = await api('POST', '/inspection_task/approve', legacy);
    expect(r.status, `期望 200，实际 ${r.status} / ${JSON.stringify(r.json)}`).toBe(200);
  });
});
