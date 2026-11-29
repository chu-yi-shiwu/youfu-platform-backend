# 盘点批量扫码优化 r11.15（2026-11-29）

## 1. 背景

r11.11 的 `POST /assets/stocktakes/:id/scan-batch` 对最多 500 条 EPC/编号逐条调用
`processScan`。每条都要重新查资产、标签、盘点明细，再写明细和扫描流水；500 条会放大成
约 2000+ 次数据库往返。RFID 手持机一次读几百枚标签时，这是主要瓶颈。

本版不改变 API、表结构、权限或盘点口径，只降低批扫的查询次数。

## 2. 优化方式

批扫入口：

1. 锁盘点计划行（与单扫同一把锁，防止并发写同一计划）。
2. `preloadScanCache` 一次性预加载：
   - 本计划全部盘点明细（按 asset_id / surplus_tag 建 Map）；
   - 本批 `asset_id` 对应资产；
   - 本批标签值对应的 `asset_tag` + 资产（主标签优先）；
   - 未命中标签再按 `qr_code/asset_no/sno/AST- 前缀` 一次性反查资产。
3. 逐条仍调用**同一个 `processScan`**，只把“查资产/查明细”替换为缓存命中；
   实际值计算、`diffResult`、盘盈/范围外、upsert 语义完全复用。
4. 扫描流水先收集，最后一条多行 `INSERT` 写入 `asset_stocktake_scan_log`；
   每条输入仍然留一条流水，重复 EPC 不吞审计。
5. 最后 `statsFor` 统计。

单扫不传 cache/collector，仍走原来的实时查询与即时流水；单扫与批扫没有第二套差异口径。

## 3. 语义保证

- 同一资产/同一 EPC 重复出现：只更新同一条明细；`results` 仍按输入条数返回。
- 未登记标签：`surplus`，按 `surplus_tag` 去重。
- 范围外已登记资产：`surplus`，按 asset_id 去重，保留账面快照。
- 实际位置/状态/责任人默认值、差异结果、备注规则与单扫一致。
- 批内任一条失败：整个事务回滚（`withTenantClient`），不会留下半批。
- 单条修正 `PATCH /items/:itemId` 与单扫/批扫使用同一把计划行锁，避免大批量扫码期间
  修正被缓存的明细覆盖。

## 4. 测试

- `assetStocktake.pglite.test.ts` 新增“单扫 vs 批扫口径一致”：
  正常、位置不符、未登记盘盈、范围外盘盈四类输入，逐字段比对 `kind/asset_id/surplus_tag/result/actual_*`，并比对 stats。
- 原“重复 EPC 只保留一条盘盈”用例保留，并新增扫描流水条数断言（3 条输入 = 3 条流水）。
- 后端全量：237 文件 / 2738 用例；前端不变（42 文件 / 287 用例）。
- CI：run `46254475674` success；artifact `15307741226`。
- live 门禁：144 仓库迁移 + 4 别名 = 148 账本，18/18 Schema probe；SQL 144。
- live `/assets*` 未登录 401；资产页/借还页/盘点页/标签页均 200；部署后 backend 无 error。

## 5. 边界

- 单次仍限制 500 条；逐条 upsert 保留，便于复用 `processScan` 和返回每条结果。
- 若未来单次需要 1000+，再做批量 upsert / COPY；当前 500 条已把 O(n) 次资产/明细查询降为常数级。
- 无数据库迁移；`asset_stocktake_scan_log` 结构和索引不变。
