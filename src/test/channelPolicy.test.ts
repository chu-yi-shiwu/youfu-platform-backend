// 渠道契约单一事实源的负控制：
// - worker 不能 PC，但 mp/h5 可以；
// - operator 只能 PC；
// - admin/自定义岗位默认三端可用；
// - 旧 token 无 ch 时，worker 回推 mp、其余回推 pc；
// - 登录 schema 的 h5 渠道不是“缺省放行”的后门。
import { describe, expect, it } from 'vitest';
import {
  allowedChannelsForRole,
  assertChannelRole,
  channelFromToken,
  channelOf,
  type LoginChannel,
} from '../middleware/channel.js';

function forbidden(fn: () => void): any {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

describe('channel policy', () => {
  it('worker 只允许 mp/h5，operator 只允许 pc', () => {
    expect(allowedChannelsForRole('worker').sort()).toEqual(['h5', 'mp']);
    expect(allowedChannelsForRole('operator')).toEqual(['pc']);
    expect(allowedChannelsForRole('admin').sort()).toEqual(['h5', 'mp', 'pc']);
  });

  it('worker + pc 403；worker + h5/mp 放行', () => {
    const e = forbidden(() => assertChannelRole('worker', 'pc'));
    expect(e).toMatchObject({ code: 'CHANNEL_FORBIDDEN', status: 403 });
    expect(() => assertChannelRole('worker', 'h5')).not.toThrow();
    expect(() => assertChannelRole('worker', 'mp')).not.toThrow();
  });

  it('operator + mp/h5 403；operator + pc 放行', () => {
    expect(forbidden(() => assertChannelRole('operator', 'mp'))).toMatchObject({ status: 403 });
    expect(forbidden(() => assertChannelRole('operator', 'h5'))).toMatchObject({ status: 403 });
    expect(() => assertChannelRole('operator', 'pc')).not.toThrow();
  });

  it('admin 三端可用；未知自定义岗位默认三端可用', () => {
    for (const ch of ['pc', 'mp', 'h5'] as LoginChannel[]) {
      expect(() => assertChannelRole('admin', ch)).not.toThrow();
      expect(() => assertChannelRole('custom_role', ch)).not.toThrow();
    }
  });

  it('旧 token 无 ch：worker 回推 mp，其余回推 pc；显式 ch 优先', () => {
    expect(channelOf({ role: 'worker' })).toBe('mp');
    expect(channelOf({ role: 'admin' })).toBe('pc');
    expect(channelOf({ role: 'operator' })).toBe('pc');
    expect(channelOf({ role: 'worker', channel: 'pc' })).toBe('pc');
    expect(channelOf({ role: 'operator', channel: 'h5' })).toBe('h5');
  });

  it('JWT payload 的 ch 只接受 pc/mp/h5，其余按角色回推', () => {
    expect(channelFromToken({ role: 'worker', ch: 'h5' })).toBe('h5');
    expect(channelFromToken({ role: 'worker', ch: 'pc' })).toBe('pc');
    expect(channelFromToken({ role: 'worker' })).toBe('mp');
    expect(channelFromToken({ role: 'admin' })).toBe('pc');
    expect(channelFromToken({ role: 'worker', ch: 'bogus' })).toBe('mp');
  });
});
