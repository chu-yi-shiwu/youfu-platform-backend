// 微信 JSSDK 凭证边界：H5 wx.config 必须用公众号 WECHAT_*；
// MP_* 是小程序凭证（登录/订阅消息），不能别名进 JSSDK，否则是假可用。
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

  it('MP_APPID/MP_APPSECRET 是小程序凭证，不能启用 H5 JSSDK', async () => {
    clearEnv();
    process.env.MP_APPID = 'wx-mp';
    process.env.MP_APPSECRET = 'secret-mp';
    expect(await configured()).toBe(false);
  });

  it('公众号 WECHAT_APPID/WECHAT_APPSECRET 可用', async () => {
    clearEnv();
    process.env.WECHAT_APPID = 'wx-oa';
    process.env.WECHAT_APPSECRET = 'secret-oa';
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
