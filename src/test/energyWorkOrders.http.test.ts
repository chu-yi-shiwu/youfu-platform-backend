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

const DEF = {
  initial: 'draft',
  states: ['draft', 'assigned', 'processing', 'cancelled'],
  transitions: [
    { from: 'draft', to: 'assigned', event: 'assign' },
    { from: 'assigned', to: 'assigned', event: 'forward', requiredFields: ['assignee'] },
    { from: 'assigned', to: 'processing', event: 'start' },
    {
      from: 'processing',
      to: 'cancelled',
      event: 'cancel',
      requiredFields: ['cancel_reason'],
    },
  ],
  config: { doneStates: ['cancelled'] },
};

const state = {
  created: true,
  createCalls: [] as any[],
  dispatchCalls: [] as any[],
  transitionCalls: [] as any[],
  events: [] as any[],
  workOrder: {
    id: 'WO-p2b2-cancel',
    tenant_id: 't-p2b2',
    business_type: 'energy_collection',
    status: 'processing',
    def_version: 1,
    assignee_id: 'W-p2b2-1',
    ext: { energy_task_ref: 'TASK-p2b2-cancel', energy_assignment_seq: 0 },
  } as any,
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
    query: vi.fn(async (sql: unknown, params?: any[]) => {
      if (String(sql).includes('tenant_registry')) {
        return { rows: [{ status: 'active' }], rowCount: 1 };
      }
      if (String(sql).includes('from worker')) {
        const workerId = params?.[1];
        if (workerId && workerId !== 'W-p2b2-1') {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{ id: 'W-p2b2-1', active: true, skill_tags: ['energy_collection'] }],
          rowCount: 1,
        };
      }
      if (String(sql).toLowerCase().includes('from workflow_def')) {
        return { rows: [{ version: 1, def: DEF }], rowCount: 1 };
      }
      if (String(sql).includes('from work_orders')) {
        return {
          rows: state.workOrder ? [{ ...state.workOrder }] : [],
          rowCount: state.workOrder ? 1 : 0,
        };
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
  transition: vi.fn(async (_c: any, _t: string, id: string, to: string, opts: any) => {
    state.transitionCalls.push({ id, to, opts });
    if (state.workOrder && state.workOrder.id === id) {
      state.workOrder = {
        ...state.workOrder,
        status: to,
        assignee_id: opts?.fields?.assignee ?? state.workOrder.assignee_id,
      };
      return { row: { ...state.workOrder }, transition: null, from: 'processing' };
    }
    state.row = {
      ...state.row,
      status: to,
      assignee_id: opts?.fields?.assignee ?? state.row.assignee_id,
      auto_flow: false,
    };
    return { row: { ...state.row }, transition: null, from: 'draft' };
  }),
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

function signedFetchCancel(bodyObj: Record<string, unknown>) {
  const raw = JSON.stringify(bodyObj);
  const ts = Date.now();
  const sig = crypto.createHmac('sha256', WH_SECRET).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return fetch(url + '/api/v1/energy/work-orders/cancel', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Energy-Timestamp': String(ts),
      'X-Energy-Signature': sig,
    },
    body: raw,
  });
}

function signedFetchAssign(bodyObj: Record<string, unknown>) {
  const raw = JSON.stringify(bodyObj);
  const ts = Date.now();
  const sig = crypto.createHmac('sha256', WH_SECRET).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return fetch(url + '/api/v1/energy/work-orders/assign', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Energy-Timestamp': String(ts),
      'X-Energy-Signature': sig,
    },
    body: raw,
  });
}

function assignPayload(overrides: Record<string, unknown> = {}) {
  return {
    outbox_id: 'OBX-ASSIGN-p2b2-1',
    link_id: 'WOL-p2b2-assign',
    task_ref: 'TASK-p2b2-cancel',
    work_order_id: 'WO-p2b2-cancel',
    external_tenant_id: 't-p2b2',
    assignee_worker_ref: 'W-p2b2-1',
    assignment_seq: 1,
    reason: 'reassign',
    ...overrides,
  };
}

function cancelPayload(overrides: Record<string, unknown> = {}) {
  return {
    outbox_id: 'OBX-CANCEL-p2b2-1',
    link_id: 'WOL-p2b2-cancel',
    task_ref: 'TASK-p2b2-cancel',
    work_order_id: 'WO-p2b2-cancel',
    external_tenant_id: 't-p2b2',
    reason: 'task cancelled by publisher',
    ...overrides,
  };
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
    form_url: 'https://energy.example/miniapp/energy-form?task_ref=TASK-p2b2-0001&v3=1',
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
  state.transitionCalls.length = 0;
  state.events.length = 0;
  state.workOrder = {
    id: 'WO-p2b2-cancel',
    tenant_id: 't-p2b2',
    business_type: 'energy_collection',
    status: 'processing',
    def_version: 1,
    assignee_id: 'W-p2b2-1',
    ext: { energy_task_ref: 'TASK-p2b2-cancel', energy_assignment_seq: 0 },
  };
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
    expect(dto.ext.energy_form_url).toContain('v3=1');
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

  it('S05 energy 来源：必须带 worker，直接 assign，不自动派单', async () => {
    const r = await signedFetch(payload({
      assignment_source: 'energy',
      assignee_worker_ref: 'W-p2b2-1',
      skill_tags: ['energy_collection'],
      catalog: 'energy_collection',
    }));
    expect(r.status).toBe(201);
    expect(state.dispatchCalls).toHaveLength(0);
    expect(state.transitionCalls).toHaveLength(1);
    expect(state.transitionCalls[0].to).toBe('assigned');
    expect(state.transitionCalls[0].opts.fields.assignee).toBe('W-p2b2-1');
    expect(state.createCalls[0].ext.energy_assignment_source).toBe('energy');
    expect(state.createCalls[0].ext.energy_assignee_worker_ref).toBe('W-p2b2-1');
  });

  it('S06 energy 缺 worker / youfu 带 worker → 422', async () => {
    const missing = await signedFetch(payload({ assignment_source: 'energy' }));
    expect(missing.status).toBe(422);
    const wrongSource = await signedFetch(payload({
      assignment_source: 'youfu',
      assignee_worker_ref: 'W-p2b2-1',
    }));
    expect(wrongSource.status).toBe(422);
  });

  it('S07 energy 来源 skill 不匹配 → 422', async () => {
    const r = await signedFetch(payload({
      assignment_source: 'energy',
      assignee_worker_ref: 'W-p2b2-1',
      skill_tags: ['hvac_special'],
    }));
    expect(r.status).toBe(422);
    expect(state.createCalls).toHaveLength(0);
  });

  it('S08 youfu 来源仍走自动派单，skill_tags/catalog 透传', async () => {
    const r = await signedFetch(payload({
      assignment_source: 'youfu',
      skill_tags: ['energy_collection'],
      catalog: 'energy_meter',
    }));
    expect(r.status).toBe(201);
    expect(state.dispatchCalls).toHaveLength(1);
    expect(state.dispatchCalls[0].need.skill_tags).toEqual(['energy_collection']);
    expect(state.dispatchCalls[0].need.catalog).toBe('energy_meter');
  });

  it('C01 processing 工单取消 → cancelled + transition cancel', async () => {
    const r = await signedFetchCancel(cancelPayload());
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.status).toBe('cancelled');
    expect(state.transitionCalls).toHaveLength(1);
    expect(state.transitionCalls[0].to).toBe('cancelled');
    expect(state.transitionCalls[0].opts.eventOverride).toBe('cancel');
    expect(state.transitionCalls[0].opts.fields.cancel_reason).toBe('task cancelled by publisher');
  });

  it('C02 已 cancelled → 幂等，不再 transition', async () => {
    state.workOrder.status = 'cancelled';
    const r = await signedFetchCancel(cancelPayload());
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.idempotent).toBe(true);
    expect(state.transitionCalls).toHaveLength(0);
  });

  it('C03 completed 工单不能取消 → 409', async () => {
    state.workOrder.status = 'completed';
    const r = await signedFetchCancel(cancelPayload());
    expect(r.status).toBe(409);
  });

  it('C04 工单不存在 → 404', async () => {
    state.workOrder = null as any;
    const r = await signedFetchCancel(cancelPayload());
    expect(r.status).toBe(404);
  });

  it('C05 assigned 工单改派 → transition forward + assignee', async () => {
    state.workOrder.status = 'assigned';
    const r = await signedFetchAssign(assignPayload());
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.assignee).toBe('W-p2b2-1');
    expect(state.transitionCalls).toHaveLength(1);
    expect(state.transitionCalls[0].opts.eventOverride).toBe('forward');
    expect(state.transitionCalls[0].opts.fields.assignee).toBe('W-p2b2-1');
    expect(state.workOrder.assignee_id).toBe('W-p2b2-1');
  });

  it('C06 completed 工单不能改派 → 409', async () => {
    state.workOrder.status = 'completed';
    const r = await signedFetchAssign(assignPayload());
    expect(r.status).toBe(409);
  });

  it('C07 未知 worker → 422', async () => {
    state.workOrder.status = 'assigned';
    const r = await signedFetchAssign(assignPayload({ assignee_worker_ref: 'W-UNKNOWN' }));
    expect(r.status).toBe(422);
  });

  it('C08 过期 assignment_seq → stale，不覆盖新执行人', async () => {
    state.workOrder.status = 'assigned';
    state.workOrder.ext.energy_assignment_seq = 2;
    const r = await signedFetchAssign(assignPayload({ assignment_seq: 1 }));
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.stale).toBe(true);
    expect(state.transitionCalls).toHaveLength(0);
  });

  it('C09 缺少 assignment_seq → 422，不能绕过 stale 保护', async () => {
    state.workOrder.status = 'assigned';
    const body = assignPayload();
    delete (body as any).assignment_seq;
    const r = await signedFetchAssign(body);
    expect(r.status).toBe(422);
    expect(state.transitionCalls).toHaveLength(0);
  });
});
