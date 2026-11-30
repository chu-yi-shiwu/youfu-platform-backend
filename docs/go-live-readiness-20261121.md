# 正式上线就绪清单（2026-11-21）

## 1. 当前已完成

| 项 | 状态 |
| --- | --- |
| 后端发布 | r11.18.3，当前 `/opt/youfu/releases/20261129T171600-50df3deda207`；分支 `hotfix/r11.18-mobile-stocktake` |
| 后端 CI | run `46288618358`，success；artifact `15320567690` |
| 主站前端 | 已部署，index asset `assets/index-BF2evXf8.js`；commit `ade3bdc` |
| PC pilot 前端 | 已部署，index asset `assets/index-R_oa0lVr.js` |
| H5 | 已部署，index asset `assets/index-Cy6mSN0r.js`；commit `e9ea6e3`（tag `release-20261130-h5-r4`）；worker/admin 双契约；`channel=h5`；**盘点入口已移除，小程序为唯一移动盘点端**；微信内扫码代码保留但缺公众号 JSSDK 凭证，按钮自动隐藏 |
| pilot 小程序 | 5.9.35 开发版；manifest digest `da6a309a0572...`；44 / 44；移动盘点未更新 |
| 主站小程序 | 5.10.13 **开发版已上传**（2026-11-30 22:24；commit `9a175e9`，tag `release-20261130-mp-5.10.13`，manifest digest `4439651fba14...`，109 / 109）；含盘点待办横幅+角标/扫码/离线补传；预览码 `C:\Users\Administrator\Documents\youfu-mp-5.10.13-preview.png`；**待管理员设为体验版，未提交审核** |
| live 边界烟测 | uat 租户 PASS，测后清理；真实租户只读复核 PASS |
| live 角色边界 | worker admin/events/dispatch-recommend 均 403；worker open 200；admin 200 |
| 数据大屏 | r11.8；部门筛选、今日/超时/积压 KPI、需要关注 Top5、SLA 老化、师傅负载 Top5、阶段时长 P50/P90、电视墙三屏轮播、部门过程挖掘、下钻；timeout 与 overdue 已统一为 1 |
| 固定资产盘点 | r11.9 + r11.12–r11.18；计划/基线快照/扫码/盘盈盘亏/差异审批/CSV 导出；责任人列、单条修正、真实范围下拉；查询索引；扫码可 opt-in `asset.stocktake.execute`；批扫预加载 + 流水单条 INSERT；141 修复扫描流水序列授权；142 指定执行人；143 指定执行科室 + `client_scan_id` 幂等 + 渠道；144 回填账号手机号；H5 移动盘点/离线队列；真实 PG UAT PASS |
| 移动盘点架构 | r11.18：`pc/mp/h5` 渠道矩阵 + JWT `ch` + 接口级守卫；`/mobile/stocktakes` BFF；可见性 admin > 个人 > 科室 > 租户；H5 离线队列；小程序复用同一契约。见 `docs/mobile-stocktake-architecture-20261129.md` |
| 盘点待办提醒 | 小程序 5.10.13：PC 启动盘点后，工作台首屏「盘点待办」横幅 + 盘点入口角标；60s 轻量刷新；只建草稿不启动不提醒；不是微信订阅消息推送。见 `docs/mini-program-stocktake-alert-20261130.md` |
| 移动端资产查询 | r11.18.1 修复 PC 渠道守卫误截获 `/assets?code=`；worker h5 token 资产查询 200，PC `/assets/stocktakes` 403，`/mobile/stocktakes` 200；回归测试已加 |
| H5 微信扫码 | 代码已上线：`h5/wxJssdk.ts` 共享 JSSDK，盘点页/扫码查询页有相机入口；**生产缺公众号 `WECHAT_APPID/WECHAT_APPSECRET`，接口 503，当前回退手输/USB**；`MP_*` 是小程序凭证不可代替。见 `docs/h5-jssdk-credentials-20261130.md` |
| H5 JSSDK 凭证 | 未配置公众号 `WECHAT_*`；`/wechat/jssdk-config` 503；不能用 `MP_*` 小程序凭证冒充；配置步骤见 `docs/h5-jssdk-credentials-20261130.md` |
| 资产借还/调拨 | r11.10 + r11.12 + r11.13 + r11.14；借出/归还/取消、逾期标记；调拨申请→审批→接收，接收才改位置；列表/详情显示借出中/已逾期；借出与调拨互斥；创建锁 + 接收三重校验；借出弹窗每次刷新；借出可 opt-in `asset.loan.execute`；真实 PG UAT PASS |
| 资产批量/RFID | r11.11 + r11.15；批量标签打印、盘点 `scan-batch`（≤500 条 EPC/编号，重复去重）；预加载资产/明细，流水合并 INSERT；真实 PG 500 条约 230–330ms；为 UHF 试点准备软件入口 |
| 迁移账本 | r11.13–r11.18；128–134 已备份后补应用，140 查询索引、141 扫描流水序列授权、142 指定执行人、143 移动盘点架构、144 账号手机号回填已应用；`migration:drift` 148/148 迁移 + 23/23 Schema probe PASS；部署前 fail-closed |
| 资产真实 PG UAT | `uat-perm-*` 隔离租户：权限边界、审批回写、借出/调拨、500 条批扫、指定执行人 403/200、移动端点、`client_scan_id` 幂等、个人/科室可见性、渠道守卫全 PASS，测后清理；500 条批扫 278–315ms；见 `docs/asset-uat-r1115-20261129.md` |
| 真实租户执行权限 | `zixing-hospital`：worker `17773639019` 授予 `asset.stocktake.execute`；operator 授予 `asset.loan.execute`；原有权限保留，`platform_audit` 留痕；审批仍 admin。见 `docs/asset-pilot-permissions-20261129.md` |
| worker 账号绑定 | 后勤设备科 15 名 worker（HQ001–HQ015）已批量开通并绑定；worker 16/16 bound、0 坏绑定；一次性密码 CSV 仅存备份，未自动发送。见 `docs/worker-onboarding-20261129.md` |
| 生产租户迁移 | `zixing-hospital` 已迁移到主库（75 表 / 463 行，媒体 6 文件） |
| 主库生产租户口径 | workbench audit PASS：active=1 done=6 today_done=1 today_new=0；重复 worker PASS |
| 工作台统计/重复 worker | 主站 + pilot PASS |

## 2. 上线阻塞项

### 2.1 正式生产租户已迁移并完成切换

产品已确定采用“迁移到主库正式租户”。2026-11-21 已完成一次受控迁移：

- 源：`youfu_pilot` / `zixing-hospital`（资兴市人民医院）
- 目标：`youfu` / `zixing-hospital`
- 搬迁 75 张业务表、463 行；跳过 AI/推理日志/幂等缓存 10 张表
- 关键校验：tenant=1、dept=1、accounts=3、workers=16、workOrders=6
- 业务外键校验 10 项全部 0 异常
- 6 个媒体文件已复制到 `/opt/youfu/uploads/zixing-hospital`，sha256 一致
- 处理了 `t-verification` 与生产租户重复 openid：清除测试租户重复绑定，回滚 SQL 存在迁移备份目录
- 主库 API 烟测：admin 列表 200（total=6）、`/stats/workbench` 200、worker 列表 200、`/open/me/summary` 200
- 发现并修复陪检单 `escort-*` 非 UUID 详情 400：资产关联查询改为 text 比较，r11.2 已部署，详情 200

最终切换已于 2026-11-21 23:10 完成：

1. `youfu-pilot.service` 已停止，pilot 写入冻结；
2. 使用 `--replace` 对主库做最后一次重放：75 表 / 463 行，校验 tenant=1、dept=1、accounts=3、workers=16、workOrders=6；
3. 主库 API 复核：admin total=6、stats total=6、worker total=5、me/summary active=1 done=6；
4. 陪检单 `escort-*` 详情 200；
5. 工作台统计对账 PASS；重复 worker PASS；
6. 主库为唯一写入源，`youfu-pilot.service` 已停；主域名 `/pilot/api` 已改由主后端 `127.0.0.1:4001` 处理，5.9.35 正式小程序链路恢复读取主库，避免双写；隔离域名 `pilot.banerz.cn` 仍停。

切换回滚：主库备份 `/opt/youfu/backups/cutover-20261121T231057/youfu.dump`；如需回退，恢复主库并重启 `youfu-pilot.service`。

### 2.2 主站小程序仍是旧生产包

- 线上生产包仍为 5.9.10，不包含本次 `/admin/work-orders` 契约。
- 主站 5.9.39 已上传开发版；`wx.getLocation` 接口权限已于 2026-11-23 显示“已开通”，仅用于巡检签到/运送轨迹。
- 主站 5.9.39 尚未发布；但主域名 `/pilot/api` 已恢复到主后端，5.9.35 正式链路可继续使用主库（live 复核 200，total=6、timeout=1）。5.9.39 仍需尽快过审。
- 实际工作单建单页没有地图选点，地图选点接口只存在于未走到的通用表单组件；5.9.38 已删除生产调用，5.9.39 进一步把含接口字面量的测试文件排除出包（上传包 145 文件），地点字段保持手输/字典。
- 5.9.36 / 5.9.37 / 5.9.38 不再提交；5.9.39 的 `requiredPrivateInfos` 仅保留 `getLocation`，审核不应再弹地图选点接口无权限。
- 审核提交需在微信后台页面操作（普通小程序不能调用 `wxa/submit_audit`，接口返回 `86000 should be called only from third party`）；提交材料与说明见 `docs/mp-5.9.39-review-20261123.md`。
- 若正式环境已有 5.9.10 用户，后端升级后旧包管理端会 403；必须尽快发布 5.9.39 或确认无旧版在线用户。
- pilot 与主站共用 appid `wxb99197ac59cfa519`，同一 app 的体验版/正式版互斥；当前应把 5.9.39 提交审核并发布，不再回到 pilot 包。

### 2.3 真实员工绑定与订阅不足

绑定审计（`account_user.wx_openid`）：

| 租户 | 账号数 | 已绑定微信 | 师傅档案 |
| --- | --- | --- | --- |
| `t-verification` | 24 | 1 | 12 |
| `zixing-hospital`（主库） | 3 | 1 | 16 |
| `t-phasea` | 6 | 0 | 4 |

主库生产租户关键角色绑定：admin 0/1、operator 0/1、worker 1/1。管理员/运营未绑定，管理侧通知无法真实送达。`t-verification` 原 2 个绑定中 1 个与生产 worker 是同一 openid，迁移时已清除测试租户重复绑定。

注意：operator 渠道收口为“仅 PC”，当前小程序 operator 绑定入口不可达；若运营角色必须接微信通知，需要补 PC 扫码绑定或绑定专用页。admin 可通过小程序「我的」页绑定。

通知投递审计（`notification`）：

| 租户 | 渠道 | 成功 | 失败 | 最近失败 |
| --- | --- | --- | --- | --- |
| `t-verification` | wechat | 0 | 117 | 2026-10-29 |
| `zixing-hospital` | wechat | 1 | 10 | 2026-11-21 12:39 |

需要完成：关键角色绑定、订阅模板授权、一次真实发送回执验证。

配置侧已确认：主站与 pilot 的 `MP_APPID`、`MP_APPSECRET`、`WX_MP_TEMPLATE_ID` 均已设置；pilot 存在 1 条真实 delivered=true 记录，说明微信发送链路本身可用。当前失败主要是接收人未绑定 openid 或未订阅模板，不是网关配置缺失。

### 2.4 管理面角色边界

r11.3 已补：`/admin/work-orders/*` 除模块门禁外增加管理角色门禁。worker 访问管理列表/事件/派单推荐均 403；worker 建单人催办保留在 `/open/work_order/:id/urge`。H5 代报修/详情按角色选择 `/open` 或 `/admin`，避免 worker 被管理门禁误伤。

### 2.5 发布流程闭环

- 前端 CI 在线状态无法匿名确认（私有仓库 API 404）；本地 36 文件 / 269 用例、typecheck、lint、build 均通过。
- 本次后端部署使用同 commit 本地构建；CI artifact 已生成并记录 digest，但未直接下载 artifact 部署。若制度要求“artifact 即部署物”，需补下载/重放。
- 主站小程序 release manifest 已补；pilot/main 上传记录、二维码、digest 已归档到 release 目录。
- 迁移前已备份 `youfu` / `youfu_pilot`（`/opt/youfu/backups/migration-20261121T224914`）。
- 正式上线前做一次回滚演练：切 `releases/current`、恢复备份 dist、重启、健康检查；数据回滚优先恢复迁移前数据库备份。
- Live 边界复跑：`ENV_FILE=.env AUDIT_TENANT=zixing-hospital npm run smoke:workorder-boundary`（只读，验证 admin/worker open/admin/events/dispatch 边界）。

## 3. 上线顺序建议

1. ✅ 已冻结 pilot 写入，完成最后一次 `--replace` 重放并复核。
2. `wx.getLocation` 已开通；5.9.39 已移除未使用的地图选点调用并排除测试文件，直接在「版本管理 → 开发版本 → 5.9.39 → 提交审核」，不再申请接口权限。
3. 完成关键角色微信绑定/订阅，验证真实通知回执。
4. 5.9.39 审核通过后发布正式版。
5. 前端 CI/artifact/回滚确认。
6. 生产烟测：admin 200、worker 200、模块关闭 403、通知真实回执。
7. 灰度/正式放量。

## 4. 可上线后跟进

- 通知模板文案优化、更多事件订阅。
- 历史 probe/demo 租户清理。
- 性能压测与容量评估。
- 统计报表细化。
