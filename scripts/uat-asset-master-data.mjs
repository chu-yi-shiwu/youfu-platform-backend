// 资产主数据 ID 化 UAT（写操作只在 uat-asset-master-* 租户，结束清理）。
//
// 运行环境：/opt/youfu/backend（需要 dist + node_modules）
//   /opt/node16/bin/node scripts/uat-asset-master-data.mjs
// 只打本机 API，不碰真实租户写入。
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

const { Client } = pg;
const RUN = (process.env.E2E_RUN_ID || `am${Date.now().toString(36)}`).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
const TENANT = `uat-asset-master-${RUN}`;
const BASE = (process.env.API_BASE || 'http://127.0.0.1:4001/api/v1').replace(/\/+$/, '');
const PASS = 'AssetMaster!2026';

function loadEnv() {
  for (const f of [process.env.ENV_FILE || '.env', '/opt/youfu/backend/.env']) {
    if (!f || !existsSync(f)) continue;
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
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}
const ok2xx = (r) => r.status >= 200 && r.status < 300;

async function tenantQuery(sql, params = []) {
  await db.query('BEGIN');
  await db.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.scope','system',true)`, [TENANT]);
  const r = await db.query(sql, params);
  await db.query('COMMIT');
  return r;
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
    console.log('[asset-master-uat] cleaned', TENANT);
  } catch (e) {
    console.error('[asset-master-uat] cleanup failed', e.message);
  }
}

async function setup() {
  await db.connect();
  await db.query('BEGIN');
  await db.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.scope','system',true)`, [TENANT]);
  await db.query(`INSERT INTO tenant_registry (tenant_id,name,status) VALUES ($1,'资产主数据 UAT','active')`, [TENANT]);
  const dept = await db.query(`INSERT INTO dept (tenant_id,name,code,is_default,enabled) VALUES ($1,'UAT设备科','UAT-ASSET',true,true) RETURNING id`, [TENANT]);
  const deptId = dept.rows[0].id;
  const building = await db.query(`INSERT INTO location_dict (tenant_id,code,name,category,enabled) VALUES ($1,'UAT-B','UAT楼','楼栋',true) RETURNING id`, [TENANT]);
  const buildingId = building.rows[0].id;
  const floor = await db.query(`INSERT INTO location_dict (tenant_id,code,name,category,enabled,parent_id) VALUES ($1,'UAT-B-1F','1F','楼层',true,$2) RETURNING id`, [TENANT, buildingId]);
  const floorId = floor.rows[0].id;
  const room = await db.query(`INSERT INTO location_dict (tenant_id,code,name,category,enabled,parent_id) VALUES ($1,'UAT-B-1F-101','101','房间',true,$2) RETURNING id`, [TENANT, floorId]);
  const roomId = room.rows[0].id;
  const cat = await db.query(`INSERT INTO asset_category (tenant_id,code,name,enabled) VALUES ($1,'UAT-MED','UAT医疗设备',true) RETURNING id`, [TENANT]);
  const catId = cat.rows[0].id;
  const sup = await db.query(`INSERT INTO supplier (tenant_id,name,enabled) VALUES ($1,'UAT供应商',true) RETURNING id`, [TENANT]);
  const supId = sup.rows[0].id;
  const accounts = {};
  for (const [u, role] of [['uat_asset_admin', 'admin'], ['uat_asset_admin2', 'admin'], ['uat_asset_worker', 'worker']]) {
    const acc = await db.query(
      `INSERT INTO account_user (tenant_id,username,password_hash,display_name,role,active)
       VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
      [TENANT, u, hashPassword(PASS), u, role],
    );
    accounts[u] = acc.rows[0].id;
    if (role === 'worker') {
      await db.query(
        `INSERT INTO worker (id,tenant_id,name,skill_tags,load,active,account_id,department_id)
         VALUES ($1,$2,'UAT张三','{}'::text[],0,true,$1,$3)`,
        [acc.rows[0].id, TENANT, deptId],
      );
    }
  }
  await db.query('COMMIT');
  const jwt = await import('../dist/middleware/auth.js');
  const now = Math.floor(Date.now() / 1000);
  const token = (u, role) => jwt.signJwt({ sub: accounts[u], tid: TENANT, role, username: u, tv: 0, iat: now, exp: now + 7200 }, process.env.JWT_SECRET);
  return {
    admin: token('uat_asset_admin', 'admin'),
    admin2: token('uat_asset_admin2', 'admin'),
    worker: token('uat_asset_worker', 'worker'),
    workerId: accounts.uat_asset_worker,
    deptId, buildingId, floorId, roomId, catId, supId,
  };
}

async function createAsset(ctx, name) {
  return request('POST', '/assets', {
    name,
    department_id: ctx.deptId,
    responsible_worker_id: ctx.workerId,
    location_id: ctx.roomId,
    category_id: ctx.catId,
    supplier_id: ctx.supId,
    warranty_supplier_id: ctx.supId,
    price: 1200,
    purchase_date: '2026-01-01',
    useful_life_months: 12,
  }, ctx.admin);
}

async function main() {
  const ctx = await setup();
  try {
    const options = await request('GET', '/assets/master-options', undefined, ctx.admin);
    check('主数据选项接口返回部门/人员/位置/分类/供应商',
      ok2xx(options)
      && (options.body?.departments || []).some((x) => x.id === ctx.deptId)
      && (options.body?.workers || []).some((x) => x.id === ctx.workerId)
      && (options.body?.locations || []).some((x) => x.id === ctx.roomId && x.path === 'UAT楼 / 1F / 101')
      && (options.body?.categories || []).some((x) => x.id === ctx.catId)
      && (options.body?.suppliers || []).some((x) => x.id === ctx.supId),
      JSON.stringify({ status: options.status, body: options.body && Object.keys(options.body) }));

    const create = await createAsset(ctx, 'UAT主数据呼吸机');
    const asset = create.body?.item;
    check('建档只收主数据 ID，文本快照由服务端派生',
      create.status === 201
      && asset?.department_id === ctx.deptId && asset?.department === 'UAT设备科'
      && asset?.responsible_worker_id === ctx.workerId && asset?.responsible_user === 'UAT张三'
      && asset?.location_id === ctx.roomId && asset?.location === 'UAT楼 / 1F / 101'
      && asset?.category_id === ctx.catId && asset?.financial_category === 'UAT医疗设备'
      && asset?.supplier_id === ctx.supId && asset?.supplier === 'UAT供应商'
      && asset?.warranty_supplier_id === ctx.supId && asset?.warranty_vendor === 'UAT供应商',
      JSON.stringify({ status: create.status, item: asset }));

    const badCreate = await request('POST', '/assets', { name: 'UAT自由文本', department: '不存在科室' }, ctx.admin);
    check('负控制：建档自由文本不在主数据 → 400', badCreate.status === 400 && String(badCreate.body?.message || '').includes('部门'), `status=${badCreate.status}`);

    const loan = await request('POST', `/assets/${asset.id}/loan`, { borrower_worker_id: ctx.workerId, due_at: '2026-12-31T18:00:00+08:00' }, ctx.admin);
    const loanItem = loan.body?.item;
    check('借出借用人只收内部 worker，姓名/部门由主数据派生',
      loan.status === 201 && loanItem?.borrower_worker_id === ctx.workerId
      && loanItem?.borrower_name === 'UAT张三' && loanItem?.department_id === ctx.deptId,
      `status=${loan.status}`);

    const asset2 = await createAsset(ctx, 'UAT负控制资产');
    const badLoan = await request('POST', `/assets/${asset2.body?.item?.id}/loan`, { borrower_worker_id: 'NO-SUCH-WORKER' }, ctx.admin);
    check('负控制：借用人不在 worker 主数据 → 400', badLoan.status === 400, `status=${badLoan.status}`);

    const loans = await request('GET', '/assets/loans', undefined, ctx.admin);
    check('借出列表按主数据回显当前姓名/部门',
      ok2xx(loans) && (loans.body?.items || []).some((x) => x.id === loanItem?.id && x.borrower_name_current === 'UAT张三' && x.department_current === 'UAT设备科'),
      `status=${loans.status}`);
    await request('POST', `/assets/loans/${loanItem?.id}/return`, { condition_in: '完好' }, ctx.admin);

    const asset3 = await createAsset(ctx, 'UAT调拨资产');
    const transfer = await request('POST', `/assets/${asset3.body?.item?.id}/transfer`, { to_location_id: ctx.buildingId }, ctx.admin);
    const trId = transfer.body?.item?.id;
    check('调拨目标位置只收 location_id，文本快照为全路径',
      transfer.status === 200 && transfer.body?.item?.from_location_id === ctx.roomId
      && transfer.body?.item?.to_location_id === ctx.buildingId
      && transfer.body?.item?.to_location === 'UAT楼',
      `status=${transfer.status}`);
    const approve = await request('POST', `/assets/transfer-requests/${trId}/approve`, {}, ctx.admin2);
    const receive = await request('POST', `/assets/transfer-requests/${trId}/receive`, {}, ctx.admin);
    check('调拨审批→接收后资产 location_id 同步到主数据',
      approve.status === 200 && receive.status === 200
      && receive.body?.asset?.location_id === ctx.buildingId && receive.body?.asset?.location === 'UAT楼',
      `approve=${approve.status} receive=${receive.status}`);

    const badTransfer = await request('POST', `/assets/${asset3.body?.item?.id}/transfer`, { to_location_id: '99999999-9999-4999-8999-999999999999' }, ctx.admin);
    check('负控制：调拨目标位置不存在 → 400', badTransfer.status === 400, `status=${badTransfer.status}`);

    const asset4 = await createAsset(ctx, 'UAT盘点资产');
    const plan = await request('POST', '/assets/stocktakes', { name: 'UAT位置子树盘点', scope: { type: 'location', id: ctx.floorId } }, ctx.admin);
    const planId = plan.body?.item?.id;
    check('盘点范围按位置子树创建', plan.status === 201 && plan.body?.item?.scope_location_id === ctx.floorId, `status=${plan.status}`);
    await request('POST', `/assets/stocktakes/${planId}/start`, undefined, ctx.admin);
    const detail = await request('GET', `/assets/stocktakes/${planId}`, undefined, ctx.admin);
    const item = (detail.body?.item?.items || []).find((x) => x.asset_id === asset4.body?.item?.id);
    check('按楼层启动后包含下级房间资产', !!item && item.expected_location_id === ctx.roomId, `item=${JSON.stringify(item)}`);
    const scan = await request('POST', `/assets/stocktakes/${planId}/scan`, { code: asset4.body?.item?.qr_code, location_id: ctx.buildingId }, ctx.admin);
    check('扫码实际位置上收 location_id 并判定位置不符', scan.status === 200 && scan.body?.item?.result === 'location_mismatch' && scan.body?.item?.actual_location_id === ctx.buildingId, `status=${scan.status}`);
    const patch = await request('PATCH', `/assets/stocktakes/${planId}/items/${scan.body?.item?.id}`, { actual_location_id: ctx.roomId, actual_responsible_worker_id: ctx.workerId }, ctx.admin);
    check('单条修正按主数据 ID 归一化后差异归零', patch.status === 200 && patch.body?.item?.result === 'normal' && patch.body?.item?.actual_location_id === ctx.roomId, `status=${patch.status}`);
    const badScan = await request('POST', `/assets/stocktakes/${planId}/scan`, { code: asset4.body?.item?.qr_code, location: '不存在房间' }, ctx.admin);
    check('负控制：扫码实际位置自由文本 → 400', badScan.status === 400, `status=${badScan.status}`);

    const newCat = await request('POST', '/basic-data/asset_category', { name: 'UAT新增分类', code: 'UAT-NEW' }, ctx.admin);
    check('基础数据可补录资产财务分类', newCat.status === 201, `status=${newCat.status}`);

    const loc1 = await request('POST', '/basic-data/location', { code: 'UAT-C1', name: 'UAT上级', category: '楼层' }, ctx.admin);
    const loc2 = await request('POST', '/basic-data/location', { code: 'UAT-C2', name: 'UAT下级', category: '房间', parent_id: loc1.body?.item?.id }, ctx.admin);
    check('位置字典可建父子层级', loc1.status === 201 && loc2.status === 201 && loc2.body?.item?.parent_id === loc1.body?.item?.id, `l1=${loc1.status} l2=${loc2.status}`);
    const cycle = await request('PUT', `/basic-data/location/${loc1.body?.item?.id}`, { parent_id: loc2.body?.item?.id }, ctx.admin);
    check('负控制：位置上级成环 → 400', cycle.status === 400, `status=${cycle.status}`);
    const delParent = await request('DELETE', `/basic-data/location/${loc1.body?.item?.id}`, undefined, ctx.admin);
    check('负控制：有下级的位置不可删除 → 409', delParent.status === 409, `status=${delParent.status}`);
  } finally {
    await db.end().catch(() => undefined);
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n[asset-master-uat] ${checks.length - failed.length}/${checks.length} passed, tenant=${TENANT}`);
  if (failed.length) {
    console.error('FAILED:', failed.map((x) => x.name).join(' | '));
    process.exitCode = 1;
  }
}

main().catch(async (e) => {
  console.error('[asset-master-uat] fatal', e);
  process.exitCode = 1;
}).finally(async () => {
  await cleanup();
});
