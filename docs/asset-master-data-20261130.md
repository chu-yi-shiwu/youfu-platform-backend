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

- 后端：`vitest run --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`，241 文件 / 2768 用例通过。
- 前端：`vitest run`，46 文件 / 301 用例通过。
- 后端 `tsc --noEmit`、前端 `tsc -b` 通过。
- `release-gate --no-vitest`：迁移命名、幂等、RLS、SQL 列契约全部通过。
- `openapi:check`：spec 已刷新。

## 7. 上线顺序

1. 备份生产库；
2. 应用 145；
3. 核对 2 条资产回填结果，尤其“呼吸重症科/liu/住院楼 2F 护士站”；
4. 部署后端；
5. 部署 PC 前端/H5；
6. UAT：建档、借出、调拨接收、盘点范围/扫码/修正、基础数据补录。
