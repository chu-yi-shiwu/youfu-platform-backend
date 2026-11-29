// uat-asset-permissions-r1115.mjs — 资产执行权限 + 500 条批扫真实 PG UAT
//
// 安全边界：
//   - 只创建 uat-perm-<run> 租户；所有写操作都在该租户内；
//   - 结束按 tenant_id 删除全部租户数据（session_replication_role=replica 绕过 FK）；
//   - 不读取/修改 zixing-hospital 等真实租户数据。
//
// 运行（ECS，root）：
//   cd /opt/youfu/backend
//   ENV_FILE=.env PGDATABASE=youfu PILOT_API_BASE=http://127.0.0.1:4001/api/v1 \
//     /opt/node16/bin/node scripts/uat-asset-permissions-r1115.mjs
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import pg from 'pg';

const { Client } = pg;
const BASE = (process.env.PILOT_API_BASE || 'http://127.0.0.1:4001/api/v1').replace(/\/+$/, '');
const RUN = (process.env.E2E_RUN_ID || `p${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`)
  .toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
const TENANT = `uat-perm-${RUN}`;
const PASS = 'UatAsset!2026';
const UPLOAD_ROOT = process.env.UPLOAD_DIR || '/opt/youfu/uploads';

function loadEnv() {
  for (const f of [process.env.ENV_FILE || '.env']) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line.trim());
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv();

const db = new Client({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'youfu',
  user: process.env.PGUSER || 'youfu_app',
  password: process.env.PGPASSWORD,
});

function request(method, p, body, token) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const u = new URL(p.startsWith('http') ? p : BASE + p);
    const req = http.request(u, {
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', (e) => resolve({ status: 0, body: { error: e.message } }));
    if (data) req.write(data);
    req.end();
  });
}

function hashPassword(p) {
  const s = crypto.randomBytes(16);
  return `scrypt$${s.toString('hex')}$${crypto.scryptSync(p, s, 64).toString('hex')}`;
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;
const expect = (r, code) => Array.isArray(code) ? code.includes(r.status) : r.status === code;

async function tenantQuery(sql, params = []) {
  await db.query('BEGIN');
  await db.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.scope','system',true)`, [TENANT]);
  const r = await db.query(sql, params);
  await db.query('COMMIT');
  return r;
}

async function setup() {
  await db.connect();
  await db.query('BEGIN');
  await db.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.scope','system',true)`, [TENANT]);
  await db.query(`INSERT INTO tenant_registry (tenant_id,name,status) VALUES ($1,'资产权限UAT','active')`, [TENANT]);
  const dept = await db.query(
    `INSERT INTO dept (tenant_id,name,code,is_default,enabled) VALUES ($1,'资产科','ASSET',true,true) RETURNING id`,
    [TENANT],
  );
  const dept2 = await db.query(
    `INSERT INTO dept (tenant_id,name,code,is_default,enabled) VALUES ($1,'门诊科','OUTPATIENT',false,true) RETURNING id`,
    [TENANT],
  );
  const accounts = {};
  for (const [u, role] of [['perm_admin', 'admin'], ['perm_admin2', 'admin'], ['perm_operator', 'operator'], ['perm_worker', 'worker'], ['perm_worker2', 'worker'], ['perm_worker3', 'worker']]) {
    const acc = await db.query(
      `INSERT INTO account_user (tenant_id,username,password_hash,display_name,role,active)
       VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
      [TENANT, u, hashPassword(PASS), u, role],
    );
    accounts[u] = acc.rows[0].id;
    if (role === 'worker') {
      await db.query(
        `INSERT INTO worker (id,tenant_id,name,skill_tags,load,active,account_id,department_id)
         VALUES ($1,$2,'权限UAT师傅','{}'::text[],0,true,$1,$3)`,
        [acc.rows[0].id, TENANT, u === 'perm_worker3' ? dept2.rows[0].id : dept.rows[0].id],
      );
    }
  }
  await db.query(
    `INSERT INTO role_permission (tenant_id, role, perm) VALUES
       ($1,'operator','asset.scan'),
       ($1,'operator','asset.loan.execute'),
       ($1,'operator','asset.stocktake.execute'),
       ($1,'worker','asset.scan'),
       ($1,'worker','asset.stocktake.execute')`,
    [TENANT],
  );
  await db.query('COMMIT');

  const jwt = await import('../dist/middleware/auth.js');
  const now = Math.floor(Date.now() / 1000);
  const token = (u, role) => jwt.signJwt({
    sub: accounts[u], tid: TENANT, role, username: u, tv: 0,
    // 渠道契约：worker 走 mp（移动执行），其余走 pc（管理端）。
    ch: role === 'worker' ? 'mp' : 'pc',
    iat: now, exp: now + 7200,
  }, process.env.JWT_SECRET);
  return {
    admin: token('perm_admin', 'admin'),
    admin2: token('perm_admin2', 'admin'),
    operator: token('perm_operator', 'operator'),
    worker: token('perm_worker', 'worker'),
    worker2: token('perm_worker2', 'worker'),
    worker3: token('perm_worker3', 'worker'),
    workerId: accounts.perm_worker,
    deptId: dept.rows[0].id,
    dept2Id: dept2.rows[0].id,
  };
}

async function cleanup() {
  try {
    const sql = `
BEGIN;
SET LOCAL session_replication_role = replica;
DO $$ DECLARE r record; BEGIN
FOR r IN SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='tenant_id'
LOOP EXECUTE format('DELETE FROM %I WHERE tenant_id=$1', r.table_name) USING '${TENANT}'; END LOOP; END $$;
COMMIT;`;
    execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', process.env.PGDATABASE || 'youfu', '-v', 'ON_ERROR_STOP=1', '-c', sql], { stdio: 'pipe' });
    execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', process.env.PGDATABASE || 'youfu', '-v', 'ON_ERROR_STOP=1', '-c', `DELETE FROM platform_audit WHERE target_tenant='${TENANT}'`], { stdio: 'pipe' });
    rmSync(path.join(UPLOAD_ROOT, TENANT), { recursive: true, force: true });
    console.log('[uat] cleaned', TENANT);
  } catch (e) {
    console.error('[uat] cleanup failed', e.message);
  }
}

async function main() {
  const ctx = await setup();
  const created = await request('POST', '/assets', {
    name: 'UAT-权限-呼吸机', location: '3F ICU', department: 'ICU', status: 'in_use', responsible_user: '张三',
  }, ctx.admin);
  const a1 = created.body?.item;
  check('admin 建资产 A1', expect(created, 201) && !!a1?.id, `status=${created.status}`);

  const created2 = await request('POST', '/assets', {
    name: 'UAT-权限-监护仪', location: '3F ICU', department: 'ICU', status: 'standby', responsible_user: '李四',
  }, ctx.admin);
  const a2 = created2.body?.item;
  const created3 = await request('POST', '/assets', {
    name: 'UAT-权限-彩超', location: '2F 门诊', department: '门诊', status: 'in_use', responsible_user: '王五',
  }, ctx.admin);
  check('admin 建资产 A2/A3', expect(created2, 201) && expect(created3, 201), `${created2.status}/${created3.status}`);

  // 1) 盘点：worker 可扫码，不可修正/审批；admin2 审批后位置写回
  const plan = await request('POST', '/assets/stocktakes', {
    name: `UAT权限盘点-${RUN}`, scope: { type: 'department', value: 'ICU' },
  }, ctx.admin);
  const planId = plan.body?.item?.id;
  const started = planId ? await request('POST', `/assets/stocktakes/${planId}/start`, undefined, ctx.admin) : { status: 0 };
  check('admin 创建/启动盘点', expect(plan, 201) && expect(started, 200), `${plan.status}/${started.status}`);

  const scan1 = await request('POST', `/mobile/stocktakes/${planId}/scan`, { code: a1?.asset_no }, ctx.worker);
  const scan2 = await request('POST', `/mobile/stocktakes/${planId}/scan`, { code: a2?.asset_no, location: '4F ICU' }, ctx.worker);
  check('worker + asset.stocktake.execute 可扫码（移动端点）', expect(scan1, 200) && expect(scan2, 200), `${scan1.status}/${scan2.status} body=${JSON.stringify(scan1.body).slice(0, 240)}`);

  const itemId = scan1.body?.item?.id;
  const patch = await request('PATCH', `/assets/stocktakes/${planId}/items/${itemId}`, { actual_location: '3F ICU' }, ctx.worker);
  const approveByWorker = await request('POST', `/assets/stocktakes/${planId}/approve`, {}, ctx.worker);
  check('worker 不能修正/审批', expect(patch, 403) && expect(approveByWorker, 403), `${patch.status}/${approveByWorker.status}`);

  const submitted = await request('POST', `/assets/stocktakes/${planId}/submit`, {}, ctx.admin);
  const approve = await request('POST', `/assets/stocktakes/${planId}/approve`, {}, ctx.admin2);
  const a2After = await request('GET', `/assets/${a2?.id}`, undefined, ctx.admin);
  check('admin2 审批，位置差异写回', expect(submitted, 200) && expect(approve, 200) && a2After.body?.item?.location === '4F ICU', `${submitted.status}/${approve.status} loc=${a2After.body?.item?.location}`);

  // 1.1) 指定执行人：其他 worker 403，指定 worker/admin 可扫
  const assignedPlan = await request('POST', '/assets/stocktakes', {
    name: `UAT指定执行人-${RUN}`, scope: { type: 'department', value: 'ICU' },
    assigned_username: 'perm_worker',
  }, ctx.admin);
  const assignedPlanId = assignedPlan.body?.item?.id;
  await request('POST', `/assets/stocktakes/${assignedPlanId}/start`, undefined, ctx.admin);
  const clientScanId = '77777777-7777-4777-8777-777777777777';
  const otherScan = await request('POST', `/mobile/stocktakes/${assignedPlanId}/scan`, { code: a1?.asset_no }, ctx.worker2);
  const assignedScan = await request('POST', `/mobile/stocktakes/${assignedPlanId}/scan`, {
    code: a1?.asset_no, client_scan_id: clientScanId,
  }, ctx.worker);
  const assignedRetry = await request('POST', `/mobile/stocktakes/${assignedPlanId}/scan`, {
    code: a1?.asset_no, client_scan_id: clientScanId,
  }, ctx.worker);
  const adminScan = await request('POST', `/assets/stocktakes/${assignedPlanId}/scan`, { code: a1?.asset_no }, ctx.admin);
  const assignedDetail = await request('GET', `/assets/stocktakes/${assignedPlanId}`, undefined, ctx.admin);
  check('指定执行人：其他 worker 403，指定 worker/admin 200', expect(assignedPlan, 201) && expect(otherScan, 403) && expect(assignedScan, 200) && expect(adminScan, 200) && assignedDetail.body?.item?.assigned_username === 'perm_worker', `${assignedPlan.status}/${otherScan.status}/${assignedScan.status}/${adminScan.status} by=${assignedDetail.body?.item?.assigned_username}`);
  check('移动扫码 client_scan_id 幂等：重试 duplicate=true', expect(assignedRetry, 200) && assignedRetry.body?.duplicate === true, `status=${assignedRetry.status} duplicate=${assignedRetry.body?.duplicate}`);

  const w1List = await request('GET', '/mobile/stocktakes?limit=100', undefined, ctx.worker);
  const w2List = await request('GET', '/mobile/stocktakes?limit=100', undefined, ctx.worker2);
  const w1Ids = (w1List.body?.items || []).map((x) => x.id);
  const w2Ids = (w2List.body?.items || []).map((x) => x.id);
  check('移动可见性：指定执行人计划只出现在本人列表', expect(w1List, 200) && expect(w2List, 200) && w1Ids.includes(assignedPlanId) && !w2Ids.includes(assignedPlanId), `w1=${w1List.status}/${w1Ids.length} w2=${w2List.status}/${w2Ids.length}`);

  // 1.2) 指定科室：本科室 worker 可扫，其他科室 worker 403/列表不可见
  const deptPlan = await request('POST', '/assets/stocktakes', {
    name: `UAT指定科室-${RUN}`, scope: { type: 'all' },
    assigned_department_id: ctx.deptId,
  }, ctx.admin);
  const deptPlanId = deptPlan.body?.item?.id;
  await request('POST', `/assets/stocktakes/${deptPlanId}/start`, undefined, ctx.admin);
  const deptScan = await request('POST', `/mobile/stocktakes/${deptPlanId}/scan`, { code: a1?.asset_no }, ctx.worker);
  const deptOther = await request('POST', `/mobile/stocktakes/${deptPlanId}/scan`, { code: a1?.asset_no }, ctx.worker3);
  const w3List = await request('GET', '/mobile/stocktakes?limit=100', undefined, ctx.worker3);
  const w3Ids = (w3List.body?.items || []).map((x) => x.id);
  check('指定科室：本科室 worker 200，其他科室 worker 403/列表不可见', expect(deptPlan, 201) && expect(deptScan, 200) && expect(deptOther, 403) && !w3Ids.includes(deptPlanId), `${deptPlan.status}/${deptScan.status}/${deptOther.status} w3=${w3List.status}/${w3Ids.length}`);

  // 1.3) 渠道守卫：worker mp token 不能调 PC 管理面；admin pc token 不能调移动面
  const workerPc = await request('GET', '/assets/stocktakes', undefined, ctx.worker);
  const adminMobile = await request('GET', '/mobile/stocktakes', undefined, ctx.admin);
  check('渠道守卫：worker mp→PC 403，admin pc→mobile 403', expect(workerPc, 403) && expect(adminMobile, 403), `${workerPc.status}/${adminMobile.status}`);

  // 2) 借出：operator 可借出/归还；worker 无权限；调拨审批仍 admin
  const loan = await request('POST', `/assets/${a1?.id}/loan`, { borrower_name: 'UAT借用人' }, ctx.operator);
  const loanId = loan.body?.item?.id;
  const workerLoan = await request('POST', `/assets/${a1?.id}/loan`, { borrower_name: 'worker' }, ctx.worker);
  check('operator + asset.loan.execute 可借出，worker 403', expect(loan, 201) && expect(workerLoan, 403), `${loan.status}/${workerLoan.status}`);

  const returned = await request('POST', `/assets/loans/${loanId}/return`, { condition_in: '完好' }, ctx.operator);
  check('operator 可归还', expect(returned, 200), `status=${returned.status}`);

  const tr = await request('POST', `/assets/${a1?.id}/transfer`, { location: '5F ICU' }, ctx.admin);
  const trId = tr.body?.item?.id;
  const opApprove = await request('POST', `/assets/transfer-requests/${trId}/approve`, {}, ctx.operator);
  const approve2 = await request('POST', `/assets/transfer-requests/${trId}/approve`, {}, ctx.admin2);
  const receive = trId ? await request('POST', `/assets/transfer-requests/${trId}/receive`, {}, ctx.admin) : { status: 0 };
  const a1After = await request('GET', `/assets/${a1?.id}`, undefined, ctx.admin);
  check('operator 不能审批调拨；admin 审批+接收后改位置', expect(opApprove, 403) && expect(approve2, 200) && expect(receive, 200) && a1After.body?.item?.location === '5F ICU', `${opApprove.status}/${approve2.status}/${receive.status} loc=${a1After.body?.item?.location}`);

  // 3) 500 条批扫：真实 PG 性能与流水条数
  const batchPlan = await request('POST', '/assets/stocktakes', {
    name: `UAT批扫-${RUN}`, scope: { type: 'department', value: 'ICU' },
  }, ctx.admin);
  const batchPlanId = batchPlan.body?.item?.id;
  await request('POST', `/assets/stocktakes/${batchPlanId}/start`, undefined, ctx.admin);
  const items = Array.from({ length: 500 }, (_, i) => ({ epc: `UAT-EPC-${RUN}-${i}`, scan_method: 'uhf' }));
  const t0 = Date.now();
  const batch = await request('POST', `/mobile/stocktakes/${batchPlanId}/scan-batch`, { items }, ctx.worker);
  const elapsed = Date.now() - t0;
  const logs = await tenantQuery(
    `SELECT count(*)::int AS n FROM asset_stocktake_scan_log WHERE stocktake_id=$1`,
    [batchPlanId],
  );
  check('worker 500 条批扫成功且流水 500 条', expect(batch, 200) && batch.body?.results?.length === 500 && logs.rows[0].n === 500, `status=${batch.status} results=${batch.body?.results?.length} logs=${logs.rows[0]?.n} elapsed=${elapsed}ms body=${JSON.stringify(batch.body).slice(0, 200)}`);

  console.log(JSON.stringify({ tenant: TENANT, checks, batchElapsedMs: elapsed }, null, 2));
  return checks.every((c) => c.ok);
}

main()
  .then(async (ok) => { await cleanup(); await db.end(); process.exit(ok ? 0 : 1); })
  .catch(async (e) => {
    console.error('[uat] failed', e?.stack || e?.message || String(e));
    await cleanup();
    await db.end();
    process.exit(1);
  });
