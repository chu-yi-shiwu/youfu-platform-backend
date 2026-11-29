// 渠道契约单一事实源：登录放行矩阵 + 接口渠道守卫。
//
// 为什么必须集中：历史实现只在 /auth/login 里写了两个 if，且 channel 缺省直接跳过；
// H5 不带 channel 就能以 worker 身份登录，“师傅只能小程序”实际不成立。现在：
//   - 登录必须声明 pc / mp / h5（缺省按 pc 兼容旧客户端）；
//   - 角色矩阵只在这里定义；
//   - JWT 落 ch，接口层可强制 pc 管理面 / 移动执行面；
//   - 旧 token 无 ch 时按角色回推（worker=mp，其余=pc），避免升级瞬间踢掉存量会话。
import type { RequestHandler } from 'express';
import { AppError } from './error.js';

export const LOGIN_CHANNELS = ['pc', 'mp', 'h5'] as const;
export type LoginChannel = (typeof LOGIN_CHANNELS)[number];

const ROLE_CHANNELS: Record<string, LoginChannel[]> = {
  // 师傅：小程序是主入口，H5 是同一移动执行域的第二入口；PC 管理端不允许。
  worker: ['mp', 'h5'],
  // 运营：只在 PC 管理端。
  operator: ['pc'],
  // admin / reviewer / dispatcher / 租户自定义岗位：默认三端可用；
  // 自定义岗位若需收口，后续由 role_def 增加 channel policy，不在路由里散写。
};

export function allowedChannelsForRole(role: string): LoginChannel[] {
  return ROLE_CHANNELS[role] ?? [...LOGIN_CHANNELS];
}

export function assertChannelRole(role: string, channel: LoginChannel): void {
  const allowed = allowedChannelsForRole(role);
  if (allowed.includes(channel)) return;
  if (role === 'worker' && channel === 'pc') {
    throw new AppError('CHANNEL_FORBIDDEN', '师傅账号请使用「优服家」小程序或 H5 移动作业端登录', 403);
  }
  if (role === 'operator') {
    throw new AppError('CHANNEL_FORBIDDEN', '运营账号请使用 PC 管理端登录', 403);
  }
  throw new AppError('CHANNEL_FORBIDDEN', `当前账号不能使用 ${channel} 渠道登录`, 403);
}

/** 旧 token 没有 ch：worker 按 mp、其余按 pc 回推；新 token 一律以 ch 为准。 */
export function channelOf(auth: { channel?: string; role?: string } | undefined): LoginChannel {
  const ch = auth?.channel;
  if (ch === 'pc' || ch === 'mp' || ch === 'h5') return ch;
  return auth?.role === 'worker' ? 'mp' : 'pc';
}

export function channelFromToken(payload: Record<string, unknown>): LoginChannel {
  const ch = payload.ch;
  if (ch === 'pc' || ch === 'mp' || ch === 'h5') return ch;
  return payload.role === 'worker' ? 'mp' : 'pc';
}

/** 接口层渠道守卫：用于把 PC 管理面与移动执行面真正分开。 */
export function requireChannel(...allowed: LoginChannel[]): RequestHandler {
  return (_req, res, next) => {
    const ch = channelOf(res.locals.auth);
    if (allowed.includes(ch)) return next();
    return next(new AppError('CHANNEL_FORBIDDEN', `当前渠道 ${ch} 不能访问该接口`, 403));
  };
}
