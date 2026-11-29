# 真实租户资产执行权限配置（2026-11-29）

## 1. 范围

租户：`zixing-hospital`  
账号：

| 账号 | 角色 | 说明 |
| --- | --- | --- |
| `admin` | admin | 全权，未改 |
| `operator` | operator | 新增借出执行 |
| `17773639019` | worker | 新增盘点执行 |

只通过权限矩阵 API `PUT /accounts/roles/:role/permissions` 修改；API 会写
`platform_audit`（`role.perm.override`），不是直接裸改 `role_permission`。

## 2. 授权内容

### worker

授权前（4）：

```text
asset.scan
consumable.consume
inspect.execute
intake.create
```

授权后（5）：

```text
+ asset.stocktake.execute
```

用途：现场盘点扫码、批量导入实际值；审批/修正仍要求 `asset.manage`（admin），worker 不能自审。

### operator

授权前（27，继承默认矩阵，无 `role_permission` 覆盖行）：

```text
ai.manage, asset.export, asset.scan, basicdata.edit, consumable.consume,
dashboard.view, dispatch.override, emergency.handle, emergency.manage,
equipment.manage, feedback.manage, flow.create, inspect.execute,
inspect.manage, inspect.view, intake.create, material.export,
monitor.handle, monitor.manage, patrol.manage, template.contribute,
ticket.manage, volunteer.audit, volunteer.manage, volunteer.view,
webhook.manage, worker.manage
```

授权后（28）：

```text
+ asset.loan.execute
```

用途：operator 可办理借出/归还/取消；调拨申请/审批/接收仍要求 `asset.manage`。

## 3. 审计

`platform_audit` 两条：

```text
admin|role.perm.override|worker|zixing-hospital|2026-11-29 19:33:42
admin|role.perm.override|operator|zixing-hospital|2026-11-29 19:33:42
```

payload 保存了完整 perms 数组。

## 4. 生效方式

- `/auth/me` 每次登录/刷新返回最新 perms；
- 已登录账号需要刷新页面/重新登录，前端菜单和按钮才会更新；
- worker 需有 `asset.scan` 才能进入资产页（已有），`asset.stocktake.execute` 只控制扫码按钮。

## 5. 回滚

**worker**：只删除新增行即可（原有 4 行是覆盖集，保留）：

```sql
DELETE FROM role_permission
 WHERE tenant_id='zixing-hospital' AND role='worker'
   AND perm='asset.stocktake.execute';
```

或通过 API PUT 原 4 项。

**operator**：授权前 operator **没有覆盖行**，走默认矩阵；本次 PUT 写入了 28 行覆盖快照。
回滚不能用“只删 loan.execute”，否则会留下 27 行与默认矩阵相同的僵尸覆盖。
正确做法二选一：

1. 通过 API PUT 原 27 项；API 检测到与默认矩阵相同，会只 DELETE 不 INSERT，恢复继承；
2. 直接删除该角色全部覆盖行：

```sql
DELETE FROM role_permission
 WHERE tenant_id='zixing-hospital' AND role='operator';
```

回滚后 operator 恢复默认 27 项，worker 恢复原 4 项。

## 6. 验证

- 权限矩阵 API 回读：worker 5 项、operator 28 项；
- `platform_audit` 有两条 override 记录；
- `uat-perm-*` 真实 PG UAT 已证明同一权限组合可用：
  - worker 扫码 200，修正/审批 403；
  - operator 借出/归还 200，调拨审批 403；
  - 500 条批扫 200，流水 500 条，约 230–326ms；
- 未改动真实租户任何资产/盘点业务数据。
