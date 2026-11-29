# 固定资产盘点 + 标签生命周期（2026-11-29）

## 1. 本次范围

补齐固定资产盘点闭环：

```text
盘点计划 → 启动基线快照 → 扫码/编号录入 → 差异识别
→ 提交（未扫描记盘亏）→ 另一管理员审批 → 差异写回/导出
```

同时新增 `asset_tag`，为后续二维码/NFC/UHF/BLE 芯片标签提供绑定、解绑、替换和按标签查资产能力。

不包含：资产借出/归还、调拨审批、采购验收、RFID 硬件驱动。这些仍属于后续迭代。

## 2. 数据模型（136_asset_stocktake.sql）

- `asset_stocktake`：计划、范围、状态、快照/提交/审批时间、创建人、审批人、审批意见。
- `asset_stocktake_item`：每个资产的账面值、实际值、扫描方式、结果、盘盈标签、备注。
- `asset_stocktake_scan_log`：原始扫描流水，保留重复扫码审计。
- `asset_tag`：标签类型、标签值、EPC/TID、主标签、生效/作废、绑定/解绑人时间、metadata。

状态：

```text
盘点：draft → running → submitted → approved / rejected / cancelled
明细：pending / normal / location_mismatch / status_mismatch /
      responsible_mismatch / surplus / missing
```

关键口径：

- 启动盘点时生成**基线快照**，`disposed` 资产不进入快照；
- 提交时仍未扫描的 `pending` 明细统一记 `missing`（盘亏）；
- 扫描范围外已登记资产 → `surplus`（盘盈/跨范围）；
- 未登记标签 → `surplus`，只记录标签，不自动建档；
- 审批通过只写回位置/状态/责任人不符和盘亏（盘亏置 `disabled`），盘盈不自动改资产；
- 创建人不能审批自己的盘点；
- 计划可选指定执行人账号（142）：指定后只有该账号或 admin 可扫码，留空保持“有 stocktake.execute 即可扫码”的租户级行为；
- 不做物理删除，全部通过 `domain_event` 留痕。

## 3. API

```text
GET    /assets/stocktakes
POST   /assets/stocktakes
GET    /assets/stocktakes/:id
POST   /assets/stocktakes/:id/start
POST   /assets/stocktakes/:id/scan
PATCH  /assets/stocktakes/:id/items/:itemId
POST   /assets/stocktakes/:id/submit
POST   /assets/stocktakes/:id/approve
POST   /assets/stocktakes/:id/reject
POST   /assets/stocktakes/:id/cancel
GET    /assets/stocktakes/:id/export

GET    /assets/:id/tags
POST   /assets/:id/tags
DELETE /assets/tags/:tagId
GET    /assets/by-tag?tag=
```

权限（r11.14 起）：
- 扫码/批量导入：`asset.manage` 或 `asset.stocktake.execute`；
- 创建/启动/提交/修正/审批/驳回/取消/导出：`asset.manage`；
- 审批额外强制 maker-checker。模块门禁沿用 `asset`。

`asset.stocktake.execute` 默认不授予（opt-in），租户管理员在权限矩阵按角色配置。

## 4. 前端

- 新页面 `/asset-stocktakes`：计划列表、创建、启动、详情、扫码录入、提交、审批/驳回、导出 CSV。
- 资产详情新增「标签」页签：绑定二维码/NFC/UHF/BLE，设主标签，解绑；历史标签保留。
- 资产页新增「资产盘点」入口。

## 5. 验证

- 后端全量：235 文件 / 2714 用例。
- 前端全量：39 文件 / 276 用例。
- 新增 `assetStocktake.pglite.test.ts`：计划→快照→正常/位置不符/未登记盘盈/范围外盘盈→提交盘亏→自审拦截→二审调整→标签绑定/查询/解绑。
- live 只读烟测：`/assets/stocktakes` 200、`/assets` 200、`/assets/:id/tags` 200；未登录 401。
- 迁移 136 已在主库应用并登记 `_migrations`；仓库里 128-134 等其他未登记迁移**不属于本 release，未应用**。
  - **2026-11-29 更正**：128–134 已在 r11.12 备份后补应用并登记，详见 `docs/migration-drift-20261129.md`。
  - **2026-11-29 r11.16 修复**：136 的 `asset_stocktake_scan_log.id bigserial` 序列未授予 `youfu_app` USAGE，真实 PG UAT 写扫描流水时返回 42501；141 已补 `USAGE, SELECT` 并加门禁探针。PGlite 超级用户测试无法发现此类授权缺口。

## 5.1 r11.12 补强（2026-11-29）

审查发现盘点页“后端有责任人差异、前端看不到也改不了”和“范围值自由手输易盘出 0 条”两个缺口，本版修复：

- 盘点明细新增「账面责任人 / 实际责任人」两列。
- 新增单条「修正」入口，调用已有 `PATCH /assets/stocktakes/:id/items/:itemId`；运行中/待审批均可修正，不必只能全量通过/驳回。
- PATCH 的 `note` 语义明确：省略保留原备注，显式 `null` 清空，字符串覆盖。
- 新建盘点的范围值改为从 `GET /assets/scope-options` 返回的真实部门/位置/财务分类下拉选择，不再自由手输；选项来自当前租户资产，去重去空。
- 盘点 CSV 导出本就包含责任人列，前端补齐后与导出口径一致。

测试：`assetStocktake.pglite.test.ts` 新增单条修正归零、note 清空/保留；`AssetStocktakePage.test.tsx` 新增责任人列、修正 PATCH、范围选项接线。

## 5.2 已知边界

- r11.18 起移动端已补：H5 `/h5/` 盘点列表、执行、扫码、离线队列；PC 仍负责创建/启动/提交/审批；微信小程序页面待客户端发版，后端 `/mobile/stocktakes` 契约已就绪。
- `scan-batch` 单次最多 500 条；r11.15 已改为预加载资产/明细 + 单条多行流水 INSERT，逐条仍复用 `processScan` 做差异和 upsert。若未来单次需要 1000+，再做批量 upsert/COPY。详见 `docs/asset-scan-batch-20261129.md`。
- ~~盘点写操作仍统一 `asset.manage`~~ → r11.14 已拆执行面：扫码/批量导入可用 `asset.stocktake.execute`（opt-in）；创建/启动/提交/修正/审批仍 `asset.manage`。前端按钮同步按执行权限显示，不能只靠隐藏按钮。
- 盘盈未登记标签只记录，不自动建档；需要管理员核对后手工建档/绑定。

## 5.3 r11.18 移动盘点架构（2026-11-29）

- 渠道：`pc/mp/h5`；worker 只允许 `mp/h5`，operator 只允许 `pc`；JWT 增加 `ch`，PC 管理面与移动执行面分别做接口级渠道守卫。
- 移动 BFF：`/mobile/stocktakes`（列表、详情、分页明细、单扫、批扫），PC 管理接口保持不变。
- 可见性：`assigned_account_id` > `assigned_department_id`（匹配 `worker.department_id`）> 租户级；admin 全量；非 admin 未绑定 worker 档案 403。
- 幂等：`asset_stocktake_scan_log.client_scan_id` + 唯一索引；重复扫码返回 `duplicate=true`，不重复计数/写流水。
- 离线：H5 `h5/stocktakeQueue.ts` 按计划分桶存 localStorage，联网后按 50 条批量补传。
- 迁移：143 科室执行人/幂等键/渠道列；144 回填 worker 手机号账号的 `account_user.phone`。
- 测试：`assetStocktake.pglite.test.ts` 覆盖个人/科室/租户级可见性、渠道守卫、幂等；H5 `h5StocktakePage.test.tsx` 覆盖在线扫码与离线入队。

## 6. 后续芯片标签

当前 `asset_tag` 已支持：

- QR / NFC / UHF / BLE 标签类型；
- 标签值、EPC、TID、主标签；
- 绑定/解绑/历史；
- 按标签查资产；
- 盘点扫码录入手工选择 `uhf` 方式。

下一步 RFID 试点：

1. 选 UHF 手持读写器（ISO 18000-6C，蓝牙/Android SDK）；
2. 选抗金属/耐消毒标签；
3. 编码 EPC 并回写 `asset_tag.epc`；
4. 批量读取 EPC → 调 `/assets/stocktakes/:id/scan` 批量/逐条上传；
5. 先单科室试点，验证读率、脱落率、盘点耗时，再全量贴标。

注意：EPC/UID 可复制，只做资产识别，不作为权限凭证。
