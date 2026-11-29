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

vi.mock('../db/pool.js', () => ({
  withTenantClient: async (_tenantId: string, fn: (client: unknown) => unknown) => fn(db),
}));

import assetOpsRouter from '../routes/assetOps.js';
import assetRouter from '../routes/asset.js';

let server: Server;
let base = '';

async function req(method: string, path: string, body?: unknown, user = { id: 'u-admin', name: 'admin' }) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-user-id': user.id,
      'x-user-name': user.name,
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
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE asset_loan (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id),
      borrower_name text NOT NULL,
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
    INSERT INTO asset (id, tenant_id, asset_no, name, location, status)
      VALUES ('${A1}', '${T}', 'ASSET-A1', '呼吸机', '3F ICU', 'in_use');
  `);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.auth = {
      tenantId: T,
      userId: req.header('x-user-id') || 'u-admin',
      username: req.header('x-user-name') || 'admin',
      role: 'admin',
      authMode: 'dev',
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
});
