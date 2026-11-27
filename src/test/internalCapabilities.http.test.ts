import { describe, it, expect, vi, beforeAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.YOUFU_CAPABILITY_SECRET = 'cap-test-secret';
});

const state = { userFound: true };

vi.mock('../db/pool.js', () => ({
  default: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
  withTenantClient: async (_tid: string, fn: (c: any) => unknown) => fn({
    query: vi.fn(async (sql: unknown, params?: any[]) => {
      const s = String(sql);
      if (s.includes('tenant_registry')) {
        return { rows: [{ status: 'active' }], rowCount: 1 };
      }
      if (s.includes('from account_user')) {
        if (!state.userFound || params?.[1] !== 'u-1') {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ id: 'u-1', role: 'admin', active: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  }),
  assertSafeTenantId: (t: string) => t,
}));
vi.mock('../modules/service.js', () => ({
  tenantModules: vi.fn(async () => [
    { key: 'work_order', label: '工单管理', description: '', enabled: true },
    { key: 'settlement', label: '结算管理', description: '', enabled: true },
    { key: 'system', label: '系统管理', description: '', enabled: true },
  ]),
  userModuleKeys: vi.fn(async () => ['work_order', 'settlement']),
}));
vi.mock('../middleware/role.js', () => ({
  listPerms: vi.fn(async () => ['ticket.manage', 'settlement.read']),
}));

import router from '../routes/internalCapabilities.js';
import { errorMiddleware } from '../middleware/error.js';

let server: Server;
let url = '';

function call(params: string, secret = 'cap-test-secret') {
  return fetch(`${url}/api/v1/internal/capabilities?${params}`, {
    headers: { 'x-internal-secret': secret },
  });
}

beforeAll(async () => {
  const app = express();
  app.use('/api/v1', router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  const addr = server.address() as AddressInfo;
  url = `http://127.0.0.1:${addr.port}`;
});

describe('GET /api/v1/internal/capabilities', () => {
  it('valid secret → modules + permissions', async () => {
    state.userFound = true;
    const r = await call('external_tenant_id=t-1&external_user_id=u-1');
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.role).toBe('admin');
    expect(j.modules.map((m: any) => m.key)).toEqual(['work_order', 'settlement']);
    expect(j.permissions).toContain('settlement.read');
  });

  it('bad secret → 401', async () => {
    const r = await call('external_tenant_id=t-1&external_user_id=u-1', 'wrong');
    expect(r.status).toBe(401);
  });

  it('unknown/inactive account_user → 404', async () => {
    state.userFound = false;
    const r = await call('external_tenant_id=t-1&external_user_id=u-1');
    expect(r.status).toBe(404);
  });
});
