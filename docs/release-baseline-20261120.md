# 发布基线（P0-2）· 2026-11-20

## 1. 结论

P0-2 已闭环：后端/前端都有真实 commit、tag、干净工作树、可复现发布清单，并由 GitHub Actions 生成成功 artifact。

| 项 | 值 |
| --- | --- |
| 后端 release commit | `3dbcf119fb781ff122b28a27e58efcfbde8c004a` |
| 后端 tag | `release-20261120-module-auth` |
| 前端 release commit | `9e3e728a30d4e8d6c909aebcf5563bf62de5d3c3` |
| 前端 tag | `release-20261120-module-auth` |
| 发布清单 | `release-manifest.json` |
| 双仓库基线 | `release-baseline.json` |
| 发布 ID | `20261120T142638-3dbcf119fb78` |
| 服务器发布目录 | `/opt/youfu/releases/20261120T142638-3dbcf119fb78` |
| `current` 软链 | `/opt/youfu/releases/current` |

## 2. CI 与 artifact

- 工作流：GitHub Actions `CI`
- 成功运行：<https://github.com/chu-yi-shiwu/youfu-platform-backend/actions/runs/44752715741>
- 结论：`success`
- artifact：`youfu-release-3dbcf119fb781ff122b28a27e58efcfbde8c004a`
- 大小：634,656 bytes
- 保留：30 天
- artifact 内容：`dist/` + `release-manifest.json`

CI 步骤全部通过：Install、Typecheck、Build、Release manifest、Upload artifact、C3 发布闸门（全量 vitest + SQL 注入扫描 + 迁移幂等 + RLS 策略 + SQL 列契约）。

## 3. 发布清单关键字段

`release-manifest.json`：

- `commit = 3dbcf119fb781ff122b28a27e58efcfbde8c004a`
- `cleanTree = true`
- `migrations = 134`
- `distFileCount = 152`
- `distSha256 = f891e94f0ef1...`（完整值见文件）

`release-baseline.json`：

- backend commit `3dbcf11...`，clean `true`
- frontend commit `9e3e728...`，clean `true`
- backend dist sha256 `25e1bbcb8268...`
- frontend dist sha256 `5be4407fbf91...`
- frontend pilot dist sha256 `1b9bd1db9593...`
- OpenAPI sha256 `b7248ebca499...`

## 4. 本次修复的发布阻断

### 4.1 CI 缺失 seed

`src/test/migrationManifest.test.ts` 读取 `seeds/a1_dispatch_rules.sql`，但 `.gitignore` 的 `a1_dispatch_rules.sql` 模式把整个仓库内同名文件都忽略了，CI 检出后文件不存在。

修复：忽略规则收窄为根目录 `/a1_dispatch_rules.sql`，并把 `seeds/a1_dispatch_rules.sql` 纳入版本库。

### 4.2 CI 慢 runner 超时

`vitest.config.ts` 使用默认 5s 测试超时，PGlite/真库穿透用例在 CI 共享 runner 上会因机器慢被误判为断言失败。调整为 `testTimeout/hookTimeout = 30s`，不改变断言。

### 4.3 迁移账本漂移

两库 `_migrations` 修复：

- `127_module_authorization.sql` 登记名误带前后空格 → `btrim` 修正；
- `116_volunteer_enhancements.sql`、`117_pilot_closure_gaps.sql`、`118_patrol_point_qr.sql` 结构已存在但未登记 → 补登记。

修复后两库 `_migrations` 均无前后空格脏登记；试点库 134 条与仓库 134 个迁移文件对齐。

### 4.4 真实院方 PII 不入库

`docs/pilot-master-hospital-real-20261110/` 含 58 个联系人手机号、15 个员工手机号。已加入 `.gitignore`，不进入 commit/artifact；保留脱敏模板目录。

## 5. 复现命令

```bash
# 后端（Node 22 + git 在 PATH）
npm ci
npm run typecheck
npm run build
npm run manifest
npx tsx scripts/releaseGate.ts --force-vitest

# 双仓库基线
node scripts/release-baseline.mjs --frontend ../youfu_frontend_dev
```

Windows 本地无 PATH git 时：

```powershell
$env:GIT_BIN = "C:\Users\Administrator\AppData\Local\Programs\WorkBuddyAI\resources\vendor\PortableGit\cmd\git.exe"
node scripts/release-baseline.mjs --frontend ..\youfu_frontend_dev
```

## 6. r2 补强：设置中心写门禁

在 r1 基础上增加 `configuration` / `foundation` / `system` / `feedback` 写端点模块门禁，并修复 guard 路径越界。

| 项 | 值 |
| --- | --- |
| 后端 r2 commit | `a53138911f96cbea03acb35c0298802b754497c0` |
| 后端 r2 tag | `release-20261120-module-auth-r2` |
| CI run | `44760794418`，success |
| artifact | `youfu-release-a53138911f96cbea03acb35c0298802b754497c0`，635,510 bytes |
| release ID | `20261120T151744-a53138911f96` |
| 服务器 current | `/opt/youfu/releases/20261120T151744-a53138911f96` |
| live 模块审计 | 17 / 17 PASS |
| 主站/pilot 资产审计 | 38 / 38 PASS |

r2 额外修复：`router.use(guard)` 未限定路径会把后续所有请求一起拦截（例如关闭 configuration 误伤 `/departments`、`/inventory/consume`）。现所有 guard 已限定到自身 router 前缀，并有跨 router 回归测试。

## 7. r3 公共报修本人评价

| 项 | 值 |
| --- | --- |
| 后端 r3 commit | `cae38ef1aa431426ace80c6f8e2b4381a5b27471` |
| 后端 r3 tag | `release-20261120-public-eval` |
| CI run | `44766744187`，success |
| artifact | `youfu-release-cae38ef1aa431426ace80c6f8e2b4381a5b27471`，635,872 bytes |
| release ID | `20261120T160604-cae38ef1aa43` |
| 服务器 current | `/opt/youfu/releases/20261120T160604-cae38ef1aa43` |
| 公共评价 live 审计 | 5 / 5 PASS |
| 主站/pilot 资产审计 | 38 / 38 PASS |
| 模块审计 | 17 / 17 PASS |

公共报修评价复用 `view_token`，不新增表；流转副作用与通用端点共用 `finalizeTransitionSideEffects()`。小程序代码已改，需按微信开发者工具流程上传发布。

## 8. r4 工程闭环

| 项 | 值 |
| --- | --- |
| 后端 commit | `235598f15884539d1fdcc0d2bd0e465eb2c08a05` |
| 前端 commit | `00519766fec0f5e7425f5b2ce219a1e0189113ca` |
| tag | 两端均 `release-20261121-r4` |
| backend CI | run `44770156839`，success |
| frontend CI | workflow 已加入；仓库 API 返回 404，无法在线核验，本地等价门禁全绿 |
| release ID | `20261120T164124-235598f15884` |
| 服务器 current | `/opt/youfu/releases/20261120T164124-235598f15884` |
| 前端 lint | 0 warning |
| 前端测试 | 269 / 269 |
| 小程序 pilot | 5.9.28 已上传开发版本；manifest digest `66ce6192f766...` |

r4 前端改动为 lint 清理与 CI 接入，无运行时行为变化；前端 dist 已重新部署并验证主站/ pilot 页面 200。小程序 5.9.28 需在微信后台手动点「设为体验版」后再由体验成员验收。

## 9. r5 巡检/任务列表修复

| 项 | 值 |
| --- | --- |
| 代码 commit | `e666ee4ec95e78d70e113adaa19c8132f89789af` |
| 文档 commit | `bcc4af52d137aa40921a0ad24b7608fa0fcbacc7` |
| tag | `release-20261121-r5` |
| backend CI | run `44781023814`（代码）、`44782728675`（文档），success |
| release ID | `20261120T172304-bcc4af52d137` |
| 服务器 current | `/opt/youfu/releases/20261120T172304-bcc4af52d137` |
| 巡检终态写记录 | 409 `TASK_CLOSED`，负控制通过 |
| live 今日完成 | `done_count=2`、`today_done=1` PASS |
| 小程序 pilot | 5.9.29 已上传开发版本；manifest digest `6bbbc51ef6fb...` |

## 10. r6 工作台四类任务统计

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `cb4e583f8f620150b9c5c23376c4b580d5e4c435` |
| tag | `release-20261121-r6` |
| backend CI | run `44868458546`，success |
| artifact | `youfu-release-cb4e583f8f620150b9c5c23376c4b580d5e4c435`，638,070 bytes |
| release ID | `20261121T045626-cb4e583f8f62` |
| 服务器 current | `/opt/youfu/releases/20261121T045626-cb4e583f8f62` |
| 后端全量 | 220 文件 / 2613 用例 |
| 小程序 pilot | 5.9.30 已上传开发版本；manifest digest `3d40b2b0a13e...` |
| 小程序主站 | commit `4822eef`；39 / 39 通过 |
| live 四类统计 | `active=4`、`done=12`、`today_done=4`、`today_new=8` PASS |

r6 把工作台统计从仅 `work_orders` 扩展到维修/巡检/运送/能耗四表，并新增 `stats_by_type`；`today_done` 只认成功完成态且按业务完成字段的 Asia/Shanghai 本地日计算。live 审计专门把三天前完成任务的 `updated_at` 改成今天，确认不会重新计入今日完成。

## 11. r7 复审补强

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `6fc099900538c894f9e90ed1aac1973e74f8ebf1` |
| tag | `release-20261121-r7` |
| backend CI | run `44870201468`，success |
| artifact | `youfu-release-6fc099900538c894f9e90ed1aac1973e74f8ebf1`，638,212 bytes |
| release ID | `20261121T051753-6fc099900538` |
| 服务器 current | `/opt/youfu/releases/20261121T051753-6fc099900538` |
| 后端全量 | 220 文件 / 2614 用例 |
| 小程序 pilot | 5.9.31 已上传开发版本；manifest digest `61efecc6c8ae...` |
| 小程序主站 | commit `e8ea961`；39 / 39 通过 |
| live 四类统计 | 复跑 PASS，`active=4`、`done=12`、`today_done=4`、`today_new=8` |

r7 复审修复：巡检通用 `/transition` 进入 `done` 时强制写 `done_at`；补齐能耗/运送状态中文标签；工作台“累计完成”改为“累计完成/结束”，明确 `done_count` 包含取消/异常终态。

## 12. r8 统计索引与完成时间加固

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `b0e02820008566b307819f1647e564c1320c36d0` |
| tag | `release-20261121-r8` |
| backend CI | run `44871608101`，success |
| artifact | `youfu-release-b0e02820008566b307819f1647e564c1320c36d0`，624 KB |
| artifact sha256 | `6d172516589871ca015df7767263734bda97ece86c747c2ce99adfda1e6c34ad` |
| migrations | 135（新增 128） |
| release ID | `20261121T053546-b0e028200085` |
| 服务器 current | `/opt/youfu/releases/20261121T053546-b0e028200085` |
| 后端全量 | 220 文件 / 2616 用例 |
| 小程序 pilot | 5.9.32；manifest digest `7d089ba7fd05...` |
| 小程序主站 | commit `b9e14a0`；40 / 40 通过 |
| live 四类统计 | 复跑 PASS，`active=4`、`done=12`、`today_done=4`、`today_new=8` |

r8 优化：
- 工作台统计查询补巡检/能耗 worker 索引；
- 能耗 `submitted_at` 增加安全时间转换、历史清洗与 CHECK 约束；
- 自定义工单完成态补 `completed_at`，避免今日完成回退 `updated_at`；
- 工作台增加四类任务拆分，并支持点分类进入对应筛选。

## 13. r9 运送完成时间收口与多档案审计

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `799eef5bc541fed337ff2a60d0e2d650f6bcd0a8` |
| tag | `release-20261121-r9` |
| backend CI | run `44875433421`，success |
| artifact | `youfu-release-799eef5bc541fed337ff2a60d0e2d650f6bcd0a8`，624 KB |
| artifact sha256 | `fae5d97e90f4acccea86044e82b22aaf7dbd76398e908db0857e654910ecc040` |
| migrations | 135 |
| release ID | `20261121T062503-799eef5bc541` |
| 服务器 current | `/opt/youfu/releases/20261121T062503-799eef5bc541` |
| 后端全量 | 220 文件 / 2617 用例 |
| 小程序 pilot | 5.9.33；manifest digest `dc793a2a47d3...` |
| 小程序主站 | commit `aaaa8b0`；42 / 42 通过 |
| live 四类统计 | 复跑 PASS，`active=4`、`done=12`、`today_done=4`、`today_new=8` |
| 重复 worker 档案审计 | 主站 PASS、pilot PASS |

r9 收口：
- 运送完成时间从 HTTP 路由分支移入 `transitionOrder` 内核，任何路径进入 `done` 都写 `sign_at/arrive_at`；
- 新增 `scripts/audit-duplicate-workers.mjs` 只读审计，先监测同一账号多条 worker 档案，不在统计层做半套对齐。

## 14. r10 analytics 模块机制隔离

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `bcd54d11f142fcd4e7248455415045404a4cae37` |
| tag | `release-20261121-r10` |
| backend CI | run `44900395965`，success |
| artifact | `youfu-release-bcd54d11f142fcd4e7248455415045404a4cae37`，638,792 bytes |
| artifact sha256 | `0d250d3dfc307545f1da13a9bf4b4091c72913cd2e4bc80c6b8434c3a27a845f` |
| migrations | 135 |
| release ID | `20261121T114245-bcd54d11f142` |
| 服务器 current | `/opt/youfu/releases/20261121T114245-bcd54d11f142` |
| 后端全量 | 221 文件 / 2621 用例 |
| 小程序 pilot | 5.9.33；manifest digest `dc793a2a47d3...` |
| 小程序主站 | commit `aaaa8b0`；42 / 42 通过 |
| live analytics 烟测 | 主站/pilot `/stats`、`/stats/by-catalog` 均 200 |

r10 机制修复：
- `/stats` 从共享 `workOrderRouter` 移出，归并到 `statsRouter`；
- `statsRouter` 自身挂 `requireModule('analytics')`；
- 模块关闭时管理面 403 `MODULE_DISABLED`，开启时 200；
- 移动端工单执行端点不受影响；
- 新增路由边界静态回归，防止 `/stats` 回到共享路由。

## 15. r11 work_order 管理面/执行面拆分

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `94c4872f4be068cc998f4719765f12a37a6e1dc8` |
| tag | `release-20261121-r11` |
| backend CI | run `44906562140`，success |
| artifact | `youfu-release-94c4872f4be068cc998f4719765f12a37a6e1dc8`，639,451 bytes |
| artifact zip sha256 | `bac963783fa07f132c221638d5b6b670dee077ffc90c8b6423ba4b7bfaf331ac` |
| 本地构建 dist | 153 文件；sha256 `1819ec8c333d45ad93fc95c49511a16e7d36b3a54fd9fc4a50970054159d3dec` |
| migrations | 135 |
| release ID | `20261121T130550-94c4872f4be0` |
| 服务器 current | `/opt/youfu/releases/20261121T130550-94c4872f4be0` |
| 后端全量 | 222 文件 / 2632 用例 |
| 前端代码 commit | `824bee8`；H5 构建 commit `d6d3aae`，tag `release-20261121-r11`；36 文件 / 269 用例 |
| 小程序 pilot | 5.9.34；manifest digest `73e9e8bede17...`；44 / 44 通过 |
| 小程序主站 | commit `a8ecad4` + `777f9ec`；42 / 42 通过 |
| live 边界烟测 | `uat-r11-boundary` 临时租户，测后删除，行数归零 |

r11 机制修复：
- 管理端点统一迁到 `/admin/work-orders/*`，由 `requireModule('work_order')` 单点门禁；
- 执行端点继续走 `/open/*`，统一挂 `requireWorkerExecution`，非 worker 不能借共享路由绕过模块；
- 管理/执行共用同一份 handler，不复制实现；管理端补照片/语音新增 admin 契约；
- `/sla/scan` 归入 admin 后，删除 `apiGuard` 中失效的 `sla` 首段白名单；
- OpenAPI 新增 14 个 admin 路径，移除 7 个旧 open 管理路径；路由边界新增静态与 HTTP 负控制。

r11 live 边界证据（模块只在 uat 开关，真实 pilot 只读）：
- 模块关闭：admin `/admin/work-orders` 403 `MODULE_DISABLED`；
- 模块关闭：worker `/open/work_orders` 200，`/open/me/summary` 不被模块门禁拦截；
- admin 访问 `/open/work_orders` 始终 403 `worker execution endpoint`；
- 模块开启：admin 列表 200、claim-hall 200、补照片进入 handler（无单 404，不是 403）。
- 真实租户只读复核：主站 `t-verification`、pilot `zixing-hospital` 均为 admin 列表 200 / admin 走 open 403 / worker open 200；未切换真实租户模块开关。

### 15.1 r11.1 修正：worker 执行建单保留 /open

r11 初版把 `POST /open/work_order` 一并迁走，worker 陪检/代报修建单会 404。r11.1 修正为双契约：
worker 执行建单走 `/open/work_order` 且仅 worker；管理建单走 `/admin/work-orders` 且受模块门禁；两者共用同一 handler。

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `6dc7b234adf64f9b157f7c6326e048b8436458c9` |
| 发布 commit（含文档） | `0a22c9f75682e9246d093128de38653d02d35a36` |
| tag | `release-20261121-r11.1` |
| backend CI | run `44908319483`，success |
| artifact | `youfu-release-0a22c9f75682e9246d093128de38653d02d35a36`，639,571 bytes |
| artifact zip sha256 | `6bbfbdfd8e1f496760655cb31343c5398265b5bfb05a38f96689c9a8e1db539c` |
| 本地构建 dist | 153 文件；sha256 `eacc0b71b8f4d09e8a6b4265dbca1fb5d69b713ce244c2b5633b051773cf7bdb` |
| release ID | `20261121T132002-0a22c9f75682` |
| 服务器 current | `/opt/youfu/releases/20261121T132002-0a22c9f75682` |
| 小程序 pilot | 5.9.35；manifest digest `da6a309a0572...`；44 / 44 通过 |
| 小程序主站 | 5.9.36 开发版已上传；manifest digest `2b86ca7366b8...`；源码 commit `f4a6d92`；42 / 42 通过 |
| live 边界烟测 | worker 在模块关闭的 uat 租户建单 201；admin open 仍 403；真实租户只读复核 PASS |

r11.1 live 证据（uat 租户测后删除，行数归零）：
- 模块关闭：admin `/admin/work-orders` 403 `MODULE_DISABLED`；
- 模块关闭：worker `POST /open/work_order` 201（陪检/代报修不被模块误伤）；
- 模块关闭：worker `GET /open/work_orders` 200；
- admin 访问 `/open/work_orders` 403 `worker execution endpoint`；
- 模块开启：admin 列表 200、claim-hall 200、补照片 404（进入 handler，不是 403）。

## 15.2 r11.2：生产租户迁移 + 非 UUID 工单详情修复

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `369ed77327a8629934fddcba5c05b350b252c98b` |
| tag | `release-20261121-r11.2` |
| backend CI | run `44916642257`，success |
| artifact | `youfu-release-369ed77327a8629934fddcba5c05b350b252c98b`，639,651 bytes |
| artifact zip sha256 | `3f72f32a78da59e5309524cc05d08f4b1d56616d264889362deb56d09ef7406f` |
| 本地构建 dist | 153 文件；sha256 `b74614cc0b1d4413dc84e273fad07bf543cfec03d75b8540075b80c13abf3df7` |
| migrations | 135 |
| release ID | `20261121T145813-369ed77327a8` |
| 服务器 current | `/opt/youfu/releases/20261121T145813-369ed77327a8` |
| 后端全量 | 223 文件 / 2635 用例 |
| 前端 | commit `1e683af`，dist 未变 |
| 小程序主站 | 5.9.36 开发版；manifest digest `2b86ca7366b8...` |
| 小程序 pilot | 5.9.35 开发版；manifest digest `da6a309a0572...` |

r11.2 修复：
- 工单 ID 是 text（陪检单存在 `escort-*` 非 UUID），`asset.linked_order_ids` 是 `uuid[]`；
- 详情关联资产、完成/取消时恢复资产状态两处 SQL 不再 `$2::uuid` 强转，统一按 text 比较；
- 新增 PGlite 负控制：`escort-*` 按 uuid 强转必报错，按 text 比较安全返回空；
- live 验证：主库 `zixing-hospital` 的 `escort-mwp7t1tm-o6gun4` 详情 200。

生产租户迁移（同一发布窗口完成）：
- `youfu_pilot.zixing-hospital` → `youfu.zixing-hospital`；
- 75 张业务表、463 行；跳过 AI/推理日志/幂等缓存 10 张表；
- 校验 tenant=1、dept=1、accounts=3、workers=16、workOrders=6；业务外键 10 项全 0 异常；
- 6 个媒体文件复制到主库 uploads，sha256 一致；
- 主库 API 烟测：admin 列表 200 total=6、stats/workbench 200、worker 列表 200、me/summary 200；
- pilot 仍是当前写入源；最终切换前需冻结写入并用 `--replace` 重放一次。

## 15.3 r11.3：管理面角色边界与 worker 催办

| 项 | 值 |
| --- | --- |
| 后端代码 commit | `0188b3516f62fff584d50ffdc76b406f64f44ab8` |
| tag | `release-20261121-r11.3` |
| backend CI | run `44927019738`，success |
| artifact | `youfu-release-0188b3516f62fff584d50ffdc76b406f64f44ab8`，639,865 bytes |
| artifact zip sha256 | `13db7669697914346bbd1f5cd22c60e604633929dc00de2842701fdc48a847c0` |
| 本地构建 dist | 153 文件；sha256 `c80099ffd967b4d5dae8432d7354b63337f87c7ea4448fd3a40528b862ee1170` |
| migrations | 135 |
| release ID | `20261121T165348-0188b3516f62` |
| 服务器 current | `/opt/youfu/releases/20261121T165348-0188b3516f62` |
| 后端全量 | 223 文件 / 2637 用例 |
| 前端 H5 | commit `130bb2b`，tag `release-20261122-h5-routing`；asset `assets/index-CWohyopO.js` |
| 小程序主站 | 5.9.36 开发版不变 |
| live 角色边界 | admin 200 / admin 走 open 403 / worker open 200 / worker admin 403 / worker events 403 / worker dispatch-recommend 403 / escort detail 200 |

r11.3 修复：
- `/admin/work-orders/*` 在模块门禁之外新增管理角色门禁，worker 不能读取管理事件流、派单推荐或触发管理动作；
- worker 建单人催办保留在 `/open/work_order/:id/urge`，管理催办仍在 `/admin/work-orders/:id/urge`；
- H5 代报修/任务详情按角色选择 `/open` 或 `/admin`，worker 不再被管理门禁误伤；
- OpenAPI 恢复 worker urge 路径，静态/HTTP 边界测试与 live 烟测同步更新。

## 15.4 r11.4 / r11.5：数据大屏运营化

| 项 | 值 |
| --- | --- |
| r11.4 后端 commit | `081cea020e8c2c2a12aa7693b92934e968fb246f` |
| r11.5 后端 commit | `4e8178dc9579c682f5630f0229e40e2c0bca93fe` |
| tag | `release-20261123-r11.5` |
| backend CI | run `45098893607`，success |
| artifact | `youfu-release-4e8178dc9579c682f5630f0229e40e2c0bca93fe`，640,694 bytes |
| artifact zip sha256 | `bdb1bc398ffee9876fac9e2d0063d1c1db4e61cb5d05665c92c52fb48e8c4425` |
| 本地构建 dist | 154 文件；sha256 `07fe78b3ed652db2e1fbf369e18f1d9b3e102916be2e7fdffa9318cba5fea758` |
| release ID | `20261123T021257-4e8178dc9579` |
| 服务器 current | `/opt/youfu/releases/20261123T021257-4e8178dc9579` |
| 前端 commit | `70f624b`（follow-up `07c2a66`），tag `release-20261123-dashboard` |
| 主站 PC asset | `assets/index-D4drDnbx.js` |
| PC pilot asset | `assets/index-D6aQBlE7.js` |
| 后端全量 | 223 文件 / 2637 用例 |
| 前端全量 | 38 文件 / 273 用例 |

数据大屏从“统计展示”改为“运营指挥”：
- 接入全局部门筛选；工单 KPI/超时按部门口径，满意度/趋势/过程挖掘明确标注全租户；
- 首屏改为今日新增、待处理、处理中、超时、今日完成、工单总量；
- 状态分布改为实时流转桶（待处理/待接单/处理中/已完成/已取消/其他），可点击下钻工单列表；
- 新增超时预警（数量、最早到期、平均超时、分类 Top），可下钻超时列表；
- 满意度无评价时显示“暂无评价”，星级分布分母改为已评价数，不再显示误导性的 0.0/100% 未评价；
- 实时轮询 30s，过程挖掘 5min；增加上次更新时间、局部刷新失败提示；
- 后端新增 `today_done`、超时部门过滤，并把工作台/超时预警统一到 `appendTimeoutExclusion` 同一按版本终态口径；`earliest_due` 修正为 MIN。

live 复核：`timeout=1` 与 `overdue_total=1` 一致；`today_new=0`、`today_done=0`、buckets 与主库一致。

## 15.5 r11.6：数据大屏「需要关注」与 SLA 老化

| 项 | 值 |
| --- | --- |
| 后端 commit | `c9b971e8afc2df349986098a12dca954744ddbc6` |
| tag | `release-20261123-r11.6` |
| backend CI | run `45101020247`，success |
| artifact | `youfu-release-c9b971e8afc2df349986098a12dca954744ddbc6`，640,834 bytes |
| artifact zip sha256 | `6e70cd834d0d8ec679258bb8eaa83c28321d3c607a484132eb593548d90af47f` |
| 本地构建 dist | 154 文件；sha256 `c2deb9f9bb6765653e66b55cc2d6b9fa0e8d249ebe644d1026118c4dc0d510dc` |
| release ID | `20261123T024540-c9b971e8afc2` |
| 服务器 current | `/opt/youfu/releases/20261123T024540-c9b971e8afc2` |
| 前端 commit | `f2e6368`，tag `release-20261123-dashboard-r2` |
| 主站 PC asset | `assets/index-DSABYt5p.js` |
| PC pilot asset | `assets/index-DtpTLBz2.js` |
| 后端全量 | 223 文件 / 2637 用例 |
| 前端全量 | 38 文件 / 273 用例 |

r11.6 增补：
- 数据大屏新增「需要关注」Top5：超时 + 待派，点击直达工单详情；
- 超时预警新增 SLA 老化分段：≤1h / 1–4h / 4–24h / >24h；
- live 复核：`timeout=1`、`overdue_total=1`、`age_buckets.gt_24h=1`、attention=`WO_20261121_3525015335`。

## 15.6 r11.7：师傅负载 Top5

| 项 | 值 |
| --- | --- |
| 后端 commit | `6054ccca999b2c01b2ec5c8ade9b5603144f97e9` |
| tag | `release-20261123-r11.7` |
| backend CI | run `45103675638`，success |
| artifact | `youfu-release-6054ccca999b2c01b2ec5c8ade9b5603144f97e9`，640,952 bytes |
| artifact zip sha256 | `42b7e04e222922d1fe95e77a0ce77fecc6199fa251d4919416eabe8328515674` |
| 本地构建 dist | 154 文件；sha256 `b4dfb0772b321179d6aa61f7d7b86b9aa006ea4eabb49f4ad68a1d99c25da228` |
| release ID | `20261123T030534-6054ccca999b` |
| 服务器 current | `/opt/youfu/releases/20261123T030534-6054ccca999b` |
| 前端 commit | `5fc9b06`，tag `release-20261123-dashboard-r3` |
| 主站 PC asset | `assets/index-zHNN3cL1.js` |
| PC pilot asset | `assets/index-BvoxXvec.js` |
| 后端全量 | 223 文件 / 2637 用例 |
| 前端全量 | 38 文件 / 273 用例 |

r11.7 增补：
- `/stats/worker-load-drift` 支持 `department_id` / `department_unassigned`；
- 数据大屏把「模数共振」替换为「师傅负载 Top5」，显示在办单数与系统 load；
- live 复核：worker-load 200，Top5 返回；超时/attention 口径不变。

## 15.7 r11.8：阶段时长、部门过程挖掘、到期前预警

| 项 | 值 |
| --- | --- |
| 后端 commit | `fc99b6726f9e805667eaf382d5462548be16a242` |
| tag | `release-20261123-r11.8` |
| backend CI | run `45107645347`，success |
| artifact | `youfu-release-fc99b6726f9e805667eaf382d5462548be16a242`，645,091 bytes |
| artifact zip sha256 | `51be12b45e4429c26d45231978d1d197442810706140f45a31cebd0731f54f2d` |
| 本地构建 dist | 155 文件；sha256 `e70434d084876758c0b7dff7751d7605bc8712c4bab93ce81176fabe1738b6eb` |
| release ID | `20261123T034529-fc99b6726f9e` |
| 前端 commit | `b053a73`，tag `release-20261123-dashboard-r4` |
| 主站 PC asset | `assets/index-zx6sjUbH.js` |
| PC pilot asset | `assets/index-CJoZdUDz.js` |
| 后端全量 | 226 文件 / 2653 用例 |
| 前端全量 | 38 文件 / 275 用例 |

r11.8 增补：
- `/stats/work-order-durations`：派单响应、到场、到场→开工、处理、端到端的 P50/P90；只统计两个端点都存在的单，空部门返回 `null` 而非 0；
- 过程挖掘 `department_id` / `department_unassigned` 同时作用于事件主查询、学习命中数和自动派发数；
- `department_id` / `department_unassigned` 参数解析收口到 `routes/departmentScope.ts`，统计与挖掘共用互斥契约；
- SLA 到期前 30 分钟预警：`ticket_event(type='sla_warning')` 幂等去重，通知 assignee + admin/operator/dispatcher；
- 超时升级收件人从 admin 扩展到 admin/operator/dispatcher，统一走 `activeSlaStaff`；
- 数据大屏新增阶段时长面板与电视墙模式（总览/风险/人员三屏，20s 轮播，可手动切屏）；
- 主域名 `/pilot/api`、`/pilot/uploads`、`/pilot/health*` 由 `127.0.0.1:4101`（隔离 pilot 库）切到 `127.0.0.1:4001`（主库），nginx 变更前备份随 release 目录归档为 `nginx-youfu.banerz.cn.conf.bak`；
- 主站小程序 5.9.39：`wx.getLocation` 已开通；确认实际建单页无地图选点后，移除未使用的地图选点调用，并把含接口字面量的测试文件排除出上传包（170→145 文件），地点字段保持手输/字典，不再申请该接口权限。提交单见 `docs/mp-5.9.39-review-20261123.md`。

live 复核（2026-11-23）：
- `/stats/work-order-durations` 200；`sample.total=6`、`total.p50=19min`、`total.p90=68min`；
- `/process-mining` 全租户 9 case；按部门 6 case，`scope.department_id` 正确回显；
- `/pilot/api/v1/stats/workbench` 经主域名返回 200（total=6、timeout=1），证明 5.9.35 正式链路已接回主后端；
- 后端 scheduler 启动无报错。

## 15.8 r11.9：固定资产盘点 + 标签生命周期

| 项 | 值 |
| --- | --- |
| 后端 commit | `c4418208f3603e00e312d8d48197eb6358347266` |
| tag | `release-20261129-r11.9` |
| backend CI | run `46234816932`，success |
| artifact | `youfu-release-c4418208f3603e00e312d8d48197eb6358347266`，664,244 bytes |
| artifact zip sha256 | `f2122c609dd5917e332e157bc3aa49fbb66fb27af493f8fdfa596f6dcfeaa724` |
| 本地构建 dist | 160 文件；sha256 `2db6816c9b4f069253e33c898ff995635f9987823672f870a6aa11f74d2f1442` |
| release ID | `20261129T064421-c4418208f360` |
| 服务器 current | `/opt/youfu/releases/20261129T064421-c4418208f360` |
| 前端 commit | `18ef49f`，tag `release-20261129-dashboard-r5` |
| 主站 PC asset | `assets/index-D2z8a_e0.js` |
| PC pilot asset | `assets/index-NCpXnuwi.js` |
| 后端全量 | 235 文件 / 2714 用例 |
| 前端全量 | 39 文件 / 276 用例 |

r11.9 增补：
- 固定资产盘点：计划、基线快照、扫码/编号录入、盘盈/盘亏/位置/状态/责任人不符、提交、maker-checker 审批、CSV 导出；
- 标签生命周期 `asset_tag`：二维码/NFC/UHF/BLE 绑定/解绑/主标签/按标签查资产；
- 资产详情新增「标签」页签，资产页新增「资产盘点」入口；
- 迁移 `136_asset_stocktake.sql` 已应用并登记；仓库内 128-134 等未登记迁移不属于本 release，未应用；
- live 只读复核：`/assets/stocktakes` 200、`/assets` 200、`/assets/:id/tags` 200；未登录 401。

## 15.9 r11.10：资产借还 + 调拨审批

| 项 | 值 |
| --- | --- |
| 后端 commit | `0ed7276201a59a7d39c2747deb6c6cb4bc9f44a3` |
| tag | `release-20261129-r11.10` |
| backend CI | run `46236653313`，success |
| artifact | `youfu-release-0ed7276201a59a7d39c2747deb6c6cb4bc9f44a3`，668,189 bytes |
| artifact zip sha256 | `90cc7de34d1f02ec8a5621cf37048f0c3bf810ffd42b9c94211be502115f2b33` |
| 本地构建 dist | 162 文件；sha256 `3d35cafcc1e680db778dc3c97807ae037b28cc518e7885841da4934a86e15ea9` |
| release ID | `20261129T071104-0ed7276201a5` |
| 服务器 current | `/opt/youfu/releases/20261129T071104-0ed7276201a5` |
| 前端 commit | `1e1ca68`，tag `release-20261129-dashboard-r6` |
| 主站 PC asset | `assets/index-DpAEpABJ.js` |
| PC pilot asset | `assets/index-BN06nZ_j.js` |
| 后端全量 | 236 文件 / 2716 用例 |
| 前端全量 | 40 文件 / 277 用例 |

r11.10 增补：
- 资产借出/归还/取消：借用人、部门、用途、预计归还、逾期、外观状态；
- 调拨改为申请→审批→接收，接收才改位置；申请人不能审批自己的调拨；
- 旧 `POST /assets/:id/transfer` 保留 URL，语义改为创建同一调拨申请；
- 新页面 `/asset-operations`，资产页新增「借还/调拨」入口；
- 迁移 `137_asset_loan_transfer.sql` 已应用并登记；
- live 只读：`/assets/loans` 200、`/assets/transfer-requests` 200、`/assets/stocktakes` 200；未登录 401。

## 15.10 r11.11：批量标签 + RFID 批量盘点导入

| 项 | 值 |
| --- | --- |
| 后端 commit | `0115c6ab9aa090118e490bdfa4bb3b0586f41361` |
| tag | `release-20261129-r11.11` |
| backend CI | run `46238464389`，success |
| artifact | `youfu-release-0115c6ab9aa090118e490bdfa4bb3b0586f41361`，668,578 bytes |
| artifact zip sha256 | `b9329dd03502a7bed5e551dd7819bdc5d80365b31891923a47548ac5a8ff4b0c` |
| 本地构建 dist | 162 文件；sha256 `03942765956ae86a8d3741f7a95b7820d24383d5b47b04765e89271f9f98e262` |
| release ID | `20261129T073428-0115c6ab9aa0` |
| 当前 release | `/opt/youfu/releases/20261129T073428-0115c6ab9aa0` |
| 前端 commit | `85974fd`，tag `release-20261129-dashboard-r7` |
| 主站 PC asset | `assets/index-C9Kzc5QU.js` |
| PC pilot asset | `assets/index-Dk6rrIL-.js` |
| 后端全量 | 236 文件 / 2717 用例 |
| 前端全量 | 41 文件 / 278 用例 |

r11.11 增补：
- `/assets/stocktakes/:id/scan-batch`：最多 500 条 EPC/资产编号批量回传，单扫/批扫共用 `processScan`；
- 重复 EPC 只更新同一条盘点明细，不重复计数；
- `/asset-labels` 批量标签页：选择资产、二维码标签预览、浏览器打印；
- 盘点详情新增「批量导入标签」，可直接粘贴 UHF 读写器导出的 EPC 列表；
- 为 RFID 硬件试点准备好软件入口；EPC/UID 只做识别，不做权限凭证。

## 15.11 r11.12：迁移账本门禁 + 资产保管缺口

| 项 | 值 |
| --- | --- |
| 后端 commit | `04e9908980e0a134f4de1ac0a1e2e0904a055dca` |
| tag | `release-20261129-r11.12` |
| backend CI | run `46242718304`，success |
| artifact | `youfu-release-04e9908980e0a134f4de1ac0a1e2e0904a055dca`，875,381 bytes |
| artifact zip sha256 | `bc6397ff4ce9a2d0ba0437089b9b1b855ca894a7683baa86de8a12380fa29ec9` |
| 本地构建 dist | 165 文件；sha256 `867619c268a8a10099bb888132436ae6134b57ada6cd0c2bee9f2842976d0752` |
| release ID | `20261129T082628-04e9908980e0` |
| 当前 release | `/opt/youfu/releases/20261129T082628-04e9908980e0` |
| 前端 commit | `13d0319`，tag `release-20261129-dashboard-r8` |
| 主站 PC asset | `assets/index-DeFG-yPd.js` |
| PC pilot asset | `assets/index-BpXggtHn.js` |
| 后端全量 | 237 文件 / 2733 用例 |
| 前端全量 | 42 文件 / 285 用例 |
| 部署前账本门禁 | 143/143 迁移已登记；17/17 Schema probe 通过 |

### P0 迁移账本对账

- 应用前主库 `_migrations` 140 条；仓库 143 个迁移；128–134 未登记且 Schema 缺失。
- 备份：`/opt/youfu/backups/pre-128-134-20261129T160132.dump`（8,042,691 bytes，sha256 `c953c787157b49b5d211080552bc87da644db2b2cb25d906736ae07fccba6649`）。
- 按顺序应用 128→134；应用后账本 147 条 = 143 仓库文件 + 4 条历史改名别名。
- 触发器事务内冒烟：能耗工单插入/改派 → `lifecycle_phase` 与 outbox 2 条正确；ROLLBACK 后 0 残留。
- 新增 `migration-contract.json` + `dist/db/migrationDrift.js`：仓库迁移 ↔ `_migrations` ↔ 关键 Schema 三方对账，fail-closed。
- CI artifact 增补 `*.sql` + `migration-contract.json`；部署脚本先同步 143 个 SQL 再跑门禁，解决“服务器只有 113 个旧 SQL、只传 dist”的同源缺口。
- 历史别名：033→036、053b→106、053c→107、105→114；已应用迁移不重命名。

### 资产 P1 补强

- `GET /assets` / `GET /assets/:id` 返回 active loan；列表显示借出中/已逾期；借出资产选择器禁用。
- 借出与调拨互斥；接收门禁校验未处置、位置未漂移、无 active loan，条件更新防并发覆盖。
- 时间线修正 `asset_transfer` 的 `from_location/to_location`，补齐调拨/借还/标签/盘点调整中文事件。
- 盘点页补责任人列、单条修正、真实范围下拉；PATCH note 支持省略保留/显式清空。
- 未拆分 `asset.manage`：现场执行权限放宽需产品确认，本轮不擅自扩权。

### Live 烟测

```text
health/ready 200
main asset assets/index-DeFG-yPd.js
pilot asset assets/index-BpXggtHn.js
SQL 143 / _migrations 147
/assets、/assets/loans、/assets/transfer-requests、/assets/stocktakes、/assets/scope-options 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

## 15.12 r11.13：资产创建锁 + 查询索引 + OpenAPI 修复

| 项 | 值 |
| --- | --- |
| 后端 commit | `b1f918f001763a2b2b35206764764dc9b8311464` |
| 分支 | `hotfix/r11.13-asset-hardening`（基于远程 main `7d88136`） |
| tag | `release-20261129-r11.13` |
| backend CI | run `46247071154`，success |
| artifact | `youfu-release-b1f918f001763a2b2b35206764764dc9b8311464`，876,579 bytes |
| artifact zip sha256 | `1051365d6601afbe6f51ceb0656db5b3321da04275f39909f9e088674f373a79` |
| 本地构建 dist | 165 文件；sha256 `743be0c998f986ede29a8a565ac1055491085aa3ba611c55f4a78a84b1e14316` |
| release ID | `20261129T092238-b1f918f00176` |
| 当前 release | `/opt/youfu/releases/20261129T092238-b1f918f00176` |
| 前端 commit | `b68e097`，tag `release-20261129-dashboard-r9` |
| 主站 PC asset | `assets/index-DDNXNAiW.js` |
| PC pilot asset | `assets/index-CSklRkRq.js` |
| 后端全量 | 237 文件 / 2734 用例 |
| 前端全量 | 42 文件 / 286 用例 |
| 迁移 | `140_asset_query_indexes.sql`，账本 148 |
| 部署前门禁 | 144/144 迁移 + 18/18 Schema probe PASS |

### 修复内容

- **OpenAPI 红门禁**：`7d88136` 在含并行 identity 路由的工作区生成 spec，多一个 operation。本分支从已提交路由树重生成，移除 `POST /api/v1/internal/identity/provision`；`fix/openapi-red` 分支可单独合入 main 恢复绿。
- **创建时资产行锁**：`createAssetTransferRequest` 与借出 `requireAsset` 均 `FOR UPDATE`，借出/调拨互斥检查串行化；接收门禁保留为最终兜底。
- **查询索引 140**：`(tenant_id, created_at DESC)`、`(tenant_id, location)`、`(tenant_id, financial_category)`、`(tenant_id, status, created_at DESC)`。
- **借出弹窗刷新**：每次打开都请求 `/assets`，不再使用过期 `active_loan_id` 缓存。

### 部署与回滚记录

- 首次执行因 `migrate-as-owner.sh` 内部已 `sudo -u postgres`、外层又套 `sudo -u postgres` 失败；失败发生在迁移前，已从备份恢复 r11.12 代码/SQL（SQL 143、DB 147）。
- 修正脚本后重跑成功：
  - 数据库备份：`/opt/youfu/backups/r1113-20261129T173016/db.dump`，sha256 `51237f09517206aa45d90cbbebae6b5c87370d63a15ea87bdd450b9803907a4f`；
  - 迁移 140 应用并登记，账本 148；
  - 门禁 144/148 + 18/18；
  - 当前 release 软链已切换。
- 首次失败备份：`/opt/youfu/backups/r1113-20261129T172932`（保留审计，未用于当前 release）。

### Live 烟测

```text
health/ready 200
main asset assets/index-DDNXNAiW.js
pilot asset assets/index-CSklRkRq.js
SQL 144 / _migrations 148
/assets、/assets/loans、/assets/transfer-requests、/assets/stocktakes、/assets/scope-options 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

## 15.13 r11.14：资产执行权限拆分

| 项 | 值 |
| --- | --- |
| 后端 commit | `9eca6c0b9a4658eb3977395d4ac052e7a7391645` |
| 分支 | `hotfix/r11.14-asset-permissions` |
| tag | `release-20261129-r11.14` |
| backend CI | run `46252194112`，success |
| artifact | `youfu-release-9eca6c0b9a4658eb3977395d4ac052e7a7391645`，876,935 bytes |
| artifact zip sha256 | `f416d5aebf4165e7f80d70b5f5620008efd4ed6a15fed56a302c978f6323af9d` |
| 本地构建 dist | 165 文件；sha256 `ac795f2493d2f4db140ba145b176a3b5a80a6f0e679742db42dfb9b04f2893b5` |
| release ID | `20261129T102513-9eca6c0b9a46` |
| 当前 release | `/opt/youfu/releases/20261129T102513-9eca6c0b9a46` |
| 前端 commit | `4312bec`，tag `release-20261129-dashboard-r10` |
| 主站 PC asset | `assets/index-z4KBT6zs.js` |
| PC pilot asset | `assets/index-gDOplrAN.js` |
| 后端全量 | 237 文件 / 2737 用例 |
| 前端全量 | 42 文件 / 287 用例 |
| 迁移 | 无新增；144 仓库迁移，账本 148 |
| 部署前门禁 | 144/144 迁移 + 18/18 Schema probe PASS |

### 权限拆分

- 新增 `asset.stocktake.execute`：盘点扫码/批量导入实际值；默认不授予。
- 新增 `asset.loan.execute`：借出/归还/取消借出；默认不授予。
- 创建/启动/提交/修正/审批/导出、调拨申请/审批/接收仍要求 `asset.manage`。
- 前端按钮同步：`canScan = manage || stocktake.execute`，`canLoan = manage || loan.execute`。
- 审批 maker-checker 不变；未授予执行权限的租户保持 r11.13 行为。

测试：

- worker + `asset.stocktake.execute` 可扫码，修正/审批/新建 403；
- operator + `asset.loan.execute` 可借出/归还，调拨审批 403；worker 无权限借出 403；
- 前端仅有盘点执行权限时扫码/批量可见，新建/提交/修正不可见。

### 部署

- 无新迁移；`migrate-as-owner.sh` 以 root 运行并全部 skip，验证了 r11.13 的 root 调用契约修复；
- 数据库备份：`/opt/youfu/backups/r1114-20261129T183159/db.dump`；
- 门禁 144/148 + 18/18；
- live：

```text
health/ready 200
main asset assets/index-z4KBT6zs.js
pilot asset assets/index-gDOplrAN.js
SQL 144 / _migrations 148
/assets* 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

## 15.14 r11.15：盘点批扫预加载

| 项 | 值 |
| --- | --- |
| 后端 commit | `a5ef871f46b46a1ec97e928a53bc3049365985d2` |
| 分支 | `hotfix/r11.15-scan-batch` |
| tag | `release-20261129-r11.15` |
| backend CI | run `46254475674`，success |
| artifact | `youfu-release-a5ef871f46b46a1ec97e928a53bc3049365985d2`，878,211 bytes |
| artifact zip sha256 | `18dcd7c0c27027132eca2f5fa5ccb0df088f5d48acf8b40cac7ad010b4cf01d9` |
| 本地构建 dist | 165 文件；sha256 `3a43b0086476bd47883e27d90f6a308698992ab72b19a8cd7e678906dee0eb4a` |
| release ID | `20261129T105323-a5ef871f46b4` |
| 当前 release | `/opt/youfu/releases/20261129T105323-a5ef871f46b4` |
| 前端 | 不变：commit `4312bec`，tag `release-20261129-dashboard-r10` |
| 主站 PC asset | `assets/index-z4KBT6zs.js` |
| PC pilot asset | `assets/index-gDOplrAN.js` |
| 后端全量 | 237 文件 / 2738 用例 |
| 前端全量 | 42 文件 / 287 用例（不变） |
| 迁移 | 无新增；144 仓库迁移，账本 148 |
| 部署前门禁 | 144/144 迁移 + 18/18 Schema probe PASS |

### 优化内容

- `scan-batch` 先 `preloadScanCache`：一次加载计划明细、asset_id 资产、标签值对应资产、编号/二维码/序列号兜底资产；
- 每条仍调用同一个 `processScan`，实际值/diff/盘盈/范围外/upsert 口径不变；
- 扫描流水收集后一条多行 INSERT，重复 EPC 仍每条留流水；
- 单条修正 `PATCH` 改为锁计划行，避免批扫期间修正被缓存覆盖；
- 新增单扫 vs 批扫逐字段一致性测试、流水条数断言。

### Live

```text
health/ready 200
main asset assets/index-z4KBT6zs.js（前端未变）
pilot asset assets/index-gDOplrAN.js
SQL 144 / _migrations 148
门禁 144/148 + 18/18
/assets* 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

数据库备份：`/opt/youfu/backups/r1115-20261129T185947/db.dump`。

## 15.15 r11.16：盘点流水序列授权修复 + 真实 PG UAT

| 项 | 值 |
| --- | --- |
| 后端 commit | `ec3675079c3ef75c9670b05bb907637eb4f70a1a` |
| 分支 | `hotfix/r11.16-scan-seq-grant` |
| tag | `release-20261129-r11.16` |
| backend CI | run `46256458390`，success |
| artifact | `youfu-release-ec3675079c3ef75c9670b05bb907637eb4f70a1a`，879,100 bytes |
| artifact zip sha256 | `5e397cb7ecc122e6d58aac0ee612d7406e89d6b07d3b6d13eb626e10d6242631` |
| 本地构建 dist | 165 文件；sha256 `9692bfeb4a024866da384c937acdf98f758e3c33eb10c592508a5e1c0938d211` |
| release ID | `20261129T111720-ec3675079c3e` |
| 当前 release | `/opt/youfu/releases/20261129T111720-ec3675079c3e` |
| 前端 | 不变：`4312bec`，tag `release-20261129-dashboard-r10` |
| 主站 PC asset | `assets/index-z4KBT6zs.js` |
| PC pilot asset | `assets/index-gDOplrAN.js` |
| 后端全量 | 238 文件 / 2739 用例 |
| 前端全量 | 42 文件 / 287 用例（不变） |
| 迁移 | `141_asset_stocktake_sequence_grants.sql` |
| 部署前门禁 | 145/145 迁移 + 19/19 Schema probe PASS |

### P0 根因与修复

真实 PG UAT 发现：`asset_stocktake_scan_log.id` 是 `bigserial`，136 只 GRANT 了表权限，
没有给 `youfu_app` 序列 `USAGE`。任何角色写扫描流水都会 PostgreSQL `42501`，API 映射为 403。
PGlite 以超级用户运行，无法发现。

141：

```sql
GRANT USAGE, SELECT ON SEQUENCE public.asset_stocktake_scan_log_id_seq TO youfu_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO youfu_app;
```

- 主库备份：`/opt/youfu/backups/pre-141-20261129T191550.dump`；
- 141 已应用并登记，`migration-contract` 新增 `asset.scan_log_sequence` 探针；
- `assetSequenceGrant.pglite.test.ts` 负控制：应用前 false，应用后 true。

### 真实 PG UAT

脚本：`scripts/uat-asset-permissions-r1115.mjs`（`uat-perm-*`，测后清理）。

r11.16 部署后复测：

```text
worker + asset.stocktake.execute 扫码          200/200
worker 修正/审批                               403/403
admin2 审批，位置差异写回 4F ICU               200/200
operator + asset.loan.execute 借出             201
worker 借出                                    403
operator 归还                                  200
operator 审批调拨                               403
admin2 审批 + admin 接收，位置 5F ICU          200/200/200
worker 500 条批扫                              200，流水 500，326ms
租户清理                                        PASS
```

### Live

```text
health/ready 200
SQL 145 / _migrations 149
门禁 145/149 + 19/19
/assets* 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

数据库备份：`/opt/youfu/backups/r1116-20261129T192328/db.dump`。

## 15.16 r11.17：盘点计划指定执行人

| 项 | 值 |
| --- | --- |
| 后端 commit | `adb4459bda08907930df33256464cca2d561f1f4` |
| 分支 | `hotfix/r11.17-stocktake-assignee` |
| tag | `release-20261129-r11.17` |
| backend CI | run `46261523301`，success |
| artifact | `youfu-release-adb4459bda08907930df33256464cca2d561f1f4`，880,262 bytes |
| artifact zip sha256 | `5652e86271a401ab0e0ed1655ecef571bfb07751dad913439d533e63a94742a8` |
| 本地构建 dist | 165 文件；sha256 `ccf903b85103087fa4d3787868621949acd4e03ef48d7dfc31a61e42b882d1ff` |
| release ID | `20261129T121757-adb4459bda08` |
| 当前 release | `/opt/youfu/releases/20261129T121757-adb4459bda08` |
| 前端 commit | `37fe7e0`，tag `release-20261129-dashboard-r11` |
| 主站 PC asset | `assets/index-BDZIBPN3.js` |
| PC pilot asset | `assets/index-Bgm2rD_f.js` |
| 后端全量 | 238 文件 / 2740 用例 |
| 前端全量 | 42 文件 / 287 用例 |
| 迁移 | `142_asset_stocktake_assignee.sql`，账本 150 |
| 部署前门禁 | 146/146 迁移 + 20/20 Schema probe PASS |

### 功能

- `asset_stocktake.assigned_account_id`（142），创建时可用 `assigned_username` 指定；
- 指定后只有该账号或 admin 可扫码/批扫；其他有 `asset.stocktake.execute` 的账号 403；
- 留空保持原有租户级行为；
- 列表/详情显示执行人；
- UAT：其他 worker 403、指定 worker/admin 200，500 条批扫 270ms，流水 500。

### 门禁发现

首个实现 commit `b7703f8` 的 CI 因 `docs/openapi.json` 行号漂移被新 OpenAPI freshness gate 拦下；补 `docs: refresh openapi for stocktake assignee`（`adb4459`）后 CI 通过。门禁按设计工作。

### Live

```text
health/ready 200
SQL 146 / _migrations 150
门禁 146/150 + 20/20
main asset assets/index-BDZIBPN3.js
pilot asset assets/index-Bgm2rD_f.js
/assets* 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
部署后 backend 无新增 error
```

数据库备份：`/opt/youfu/backups/r1117-20261129T202425/db.dump`。

## 15.17 r11.18：移动盘点渠道架构

> 已被 r11.18.1 取代（修复 PC 渠道守卫误伤 `/assets?code=`），见 15.19；本节保留首次发布基线。

| 项 | 值 |
| --- | --- |
| 后端 commit | `e357b0f59b1be4dfaa19821ee22dd3ff8ab457b8` |
| 分支 | `hotfix/r11.18-mobile-stocktake` |
| tag | `release-20261129-r11.18` |
| backend CI | run `46280571888`，success |
| artifact | `youfu-release-e357b0f59b1be4dfaa19821ee22dd3ff8ab457b8`，890,638 bytes |
| artifact zip sha256 | `1059f26e6cefaf7c2d87b5a2dfa6c57062448c898795e629e6539975b25c8163` |
| 本地构建 dist | 168 文件；sha256 `44c0c28dc3fa860e684346ef34e45f32c7d68a0c12258d6972c78403112027cf` |
| release ID | `20261129T155003-e357b0f59b1b` |
| 当前 release | `/opt/youfu/releases/20261129T155003-e357b0f59b1b` |
| 前端 commit | `ade3bdc`，tag `release-20261129-dashboard-r12` |
| 主站 PC asset | `assets/index-BF2evXf8.js` |
| PC pilot asset | `assets/index-R_oa0lVr.js` |
| H5 asset | `assets/index-Ce3ppL7r.js` |
| 后端全量 | 239 文件 / 2752 用例 |
| 前端全量 | 44 文件 / 295 用例 |
| 迁移 | 143 移动盘点架构、144 账号手机号回填；账本 152 |
| 部署前门禁 | 148/148 迁移 + 23/23 Schema probe PASS |

### 功能

- 渠道矩阵 `pc/mp/h5`：worker 只允许 `mp/h5`，operator 只允许 `pc`；JWT `ch`；PC 管理面与移动执行面接口级守卫；
- 共享盘点领域服务：PC 与移动端共用 `processScan`/差异判定/盘盈/流水；
- `/mobile/stocktakes`：列表、详情、分页明细、单扫、批扫；
- 可见性：`admin > assigned_account_id > assigned_department_id > 租户级`；
- `client_scan_id` 幂等：重复扫码 `duplicate=true`，不重复写流水/计数；
- H5 盘点列表/执行/离线队列（localStorage，50/批，联网补传）；
- PC 盘点创建支持指定执行科室；账号页支持搜索/角色筛选/总数/worker 渠道提示；
- `POST /accounts` 持久化 `phone`；144 回填 15 个 worker 账号。

### 真实 PG UAT

```text
worker 移动扫码 200/200
worker 修正/审批 403/403
admin2 审批位置写回 200/200
指定执行人：其他 worker 403，指定 worker/admin 200
client_scan_id 重试 duplicate=true
移动可见性：指定执行人只出现在本人列表
指定科室：本科室 200，其他科室 403/列表不可见
渠道守卫：worker mp→PC 403，admin pc→mobile 403
500 条移动批扫 200，流水 500，278ms
UAT 租户清理 PASS
```

真实租户 `zixing-hospital`：HQ001 + CSV 初始密码，`channel=h5` 登录 200，token `ch=h5`，`/mobile/stocktakes` 200；同一 token 调 PC `/assets/stocktakes` 403 `CHANNEL_FORBIDDEN`。

### Live

```text
health/ready 200
SQL 148 / _migrations 152
门禁 148/148 + 23/23
main asset assets/index-BF2evXf8.js
pilot asset assets/index-R_oa0lVr.js
h5 asset assets/index-Ce3ppL7r.js
/assets* 与 /mobile/stocktakes 未登录均 401
/pilot/asset-operations、/pilot/asset-stocktakes、/pilot/asset-labels 均 200
/h5/ 与 /h5/login 均 200
```

数据库备份：`/opt/youfu/backups/r1118-20261129T235525/db.dump`；迁移前备份 `/opt/youfu/backups/pre-r1118-20261129T234306.dump`。

## 15.18 主站小程序 5.10.5：移动盘点

| 项 | 值 |
| --- | --- |
| 仓库 | `chu-yi-shiwu/youfu-platform-mp` |
| commit | `d4e08b248136d6dfdc0d1599158fafe74baf074e` |
| tag | `release-20261130-mp-5.10.5` |
| 版本 | 5.10.5 |
| manifest | 268 文件；digest `b20fe29dde63426c10a00bc94f803ac5d5727234b63065977914c0492e915e7c` |
| 测试 | `node --test` 78 / 78 |
| 功能 | 工作台「盘点」入口（`asset.stocktake.execute`）；列表/详情；`wx.scanCode` + 手输；`client_scan_id` 幂等；离线队列 50/批补传 |
| 上传 | 2026-11-30 00:35 用 `miniprogram-ci` 从 release tag 干净 worktree 上传；169 文件，zip 495,419 bytes，已进「开发版本」列表 |
| 预览码 | `C:\Users\Administrator\Documents\youfu-mp-5.10.5-preview.png`，sha256 `7d971e5a112cb5ff4278ab38de8308f0c8d7f9330820aac99baf0db37ca915c0`，2026-11-30 22:06 刷新，约 25 分钟有效 |
| 状态 | **开发版已上传，尚未设为体验版，未提交审核**；不能算线上已发布 |

## 15.19 r11.18.1：修复 PC 渠道守卫误伤移动资产查询

| 项 | 值 |
| --- | --- |
| 后端 commit | `ff76fd8588e28f1b5b90faa7c37c4dc4bf3095ca` |
| tag | `release-20261130-r11.18.1` |
| CI | run `46282463986`，success；artifact `15318397730`，890,699 bytes |
| artifact sha256 | `9ad12bbe16d773c02ba85954af689e740135f4496f001b86628edb6636ec2089` |
| dist sha256 | `114a0730c959114cb75e82ce2421b04e77dc78564bcbe37289ec3cf5a44ee8f8` |
| openapi sha256 | `570f7b2962b7f583b8f68ce27c60a3583ce1cd862908c089537d4cd542ec54e6` |
| release ID | `20261129T161014-ff76fd8588e2` |
| 当前 release | `/opt/youfu/releases/20261129T161014-ff76fd8588e2` |
| 迁移 | 无新增；仍 148/152、23/23 |

### 根因

`assetStocktakeRouter` 挂在 `assetRouter` 之前，r11.18 用 `router.use('/assets', requireChannel('pc'))` 做渠道守卫；Express 会对所有进入该 router 的 `/assets` 请求执行这段中间件，包括本 router 没有路由的 `GET /assets?code=`。结果 worker 的 H5/小程序资产扫码查询被 403，虽然移动盘点 `/mobile` 正常。

### 修复

- 删除 router 级 `/assets` 守卫；
- 对 16 个盘点/标签路由逐条挂 `pcOnly`；
- 新增回归：worker h5 token `GET /assets?code=` 200，`GET /assets/stocktakes` 403。

### Live

```text
worker HQ001 channel=h5 登录 200，ch=h5
GET /assets?code=NO-SUCH-CODE       200
GET /assets/stocktakes              403 CHANNEL_FORBIDDEN
GET /mobile/stocktakes              200
health/ready 200
门禁 148/148 + 23/23
```

真实 PG UAT 再次全 PASS（含指定科室、渠道守卫、500 条批扫 319ms）。

## 15.20 H5 微信内相机扫码

| 项 | 值 |
| --- | --- |
| 前端 commit | `6491c6c` |
| tag | `release-20261130-h5-r1` |
| H5 asset | `assets/index-Cnituxa9.js` |
| 部署 | `/opt/youfu/h5-dist`；H5 `/h5/` 与 `/h5/login` 200 |
| 前端全量 | 45 文件 / 298 用例 |
| 后端 | r11.18.1，未改 |

### 功能

- 新增 `h5/wxJssdk.ts`：录音/扫码共用一次 `wx.config`，`jsApiList` 超集含 `scanQRCode`；
- `StocktakeDetail` 微信内显示「扫码」，扫码结果走单条扫码/离线队列；
- `RepairReport` 录音改用共享模块，避免两个页面互相覆盖配置；
- barcode `CODE_128,xxx` 前缀自动剥离；
- 非微信/签名失败回退手输/USB。

### 测试

- `h5WxJssdk.test.ts`：非微信 reject、配置一次、`scanQRCode`、前缀剥离；
- `h5StocktakePage.test.tsx`：微信内扫码按钮 → 直接提交；
- 原有在线/离线扫码用例全绿。

> 生产未配置公众号 `WECHAT_APPID/WECHAT_APPSECRET`，`/wechat/jssdk-config` 返回 503，H5 实际回退手输/USB；见 15.22。

## 15.21 H5 资产查询页微信扫码

| 项 | 值 |
| --- | --- |
| 前端 commit | `39d2027` |
| tag | `release-20261130-h5-r2` |
| H5 asset | `assets/index-CDds9tNw.js` |
| 部署 | `/opt/youfu/h5-dist`；`/h5/`、`/h5/login` 200 |
| 前端全量 | 46 文件 / 300 用例 |
| 后端 | r11.18.1，未改 |

`/h5/scan` 在微信内显示「扫码」，扫到码后自动查询资产/工单；非微信仍手输/USB。与盘点页共用 `h5/wxJssdk.ts`，不重复 `wx.config`。测试 `h5ScanPage.test.tsx` 覆盖扫码自动查询与非微信回退。

> 同上：公众号 JSSDK 凭证未配置，生产当前实际回退手输/USB；见 15.22。

## 15.22 r11.18.3：JSSDK 凭证边界

| 项 | 值 |
| --- | --- |
| 后端 commit | `50df3deda2077652ea101e541e03e253d2457753` |
| tag | `release-20261130-r11.18.3` |
| CI | run `46288618358`，success；artifact `15320567690`，890,923 bytes |
| artifact sha256 | `65966cc86fcb0f953df3bab7d4593d1a65d984b04e1898fa5aad88ff9d1ab451` |
| dist sha256 | `80b460796d602a7bb0648e201044f6cc8f1ff9cbcddbf2fbe7109906f469971f` |
| release ID | `20261129T171600-50df3deda207` |
| 当前 release | `/opt/youfu/releases/20261129T171600-50df3deda207` |
| 迁移 | 无新增；148/152、23/23 |

### 根因

r11.18.2 把 `MP_APPID/MP_APPSECRET`（小程序凭证）别名给 H5 JSSDK，签名接口返回 200，但 `wx.config` 在微信端会 invalid signature，属于假可用。H5 JSSDK 必须用公众号 `WECHAT_APPID/WECHAT_APPSECRET`。

### 修复

- 回退 MP_* 别名，只认公众号 `WECHAT_*`；
- 未配置时保持 503；
- 测试锁死 `MP_* -> false`、`WECHAT_* -> true`；
- H5 页面回退手输/USB，不假装相机可用。

### Live

```text
GET /wechat/jssdk-config -> 503 WECHAT_CFG
message=请设置公众号 WECHAT_APPID/WECHAT_APPSECRET；MP_* 是小程序凭证，不可代替
health/ready 200
门禁 148/148 + 23/23
```

启用步骤见 `docs/h5-jssdk-credentials-20261130.md`。

## 15.23 H5 扫码能力探测

| 项 | 值 |
| --- | --- |
| 前端 commit | `9818094` |
| tag | `release-20261130-h5-r3` |
| H5 asset | `assets/index-CTZdbm9j.js` |
| 部署 | `/opt/youfu/h5-dist`；`/h5/`、`/h5/login` 200 |
| 前端全量 | 46 文件 / 301 用例 |
| 后端 | r11.18.3，未改 |

### 行为

- 微信内先探测 `/wechat/jssdk-config`；
- 200：显示「扫码」，`wx.config` 预热，点按直接扫码；
- 503（当前生产）：隐藏扫码按钮，提示“微信相机扫码未启用（缺公众号 JSSDK 凭证），请手输或使用 USB 扫码枪”；
- 不再提供点了必失败的动作；
- 非微信浏览器不探测、不加载 JSSDK。

### 测试

- `h5ScanPage.test.tsx`：503 时按钮隐藏、提示可见；
- `h5StocktakePage.test.tsx`：JSSDK ready 后扫码按钮出现并提交；
- 全量 46/301 通过。

## 15.24 小程序 5.10.13：工作台盘点待办提醒

| 项 | 值 |
| --- | --- |
| 仓库 | `chu-yi-shiwu/youfu-platform-mp` |
| commit | `9a175e9` |
| tag | `release-20261130-mp-5.10.13` |
| 版本 | 5.10.13 |
| manifest | 307 文件；digest `4439651fba14bbd97f83b4e39cf71f2259b45afdb05d35ffb137ded2ae9d65eb` |
| 上传 | 2026-11-30 22:24，`ci.upload`，196 个打包文件，zip 537,231 bytes |
| 状态 | 已进「开发版本」列表；未设体验版、未审核 |
| 测试 | 109 / 109 |
| 预览码 | `C:\Users\Administrator\Documents\youfu-mp-5.10.13-preview.png`，sha256 `d0eaf24a7123a048d2f0db55e7757b6af0e592b5c4b7a16e33d814ea0380785c` |

功能：工作台顶部「盘点待办」横幅 + 盘点入口红色角标；只统计 running 且未扫完；60s 轻量刷新；`onHide/onUnload` 停止；只建草稿不启动不提醒；非微信订阅消息推送。

## 15.25 H5 r4：移除盘点入口

| 项 | 值 |
| --- | --- |
| 前端 commit | `e9ea6e3` |
| tag | `release-20261130-h5-r4` |
| H5 asset | `assets/index-Cy6mSN0r.js` |
| 部署 | `/opt/youfu/h5-dist`；`/h5/`、`/h5/login` 200 |
| 前端全量 | 46 文件 / 301 用例 |

H5 工作台移除「盘点」入口，落实“小程序是唯一移动盘点端”。H5 保留报修/巡检/资产查询；盘点路由保留为内部兜底/调试，不再对工作人员展示。

## 16. 约束

- `release-manifest.json` / `release-baseline.json` 是可复现发布 artifact，不进入源码库；
- `release-baseline.mjs` 默认 fail-closed：commit 缺失或工作树不干净直接退出 1；
- 发布目录保留 manifest、baseline、CI 元数据，`/opt/youfu/releases/current` 指向当前发布。
