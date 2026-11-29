// 平台 IAM access token 验签（RS256 + JWKS）。
// 优服家只验平台 token，不接受租户密码/JWT 冒充平台身份。
import crypto from 'node:crypto';

export type PlatformTokenErrorCode =
  | 'config_missing'
  | 'malformed'
  | 'bad_alg'
  | 'bad_kid'
  | 'bad_signature'
  | 'bad_issuer'
  | 'bad_audience'
  | 'expired'
  | 'not_yet_valid'
  | 'jwks_unavailable';

export class PlatformTokenError extends Error {
  code: PlatformTokenErrorCode;

  constructor(code: PlatformTokenErrorCode, message: string) {
    super(message);
    this.name = 'PlatformTokenError';
    this.code = code;
  }
}

export interface PlatformClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  tid: string;
  sid?: string;
  exp: number;
  iat?: number;
  [key: string]: unknown;
}

interface Jwks {
  keys: Array<Record<string, unknown>>;
}

let jwksCache: { url: string; jwks: Jwks; expiresAt: number } | null = null;

function b64urlJson(part: string): any {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new PlatformTokenError('malformed', 'token part is not valid JSON');
  }
}

function audiences(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

export function verifyPlatformTokenWithJwks(
  token: string,
  jwks: Jwks,
  options: { issuer: string; audience: string; now?: number },
): PlatformClaims {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new PlatformTokenError('malformed', 'JWT must have 3 parts');
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = b64urlJson(encodedHeader);
  const payload = b64urlJson(encodedPayload);

  if (header.alg !== 'RS256') {
    throw new PlatformTokenError('bad_alg', `unsupported alg: ${String(header.alg)}`);
  }
  if (typeof header.kid !== 'string' || !header.kid) {
    throw new PlatformTokenError('bad_kid', 'token kid missing');
  }
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk) throw new PlatformTokenError('bad_kid', 'token kid not found in JWKS');

  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  } catch {
    throw new PlatformTokenError('jwks_unavailable', 'invalid JWKS key');
  }
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
    publicKey,
    Buffer.from(encodedSignature, 'base64url'),
  );
  if (!valid) throw new PlatformTokenError('bad_signature', 'token signature is invalid');

  if (payload.iss !== options.issuer) {
    throw new PlatformTokenError('bad_issuer', `unexpected issuer: ${String(payload.iss)}`);
  }
  if (!audiences(payload.aud).includes(options.audience)) {
    throw new PlatformTokenError('bad_audience', `unexpected audience: ${String(payload.aud)}`);
  }

  const now = Math.floor(options.now ?? Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) {
    throw new PlatformTokenError('expired', 'token expired');
  }
  if (typeof payload.iat === 'number' && payload.iat > now + 60) {
    throw new PlatformTokenError('not_yet_valid', 'token issued in the future');
  }
  if (typeof payload.sub !== 'string' || !payload.sub) {
    throw new PlatformTokenError('malformed', 'token sub missing');
  }
  if (typeof payload.tid !== 'string' || !payload.tid) {
    throw new PlatformTokenError('malformed', 'token tid missing');
  }
  return payload as PlatformClaims;
}

export async function verifyPlatformAccessToken(
  token: string,
  options: { now?: number } = {},
): Promise<PlatformClaims> {
  const issuer = String(process.env.PLATFORM_ISSUER || '').trim().replace(/\/+$/, '');
  const audience = String(process.env.PLATFORM_AUDIENCE_YOUFU || 'youfu-api').trim();
  if (!issuer) throw new PlatformTokenError('config_missing', 'PLATFORM_ISSUER 未配置');
  const jwksUrl = String(
    process.env.PLATFORM_JWKS_URL || `${issuer}/.well-known/jwks.json`,
  ).trim();
  const now = Math.floor(options.now ?? Date.now() / 1000);

  let jwks: Jwks;
  if (jwksCache && jwksCache.url === jwksUrl && jwksCache.expiresAt > now) {
    jwks = jwksCache.jwks;
  } else {
    let response;
    try {
      response = await fetch(jwksUrl, { signal: AbortSignal.timeout(5000) });
    } catch {
      throw new PlatformTokenError('jwks_unavailable', 'JWKS fetch failed');
    }
    if (!response.ok) {
      throw new PlatformTokenError('jwks_unavailable', `JWKS HTTP ${response.status}`);
    }
    try {
      jwks = await response.json() as Jwks;
    } catch {
      throw new PlatformTokenError('jwks_unavailable', 'JWKS is not JSON');
    }
    if (!Array.isArray(jwks.keys) || jwks.keys.length === 0) {
      throw new PlatformTokenError('jwks_unavailable', 'JWKS has no keys');
    }
    jwksCache = { url: jwksUrl, jwks, expiresAt: now + 600 };
  }

  return verifyPlatformTokenWithJwks(token, jwks, { issuer, audience, now });
}
