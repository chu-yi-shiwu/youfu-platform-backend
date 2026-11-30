# 后勤设备科 worker 批量开通账号（2026-11-29）

## 1. 范围

租户：`zixing-hospital`  
对象：后勤设备科 15 名未绑定 worker（HQ001–HQ015）  
方式：管理 API `POST /accounts` + `PUT /workers/:id`，未直接改库。

## 2. 结果

```text
新建账号            15
成功绑定 worker     15
worker 总数         16
已绑定              16
未绑定              0
坏绑定（账号不存在/停用/非 worker） 0
platform_audit      account.create 15 条
```

- 登录用户名 = 手机号；
- 角色 = `worker`；
- 显示名 = worker 姓名；
- 账号 active；
- 15 个账号均通过 `worker.account_id` 绑定到原工号档案，没有新建重复 worker；
- r11.18 起 `account_user.phone` 已回填为手机号（144 迁移），账号页不再显示空白手机号。

## 3. 初始密码 CSV

```text
Windows: C:\Users\Administrator\Documents\worker-onboarding-zixing-hospital-20261129.csv
ECS:     /opt/youfu/backups/worker-onboarding-zixing-hospital-20261129.csv
sha256:  4ff9d3d779464d6cea222a1ece61f658a70fec61a3bd69d02b9ce88a60523c35
```

安全要求：

- ECS 文件权限 `600`；
- CSV 含 15 个初始密码（系统不强制过期，但应首次登录后立即改密），**不得提交仓库、不得发群、不得写入工单/日志**；
- 建议线下逐个分发，首次登录后立即修改密码；
- 分发完成后删除 Windows/ECS 两份 CSV，或转入密码保管柜。

未自动发送任何微信/短信。

## 4. 生效与权限

新账号角色 `worker`，继承 `zixing-hospital` worker 的 `role_permission` 覆盖集：

```text
asset.scan
asset.stocktake.execute
consumable.consume
inspect.execute
intake.create
```

登录渠道（r11.18 渠道契约）：

```text
PC 管理端   worker 403（服务端 CHANNEL_FORBIDDEN）
微信小程序  channel=mp，允许
H5          channel=h5，允许；https://youfu.banerz.cn/h5/
```

盘点执行：

- PC 端只给 admin/operator：创建/启动/提交/审批；
- worker 只在小程序进入「盘点」，扫码/离线补传；H5 工作台已移除盘点入口；
- H5 入口：`https://youfu.banerz.cn/h5/`，租户 `zixing-hospital`，用户名=手机号，密码=CSV；仅保留报修/巡检/资产查询；微信内扫码按钮因缺公众号 JSSDK 凭证自动隐藏；
- 主站小程序 5.10.13 开发版已上传（tag `release-20261130-mp-5.10.13`），待管理员在 mp.weixin.qq.com 设为体验版；PC 启动盘点后，工作台首屏出现「盘点待办」横幅 + 角标；只建草稿不启动不会提醒；
- 如果只想让某个人盘某个计划，创建时填 `assigned_username`（手机号）；
- 如果想让整个科室盘，创建时选 `assigned_department_id`（如后勤设备科）；
- 两者同时填写时账号优先；都留空仍是租户级。

## 5. 校验

```sql
SELECT role, count(*) FROM account_user WHERE tenant_id='zixing-hospital' GROUP BY role;
-- admin 2 / operator 1 / worker 16

SELECT count(*) FILTER (WHERE account_id IS NULL) AS unbound,
       count(*) FILTER (WHERE account_id IS NOT NULL) AS bound
  FROM worker WHERE tenant_id='zixing-hospital';
-- unbound 0 / bound 16

SELECT count(*) FROM platform_audit
 WHERE target_tenant='zixing-hospital' AND action='account.create'
   AND at >= '2026-11-29 20:35:00+08';
-- 15
```

## 6. 回滚/离场

- 停用账号（保留档案）：`PUT /accounts/:id` `{ "active": false }`；
- 重置密码：`POST /accounts/:id/reset-password`（管理员不经手密码）；
- 解绑 worker：直接 SQL `UPDATE worker SET account_id=NULL WHERE tenant_id='zixing-hospital' AND id='HQxxx'`；
- 不建议删除账号（会丢审计链）；优先停用。

## 7. 现场验证路径

1. 管理员在 PC 新建盘点，范围选后勤设备科，执行科室选后勤设备科，启动；
2. worker 用手机打开 `https://youfu.banerz.cn/h5/`，租户 `zixing-hospital`，手机号 + CSV 初始密码；
3. 工作台「盘点」→ 进入计划 → 扫码/输入资产编号；
4. 弱网/离线时记录落本机队列，恢复网络后自动按 `client_scan_id` 幂等补传；
5. 管理员在 PC 提交、另一管理员审批。

不要再用 worker 账号登录 PC；PC 端会 403。现场确认 1 个账号后再分发剩余 14 个。
