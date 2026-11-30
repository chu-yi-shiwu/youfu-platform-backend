// 资产借还 + 调拨审批（PGlite 真 SQL）：
// 借出→重复借出 409→归还→再借；调拨申请→自审 403→二审→接收后才改 location。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { errorMiddleware } from '../middleware/error.js';

let db: PGlite;
const T = 't-asset-ops';
const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const A3 = '33333333-3333-4333-8333-333333333333';
const A4 = '44444444-4444-4444-8444-444444444444';

vi.mock('../db/pool.js', () => ({
  withTenantClient: async (_tenantId: string, fn: (client: unknown) => unknown) => fn(db),
}));

import assetOpsRouter from '../routes/assetOps.js';
import assetRouter from '../routes/asset.js';

let server: Server;
let base = '';

async function req(
  method: string,
  path: string,
  body?: unknown,
  user: { id: string; name: string; role?: string; mode?: string } = { id: 'u-admin', name: 'admin' },
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': user.id,
      'x-user-name': user.name,
      'x-user-role': user.role ?? '',
      'x-auth-mode': user.mode ?? '',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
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
      status text NOT NULL DEFAULT 'in_use',
      responsible_user text,
      financial_category text,
      department_id uuid,
      responsible_worker_id text,
      location_id uuid,
      category_id uuid,
      supplier_id uuid,
      warranty_supplier_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE dept (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE worker (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      phone text,
      department_id uuid,
      active boolean NOT NULL DEFAULT true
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
    CREATE TABLE asset_loan (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id),
      borrower_name text NOT NULL,
      borrower_worker_id text,
      department_id uuid,
      borrower_phone text,
      department text,
      purpose text,
      loan_at timestamptz NOT NULL DEFAULT now(),
      due_at timestamptz,
      returned_at timestamptz,
      returned_by text,
      condition_out text,
      condition_in text,
      status text NOT NULL DEFAULT 'borrowed',
      note text,
      created_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ux_asset_loan_active ON asset_loan (tenant_id, asset_id) WHERE status='borrowed';
    CREATE TABLE asset_transfer_request (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id),
      from_location text,
      to_location text NOT NULL,
      from_location_id uuid,
      to_location_id uuid,
      reason text,
      status text NOT NULL DEFAULT 'pending',
      requested_by text,
      requested_at timestamptz NOT NULL DEFAULT now(),
      decided_by text,
      decided_at timestamptz,
      decision_note text,
      received_by text,
      received_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ux_asset_transfer_active ON asset_transfer_request (tenant_id, asset_id) WHERE status IN ('pending','approved');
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
    INSERT INTO asset (id, tenant_id, asset_no, name, location, department, status, financial_category)
      VALUES
        ('${A1}', '${T}', 'ASSET-A1', '呼吸机', '3F ICU', 'ICU', 'in_use', '医疗设备'),
        ('${A2}', '${T}', 'ASSET-A2', '监护仪', '3F ICU', 'ICU', 'in_use', '医疗设备'),
        ('${A3}', '${T}', 'ASSET-A3', '输液泵', '3F ICU', 'ICU', 'in_use', '医疗设备'),
        ('${A4}', '${T}', 'ASSET-A4', '治疗车', '3F ICU', 'ICU', 'in_use', '办公设备');
    INSERT INTO dept (id, tenant_id, name)
      VALUES ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', '${T}', 'ICU');
    INSERT INTO worker (id, tenant_id, name, department_id)
      VALUES ('W-ZHANG', '${T}', '张三', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
             ('W-LI', '${T}', '李四', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
             ('W-WANG', '${T}', '王五', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
    INSERT INTO location_dict (id, tenant_id, code, name, parent_id)
      VALUES ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '${T}', 'L-3F', '3F ICU', NULL),
             ('ffffffff-ffff-4fff-8fff-ffffffffffff', '${T}', 'L-4F', '4F ICU', NULL),
             ('33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${T}', 'L-3F-ROOM', '3F ICU / 101', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
  `);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const authMode = req.header('x-auth-mode') === 'prod' ? 'prod' : 'dev';
    res.locals.auth = {
      tenantId: T,
      userId: req.header('x-user-id') || 'u-admin',
      username: req.header('x-user-name') || 'admin',
      role: req.header('x-user-role') || 'admin',
      authMode,
      requestId: 'test-asset-ops',
    };
    next();
  });
  app.use('/api/v1', assetOpsRouter);
  app.use('/api/v1', assetRouter);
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

describe('asset loan and transfer approval', () => {
  it('借出→重复借出 409→归还→可再次借出', async () => {
    const loan = await req('POST', `/assets/${A1}/loan`, {
      borrower_name: '张三', department: 'ICU', due_at: '2026-12-01T18:00:00+08:00',
    });
    expect(loan.status).toBe(201);
    const loanId = loan.json.item.id;

    const dup = await req('POST', `/assets/${A1}/loan`, { borrower_name: '李四' });
    expect(dup.status).toBe(409);

    const returned = await req('POST', `/assets/loans/${loanId}/return`, { condition_in: '完好' });
    expect(returned.status).toBe(200);
    expect(returned.json.item.status).toBe('returned');

    const again = await req('POST', `/assets/${A1}/loan`, { borrower_name: '李四' });
    expect(again.status).toBe(201);
    await req('POST', `/assets/loans/${again.json.item.id}/cancel`);
  });

  it('调拨申请→自审 403→二审→接收后才改 location', async () => {
    const before = await req('GET', '/assets/transfer-requests');
    expect(before.status).toBe(200);

    const created = await req('POST', `/assets/${A1}/transfer`, { location: '4F ICU', reason: '科室调整' });
    expect(created.status).toBe(200);
    expect(created.json.item.status).toBe('pending');
    expect(created.json.item.from_location).toBe('3F ICU');
    expect(created.json.item.to_location).toBe('4F ICU');

    const still = await db.query(`SELECT location FROM asset WHERE id=$1`, [A1]) as any;
    expect(still.rows[0].location).toBe('3F ICU'); // 审批/接收前不能改

    const self = await req('POST', `/assets/transfer-requests/${created.json.item.id}/approve`, {});
    expect(self.status).toBe(403);

    const approved = await req('POST', `/assets/transfer-requests/${created.json.item.id}/approve`, { note: '同意' }, { id: 'u-admin-2', name: 'admin2' });
    expect(approved.status).toBe(200);
    expect(approved.json.item.status).toBe('approved');

    const received = await req('POST', `/assets/transfer-requests/${created.json.item.id}/receive`, {});
    expect(received.status).toBe(200);
    expect(received.json.request.status).toBe('received');
    expect(received.json.asset.location).toBe('4F ICU');

    const after = await db.query(`SELECT location FROM asset WHERE id=$1`, [A1]) as any;
    expect(after.rows[0].location).toBe('4F ICU');
  });

  it('盘点范围选项来自真实资产值（去重、去空）', async () => {
    const r = await req('GET', '/assets/scope-options');
    expect(r.status).toBe(200);
    expect(r.json.departments).toEqual(['ICU']);
    expect(r.json.locations).toContain('3F ICU');
    expect(r.json.categories).toContain('医疗设备');
    expect(r.json.categories).toContain('办公设备');
    expect(r.json.locations).not.toContain('');
  });

  it('资产列表/详情返回借出中与逾期；借出中不能申请调拨', async () => {
    const loan = await req('POST', `/assets/${A2}/loan`, {
      borrower_name: '张三', due_at: '2020-01-01T00:00:00Z',
    });
    expect(loan.status).toBe(201);

    const list = await req('GET', '/assets');
    expect(list.status).toBe(200);
    const row = list.json.items.find((x: any) => x.id === A2);
    expect(row.active_loan_id).toBe(loan.json.item.id);
    expect(row.active_borrower).toBe('张三');
    expect(row.active_loan_overdue).toBe(true);

    const detail = await req('GET', `/assets/${A2}`);
    expect(detail.status).toBe(200);
    expect(detail.json.item.active_loan_id).toBe(loan.json.item.id);
    expect(detail.json.item.active_loan_overdue).toBe(true);

    const blocked = await req('POST', `/assets/${A2}/transfer`, { location: '4F ICU' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.message).toContain('借出中');

    await req('POST', `/assets/loans/${loan.json.item.id}/return`, { condition_in: '完好' });
    const transfer = await req('POST', `/assets/${A2}/transfer`, { location: '4F ICU' });
    expect(transfer.status).toBe(200);
    await req('POST', `/assets/transfer-requests/${transfer.json.item.id}/cancel`);
  });

  it('有待处理调拨时不能借出，取消后可借', async () => {
    const transfer = await req('POST', `/assets/${A3}/transfer`, { location: '4F ICU' });
    expect(transfer.status).toBe(200);

    const blocked = await req('POST', `/assets/${A3}/loan`, { borrower_name: '李四' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.message).toContain('调拨');

    await req('POST', `/assets/transfer-requests/${transfer.json.item.id}/cancel`);
    const loan = await req('POST', `/assets/${A3}/loan`, { borrower_name: '李四' });
    expect(loan.status).toBe(201);
    await req('POST', `/assets/loans/${loan.json.item.id}/cancel`);
  });

  it('调拨接收保护：位置漂移/已处置/借出中均 409，且不覆盖当前位置', async () => {
    async function createApproved(to: string) {
      const created = await req('POST', `/assets/${A4}/transfer`, { location: to });
      expect(created.status).toBe(200);
      const approved = await req(
        'POST', `/assets/transfer-requests/${created.json.item.id}/approve`, {},
        { id: 'u-admin-2', name: 'admin2' },
      );
      expect(approved.status).toBe(200);
      return created.json.item.id as string;
    }

    // 1) 申请后位置被其他操作改走：拒绝接收，保持当前位置与 approved 状态。
    const t1 = await createApproved('4F ICU');
    await db.query(`UPDATE asset SET location='5F ICU' WHERE id=$1`, [A4]);
    const drift = await req('POST', `/assets/transfer-requests/${t1}/receive`);
    expect(drift.status).toBe(409);
    expect(drift.json.message).toContain('当前位置');
    const loc = await db.query(`SELECT location FROM asset WHERE id=$1`, [A4]) as any;
    expect(loc.rows[0].location).toBe('5F ICU');
    const st1 = await db.query(`SELECT status FROM asset_transfer_request WHERE id=$1`, [t1]) as any;
    expect(st1.rows[0].status).toBe('approved');
    await req('POST', `/assets/transfer-requests/${t1}/cancel`);
    await db.query(`UPDATE asset SET location='3F ICU' WHERE id=$1`, [A4]);

    // 2) 申请后资产被处置：拒绝接收。
    const t2 = await createApproved('4F ICU');
    await db.query(`UPDATE asset SET status='disposed' WHERE id=$1`, [A4]);
    const disposed = await req('POST', `/assets/transfer-requests/${t2}/receive`);
    expect(disposed.status).toBe(409);
    expect(disposed.json.message).toContain('已处置');
    await req('POST', `/assets/transfer-requests/${t2}/cancel`);
    await db.query(`UPDATE asset SET status='in_use' WHERE id=$1`, [A4]);

    // 3) 审批后借出（模拟并发旁路）：接收必须被借出状态拦住。
    const t3 = await createApproved('4F ICU');
    await db.query(
      `INSERT INTO asset_loan (tenant_id, asset_id, borrower_name, status)
       VALUES ($1,$2,'并发借用人','borrowed')`,
      [T, A4],
    );
    const loaned = await req('POST', `/assets/transfer-requests/${t3}/receive`);
    expect(loaned.status).toBe(409);
    expect(loaned.json.message).toContain('借出中');
    const st3 = await db.query(`SELECT status FROM asset_transfer_request WHERE id=$1`, [t3]) as any;
    expect(st3.rows[0].status).toBe('approved');
    await db.query(`DELETE FROM asset_loan WHERE tenant_id=$1 AND asset_id=$2`, [T, A4]);
    await req('POST', `/assets/transfer-requests/${t3}/cancel`);
  });

  it('借用人必须是内部 worker 主数据：自由文本直接拒绝', async () => {
    const bad = await req('POST', `/assets/${A4}/loan`, { borrower_name: '外部临时人员' });
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain('借用人');
  });

  it('按父位置筛选会包含下级位置资产（位置树语义）', async () => {
    const parentId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const roomId = '33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await db.query(`UPDATE asset SET location_id=$1, location='3F ICU / 101' WHERE id=$2`, [roomId, A1]);
    const r = await req('GET', `/assets?location_id=${parentId}`);
    expect(r.status).toBe(200);
    expect((r.json.items || []).some((x: any) => x.id === A1)).toBe(true);
    const exact = await req('GET', `/assets?location_id=${roomId}`);
    expect(exact.status).toBe(200);
    expect((exact.json.items || []).some((x: any) => x.id === A1)).toBe(true);
  });

  it('借出/调拨创建都会锁资产行，避免并发互斥检查同时通过', async () => {
    const originalQuery = db.query.bind(db);
    const seen: string[] = [];
    (db as any).query = async (sql: string, params?: unknown[]) => {
      seen.push(String(sql));
      return originalQuery(sql as any, params as any);
    };
    try {
      const transfer = await req('POST', `/assets/${A4}/transfer`, { location: '4F ICU' });
      expect(transfer.status).toBe(200);
      expect(seen.some((s) => s.includes('FROM asset') && s.includes('FOR UPDATE'))).toBe(true);
      await req('POST', `/assets/transfer-requests/${transfer.json.item.id}/cancel`);

      seen.length = 0;
      const loan = await req('POST', `/assets/${A4}/loan`, { borrower_name: '王五' });
      expect(loan.status).toBe(201);
      expect(seen.some((s) => s.includes('FROM asset') && s.includes('FOR UPDATE'))).toBe(true);
      await req('POST', `/assets/loans/${loan.json.item.id}/cancel`);
    } finally {
      (db as any).query = originalQuery;
    }
  });

  it('权限拆分：asset.loan.execute 可借出/归还，但不能审批调拨', async () => {
    const transfer = await req('POST', `/assets/${A3}/transfer`, { location: '4F ICU' });
    expect(transfer.status).toBe(200);
    await db.query(
      `INSERT INTO role_permission (tenant_id, role, perm) VALUES ($1,'operator','asset.loan.execute')`,
      [T],
    );

    const denied = await req(
      'POST', `/assets/${A2}/loan`, { borrower_name: '王五' },
      { id: 'u-worker', name: 'worker', role: 'worker', mode: 'prod' },
    );
    expect(denied.status).toBe(403);

    const operator = { id: 'u-operator', name: 'operator', role: 'operator', mode: 'prod' };
    const loan = await req('POST', `/assets/${A2}/loan`, { borrower_name: '张三' }, operator);
    expect(loan.status).toBe(201);

    const approve = await req('POST', `/assets/transfer-requests/${transfer.json.item.id}/approve`, {}, operator);
    expect(approve.status).toBe(403);

    const returned = await req('POST', `/assets/loans/${loan.json.item.id}/return`, {}, operator);
    expect(returned.status).toBe(200);

    await db.query(`DELETE FROM role_permission WHERE tenant_id=$1 AND role='operator'`, [T]);
    await req('POST', `/assets/transfer-requests/${transfer.json.item.id}/cancel`);
  });
});
