# 资产借还 + 调拨审批（2026-11-29）

## 1. 本次范围

补齐资产运营的两个高频缺口：

- 资产借出 / 归还 / 取消：记录借用人、部门、用途、预计归还、借出/归还状态、逾期标记、外观状态。
- 调拨申请 / 审批 / 接收：调拨不再直接改位置，必须走申请、二审、接收；接收时才更新 `asset.location`。

不包含：采购验收、合同/保险/租赁、RFID 硬件驱动。

## 2. 数据模型（137_asset_loan_transfer.sql）

- `asset_loan`：借出记录；同一资产同时只能有一条 `borrowed`。
- `asset_transfer_request`：调拨申请；同一资产同时只能有一条 `pending/approved`。
  - 申请时快照 `from_location`；
  - 审批只改申请状态；
  - 接收时才更新资产位置。

## 3. API

借还：

```text
GET  /assets/loans?status=&asset_id=
POST /assets/:id/loan
POST /assets/loans/:id/return
POST /assets/loans/:id/cancel
```

调拨：

```text
GET  /assets/transfer-requests?status=
POST /assets/:id/transfer          # 兼容旧 URL，语义=创建调拨申请
POST /assets/transfer-requests/:id/approve
POST /assets/transfer-requests/:id/reject
POST /assets/transfer-requests/:id/receive
POST /assets/transfer-requests/:id/cancel
```

权限：统一 `asset.manage`；调拨审批强制“申请人不能审批自己”。

## 4. 关键行为

- 借出前校验资产未处置、无 active loan；重复借出返回 409。
- 归还不改资产状态，只更新借出记录和归还状态/外观。
- 调拨申请时校验目标位置不等于当前位置；重复 active 申请返回 409。
- 审批通过后状态为 `approved`，此时资产位置仍不变。
- 接收后才 `UPDATE asset.location`，并写 `asset_transfer` 事件。
- 所有动作写 `domain_event`，保留审计链。

## 5. 前端

- 新页面 `/asset-operations`：借出/归还、调拨审批两个 Tab。
- 资产页新增「借还/调拨」入口。
- 资产详情的「调拨」改为「申请调拨」，提示“审批通过并接收后才更新位置”。

## 6. 验证

- 后端全量：236 文件 / 2716 用例。
- 前端全量：40 文件 / 277 用例。
- 新增 `assetOps.pglite.test.ts`：借出→重复 409→归还→再借；调拨申请→位置不变→自审 403→二审→接收后位置更新。
- live 只读：`/assets/loans` 200、`/assets/transfer-requests` 200、`/assets/stocktakes` 200；未登录 401。
- 迁移 137 已应用并登记；128-134 等其他未登记迁移不属于本 release，未应用。
