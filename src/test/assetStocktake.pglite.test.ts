// 固定资产盘点闭环（PGlite 真 SQL）：
// 计划 → 启动快照 → 扫码（正常/位置不符/未登记盘盈/范围外盘盈）→ 提交盘亏 → 自审拦截 → 二审调整。
// 同时覆盖 asset_tag 绑定/查询/解绑。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { errorMiddleware } from '../middleware/error.js';

let db: PGlite;
const T = 't-stocktake';
const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const A3 = '33333333-3333-4333-8333-333333333333';
const W1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const W2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

vi.mock('../db/pool.js', () => ({
  withTenantClient: async (_tenantId: string, fn: (client: unknown) => unknown) => fn(db),
}));

import assetStocktakeRouter from '../routes/assetStocktake.js';
import mobileStocktakeRouter from '../routes/mobileStocktake.js';

let server: Server;
let base = '';

async function req(
  method: string,
  path: string,
  body?: unknown,
  user: { id: string; name: string; role?: string; mode?: string; channel?: string } = { id: 'u-admin', name: 'admin' },
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': user.id,
      'x-user-name': user.name,
      'x-user-role': user.role ?? '',
      'x-auth-mode': user.mode ?? '',
      'x-user-channel': user.channel ?? 'pc',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: r.status, json, text, headers: r.headers };
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE asset (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_no text,
      name text NOT NULL,
      location text,
      department text,
      financial_category text,
      status text NOT NULL DEFAULT 'in_use',
      responsible_user text,
      department_id uuid,
      responsible_worker_id text,
      location_id uuid,
      category_id uuid,
      supplier_id uuid,
      warranty_supplier_id uuid,
      qr_code text,
      sno text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE asset_tag (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
      tag_type text NOT NULL,
      tag_value text NOT NULL,
      epc text,
      tid text,
      is_primary boolean NOT NULL DEFAULT false,
      status text NOT NULL DEFAULT 'active',
      bound_at timestamptz NOT NULL DEFAULT now(),
      bound_by text,
      unbound_at timestamptz,
      unbound_by text,
      last_seen_at timestamptz,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE UNIQUE INDEX ux_asset_tag_active_value ON asset_tag (tenant_id, tag_type, tag_value) WHERE status='active';
    CREATE UNIQUE INDEX ux_asset_tag_active_epc ON asset_tag (tenant_id, epc) WHERE status='active' AND epc IS NOT NULL AND epc <> '';
    CREATE UNIQUE INDEX ux_asset_tag_active_primary ON asset_tag (tenant_id, asset_id) WHERE status='active' AND is_primary;
    CREATE TABLE asset_stocktake (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      code text NOT NULL,
      name text NOT NULL,
      scope_type text NOT NULL,
      scope jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL DEFAULT 'draft',
      snapshot_at timestamptz,
      started_at timestamptz,
      submitted_at timestamptz,
      decided_at timestamptz,
      decided_by text,
      decision_note text,
      created_by text,
      assigned_account_id uuid,
      assigned_department_id uuid,
      scope_department_id uuid,
      scope_location_id uuid,
      scope_category_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, code)
    );
    CREATE TABLE asset_stocktake_item (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      stocktake_id uuid NOT NULL REFERENCES asset_stocktake(id) ON DELETE CASCADE,
      asset_id uuid REFERENCES asset(id) ON DELETE SET NULL,
      asset_no text,
      asset_name text,
      expected_location text,
      expected_department text,
      expected_status text,
      expected_responsible text,
      expected_department_id uuid,
      expected_location_id uuid,
      expected_responsible_worker_id text,
      actual_location text,
      actual_location_id uuid,
      actual_status text,
      actual_responsible text,
      actual_responsible_worker_id text,
      scan_method text,
      scanned_at timestamptz,
      scanned_by text,
      result text NOT NULL DEFAULT 'pending',
      surplus_tag text,
      note text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ux_asset_stocktake_item_asset ON asset_stocktake_item (stocktake_id, asset_id) WHERE asset_id IS NOT NULL;
    CREATE UNIQUE INDEX ux_asset_stocktake_item_surplus ON asset_stocktake_item (stocktake_id, surplus_tag) WHERE surplus_tag IS NOT NULL;
    CREATE TABLE asset_stocktake_scan_log (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      stocktake_id uuid NOT NULL REFERENCES asset_stocktake(id) ON DELETE CASCADE,
      asset_id uuid,
      tag_value text,
      scan_method text,
      scanned_by text,
      scanned_at timestamptz NOT NULL DEFAULT now(),
      raw jsonb NOT NULL DEFAULT '{}'::jsonb,
      client_scan_id uuid,
      channel text
    );
    CREATE UNIQUE INDEX ux_asset_stocktake_scan_log_client
      ON asset_stocktake_scan_log (tenant_id, stocktake_id, client_scan_id)
      WHERE client_scan_id IS NOT NULL;
    CREATE TABLE domain_event (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      entity_type text NOT NULL,
      entity_id text,
      type text NOT NULL,
      actor text,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE role_permission (
      tenant_id text NOT NULL,
      role text NOT NULL,
      perm text NOT NULL,
      PRIMARY KEY (tenant_id, role, perm)
    );
    CREATE TABLE dept (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      code text,
      is_default boolean NOT NULL DEFAULT false,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE worker (
      id text NOT NULL,
      tenant_id text NOT NULL,
      name text NOT NULL,
      phone text,
      account_id uuid,
      department_id uuid,
      active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (tenant_id, id)
    );
    CREATE TABLE location_dict (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      code text,
      name text NOT NULL,
      parent_id uuid,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE asset_category (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      code text,
      name text NOT NULL,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE supplier (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE account_user (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      username text NOT NULL,
      active boolean NOT NULL DEFAULT true
    );
    INSERT INTO dept (id, tenant_id, name) VALUES
      ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', '${T}', '后勤设备科'),
      ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '${T}', 'ICU');
    INSERT INTO worker (id, tenant_id, name, account_id, department_id, active) VALUES
      ('HQ001', '${T}', '张三', '${W1}', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', true),
      ('HQ002', '${T}', '李四', '${W2}', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', true);
    INSERT INTO location_dict (id, tenant_id, code, name) VALUES
      ('11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${T}', 'L-3F', '3F ICU'),
      ('22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '${T}', 'L-2F', '2F 门诊'),
      ('55555555-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${T}', 'L-4F', '4F ICU');
    INSERT INTO asset_category (id, tenant_id, name) VALUES
      ('33333333-cccc-4ccc-8ccc-cccccccccccc', '${T}', '医疗设备');
    INSERT INTO account_user (id, tenant_id, username, active)
      VALUES ('${W1}', '${T}', 'uat_worker1', true),
             ('${W2}', '${T}', 'uat_worker2', true);
  `);
  await db.query(
    `INSERT INTO asset
       (id, tenant_id, asset_no, name, location, department, financial_category, status, responsible_user,
        qr_code, department_id, responsible_worker_id, location_id, category_id)
     VALUES
       ($1,$5,'ASSET-A1','呼吸机','3F ICU','ICU','医疗设备','in_use','张三','AST-ASSET-A1',
        'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','HQ001','11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa','33333333-cccc-4ccc-8ccc-cccccccccccc'),
       ($2,$5,'ASSET-A2','输液泵','3F ICU','ICU','医疗设备','standby','李四','AST-ASSET-A2',
        'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','HQ002','11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa','33333333-cccc-4ccc-8ccc-cccccccccccc'),
       ($3,$5,'ASSET-A3','彩超','2F 门诊','门诊','医疗设备','in_use','王五','AST-ASSET-A3',
        NULL,NULL,'22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb','33333333-cccc-4ccc-8ccc-cccccccccccc'),
       ($4,$5,'ASSET-A4','已报废设备','库房','ICU','医疗设备','disposed','赵六','AST-ASSET-A4',
        'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',NULL,NULL,'33333333-cccc-4ccc-8ccc-cccccccccccc')`,
    [A1, A2, A3, '44444444-4444-4444-8444-444444444444', T],
  );

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const authMode = req.header('x-auth-mode') === 'prod' ? 'prod' : 'dev';
    res.locals.auth = {
      tenantId: T,
      userId: req.header('x-user-id') || 'u-admin',
      username: req.header('x-user-name') || 'admin',
      role: req.header('x-user-role') || 'admin',
      channel: (req.header('x-user-channel') || 'pc') as any,
      authMode,
      requestId: 'test-stocktake',
    };
    next();
  });
  app.use('/api/v1', mobileStocktakeRouter);
  app.use('/api/v1', assetStocktakeRouter);
  // 真实 server 里 assetRouter 挂在 assetStocktakeRouter 之后；这里用最小替身证明
  // 盘点路由的 PC 渠道守卫不能截获 GET /assets?code=（H5/小程序资产扫码查询）。
  app.get('/api/v1/assets', (_req, res) => res.json({ ok: true, code: 0, items: [] }));
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

describe('asset stocktake + tag lifecycle', () => {
  it('批扫与单扫口径一致：正常/位置不符/未登记盘盈/范围外盘盈', async () => {
    const createPlan = async (name: string) => {
      const created = await req('POST', '/assets/stocktakes', {
        name,
        scope: { type: 'department', value: 'ICU' },
      });
      const id = created.json.item.id;
      await req('POST', `/assets/stocktakes/${id}/start`);
      return id;
    };
    const singlePlan = await createPlan('单扫对照');
    const batchPlan = await createPlan('批扫对照');
    const inputs = [
      { code: 'AST-ASSET-A1' },
      { code: 'AST-ASSET-A2', location: '4F ICU' },
      { epc: 'EPC-CONSIST-1', scan_method: 'uhf' },
      { code: 'AST-ASSET-A3' },
    ];

    const single: any[] = [];
    for (const input of inputs) {
      const r = await req('POST', `/assets/stocktakes/${singlePlan}/scan`, input);
      expect(r.status).toBe(200);
      single.push({ kind: r.json.kind, item: r.json.item });
    }

    const batch = await req('POST', `/assets/stocktakes/${batchPlan}/scan-batch`, { items: inputs });
    expect(batch.status).toBe(200);
    expect(batch.json.results).toHaveLength(inputs.length);

    const pick = (r: any) => ({
      kind: r.kind,
      asset_id: r.item.asset_id,
      surplus_tag: r.item.surplus_tag,
      result: r.item.result,
      actual_location: r.item.actual_location,
      actual_status: r.item.actual_status,
      actual_responsible: r.item.actual_responsible,
    });
    expect(batch.json.results.map(pick)).toEqual(single.map(pick));
    expect(batch.json.stats).toEqual((await req('GET', `/assets/stocktakes/${singlePlan}`)).json.item.stats);
  });

  it('负控制：扫码实际位置/责任人不在主数据 → 400，不写盘点明细', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: '主数据自由文本负控制',
      scope: { type: 'all' },
    });
    expect(created.status).toBe(201);
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);

    const badLocation = await req('POST', `/assets/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A1', location: '不存在的房间',
    });
    expect(badLocation.status).toBe(400);
    expect(badLocation.json.message).toContain('位置');

    const badWorker = await req('POST', `/assets/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A1', responsible_user: '不存在的人',
    });
    expect(badWorker.status).toBe(400);
    expect(badWorker.json.message).toContain('责任人');

    const items = await db.query(`SELECT result FROM asset_stocktake_item WHERE stocktake_id=$1`, [planId]);
    expect(items.rows).toHaveLength(3);
    expect(items.rows.every((x: any) => x.result === 'pending')).toBe(true);
  });

  it('计划→启动快照→扫码→盘盈/不符→提交→自审拦截→二审调整', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: 'ICU 季度盘点',
      scope: { type: 'department', value: 'ICU' },
    });
    expect(created.status).toBe(201);
    const planId = created.json.item.id;
    expect(created.json.item.status).toBe('draft');

    const started = await req('POST', `/assets/stocktakes/${planId}/start`);
    expect(started.status).toBe(200);
    expect(started.json.item.created_items).toBe(2); // disposed 不进入快照

    const a1 = await req('POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' });
    expect(a1.status).toBe(200);
    expect(a1.json.kind).toBe('asset');
    expect(a1.json.item.result).toBe('normal');

    const a2 = await req('POST', `/assets/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A2', location: '4F ICU',
    });
    expect(a2.status).toBe(200);
    expect(a2.json.item.result).toBe('location_mismatch');

    const unknown = await req('POST', `/assets/stocktakes/${planId}/scan`, {
      epc: 'EPC-UNKNOWN-1', scan_method: 'uhf',
    });
    expect(unknown.status).toBe(200);
    expect(unknown.json.kind).toBe('surplus');
    expect(unknown.json.item.surplus_tag).toBe('EPC-UNKNOWN-1');

    const outOfScope = await req('POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A3' });
    expect(outOfScope.status).toBe(200);
    expect(outOfScope.json.kind).toBe('surplus');

    const submitted = await req('POST', `/assets/stocktakes/${planId}/submit`);
    expect(submitted.status).toBe(200);
    expect(submitted.json.item.status).toBe('submitted');
    expect(submitted.json.item.stats).toMatchObject({ total: 4, normal: 1, mismatch: 1, surplus: 2, missing: 0 });

    const selfApprove = await req('POST', `/assets/stocktakes/${planId}/approve`, { note: '自审' });
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.json.code).toBe('FORBIDDEN');

    const approved = await req('POST', `/assets/stocktakes/${planId}/approve`, { note: '同意' }, { id: 'u-admin-2', name: 'admin2' });
    expect(approved.status).toBe(200);
    expect(approved.json.item.status).toBe('approved');
    expect(approved.json.item.adjusted).toBe(1);

    const a2After = await db.query(`SELECT location FROM asset WHERE id=$1`, [A2]) as any;
    expect(a2After.rows[0].location).toBe('4F ICU');
  });

  it('未扫描的预期资产提交后记盘亏，审批后停用', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: 'ICU 抽盘',
      scope: { type: 'department', value: 'ICU' },
    });
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);
    await req('POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' });
    const submitted = await req('POST', `/assets/stocktakes/${planId}/submit`);
    expect(submitted.json.item.stats.missing).toBe(1);
    const approved = await req('POST', `/assets/stocktakes/${planId}/approve`, {}, { id: 'u-admin-2', name: 'admin2' });
    expect(approved.status).toBe(200);
    const a2 = await db.query(`SELECT status FROM asset WHERE id=$1`, [A2]) as any;
    expect(a2.rows[0].status).toBe('disabled');
  });

  it('RFID 批量导入：重复 EPC 只保留一条盘盈，正常资产按编号命中', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: 'ICU RFID 批扫',
      scope: { type: 'department', value: 'ICU' },
    });
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);
    const batch = await req('POST', `/assets/stocktakes/${planId}/scan-batch`, {
      scan_method: 'uhf',
      items: [
        { epc: 'EPC-BATCH-1' },
        { code: 'AST-ASSET-A1' },
        { epc: 'EPC-BATCH-1' },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.json.results).toHaveLength(3);
    expect(batch.json.stats.surplus).toBe(1); // 重复 EPC 不重复计数
    expect(batch.json.stats.normal).toBe(1);
    expect(batch.json.stats.pending).toBe(1); // A2 未扫
    const logs = await db.query(
      `SELECT count(*)::int AS n FROM asset_stocktake_scan_log WHERE stocktake_id=$1`,
      [planId],
    ) as any;
    expect(logs.rows[0].n).toBe(3); // 每条输入都留流水，重复 EPC 也不吞审计
  });

  it('单条修正：PATCH 后差异归零；note 可清空，省略时保留', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: 'ICU 单条修正',
      scope: { type: 'department', value: 'ICU' },
    });
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);
    const scanned = await req('POST', `/assets/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A1', location: '4F ICU', note: '初次盘点',
    });
    expect(scanned.status).toBe(200);
    const itemId = scanned.json.item.id;
    expect(scanned.json.item.result).toBe('location_mismatch');

    const fixed = await req('PATCH', `/assets/stocktakes/${planId}/items/${itemId}`, {
      actual_location: '3F ICU', actual_status: 'in_use', actual_responsible: '张三', note: '人工修正',
    });
    expect(fixed.status).toBe(200);
    expect(fixed.json.item.result).toBe('normal');
    expect(fixed.json.item.note).toBe('人工修正');

    const cleared = await req('PATCH', `/assets/stocktakes/${planId}/items/${itemId}`, { note: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.item.note).toBeNull();

    const kept = await req('PATCH', `/assets/stocktakes/${planId}/items/${itemId}`, {
      actual_location: '3F ICU', note: '保留我',
    });
    expect(kept.json.item.note).toBe('保留我');
    const omitted = await req('PATCH', `/assets/stocktakes/${planId}/items/${itemId}`, {
      actual_location: '3F ICU',
    });
    expect(omitted.json.item.note).toBe('保留我');
  });

  it('UHF 标签绑定→按标签查资产→解绑', async () => {
    const bound = await req('POST', `/assets/${A1}/tags`, {
      tag_type: 'uhf', tag_value: 'EPC-A1', epc: 'EPC-A1', is_primary: true,
    });
    expect(bound.status).toBe(201);
    expect(bound.json.item.tag_type).toBe('uhf');

    const tags = await req('GET', `/assets/${A1}/tags`);
    expect(tags.status).toBe(200);
    expect(tags.json.items).toHaveLength(1);

    const byTag = await req('GET', '/assets/by-tag?tag=EPC-A1');
    expect(byTag.status).toBe(200);
    expect(byTag.json.item.asset_no).toBe('ASSET-A1');

    const unbound = await req('DELETE', `/assets/tags/${bound.json.item.id}`);
    expect(unbound.status).toBe(200);
    const gone = await req('GET', '/assets/by-tag?tag=EPC-A1');
    expect(gone.status).toBe(404);
  });

  it('权限拆分：asset.stocktake.execute 可扫码，但不能修正/审批', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: '权限边界盘点',
      scope: { type: 'department', value: 'ICU' },
    });
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);
    await db.query(
      `INSERT INTO role_permission (tenant_id, role, perm)
       VALUES ($1,'worker','asset.stocktake.execute')
       ON CONFLICT DO NOTHING`,
      [T],
    );

    const worker = { id: W1, name: 'worker1', role: 'worker', mode: 'prod' };
    const scan = await req('POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' }, worker);
    expect(scan.status).toBe(200);

    const patch = await req(
      'PATCH', `/assets/stocktakes/${planId}/items/${scan.json.item.id}`,
      { actual_location: '3F ICU' }, worker,
    );
    expect(patch.status).toBe(403);

    const approve = await req('POST', `/assets/stocktakes/${planId}/approve`, {}, worker);
    expect(approve.status).toBe(403);

    const create = await req('POST', '/assets/stocktakes', { name: 'worker 不能建', scope: { type: 'all' } }, worker);
    expect(create.status).toBe(403);

    await db.query(`DELETE FROM role_permission WHERE tenant_id=$1 AND role='worker'`, [T]);
  });

  it('指定执行人后：其他 worker 扫码 403，指定账号/admin 可扫', async () => {
    await db.query(
      `INSERT INTO role_permission (tenant_id, role, perm)
       VALUES ($1,'worker','asset.stocktake.execute')
       ON CONFLICT DO NOTHING`,
      [T],
    );
    const created = await req('POST', '/assets/stocktakes', {
      name: '指定执行人盘点',
      scope: { type: 'department', value: 'ICU' },
      assigned_username: 'uat_worker1',
    });
    expect(created.status).toBe(201);
    const planId = created.json.item.id;
    expect(created.json.item.assigned_account_id).toBe(W1);
    await req('POST', `/assets/stocktakes/${planId}/start`);

    const detail = await req('GET', `/assets/stocktakes/${planId}`);
    expect(detail.json.item.assigned_username).toBe('uat_worker1');

    const other = await req(
      'POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' },
      { id: W2, name: 'worker2', role: 'worker', mode: 'prod' },
    );
    expect(other.status).toBe(403);

    const assigned = await req(
      'POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' },
      { id: W1, name: 'worker1', role: 'worker', mode: 'prod' },
    );
    expect(assigned.status).toBe(200);

    const admin = await req('POST', `/assets/stocktakes/${planId}/scan`, { code: 'AST-ASSET-A1' });
    expect(admin.status).toBe(200);

    await db.query(`DELETE FROM role_permission WHERE tenant_id=$1 AND role='worker'`, [T]);
  });

  it('渠道守卫：PC 管理接口拒绝 h5 token；移动接口拒绝 pc token', async () => {
    const created = await req('POST', '/assets/stocktakes', {
      name: '渠道守卫盘点',
      scope: { type: 'all' },
    });
    expect(created.status).toBe(201);
    const workerH5 = { id: W1, name: 'worker1', role: 'worker', mode: 'prod', channel: 'h5' };

    const pcByH5 = await req('GET', `/assets/stocktakes/${created.json.item.id}`, undefined, workerH5);
    expect(pcByH5.status).toBe(403);

    // 不能误伤移动端资产扫码查询：/assets?code= 仍由 assetRouter 处理。
    const assetQuery = await req('GET', '/assets?code=AST-ASSET-A1', undefined, workerH5);
    expect(assetQuery.status).toBe(200);

    const mobileByPc = await req('GET', '/mobile/stocktakes', undefined, {
      id: 'u-admin', name: 'admin', role: 'admin', mode: 'prod', channel: 'pc',
    });
    expect(mobileByPc.status).toBe(403);
  });

  it('移动盘点可见性：指定账号 > 指定科室 > 租户级', async () => {
    await db.query(
      `INSERT INTO role_permission (tenant_id, role, perm)
       VALUES ($1,'worker','asset.stocktake.execute')
       ON CONFLICT DO NOTHING`,
      [T],
    );
    const mk = async (name: string, extra: Record<string, unknown>) => {
      const r = await req('POST', '/assets/stocktakes', {
        name, scope: { type: 'department', value: 'ICU' }, ...extra,
      });
      expect(r.status).toBe(201);
      await req('POST', `/assets/stocktakes/${r.json.item.id}/start`);
      return r.json.item.id as string;
    };
    const personal = await mk('个人计划', { assigned_username: 'uat_worker1' });
    const deptPlan = await mk('科室计划', {
      assigned_department_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });
    const open = await mk('全员计划', {});

    const w1 = { id: W1, name: 'worker1', role: 'worker', mode: 'prod', channel: 'h5' };
    const w2 = { id: W2, name: 'worker2', role: 'worker', mode: 'prod', channel: 'h5' };
    const list = async (u: any) => {
      const r = await req('GET', '/mobile/stocktakes?limit=100', undefined, u);
      expect(r.status).toBe(200);
      return (r.json.items as any[]).map((x) => x.id);
    };
    const w1Ids = await list(w1);
    const w2Ids = await list(w2);
    expect(w1Ids).toContain(personal);
    expect(w1Ids).toContain(deptPlan);
    expect(w1Ids).toContain(open);
    expect(w2Ids).not.toContain(personal);
    expect(w2Ids).not.toContain(deptPlan);
    expect(w2Ids).toContain(open);

    const denied = await req('GET', `/mobile/stocktakes/${personal}`, undefined, w2);
    expect(denied.status).toBe(404);

    const detail = await req('GET', `/mobile/stocktakes/${personal}`, undefined, w1);
    expect(detail.status).toBe(200);
    expect(detail.json.item.assigned_username).toBe('uat_worker1');
  });

  it('移动扫码 client_scan_id 幂等：重试不重复写流水', async () => {
    await db.query(
      `INSERT INTO role_permission (tenant_id, role, perm)
       VALUES ($1,'worker','asset.stocktake.execute')
       ON CONFLICT DO NOTHING`,
      [T],
    );
    const created = await req('POST', '/assets/stocktakes', {
      name: '幂等盘点',
      scope: { type: 'department', value: 'ICU' },
    });
    const planId = created.json.item.id;
    await req('POST', `/assets/stocktakes/${planId}/start`);
    const w1 = { id: W1, name: 'worker1', role: 'worker', mode: 'prod', channel: 'h5' };
    const cid = '99999999-9999-4999-8999-999999999999';

    const first = await req('POST', `/mobile/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A1', client_scan_id: cid,
    }, w1);
    expect(first.status).toBe(200);
    expect(first.json.duplicate).not.toBe(true);

    const second = await req('POST', `/mobile/stocktakes/${planId}/scan`, {
      code: 'AST-ASSET-A1', client_scan_id: cid,
    }, w1);
    expect(second.status).toBe(200);
    expect(second.json.duplicate).toBe(true);
    expect(second.json.item.id).toBe(first.json.item.id);

    const cid2 = '88888888-8888-4888-8888-888888888888';
    const batch = await req('POST', `/mobile/stocktakes/${planId}/scan-batch`, {
      items: [
        { code: 'AST-ASSET-A2', client_scan_id: cid2 },
        { code: 'AST-ASSET-A2', client_scan_id: cid2 },
      ],
    }, w1);
    expect(batch.status).toBe(200);
    expect(batch.json.results[1].duplicate).toBe(true);

    const logs = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM asset_stocktake_scan_log
        WHERE tenant_id=$1 AND stocktake_id=$2`,
      [T, planId],
    );
    expect(logs.rows[0].n).toBe(2); // A1 一次 + A2 一次；重复 client_scan_id 不落第二条
  });
});
