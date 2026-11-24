// energyWorkOrders.http.test.ts —— P2-B2 能源平台 → work_orders 建单 HTTP 测试。
// 覆盖：HMAC 验签、strict 白名单、task_ref 幂等、进入 work_orders 主链路、
// energy_collection 技能域派单、结构化采集字段 422。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.JWT_SECRET = 'p2b2-test-jwt-secret';
  process.env.ENERGY_WEBHOOK_SECRET = 'p2b2-test-wh-secret';
  process.env.ENERGY_DISPATCH_TENANT = 't-p2b2';
});

const state = {
  created: true,
  createCalls: [] as any[],
  dispatchCalls: [] as any[],
  events: [] as any[],
  row: {
    id: 'WO-p2b2-0001',
    tenant_id: 't-p2b2',
    order_no: 'WO_20261125_0001',
    business_type: 'energy_collection',
    status: 'claim_hall',
    assignee_id: null,
    auto_flow: false,
    source: 'energy-platform',
    fault_type: null,
    department_id: null,
    department_source: null,
    department_name: null,
    ext: {},
  } as any,
};

vi.mock('../db/pool.js', () => ({
  default: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
  withTenantClient: async (_tid: string, fn: (c: any) => unknown) => fn({
    query: vi.fn(async (sql: unknown) => {
      if (String(sql).includes('tenant_registry')) {
        return { rows: [{ status: 'active' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  }),
  assertSafeTenantId: (t: string) => t,
}));
vi.mock('../db/scope.js', () => ({
  withTenantScope: async (_c: any, _scope: string, fn: () => unknown) => fn(),
}));
vi.mock('../repo/ticket.js', () => ({
  createWithIdem: vi.fn(async (_c: any, dto: any) => {
    state.createCalls.push(dto);
    return { row: { ...state.row, id: dto.id, ext: dto.ext }, created: state.created };
  }),
  findOne: vi.fn(async () => ({ ...state.row })),
}));
vi.mock('../routes/workOrder.js', () => ({
  autoDispatchAfterCreate: vi.fn(async (_c: any, _t: string, row: any, need: any) => {
    state.dispatchCalls.push({ row, need });
    return { autoFlow: false, assignee: null, reason: 'manual claim required', dispatchTarget: 'claim_hall' };
  }),
  toCreateRes: (row: any, autoFlow: boolean, assignee: string | null, reason: string) => ({
    ok: true, code: 0, id: row.id, order_no: row.order_no, status: row.status,
    auto_flow: autoFlow, assignee, reason,
  }),
}));
vi.mock('../webhook/dispatch.js', () => ({
  dispatchEvent: vi.fn(async (_tid: string, evt: any) => { state.events.push(evt); }),
}));

import router from '../routes/energyWorkOrders.js';
import { errorMiddleware } from '../middleware/error.js';

const WH_SECRET = 'p2b2-test-wh-secret';
let server: Server;
let url = '';

function signedFetch(bodyObj: Record<string, unknown>, opts?: { tamper?: boolean; missingSig?: boolean; raw?: string }) {
  const raw = opts?.raw ?? JSON.stringify(bodyObj);
  const ts = Date.now();
  const sig = opts?.tamper
    ? 'a'.repeat(64)
    : crypto.createHmac('sha256', WH_SECRET).update(`${ts}.${raw}`, 'utf8').digest('hex');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!opts?.missingSig) {
    headers['X-Energy-Timestamp'] = String(ts);
    headers['X-Energy-Signature'] = sig;
  }
  return fetch(url + '/api/v1/energy/work-orders', { method: 'POST', headers, body: raw });
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    outbox_id: 'OBX-p2b2-0001',
    link_id: 'WOL-p2b2-0001',
    correlation_id: 'CORR-p2b2-0001',
    task_ref: 'TASK-p2b2-0001',
    project_ref: 'P-p2b2-0001',
    site: '资兴市中医医院',
    title: '采集任务 · HVAC_CHILLER',
    external_tenant_id: 't-p2b2',
    deadline: '2026-12-01',
    template_code: 'ART-PUMP-NAMEPLATE',
    execution_tenant_id: 't-p2b2',
    publisher_tenant_id: 't-p2b2',
    reward_quote: { quote_id: 'RQ-p2b2-0001', amount: 1200, currency: 'CNY' },
    ...overrides,
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/v1', router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  const addr = server.address() as AddressInfo;
  url = `http://127.0.0.1:${addr.port}`;
});

beforeEach(() => {
  state.created = true;
  state.createCalls.length = 0;
  state.dispatchCalls.length = 0;
  state.events.length = 0;
});

describe('POST /api/v1/energy/work-orders', () => {
  it('S01 验签失败：缺头/篡改 → 401', async () => {
    const missing = await signedFetch(payload(), { missingSig: true });
    expect(missing.status).toBe(401);
    const tampered = await signedFetch(payload(), { tamper: true });
    expect(tampered.status).toBe(401);
  });

  it('S02 strict 白名单：结构化采集字段/未知字段 422', async () => {
    const top = await signedFetch(payload({ readings: [{ field_id: 'x', value: 1 }] }));
    expect(top.status).toBe(422);
    const nested = await signedFetch(payload({
      reward_quote: { quote_id: 'RQ-p2b2-0001', amount: 1200, currency: 'CNY', readings: [1] },
    }));
    expect(nested.status).toBe(422);
  });

  it('S03 建单进入 work_orders 主链路 + energy_collection 技能域', async () => {
    const r = await signedFetch(payload());
    expect(r.status).toBe(201);
    const b = (await r.json()) as any;
    expect(b.ok).toBe(true);
    expect(b.id).toBeTruthy();
    expect(b.order_no).toBeTruthy();
    expect(b.task_ref).toBe('TASK-p2b2-0001');
    expect(state.createCalls).toHaveLength(1);
    const dto = state.createCalls[0];
    expect(dto.businessType).toBe('energy_collection');
    expect(dto.tenantId).toBe('t-p2b2');
    expect(dto.source).toBe('energy-platform');
    expect(dto.idempotencyKey).toBe('energy-work-order:TASK-p2b2-0001');
    expect(dto.ext.energy_task_ref).toBe('TASK-p2b2-0001');
    expect(dto.ext.energy_link_id).toBe('WOL-p2b2-0001');
    expect(dto.ext.energy_reward_quote.quote_id).toBe('RQ-p2b2-0001');
    expect(state.dispatchCalls).toHaveLength(1);
    expect(state.dispatchCalls[0].need.skill_tags).toEqual(['energy_collection']);
    expect(state.dispatchCalls[0].need.business_type).toBe('energy_collection');
  });

  it('S04 task_ref 幂等：created=false 不重复派单，200 回放', async () => {
    state.created = false;
    const r = await signedFetch(payload());
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.idempotent_replay).toBe(true);
    expect(state.dispatchCalls).toHaveLength(0);
  });
});
