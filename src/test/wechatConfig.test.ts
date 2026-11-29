// 微信 JSSDK 凭证别名：生产既有 MP_APPID/MP_APPSECRET，代码曾只认 WECHAT_*，
// 导致 /wechat/jssdk-config 恒 503。这里锁住两套别名同口径。
import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = [
  'WECHAT_APPID', 'WECHAT_APPSECRET',
  'MP_APPID', 'MP_APPSECRET',
  'WECHAT_MP_APPID', 'WECHAT_MP_APPSECRET',
  'WX_MP_APPID', 'WX_MP_SECRET',
];

function clearEnv() {
  for (const k of KEYS) delete process.env[k];
}

async function configured(): Promise<boolean> {
  vi.resetModules();
  const m = await import('../services/wechat.js');
  return m.wechatConfigured();
}

describe('wechat jssdk credentials', () => {
  afterEach(clearEnv);

  it('MP_APPID/MP_APPSECRET 可用', async () => {
    clearEnv();
    process.env.MP_APPID = 'wx-mp';
    process.env.MP_APPSECRET = 'secret-mp';
    expect(await configured()).toBe(true);
  });

  it('WECHAT_APPID/WECHAT_APPSECRET 优先且可用', async () => {
    clearEnv();
    process.env.WECHAT_APPID = 'wx-canonical';
    process.env.WECHAT_APPSECRET = 'secret-canonical';
    expect(await configured()).toBe(true);
  });

  it('都没配置时 fail-closed', async () => {
    clearEnv();
    expect(await configured()).toBe(false);
  });

  it('只有 appid 没有 secret 仍 fail-closed', async () => {
    clearEnv();
    process.env.MP_APPID = 'wx-mp';
    expect(await configured()).toBe(false);
  });
});
