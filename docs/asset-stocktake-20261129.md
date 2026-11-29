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

权限：写操作复用 `asset.manage`；审批额外强制 maker-checker。模块门禁沿用 `asset`。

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
