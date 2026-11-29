# 迁移账本漂移复核与门禁（2026-11-29）

## 1. 结论

P0 迁移漂移已修复：

- 主库 `_migrations` 从 140 条补到 147 条；
- 仓库 143 个迁移全部已登记；
- 4 条历史改名别名有据可查，不再作为“幽灵迁移”处理；
- 128–134 已按顺序应用，关键 Schema 17 项探针全部通过；
- 新增 `npm run migration:drift` / `dist/db/migrationDrift.js` 发布门禁。

## 2. 漂移事实

复核前主库：

```text
_migrations 总数                 140
仓库迁移文件                    143
未登记                           128–134（7 个）
账本有、仓库无                    033 / 053b / 053c / 105（4 个历史名）
Schema 缺失                      energy_callback_outbox
                                 work_orders.lifecycle_phase
                                 settlement.payer_confirmed_at/by/settled_at
```

`docs/workbench-stats-all-tasks-20261121.md` 当时写“128 已应用主站/pilot”，与实测不符。已在该文档加更正说明，不删除历史结论，避免审计断点。

## 3. 根因

不是某一个迁移写错，而是发布链缺少“账本 ↔ 仓库 ↔ 真实 Schema”三方对账：

1. `migrate-as-owner.sh` 只负责“把未登记文件跑一遍”，如果根本没人执行它，不会有人发现；
2. 全量测试使用 PGlite 自建最小表，测试全绿不代表 live Schema 存在；
3. 文档靠人工更新，没有机器证据；
4. 已应用迁移不能改名，历史名字（033/053b/053c/105）会一直留在账本里，没有白名单就会被误判为漂移。

## 4. 受控应用记录

| 项 | 值 |
| --- | --- |
| 应用时间 | 2026-11-29 16:01（Asia/Shanghai） |
| 数据库备份 | `/opt/youfu/backups/pre-128-134-20261129T160132.dump` |
| 备份大小 | 8,042,691 bytes |
| 备份 sha256 | `c953c787157b49b5d211080552bc87da644db2b2cb25d906736ae07fccba6649` |
| 应用日志 | `/opt/youfu/backups/migrate-128-134-20261129T160132.log` |
| 应用顺序 | 128 → 129 → 130 → 131 → 132 → 133 → 134 |
| 事务口径 | 128 用 `--single-transaction`；129–134 自带 BEGIN/COMMIT |
| 应用后账本 | 147 |

应用前数据风险检查：

- 能耗工单 0 条；
- `business_flow_tasks` 无非法 `submitted_at`；
- 无非内置 `work_orders.status`；
- `settlement` 7 条，新增列均为 NULL，约束可加；
- `youfu_app`、`workflow_def_history`、`settlement_item` 等前置对象均存在。

应用后事务内触发器冒烟（不提交）：

```text
INSERT energy work order → lifecycle_phase=created，outbox 1 条（milestone=created）
UPDATE status=assigned   → lifecycle_phase=assigned，outbox 2 条（previous=created, milestone=assigned）
ROLLBACK 后 WO-SMOKE-* = 0，outbox = 0
```

## 5. 历史别名白名单

已应用迁移不能改名重跑，因此旧账本名必须显式登记：

| 账本旧名 | 现行文件 | 原因 |
| --- | --- | --- |
| `033_asset_material_enhance.sql` | `036_asset_material_granularity.sql` | 早期重命名并继续演进 |
| `053b_review_fixes.sql` | `106_review_fixes_additive.sql` | 旧宽松命名事故遗留 |
| `053c_ugc_contribution.sql` | `107_ugc_contribution.sql` | 旧宽松命名事故遗留 |
| `105_drop_service_desk_agent.sql` | `114_drop_service_desk_agent.sql` | 坐席下线正式启用时重命名 |

白名单在 `migration-contract.json`，每个别名必须带 `replacedBy` 和理由。门禁会拒绝：

- 别名指向的文件不存在；
- 别名已声明但账本没有；
- 现行迁移被误声明为历史别名。

## 6. 门禁用法

```bash
# 开发态：读仓库迁移文件 + migration-contract.json
npm run migration:drift

# 构建产物：读 dist/migration-manifest.json
node dist/db/migrationDrift.js --json
```

连接使用 `PG*` / `DATABASE_URL` 环境变量；只读检查。

退出码：

| 码 | 含义 |
| --- | --- |
| 0 | 仓库迁移全部登记，别名有据，17 项关键 Schema 探针全通过 |
| 1 | 存在未登记迁移、无据账本名、别名错误或 Schema 缺失 |
| 2 | 清单读取失败 / 数据库连接失败 / 权限不足（fail-closed） |

每个 Schema probe 单独 `BEGIN READ ONLY`，并在契约层拒绝非 SELECT/WITH、分号和写关键字。

## 7. Live 验证

正向：

```json
{
  "ok": true,
  "repoFiles": 143,
  "ledgerEntries": 147,
  "aliases": 4,
  "missing": [],
  "unknown": [],
  "aliasProblems": [],
  "schema": { "total": 17, "passed": 17, "failed": [] }
}
```

负控制（临时清单加入 `999_probe_missing.sql` 和缺失表探针）：

```json
{
  "ok": false,
  "missing": ["999_probe_missing.sql"],
  "schema": { "total": 18, "passed": 17, "failed": ["negative.probe"] }
}
EXIT=1
```

证明门禁不是恒真。

## 8. 发布接入

`npm run build` 会生成 `dist/migration-manifest.json`，CI artifact 同时包含 `*.sql` 和 `migration-contract.json`。部署时必须把同一 commit 的 `*.sql` 同步到 `/opt/youfu/backend`，再在新 `dist` 就位后、重启前执行：

```bash
cd /opt/youfu/backend && /opt/node16/bin/node dist/db/migrationDrift.js
```

非 0 直接中止发布并回滚。详见 `docs/runbook.md` §6.1。

2026-11-29 16:34 首次带门禁部署：

```text
repoFiles=143 ledgerEntries=147 aliases=4
missing=[] unknown=[] aliasProblems=[]
schema=17/17
current=/opt/youfu/releases/20261129T082628-04e9908980e0
backup=/opt/youfu/backups/r1112-20261129T163456
```

门禁输出保存在 release 目录 `migration-drift.json`，部署后 `_migrations` 147、`/opt/youfu/backend/*.sql` 143。

2026-11-29 17:30 r11.13 再次带门禁部署：

```text
repoFiles=144 ledgerEntries=148 aliases=4
missing=[] unknown=[] aliasProblems=[]
schema=18/18
140_asset_query_indexes.sql applied
current=/opt/youfu/releases/20261129T092238-b1f918f00176
backup=/opt/youfu/backups/r1113-20261129T173016
```

首次 r11.13 部署在迁移器调用上失败（脚本内部已 `sudo -u postgres`，外层重复 sudo），失败发生在迁移前；已恢复 r11.12 代码/SQL 后修正脚本重跑。该失败不改变账本，保留首次备份 `r1113-20261129T172932` 供审计。

2026-11-29 19:23 r11.16：

```text
repoFiles=145 ledgerEntries=149 aliases=4
missing=[] unknown=[] aliasProblems=[]
schema=19/19
141_asset_stocktake_sequence_grants.sql applied
current=/opt/youfu/releases/20261129T111720-ec3675079c3e
```

141 是真实 PG UAT 发现的 P0：`asset_stocktake_scan_log.id bigserial` 没有给 `youfu_app` 序列 USAGE，扫描流水插入 42501。已在 `migration-contract` 增加 `asset.scan_log_sequence` 探针，避免同类“表已授权、序列没授权”再次漏过。

2026-11-29 20:25 r11.17：

```text
repoFiles=146 ledgerEntries=150 aliases=4
missing=[] unknown=[] aliasProblems=[]
schema=20/20
142_asset_stocktake_assignee.sql applied
current=/opt/youfu/releases/20261129T121757-adb4459bda08
```

142 新增 `asset_stocktake.assigned_account_id` 与 `asset.stocktake_assignee` 探针；首个实现 commit `b7703f8` 的 CI 被 OpenAPI freshness gate 拦下（spec 行号过期），补 `adb4459` 后通过。

2026-11-29 23:55 r11.18：

```text
repoFiles=148 ledgerEntries=152 aliases=4
missing=[] unknown=[] aliasProblems=[]
schema=23/23
143_mobile_stocktake_architecture.sql applied
144_account_phone_backfill.sql applied (UPDATE 15)
current=/opt/youfu/releases/20261129T155003-e357b0f59b1b
```

143 新增 `asset_stocktake.assigned_department_id`、`asset_stocktake_scan_log.client_scan_id/channel`、唯一幂等索引；144 回填 `zixing-hospital` 15 个 worker 账号的 `account_user.phone`。首次 CI `46279908264` 被 release gate 拦下（144 缺幂等写法、143 多列 `ALTER` 导致列契约扫描漏 `channel`），拆列 + DO 块后 commit `e357b0f` 通过。

## 9. 仍未完成

- `scripts/dispatch-energy-callbacks.mjs` 已有，但 ECS 上没有 systemd timer/service，且 `.env` 没有 `ENERGY_PLATFORM_WEBHOOK_URL`。当前能耗工单为 0，outbox 不会积压；一旦能源平台开始建单，回调不会自动投递。接入前必须补 timer + 出站 URL/密钥，并监控 `dead_letter`。
- `youfu_pilot` 库存在但 `youfu-pilot.service` 处于 inactive；`/pilot` 已路由到主后端 4001。不要把“pilot 库已迁移”当作独立环境可用。
- 资产写权限仍统一为 `asset.manage`。本轮未擅自放宽；现场执行权限拆分需要产品确认后单独做迁移与角色回填。
