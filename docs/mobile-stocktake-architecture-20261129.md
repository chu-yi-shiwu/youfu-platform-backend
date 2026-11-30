# 移动盘点架构（r11.18，2026-11-29）

## 1. 背景

r11.17 之前，盘点只有 PC 管理端接口 `/assets/stocktakes`：

- worker 账号在 PC 登录被 `CHANNEL_FORBIDDEN` 拦截；
- H5 登录请求不带 `channel`，后端按“老客户端”放行，形成渠道旁路；
- H5/小程序都没有盘点页，15 个 worker 账号虽然能登录，却不能执行盘点；
- `POST /accounts` 的 schema 不含 `phone`，前端传了也被 Zod 剥掉，账号手机号恒为 NULL；
- 扫码没有幂等键，弱网重试会重复写流水/重复计数。

r11.18 不做 H5 一次性补丁，按“渠道契约 + 移动 BFF + 共享领域服务 + 离线幂等”一次做完整。

## 2. 渠道契约

### 2.1 枚举

```text
pc  PC 管理端
mp  微信小程序
h5  H5 移动作业端
```

### 2.2 角色矩阵

| 角色 | pc | mp | h5 |
| --- | --- | --- | --- |
| worker | ✗ | ✓ | ✓ |
| operator | ✓ | ✗ | ✗ |
| admin / reviewer / dispatcher / 自定义岗位 | ✓ | ✓ | ✓ |

单一事实源：`src/middleware/channel.ts`。

### 2.3 登录与 token

- `POST /auth/login` 接受 `channel`；缺省按 `pc` 处理，不再“缺省放行”；
- token 增加 `ch` claim；
- 旧 token 无 `ch`：worker 回推 `mp`，其余回推 `pc`，避免升级瞬间踢掉存量会话；
- `POST /auth/wx-login` 固定 `mp`，不接受客户端自报 `pc` 绕开 operator 收口；
- 邀请码兑换固定 `mp`。

### 2.4 接口层守卫

- PC 管理面 `/assets/stocktakes/**`、`/assets/:id/tags/**`：`requireChannel('pc')`；
- 移动执行面 `/mobile/stocktakes/**`：`requireChannel('h5','mp')`；
- 渠道守卫与 RBAC 分层：渠道决定“从哪个端来”，权限点决定“能不能做”。

## 3. 领域模型

### 3.1 计划执行范围

`asset_stocktake` 新增 `assigned_department_id uuid REFERENCES dept(id)`。

可见/可执行优先级：

```text
admin
  > assigned_account_id（指定个人）
  > assigned_department_id（指定科室，匹配 worker.department_id）
  > 租户级（两者都为空，有 asset.stocktake.execute 即可）
```

- 指定个人后，同科室其他人也不能扫；
- 指定科室后，只有该科室已绑定、启用中的 worker 能扫；
- 非 admin 没有绑定 worker 档案 → 403；
- 移动端列表/详情对不可见计划返回 404，避免枚举。

### 3.2 扫描流水幂等

`asset_stocktake_scan_log` 新增：

```text
client_scan_id uuid
channel        text check (channel in ('pc','mp','h5'))
unique (tenant_id, stocktake_id, client_scan_id) where client_scan_id is not null
```

- 客户端每条扫码生成 UUID v4；
- 同 `client_scan_id` 重试：直接返回既有明细，`duplicate=true`，不再改数/不再写流水；
- 批扫预加载已有幂等键，批内重复也只处理一次；
- `channel` 由 token 的 `ch` 写入，客户端不能伪造。

## 4. API 契约

### 4.1 移动执行面（H5 / 小程序共用）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/mobile/stocktakes?limit=&offset=` | 我的计划；按账号/科室/租户级过滤 |
| GET | `/api/v1/mobile/stocktakes/:id` | 计划头 + 统计 + 最近 20 条流水 + `can_scan` |
| GET | `/api/v1/mobile/stocktakes/:id/items?result=&q=&limit=&offset=` | 分页/搜索明细，移动端不拉 5000 条 |
| POST | `/api/v1/mobile/stocktakes/:id/scan` | 单条扫码，body 含 `client_scan_id` |
| POST | `/api/v1/mobile/stocktakes/:id/scan-batch` | 批扫/离线补传，最多 500 条 |

权限：`asset.manage` 或 `asset.stocktake.execute`；模块门禁 `asset`；渠道 `h5|mp`。

### 4.2 PC 管理面（保持不变，仅加渠道守卫）

```text
POST /assets/stocktakes                 创建（可 assigned_username / assigned_department_id）
POST /assets/stocktakes/:id/start       启动快照
POST /assets/stocktakes/:id/submit      提交（未扫记盘亏）
POST /assets/stocktakes/:id/approve     审批（maker-checker）
POST /assets/stocktakes/:id/reject      驳回
PATCH /assets/stocktakes/:id/items/:itemId  单条修正
GET  /assets/stocktakes/:id/export      CSV
```

管理动作不在移动端开放，避免绕过 maker-checker。

## 5. 离线队列

H5 实现：`h5/stocktakeQueue.ts`。

- 按 `stocktake_id` 分桶存 localStorage（上限 2000 条/计划）；
- 在线：单条立即回传；网络错误/5xx 落队列；
- 离线：直接落队列，页面显示待补传数量；
- 恢复网络/重新打开页面：按 50 条一批调 `scan-batch`；
- 成功后按 `client_scan_id` 移除；失败保留；
- 后端幂等键保证重试安全。

H5 微信内相机扫码：`h5/wxJssdk.ts` 共享 JSSDK，录音/扫码只做一次 `wx.config`；微信外浏览器回退手输/USB。当前生产缺公众号 `WECHAT_APPID/WECHAT_APPSECRET`，接口 503，实际回退；`MP_*` 是小程序凭证不可代替。

H5 工作台已移除盘点入口（h5 r4），**小程序是唯一移动盘点端**；H5 盘点路由仅保留内部兜底/调试。

小程序接入同一契约：主站小程序 5.10.5 已实现列表/详情/`wx.scanCode`/手输/离线队列，调同一组 `/mobile/stocktakes` 接口，不需要新后端分支；pilot 小程序尚未更新。

## 6. 账号手机号

- `POST /accounts` schema 增加 `phone`，校验 1 开头 11 位；
- `createUser` 与 `POST /workers/with-account` 都写 `account_user.phone`；
- 144 迁移回填“worker + 用户名=11 位手机号 + phone 为空”的历史账号；
- 迁移合同增加 `account.worker_phone_backfill` 探针。

## 7. 迁移

| 文件 | 内容 |
| --- | --- |
| `143_mobile_stocktake_architecture.sql` | 科室执行人、`client_scan_id`、`channel`、唯一索引、查询索引 |
| `144_account_phone_backfill.sql` | worker 手机号用户名账号 phone 回填 |

账本：仓库迁移 148 + 4 历史别名 = 152；Schema 探针 23。

## 8. 非目标

- 科室级借出范围（借出仍是租户级，需要资产部门/岗位范围，另立设计）；
- UHF/RFID 硬件接入（接口已预留 `epc`/`scan_method`）；
- pilot 小程序盘点页（主站 5.10.5 已实现；pilot 仍为旧版，需单独发版）；
- H5 非微信浏览器原生相机扫码（微信内已支持；其他浏览器手输/USB）；
- 盘点离线冲突合并（当前同资产重复扫以最后一次为准，流水保留全部重试审计）。
