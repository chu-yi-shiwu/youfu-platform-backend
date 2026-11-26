// energySettlements.http.test.ts —— P2-C4 payer 确认 HTTP 测试。
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.ENERGY_WEBHOOK_SECRET = 'p2c4-test-wh-secret';
  process.env.JWT_SECRET = 'p2c4-test-jwt-secret';
});

const SETTLEMENT_ID = '00000000-0000-4000-8000-000000000001';

const state = {
  settlement: {
    id: SETTLEMENT_ID,
    tenant_id: 't-s',
    settlement_no: 'STL-1',
    status: 'confirmed',
    confirmed_at: new Date('2026-11-25T00:00:00Z'),
    payer_confirmed_at: null as Date | null,
    payer_confirmed_by: null as string | null,
    settled_at: null as Date | null,
  },
  itemCount: 1,
  updateCalls: 0,
  events: [] as any[],
};

vi.mock('../db/pool.js', () => ({
  default: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
  withTenantClient: async (_tid: string, fn: (c: any) => unknown) => fn({
    query: vi.fn(async (sql: unknown, params?: any[]) => {
      const s = String(sql);
      if (s.includes('tenant_registry')) {
        return { rows: [{ status: 'active' }], rowCount: 1 };
      }
      if (s.includes('from settlement where id')) {
        return { rows: state.settlement ? [{ ...state.settlement }] : [], rowCount: state.settlement ? 1 : 0 };
      }
      if (s.includes('from settlement_item')) {
        return { rows: state.itemCount > 0 ? [{ ok: 1 }] : [], rowCount: state.itemCount };
      }
      if (s.includes('update settlement')) {
        state.updateCalls += 1;
        state.settlement = {
          ...state.settlement,
          payer_confirmed_at: new Date('2026-11-25T01:00:00Z'),
          payer_confirmed_by: 'energy-platform',
          settled_at: new Date('2026-11-25T01:00:00Z'),
        };
        return { rows: [{ ...state.settlement }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  }),
  assertSafeTenantId: (t: string) => t,
}));
vi.mock('../db/eventBus.js', () => ({
  emitDomainEvent: vi.fn(async (_c: any, evt: any) => { state.events.push(evt); }),
}));

import router from '../routes/energySettlements.js';
import { errorMiddleware } from '../middleware/error.js';

const SECRET = 'p2c4-test-wh-secret';
let server: Server;
let url = '';

function signedFetch(body: Record<string, unknown>, secret = SECRET) {
  const raw = JSON.stringify(body);
  const ts = Date.now();
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`, 'utf8').digest('hex');
  return fetch(url + '/api/v1/energy/settlements/payer-confirm', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Energy-Timestamp': String(ts),
      'X-Energy-Signature': sig,
    },
    body: raw,
  });
}

function body(over: Record<string, unknown> = {}) {
  return {
    event_id: 'EV-STL-1',
    external_tenant_id: 't-s',
    settlement_id: SETTLEMENT_ID,
    task_ref: 'TASK-S-1',
    payer_tenant_id: 't-pub',
    payee_tenant_id: 't-exec',
    execution_tenant_id: 't-exec',
    amount: 1200,
    currency: 'CNY',
    confirmed_by: 'U-1',
    ...over,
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
  state.settlement = {
    id: SETTLEMENT_ID,
    tenant_id: 't-s',
    settlement_no: 'STL-1',
    status: 'confirmed',
    confirmed_at: new Date('2026-11-25T00:00:00Z'),
    payer_confirmed_at: null,
    payer_confirmed_by: null,
    settled_at: null,
  };
  state.itemCount = 1;
  state.updateCalls = 0;
  state.events.length = 0;
});

describe('POST /api/v1/energy/settlements/payer-confirm', () => {
  it('confirmed → payer_confirmed + settled_at + domain event', async () => {
    const r = await signedFetch(body());
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.status).toBe('settled');
    expect(state.updateCalls).toBe(1);
    expect(state.settlement.payer_confirmed_at).toBeTruthy();
    expect(state.settlement.settled_at).toBeTruthy();
    expect(state.events).toHaveLength(1);
    expect(state.events[0].type).toBe('settlement_payer_confirmed');
  });

  it('已 payer_confirmed → 幂等，不重复 update', async () => {
    state.settlement.payer_confirmed_at = new Date('2026-11-25T01:00:00Z');
    state.settlement.settled_at = new Date('2026-11-25T01:00:00Z');
    const r = await signedFetch(body());
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.idempotent).toBe(true);
    expect(state.updateCalls).toBe(0);
  });

  it('draft / voided → 409', async () => {
    state.settlement.status = 'draft';
    expect((await signedFetch(body())).status).toBe(409);
    state.settlement.status = 'voided';
    expect((await signedFetch(body())).status).toBe(409);
  });

  it('结算单不存在 → 404', async () => {
    state.settlement = null as any;
    expect((await signedFetch(body())).status).toBe(404);
  });

  it('task_ref 不在结算单 → 422', async () => {
    state.itemCount = 0;
    const r = await signedFetch(body());
    expect(r.status).toBe(422);
    const j = (await r.json()) as any;
    expect(j.code).toBe('TASK_NOT_IN_SETTLEMENT');
  });

  it('坏签名 → 401', async () => {
    const r = await signedFetch(body(), 'wrong-secret');
    expect(r.status).toBe(401);
  });
});
