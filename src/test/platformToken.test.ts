import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  PlatformTokenError,
  verifyPlatformTokenWithJwks,
} from '../repo/platformToken.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
const jwks = { keys: [{ ...jwk, kid: 'kid-1', use: 'sig', alg: 'RS256' }] };
const issuer = 'https://iam.test';
const audience = 'youfu-api';

function sign(overrides: Record<string, unknown> = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' })).toString('base64url');
  const now = 1_800_000_000;
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    aud: audience,
    sub: 'U-1',
    tid: 't-1',
    sid: 'S-1',
    iat: now,
    exp: now + 900,
    ...overrides,
  })).toString('base64url');
  const input = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${signature}`;
}

function verify(token: string, now = 1_800_000_100) {
  return verifyPlatformTokenWithJwks(token, jwks, { issuer, audience, now });
}

function expectCode(token: string, code: string, now = 1_800_000_100) {
  try {
    verify(token, now);
    throw new Error(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(PlatformTokenError);
    expect((error as PlatformTokenError).code).toBe(code);
  }
}

describe('platform token verifier', () => {
  it('验签并返回 sub/tid', () => {
    const claims = verify(sign());
    expect(claims.sub).toBe('U-1');
    expect(claims.tid).toBe('t-1');
  });

  it('错误 aud 拒绝', () => {
    expectCode(sign({ aud: 'energy-api' }), 'bad_audience');
  });

  it('过期拒绝', () => {
    expectCode(sign({ exp: 1_800_000_000 - 1 }), 'expired');
  });

  it('篡改 payload 拒绝', () => {
    const [h, p, s] = sign().split('.');
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    payload.sub = 'U-ATTACKER';
    const tampered = `${h}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${s}`;
    expectCode(tampered, 'bad_signature');
  });

  it('kid 不存在拒绝', () => {
    const token = sign();
    const [h, p, s] = token.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    header.kid = 'kid-other';
    const changed = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${p}.${s}`;
    expectCode(changed, 'bad_kid');
  });
});
