import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.YOUFU_IDENTITY_SECRET = 'tenant-provision-secret';
});

const state: {
  existingStatus: string | null;
  insertedTenant: boolean;
  provisioned: boolean;
} = {
  existingStatus: null,
  insertedTenant: false,
  provisioned: false,
};

vi.mock('../db/pool.js', () => {
  const client = {
    query: async (sql: unknown) => {
      const s = String(sql).toLowerCase();
      if (s.includes('insert into tenant_registry')) {
        state.insertedTenant = true;
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  return {
    default: {
      query: async (sql: unknown) => {
        const s = String(sql).toLowerCase();
        if (s.includes('select status from tenant_registry')) {
          return {
            rows: state.existingStatus ? [{ status: state.existingStatus }] : [],
            rowCount: state.existingStatus ? 1 : 0,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => client,
    },
    withTenantClient: async (_tenantId: string, fn: (c: any) => unknown) => fn(client),
  };
});

vi.mock('../repo/tenantProvision.js', () => ({
  provisionNewTenantContent: async () => {
    state.provisioned = true;
    return {
      categoriesCopied: 0,
      workflowDefSource: 'default',
      adminUsername: 'admin',
      adminPassword: 'generated-pass',
      permBaseline: 'inherited',
      permRolesSnapshotted: [],
      onboardingHints: [],
    };
  },
}));

import router from '../routes/internalTenantProvision.js';
import { errorMiddleware } from '../middleware/error.js';

let server: Server;
let url = '';

function post(body: any, secret = 'tenant-provision-secret') {
  return fetch(`${url}/api/v1/internal/tenant/provision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-secret': secret },
    body: JSON.stringify(body),
  });
}

const validBody = {
  request_id: 'IR-NEW-TENANT-1',
  tenant_id: 't-energy-new',
  name: '新机构',
  category: 'other',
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
  state.existingStatus = null;
  state.insertedTenant = false;
  state.provisioned = false;
});

describe('POST /api/v1/internal/tenant/provision', () => {
  it('拒绝错误 internal secret', async () => {
    const r = await post(validBody, 'wrong');
    expect(r.status).toBe(401);
    expect(state.insertedTenant).toBe(false);
  });

  it('创建 tenant_registry + 模板内容', async () => {
    const r = await post(validBody);
    expect(r.status).toBe(201);
    const body = await r.json() as any;
    expect(body.ok).toBe(true);
    expect(body.tenant_id).toBe('t-energy-new');
    expect(body.existing).toBe(false);
    expect(state.insertedTenant).toBe(true);
    expect(state.provisioned).toBe(true);
  });

  it('已存在 active 租户 -> 幂等返回，不重复复制', async () => {
    state.existingStatus = 'active';
    const r = await post(validBody);
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.existing).toBe(true);
    expect(state.insertedTenant).toBe(false);
    expect(state.provisioned).toBe(false);
  });

  it('已存在但 suspended -> 409', async () => {
    state.existingStatus = 'suspended';
    const r = await post(validBody);
    expect(r.status).toBe(409);
  });

  it('非法 tenant_id -> 400', async () => {
    const r = await post({ ...validBody, tenant_id: 'X' });
    expect(r.status).toBe(400);
  });
});
