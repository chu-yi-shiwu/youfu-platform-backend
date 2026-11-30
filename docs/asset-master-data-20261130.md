# 资产主数据 ID 化（145）

日期：2026-11-30  
范围：固定资产台账 / 借还 / 调拨 / 盘点 / 基础数据维护

## 1. 根因

资产模块此前把部门、责任人、位置、财务分类、供应商、保修商都当自由文本保存。生产核查已证明：

- 资产部门“呼吸重症科”在 `dept` 中不存在；
- 责任人 `liu` 不是 `worker.name` 的精确值；
- 位置“住院楼 2F 护士站”不在 41 条 `location_dict` 中；
- `supplier` 表为空，但资产已有供应商文本；
- 没有财务分类主表。

因此问题不是“输入框不好用”，而是资产表缺少主数据外键。只改前端下拉会出现“下拉显示主数据、后端仍收自由文本”的双轨。

## 2. 唯一事实源

| 资产字段 | 主数据表 | 关联列 |
|---|---|---|
| 部门 | `dept` | `asset.department_id` |
| 责任人 | `worker` | `asset.responsible_worker_id` |
| 位置 | `location_dict` | `asset.location_id` |
| 财务分类 | `asset_category` | `asset.category_id` |
| 供应商 | `supplier` | `asset.supplier_id` |
| 保修商 | `supplier` | `asset.warranty_supplier_id` |

借出、调拨、盘点也改为执行对象 ID：

- `asset_loan.borrower_worker_id` / `department_id`
- `asset_transfer_request.from_location_id` / `to_location_id`
- `asset_stocktake.scope_department_id` / `scope_location_id` / `scope_category_id`
- `asset_stocktake_item.expected_*_id` / `actual_*_id`

旧文本列保留为历史快照。新写入时文本由服务端从 ID 派生，不再把请求文本原样落库；历史文本兼容调用必须命中主数据，否则 400。

## 3. 位置分级

`location_dict` 新增：

- `parent_id`：自关联父级，复合外键 `(tenant_id, parent_id)`；
- `sort_order`：同级排序。

服务端提供：

- `locationPath()`：生成“楼栋 / 楼层 / 房间”全路径；
- `locationSubtreeIds()`：盘点/筛选选择父级时包含全部下级；
- 基础数据维护接口增加环检测：不能把自己或自己的后代设为上级；有下级时禁止删除。

前端位置字典页按 `parent_id` 折叠成树：根位置默认只显示根节点，子目录通过展开箭头进入父行下方，不再把全部位置平铺在同一层；根位置再按 `category` 做第一层展示分组（如“科室”“待整理”），提供“展开全部 / 收起全部”，每行可“添加下级”并预填上级位置。

## 4. 维护入口

- 部门、人员：既有基础数据/人员页面；
- 位置、供应商：`/basic-data` 字典；
- 资产财务分类：`/basic-data` 中新增「资产财务分类」；
- 资产建档/编辑页提供“去基础数据补录”与“刷新选项”。

## 5. 迁移与回填

文件：`145_asset_master_data.sql`

- 建 `asset_category`，启用 RLS 与租户策略；
- 给 `asset` / `asset_loan` / `asset_transfer_request` / `asset_stocktake` / `asset_stocktake_item` 加 ID 列、索引、复合外键；
- 从旧文本一次性建缺失的部门/位置/分类/供应商字典，并回填精确匹配的 ID；
- 责任人仅做“精确名称 + 唯一归一化名称”匹配；无法唯一命中保持 NULL，不硬猜；
- 迁移可重复执行。

`migration-contract.json` 新增 6 个 145 探针，并在 PGlite 中真实执行迁移验证：

- 资产 6 个 ID 列全部回填；
- 无法唯一命中的责任人保持 NULL；
- 借出/调拨/盘点范围/明细 ID 回填；
- 重跑不重复建字典；
- 位置分级列/父级外键存在；
- 6 个 145 探针自身在真库形状上通过。

## 6. 验证证据

- 后端：`vitest run --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`，241 文件 / 2769 用例通过。
- 前端：`vitest run`，48 文件 / 306 用例通过。
- 后端 `tsc --noEmit`、前端 `tsc -b` 通过。
- `release-gate --no-vitest`：迁移命名、幂等、RLS、SQL 列契约全部通过。
- `openapi:check`：spec 已刷新。

## 7. 上线顺序

1. 备份生产库；
2. 应用 145；
3. 核对 5 条资产回填结果，尤其“呼吸重症科/liu/住院楼 3F”；
4. 部署后端；
5. 部署 PC 前端/H5；
6. UAT：建档、借出、调拨接收、盘点范围/扫码/修正、基础数据补录。

## 8. 生产执行记录（2026-11-30）

### 8.1 备份

- DB dump：`/opt/youfu/backups/youfu-pre-145-20261130T234334.dump`
- sha256：`e9380d593c3e96e506901a7eafd17c4c7ca9c4d2465f3c1da30366277402d76b`
- 部署前二次 dump：`/opt/youfu/backups/r1119-20261130T234522/db.dump`
- sha256：`6be5c099eb39e6e4c0cc67a1d25115c4d9d33dea91e71aea1a2d35da999df999`

### 8.2 迁移

- `145_asset_master_data.sql` 已由 `postgres` 属主执行；
- `_migrations` 已登记；`migrate-as-owner.sh` 重跑显示 145 已应用；
- `migrationDrift`：`repoFiles=149`、`ledgerEntries=153`（含 4 个别名文件）、`schema passed=29/29`；
- 145 的 6 个 `asset.master_*` 探针在生产库全部 `t`。

### 8.3 真实资产回填核对

生产 5 条资产均得到 ID：

| 资产 | 部门/位置/分类/供应商 | 责任人 |
|---|---|---|
| `ASSET-026CF2F4 呼吸机` | `呼吸重症科` / `住院楼 3F` / `医疗设备` / `湖南德友医疗器械有限公司` | `liu` → `HQ016` |
| `ASSET-024A06B1 中央空调外机` | `楼顶` / `格力` | — |
| `ASSET-5B6FDACC 3F 打印机` | `3F 办公室` / `惠普` | — |
| `ASSET-A4BD6080 UPS` | `机房` / `山特` | — |
| `ZX-ASSET-001 试点资产` | `住院楼 2F 护士站` | — |

历史位置被迁移为 `待整理` 类别的字典项，保证不悬空；是否把“住院楼 3F / 住院楼 2F 护士站”整理成“住院楼 → 楼层 → 房间”的层级，由资产管理员在 `/basic-data` 中确认后调整，不自动猜测。

### 8.4 部署

- 后端 release：`/opt/youfu/releases/20261130T234800-r1119-86ad5b4`
- 后端 commit：`86ad5b4`
- 前端 commit：`2966434`（位置字典树形折叠 + 分类分组 hotfix）
- 主站 asset：`assets/index-DdaDP6Wc.js`
- pilot asset：`assets/index-o4eVHTz8.js`
- H5 asset：`assets/index-Cy6mSN0r.js`（本次 H5 无代码变化）
- `/health/ready`：`{"ok":true,"status":"ready","db":"up"}`
- 未登录 `/assets*`、`/basic-data/location`、`/basic-data/asset_category` 均 401；页面 200。

### 8.5 真 PG UAT

脚本：`scripts/uat-asset-master-data.mjs`  
隔离租户：`uat-asset-master-*`（结束后清理，残留 0）

18/18 PASS：

- 主数据选项返回部门/人员/位置全路径/分类/供应商；
- 建档只收 ID，文本快照由服务端派生；
- 建档/借用/调拨/扫码自由文本负控制均 400；
- 借出借用人只收内部 worker，列表按主数据回显；
- 调拨目标只收 location_id，接收后资产 location_id 同步；
- 盘点按楼层子树启动，包含下级房间资产；
- 扫码/修正按主数据 ID 归一化，差异归零；
- 基础数据可补录资产财务分类；位置可建父子层级；成环 400、有下级删除 409。

### 8.6 已知边界

- `/basic-data` 的“资产财务分类”与位置层级由资产管理员维护；现有 5 条历史位置仍是 `待整理` 平面项，需人工确认层级。
- H5 微信内相机扫码仍受公众号 JSSDK 凭证阻塞，和本次主数据改造无关。

