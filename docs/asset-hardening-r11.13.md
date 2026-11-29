# 资产硬化 r11.13（2026-11-29）

## 1. 本次范围

r11.12 发布后审查发现的四个可优化项，不改变资产主流程语义：

1. 修复 `7d88136` 的 OpenAPI 红门禁（在含并行 identity 路由的工作区生成 spec，导致多一个 operation）。
2. 借出/调拨创建时锁资产行，消除“并发创建同时通过互斥检查”的竞态。
3. 新增资产列表/盘点范围查询索引（迁移 140）。
4. 借出资产选择器每次打开都刷新，避免 `active_loan_id` 缓存过期。

不包含：权限拆分、RFID 硬件、小程序盘点/离线、能源回调 timer。

## 2. 锁与互斥

涉及文件：

- `src/services/assetTransfer.ts`：创建调拨申请时 `SELECT ... FROM asset ... FOR UPDATE`。
- `src/routes/assetOps.ts`：借出前 `requireAsset` 同样 `FOR UPDATE`。

锁顺序：

```text
创建借出/调拨：锁 asset 行 → 检查 active loan / active transfer → 插入
接收调拨：锁 transfer request 行 → 锁 asset 行 → 校验 → 更新
```

创建路径不等待 request 行，接收路径不等待新建 request，不存在环。接收门禁保留：未处置、位置未漂移、无 active loan，任一不满足 409。

测试：`assetOps.pglite.test.ts` 新增“借出/调拨创建 SQL 必须包含 `FOR UPDATE`”回归用例；原有接收 409 用例继续覆盖。

## 3. 迁移 140：查询索引

```sql
idx_asset_tenant_created          (tenant_id, created_at DESC)
idx_asset_tenant_location         (tenant_id, location)
idx_asset_tenant_category         (tenant_id, financial_category)
idx_asset_tenant_status_created   (tenant_id, status, created_at DESC)
```

用途：

- `GET /assets` 默认按 `created_at DESC`；
- `GET /assets?location=`；
- `GET /assets?status=`；
- `GET /assets/scope-options` 的 DISTINCT 聚合。

全部 `IF NOT EXISTS`，只加索引，不改数据/约束。`migration-contract.json` 新增 `asset.query_indexes` 探针（4 个索引齐全），发布门禁会拦截未应用 140 的部署。

## 4. 前端缓存

`AssetOperationsPage.openLoan()` 原来只在 `assets.length === 0` 时请求 `/assets`。借出/归还后再次打开弹窗，旧列表仍可能把已借出资产显示为可选。

现改为每次打开都刷新；后端 409 仍保留，但正常操作不再依赖它兜底。

测试：`AssetOperationsPage.test.tsx` 新增“连续打开两次借出弹窗，`/assets` 调用两次”。

## 5. OpenAPI 红门禁修复

`7d88136` 的 `docs/openapi.json` 包含未提交的 identity 路由，导致 `openapiCoverage.test.ts` 失败。本分支基于远程 main `7d88136`，从已提交路由树重新生成 spec：

- 移除 `POST /api/v1/internal/identity/provision`；
- 仅保留 `x-generated-at` 变化。

本修复是独立 commit，可先合入 main 恢复绿，再让 identity 分支 rebase 后重新生成 spec。

## 6. 验证

- 后端定向：`assetOps.pglite` + `openapiCoverage` 通过。
- 后端全量：237 文件 / 2734 用例。
- 前端全量：42 文件 / 286 用例。
- CI：run `46247071154` success；artifact `15304217711`。
- live 门禁：144 仓库文件 + 4 别名 = 148 账本，18/18 Schema probe 通过。
- live SQL 144、`_migrations` 148，4 个查询索引均存在。
- `/assets*` 未登录 401；`/pilot/asset-operations`、`/pilot/asset-stocktakes`、`/pilot/asset-labels` 均 200。
- 首次部署因迁移脚本嵌套 `sudo` 失败，已在迁移前恢复到 r11.12；修正后重跑成功，备份 `r1113-20261129T173016`。

## 7. 已知边界

- `asset.manage` 仍是资产写操作唯一权限；现场盘点/借出权限拆分需产品确认。
- `scan-batch` 仍逐条 `processScan`。
- 能源 outbox 投递 timer 仍未部署。
