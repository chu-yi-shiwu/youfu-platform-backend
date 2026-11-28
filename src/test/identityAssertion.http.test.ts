import { describe, it, expect, vi, beforeAll } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.hoisted(() => {
  process.env.YOUFU_IDENTITY_SECRET = 'assert-test-secret';
});

vi.mock('../db/pool.js', () => ({
  withTenantClient: async (_tenantId: string, fn: (client: any) => any) => fn({
    query: async () => ({ rows: [{ id: 'W-ASSERT-1' }] }),
  }),
}));

import router from '../routes/identityAssertion.js';
import { errorMiddleware } from '../middleware/error.js';

let server: Server;
let url = '';

beforeAll(async () => {
  const app = express();
  app.use((_req, res, next) => {
    res.locals.auth = {
      tenantId: 't-1',
      userId: 'u-1',
      username: 'alice',
      role: 'admin',
      requestId: 'req-test',
      authMode: 'prod',
    };
    next();
  });
  app.use('/api/v1', router);
  app.use(errorMiddleware);
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  const addr = server.address() as AddressInfo;
  url = `http://127.0.0.1:${addr.port}`;
});

describe('POST /api/v1/internal/identity/assertion', () => {
  it('returns a signed short-lived assertion', async () => {
    const r = await fetch(`${url}/api/v1/internal/identity/assertion`, { method: 'POST' });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.ok).toBe(true);
    const [encoded, sig] = String(body.assertion).split('.');
    const raw = Buffer.from(encoded, 'base64url');
    const expected = crypto.createHmac('sha256', 'assert-test-secret').update(raw).digest('hex');
    expect(sig).toBe(expected);
    const payload = JSON.parse(raw.toString('utf8'));
    expect(payload.external_tenant_id).toBe('t-1');
    expect(payload.external_user_id).toBe('u-1');
    expect(payload.worker_ref).toBe('W-ASSERT-1');
    expect(payload.source_system).toBe('youfu');
    expect(payload.exp - payload.iat).toBe(120);
    expect(payload.jti).toBeTruthy();
  });
});
