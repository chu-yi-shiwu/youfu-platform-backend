# 资产执行权限拆分 r11.14（2026-11-29）

## 1. 目标

r11.12/r11.13 审查确认：所有资产写操作仍要求 `asset.manage`（默认仅 admin），
operator/worker 无法在现场盘点扫码或办理借出。直接放宽 `asset.manage` 会把建档、
审批、调拨一起放开，属于错误粒度。

本版只拆“执行面”，不改变管理面和审批权：

| 权限点 | 覆盖动作 | 默认授予 |
| --- | --- | --- |
| `asset.stocktake.execute` | 盘点扫码、批量导入实际值 | 无（opt-in） |
| `asset.loan.execute` | 借出、归还、取消借出 | 无（opt-in） |
| `asset.manage` | 盘点创建/启动/提交/修正/审批/导出；调拨申请/审批/接收 | admin（隐式） |

`asset.scan` 继续用于工单侧资产扫码查询，语义不变。

## 2. 后端

- `POST /assets/stocktakes/:id/scan`、`/scan-batch`：
  `requireAnyPermission(['asset.manage','asset.stocktake.execute'])`。
- `POST /assets/:id/loan`、`/assets/loans/:id/return`、`/assets/loans/:id/cancel`：
  `requireAnyPermission(['asset.manage','asset.loan.execute'])`。
- 盘点 `PATCH item`、`submit`、`approve`、`reject`、`cancel`、`create`、`start`、`export`
  仍 `asset.manage`；调拨所有写操作仍 `asset.manage`。
- 审批“创建人不能审批自己”不变；权限与 maker-checker 是两层独立门。

权限定义在 `src/middleware/role.ts`，`defaults: []`。租户管理员在「账号权限」矩阵
按角色授予；未授予时行为与 r11.13 完全一致，不存在隐式扩权。

## 3. 前端

- `AssetStocktakePage`：`canScan = asset.manage || asset.stocktake.execute`。
  - 有 `asset.stocktake.execute`：显示“扫码录入 / 扫码编号录入 / 批量导入标签”；
  - 不显示“新建盘点 / 启动 / 提交 / 审批 / 修正”。
- `AssetOperationsPage`：`canLoan = asset.manage || asset.loan.execute`。
  - 有 `asset.loan.execute`：显示“借出资产 / 归还 / 取消”；
  - 调拨审批/接收仍按 `asset.manage` 显示。
- 页面入口仍由 `asset.scan` 控制；现场角色通常已有 `asset.scan`（默认 operator/dispatcher/worker），
  只需额外授予执行权限点。

## 4. 测试

- `assetStocktake.pglite.test.ts`：worker + `asset.stocktake.execute` 可扫码，但修正/审批/新建均 403。
- `assetOps.pglite.test.ts`：operator + `asset.loan.execute` 可借出/归还，但调拨审批 403；worker 无权限借出 403。
- `AssetStocktakePage.test.tsx`：仅有执行权限时，扫码/批量按钮可见，新建/提交/修正不可见。
- 后端全量：237 文件 / 2737 用例；前端全量：42 文件 / 287 用例。
- CI：run `46252194112` success；artifact `15306487704`。
- live 门禁：144 仓库迁移 + 4 别名 = 148 账本，18/18 Schema probe；SQL 144。
- live `/assets*` 未登录 401；`/pilot/asset-operations`、`/pilot/asset-stocktakes`、`/pilot/asset-labels` 均 200。

## 5. 配置示例

租户管理员在「账号权限」中给 `worker` 授予：

```text
asset.scan
asset.stocktake.execute
```

给 `operator` 授予：

```text
asset.scan
asset.stocktake.execute
asset.loan.execute
```

不要授予 `asset.manage`，否则会把建档/审批/调拨一起放开。

## 6. 边界

- 本版不新增数据库迁移；`role_permission` 表已有租户覆盖能力。
- 未授予执行权限的租户保持 r11.13 行为。
- 现场仍建议保留审批人独立账号，避免执行人与审批人同一人。
- 执行权限本身是**租户级**：未指定执行人的盘点计划，任何有 `asset.stocktake.execute` 的账号都可扫码；
  r11.17 起可用 `assigned_username` 指定执行人，r11.18 起可用 `assigned_department_id` 指定执行科室；
  账号优先于科室，二者都留空才回到租户级。借出仍是租户级。
  若要按科室隔离借出，需要资产部门范围或自定义岗位，不能靠前端隐藏。
- r11.18 渠道契约：worker 只允许 `mp/h5`，PC 管理端 403；operator 只允许 `pc`；JWT `ch` + 接口级 `requireChannel`，不再靠前端隐藏。
- 移动盘点入口：H5 `https://youfu.banerz.cn/h5/`；PC 只做管理动作（创建/启动/提交/审批）。
- `role_permission` 是**覆盖快照**：给某角色加一个权限会冻结该角色当时的完整权限集，
  平台后续新增默认权限不会自动继承，需重新保存矩阵或删除该角色覆盖行。
- 执行权限只解决“能不能点”，现场可用还依赖账号绑定：`zixing-hospital` 后勤设备科 15 名 worker 已批量开通并绑定，
  worker 16/16 有账号；见 `docs/worker-onboarding-20261129.md`。
- `scan-batch` 已在 r11.15 做预加载；r11.18 增加 `client_scan_id` 幂等与 H5 离线队列；RFID 硬件、小程序盘点页仍未做。
