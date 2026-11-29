import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.YOUFU_IDENTITY_SECRET = 'provision-test-secret';
});

const state: {
  provisioned: { external_user_id: string; worker_ref: string | null; tenant_id: string } | null;
  account: { id: string; active: boolean } | null;
  worker: { id: string; account_id: string | null; active: boolean } | null;
  insertedAccount: boolean;
  insertedWorker: boolean;
} = {
  provisioned: null,
  account: null,
  worker: null,
  insertedAccount: false,
  insertedWorker: false,
};

vi.mock('../db/pool.js', () => ({
  default: { query: async () => ({ rows: [], rowCount: 0 }) },
  withTenantClient: async (_tenantId: string, fn: (client: any) => unknown) => fn({
    query: async (sql: unknown, params: any[] = []) => {
      const s = String(sql).toLowerCase();
      if (s.includes('tenant_registry')) {
        return { rows: [{ status: 'active' }], rowCount: 1 };
      }
      if (s.includes('from identity_provision')) {
        return { rows: state.provisioned ? [state.provisioned] : [], rowCount: state.provisioned ? 1 : 0 };
      }
      if (s.includes('insert into identity_provision')) {
        state.provisioned = {
          external_user_id: state.account?.id ?? 'UY-1',
          worker_ref: state.worker?.id ?? (params[3] as string | null),
          tenant_id: params[1],
        };
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('from account_user')) {
        return { rows: state.account ? [state.account] : [], rowCount: state.account ? 1 : 0 };
      }
      if (s.includes('insert into account_user')) {
        state.insertedAccount = true;
        state.account = { id: 'UY-1', active: true };
        return { rows: [{ id: 'UY-1', role: params[4], active: true }], rowCount: 1 };
      }
      if (s.includes('from worker')) {
        return { rows: state.worker ? [state.worker] : [], rowCount: state.worker ? 1 : 0 };
      }
      if (s.includes('insert into worker')) {
        state.insertedWorker = true;
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('update worker')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  }),
}));

import router from '../routes/identityProvision.js';
import { errorMiddleware } from '../middleware/error.js';

let server: Server;
let url = '';

function post(body: any, secret = 'provision-test-secret') {
  return fetch(`${url}/api/v1/internal/identity/provision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-secret': secret },
    body: JSON.stringify(body),
  });
}

const validBody = {
  request_id: 'IR-TEST',
  tenant_id: 't-1',
  name: '测试用户',
  phone: '13900001111',
  role: 'operator',
  identity_type: 'collector',
  worker_required: true,
  worker_ref: 'W-1',
  energy_user_id: 'U-ENERGY-1',
  energy_tenant_id: 't-energy-1',
  idempotency_key: 'IR-TEST',
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  state.provisioned = null;
  state.account = null;
  state.worker = null;
  state.insertedAccount = false;
  state.insertedWorker = false;
});

describe('POST /api/v1/internal/identity/provision', () => {
  it('拒绝错误 internal secret', async () => {
    const r = await post(validBody, 'wrong');
    expect(r.status).toBe(401);
  });

  it('创建 account_user + worker，并落幂等账本', async () => {
    const r = await post(validBody);
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.ok).toBe(true);
    expect(body.external_user_id).toBe('UY-1');
    expect(body.worker_ref).toBe('W-1');
    expect(state.insertedAccount).toBe(true);
    expect(state.insertedWorker).toBe(true);
    expect(state.provisioned?.external_user_id).toBe('UY-1');
  });

  it('同一 idempotency_key 重放返回原结果，不重复建号', async () => {
    state.provisioned = { external_user_id: 'UY-OLD', worker_ref: 'W-OLD', tenant_id: 't-1' };
    const r = await post(validBody);
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.external_user_id).toBe('UY-OLD');
    expect(body.worker_ref).toBe('W-OLD');
    expect(state.insertedAccount).toBe(false);
  });

  it('停用账号拒绝', async () => {
    state.account = { id: 'UY-1', active: false };
    const r = await post(validBody);
    expect(r.status).toBe(409);
  });

  it('worker 已绑定其他账号拒绝', async () => {
    state.account = { id: 'UY-1', active: true };
    state.worker = { id: 'W-1', account_id: 'UY-OTHER', active: true };
    const r = await post(validBody);
    expect(r.status).toBe(409);
  });
});
