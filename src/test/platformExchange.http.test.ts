import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.JWT_SECRET = 'exchange-test-secret';
  process.env.PLATFORM_ISSUER = 'https://iam.test';
});

const state: { mapping: any | null; tokenError: boolean } = {
  mapping: { tenant_id: 't-youfu', external_user_id: 'UY-1', worker_ref: 'W-1' },
  tokenError: false,
};

vi.mock('../repo/platformToken.js', async () => {
  const actual = await vi.importActual('../repo/platformToken.js') as any;
  return {
    ...actual,
    verifyPlatformAccessToken: async () => {
      if (state.tokenError) {
        throw new actual.PlatformTokenError('bad_signature', 'bad signature');
      }
      return { sub: 'U-1', tid: 't-1', iss: 'https://iam.test', aud: 'youfu-api', exp: 9999999999 };
    },
  };
});

vi.mock('../db/pool.js', () => ({
  default: {
    query: async () => ({ rows: [{ result: state.mapping }] }),
  },
  withTenantClient: async (_tenantId: string, fn: (client: any) => unknown) => fn({
    query: async (sql: string) => {
      if (String(sql).includes('tenant_registry')) {
        return { rows: [{ status: 'active' }] };
      }
      if (String(sql).includes('from account_user')) {
        return { rows: [{
          id: 'UY-1',
          tenant_id: 't-youfu',
          username: '13900001111',
          password_hash: 'x',
          display_name: '测试',
          role: 'operator',
          active: true,
          wx_openid: null,
          phone: '13900001111',
          token_version: 1,
        }] };
      }
      return { rows: [] };
    },
  }),
}));

vi.mock('../middleware/role.js', () => ({
  listPerms: async () => ['ticket.manage'],
}));

import router from '../routes/platformExchange.js';
import { errorMiddleware } from '../middleware/error.js';

let server: Server;
let url = '';

function post(body: any) {
  return fetch(`${url}/api/v1/auth/platform-exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  state.mapping = { tenant_id: 't-youfu', external_user_id: 'UY-1', worker_ref: 'W-1' };
  state.tokenError = false;
});

describe('POST /api/v1/auth/platform-exchange', () => {
  it('平台 token + 映射 -> 优服家 token', async () => {
    const r = await post({ platform_access_token: 'a'.repeat(40) });
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.ok).toBe(true);
    expect(body.token).toBeTruthy();
    expect(body.user.id).toBe('UY-1');
    expect(body.permissions).toEqual(['ticket.manage']);
  });

  it('无 identity_provision 映射 -> 403', async () => {
    state.mapping = null;
    const r = await post({ platform_access_token: 'a'.repeat(40) });
    expect(r.status).toBe(403);
    const body = await r.json() as any;
    expect(body.code).toBe('IDENTITY_NOT_PROVISIONED');
  });

  it('无效平台 token -> 401', async () => {
    state.tokenError = true;
    const r = await post({ platform_access_token: 'a'.repeat(40) });
    expect(r.status).toBe(401);
    const body = await r.json() as any;
    expect(body.code).toBe('PLATFORM_TOKEN_INVALID');
  });
});
