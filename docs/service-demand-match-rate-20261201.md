# 服务-需求匹配率（W-24 / D-015 口径 A）

日期：2026-12-01

## 1. 口径

**首次派单准确率**：

```text
分子 = 首次派单受理人具备服务目录要求的全部技能标签，且后续无“技能原因”退回的工单
分母 = 统计周期内首次派单、且服务目录配置了技能标签的工单
```

- 目录没有配置技能标签时，匹配是恒真，不计入分母，避免指标虚高；
- “首次派单”取 `ticket_event` 最早一条带 `payload.fields.assignee` 的事件，不取 `work_orders.assignee_id`（会被改派覆盖）；
- “技能原因退回”按 `return_reason` 关键字（技能/不会/不匹配/专业/工种/资质）识别，属于当前数据条件下的启发式口径，后续可在退回原因字典化后替换。

## 2. 接口

```text
GET /api/v1/stats/service-demand-match?days=30
```

权限：`analytics` 模块 + `dashboard.view`。

返回：

```json
{
  "ok": true,
  "code": 0,
  "metrics": {
    "days": 30,
    "dispatched_total": 0,
    "skill_required_total": 0,
    "first_dispatch_hit": 0,
    "hit_without_skill_return": 0,
    "skill_mismatch_return": 0,
    "match_rate": null,
    "adjusted_match_rate": null
  }
}
```

- `match_rate` = `first_dispatch_hit / skill_required_total`；
- `adjusted_match_rate` = `hit_without_skill_return / skill_required_total`；
- 分母为 0 时返回 `null`，不返回 0 冒充。

## 3. 同时修复的根因

`catalogSkillTagsResolver` 此前只按 `fault_category.code` 查技能标签，但公开报修链路把 `fault_category.id`（UUID）写进 `work_orders.catalog`。结果：

- 公开报修自动派单取不到目录技能标签；
- 派单退化为 least_load，服务-需求匹配率被静默拉低。

已改为同时匹配 `id::text / code / name`，并补 PGlite 用例 D5。

## 4. 证据

```text
src/services/serviceDemandMatch.ts
src/routes/stats.ts
src/test/serviceDemandMatch.pglite.test.ts   # 3 tests
src/test/dispatchNeedResolver.test.ts         # D5: catalog 传 id 也能取到技能
```

后端全量（串行）：242 个测试文件 / 2755 个用例通过；typecheck 通过。

## 5. 待办

- 接入管理端看板；
- 用试点数据建立基线，再定提升目标（建议首期 ≥80%）；
- 退回原因字典化后，把关键字启发式替换为结构化原因。
