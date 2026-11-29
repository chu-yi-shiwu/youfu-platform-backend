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
- 15 个账号均通过 `worker.account_id` 绑定到原工号档案，没有新建重复 worker。

## 3. 一次性密码 CSV

```text
Windows: C:\Users\Administrator\Documents\worker-onboarding-zixing-hospital-20261129.csv
ECS:     /opt/youfu/backups/worker-onboarding-zixing-hospital-20261129.csv
sha256:  4ff9d3d779464d6cea222a1ece61f658a70fec61a3bd69d02b9ce88a60523c35
```

安全要求：

- ECS 文件权限 `600`；
- CSV 含 15 个一次性密码，**不得提交仓库、不得发群、不得写入工单/日志**；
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

因此 15 个新账号都能进入资产页并盘点扫码。  
如果只想让某几个人盘某个计划，创建盘点时填写 `assigned_username`（手机号），指定执行人后其他 worker 扫码 403。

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

## 7. 后续

- 现场用 1 个新账号走一遍“登录 → 资产盘点 → 扫码 → 提交”；
- admin 另一账号审批；
- 确认可用后再分发剩余账号；
- 若要按科室/计划限制，使用 r11.17 的指定执行人。
