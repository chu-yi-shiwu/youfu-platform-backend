// 固定资产盘点 + 标签生命周期。
//
// 为什么单独一个 router：asset.ts 末尾有 `/assets/:id`，如果把 `/assets/stocktakes`
// 追加在它后面，会被 `:id=stocktakes` 先截获。此 router 在 server.ts 中挂载在 assetRouter 之前。
//
// 权限：
//   - 创建/启动/提交/审批/修正/导出：asset.manage（管理面，审批强制 maker-checker）；
//   - 扫码/批量导入：asset.manage 或 asset.stocktake.execute（执行面，默认不授予，租户可配置）。
// 拆分只影响“谁能录实际值”，不改变审批权；审批仍要求 asset.manage。
import { Router } from 'express';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { requireAnyPermission, requirePermission } from '../middleware/role.js';
import { emitDomainEvent } from '../db/eventBus.js';
import { requireModuleWrites } from '../middleware/moduleGuard.js';
import { requireChannel } from '../middleware/channel.js';
import { csvHeader, csvRowLine, type CsvField } from '../services/csvUtil.js';
import { loadMasterLookups, locationPath, locationSubtreeIds, lookupMaster } from '../services/assetMasterData.js';
import {
  ASSET_STATUSES,
  patchItemSchema,
  scopeSchema,
  scanSchema,
  scanBatchSchema,
  type ScanLogRow,
  actorOf,
  stocktakeCode,
  scopeWhere,
  getPlan,
  statsFor,
  preloadScanCache,
  flushScanLogs,
  processScan,
  enrichScanMaster,
  diffResult,
  workerDepartmentId,
  assertStocktakeAccess,
  type ScopeRow,
} from '../services/assetStocktakeCore.js';
const router = Router();
router.use(requireModuleWrites('asset'));
// PC 管理端专用：只挂在盘点/标签路由上，不能用 router.use('/assets')——
// 否则会截获 assetRouter 的 GET /assets?code=，把 H5/小程序的资产扫码查询也 403。
const pcOnly = requireChannel('pc');

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  scope: scopeSchema,
  note: z.string().trim().max(1000).optional(),
  // 可选指定执行人账号（username）；留空 = 现有租户级“有执行权限即可扫码”。
  assigned_username: z.string().trim().max(64).optional(),
  // 可选指定执行科室（dept.id）；与 assigned_username 同时存在时，账号优先。
  assigned_department_id: z.string().uuid().optional(),
});

router.get('/assets/stocktakes', pcOnly, async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const items = await withTenantClient(tenantId, async (client) => {
      const r = await client.query(
        `SELECT s.*, au.username AS assigned_username,
                d.name AS assigned_department_name,
                COALESCE(x.total,0)::int AS total,
                COALESCE(x.pending,0)::int AS pending,
                COALESCE(x.normal,0)::int AS normal,
                COALESCE(x.missing,0)::int AS missing,
                COALESCE(x.surplus,0)::int AS surplus,
                COALESCE(x.mismatch,0)::int AS mismatch,
                COALESCE(x.scanned,0)::int AS scanned
           FROM asset_stocktake s
           LEFT JOIN account_user au ON au.id=s.assigned_account_id AND au.tenant_id=s.tenant_id
           LEFT JOIN dept d ON d.id=s.assigned_department_id AND d.tenant_id=s.tenant_id
           LEFT JOIN (
             SELECT stocktake_id,
                    count(*)::int AS total,
                    count(*) FILTER (WHERE result='pending')::int AS pending,
                    count(*) FILTER (WHERE result='normal')::int AS normal,
                    count(*) FILTER (WHERE result='missing')::int AS missing,
                    count(*) FILTER (WHERE result='surplus')::int AS surplus,
                    count(*) FILTER (WHERE result IN ('location_mismatch','status_mismatch','responsible_mismatch'))::int AS mismatch,
                    count(*) FILTER (WHERE scanned_at IS NOT NULL)::int AS scanned
               FROM asset_stocktake_item
              WHERE tenant_id=$1
              GROUP BY stocktake_id
           ) x ON x.stocktake_id=s.id
          WHERE s.tenant_id=$1
          ORDER BY s.created_at DESC`,
        [tenantId],
      );
      return r.rows;
    });
    return res.json({ ok: true, code: 0, items });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = createSchema.parse(req.body);
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      let assignedAccountId: string | null = null;
      if (b.assigned_username) {
        const a = await client.query(
          `SELECT id FROM account_user WHERE tenant_id=$1 AND username=$2 AND active=true LIMIT 1`,
          [tenantId, b.assigned_username],
        );
        if (a.rowCount === 0) {
          throw new AppError('BAD_PARAM', `指定执行人不存在或未启用：${b.assigned_username}`, 400);
        }
        assignedAccountId = a.rows[0].id;
      }
      if (b.assigned_department_id) {
        const d = await client.query(
          `SELECT 1 FROM dept WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
          [tenantId, b.assigned_department_id],
        );
        if (d.rowCount === 0) {
          throw new AppError('BAD_PARAM', '指定执行科室不存在', 400);
        }
      }
      let scopeId = b.scope.id ?? null;
      let scopeValue = b.scope.value ?? null;
      let scopeDepartmentId: string | null = null;
      let scopeLocationId: string | null = null;
      let scopeCategoryId: string | null = null;
      if (b.scope.type !== 'all') {
        if (!scopeId) {
          const lookups = await loadMasterLookups(client, tenantId);
          const lookup = b.scope.type === 'department'
            ? lookups.departments
            : b.scope.type === 'location' ? lookups.locations : lookups.categories;
          const hit = lookupMaster(lookup, b.scope.value);
          if (!hit.id) throw new AppError('BAD_PARAM', '盘点范围不在主数据中，请从主数据选择', 400);
          scopeId = hit.id;
        }
        if (b.scope.type === 'department') {
          const d = await client.query(`SELECT name FROM dept WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`, [tenantId, scopeId]);
          if (d.rowCount === 0) throw new AppError('BAD_PARAM', '部门不存在或已停用', 400);
          scopeDepartmentId = scopeId;
          scopeValue = d.rows[0].name;
        } else if (b.scope.type === 'location') {
          const l = await client.query(`SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`, [tenantId, scopeId]);
          if (l.rowCount === 0) throw new AppError('BAD_PARAM', '位置不存在或已停用', 400);
          scopeLocationId = scopeId;
          scopeValue = await locationPath(client, tenantId, scopeId);
        } else {
          const c = await client.query(`SELECT name FROM asset_category WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`, [tenantId, scopeId]);
          if (c.rowCount === 0) throw new AppError('BAD_PARAM', '财务分类不存在或已停用', 400);
          scopeCategoryId = scopeId;
          scopeValue = c.rows[0].name;
        }
      }
      const scope = { type: b.scope.type, value: scopeValue ?? undefined, id: scopeId ?? undefined };
      const r = await client.query(
        `INSERT INTO asset_stocktake
           (tenant_id, code, name, scope_type, scope, status, created_by,
            assigned_account_id, assigned_department_id,
            scope_department_id, scope_location_id, scope_category_id)
         VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9,$10,$11) RETURNING *`,
        [tenantId, stocktakeCode(), b.name, b.scope.type, JSON.stringify(scope), actorOf(auth),
          assignedAccountId, b.assigned_department_id ?? null,
          scopeDepartmentId, scopeLocationId, scopeCategoryId],
      );
      return r.rows[0];
    });
    return res.status(201).json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.get('/assets/stocktakes/:id', pcOnly, async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      const plan = await getPlan(client, tenantId, req.params.id);
      let assignedUsername: string | null = null;
      if (plan.assigned_account_id) {
        const a = await client.query(
          `SELECT username FROM account_user WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
          [tenantId, plan.assigned_account_id],
        );
        assignedUsername = a.rows[0]?.username ?? null;
      }
      let assignedDepartmentName: string | null = null;
      if (plan.assigned_department_id) {
        const d = await client.query(
          `SELECT name FROM dept WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
          [tenantId, plan.assigned_department_id],
        );
        assignedDepartmentName = d.rows[0]?.name ?? null;
      }
      const stats = await statsFor(client, tenantId, req.params.id);
      const items = (await client.query(
        `SELECT * FROM asset_stocktake_item
          WHERE tenant_id=$1 AND stocktake_id=$2
          ORDER BY result='pending' DESC, result='surplus' DESC, asset_no NULLS LAST, asset_no
          LIMIT 5000`,
        [tenantId, req.params.id],
      )).rows;
      return {
        ...plan,
        assigned_username: assignedUsername,
        assigned_department_name: assignedDepartmentName,
        stats,
        items,
      };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/start', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'draft') throw new AppError('CONFLICT', '只有草稿盘点可以启动', 409);
      const scope = (plan.scope ?? {}) as ScopeRow;
      const params: unknown[] = [tenantId, plan.id];
      let cond = '';
      if (plan.scope_department_id) {
        params.push(plan.scope_department_id);
        cond = `AND department_id=$${params.length}`;
      } else if (plan.scope_location_id) {
        const ids = await locationSubtreeIds(client, tenantId, plan.scope_location_id);
        params.push(ids);
        cond = `AND location_id = ANY($${params.length}::uuid[])`;
      } else if (plan.scope_category_id) {
        params.push(plan.scope_category_id);
        cond = `AND category_id=$${params.length}`;
      } else {
        // 历史计划没有 scope id：按快照文本回退，保证旧计划仍可启动。
        cond = scopeWhere(scope, params);
      }
      const ins = await client.query(
        `INSERT INTO asset_stocktake_item
           (tenant_id, stocktake_id, asset_id, asset_no, asset_name,
            expected_location, expected_department, expected_status, expected_responsible,
            expected_department_id, expected_location_id, expected_responsible_worker_id, result)
         SELECT $1,$2,id,asset_no,name,location,department,status,responsible_user,
                department_id,location_id,responsible_worker_id,'pending'
           FROM asset
          WHERE tenant_id=$1 AND status <> 'disposed' ${cond}`,
        params,
      );
      // INSERT 的参数顺序是 tenant, stocktake；scopeWhere 的参数从 $3 开始，正确。
      const r = await client.query(
        `UPDATE asset_stocktake
            SET status='running', started_at=now(), snapshot_at=now(), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [plan.id, tenantId],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset_stocktake', entityId: plan.id, type: 'asset_stocktake_started',
        actor: actorOf(auth), payload: { code: plan.code, scope, expected_items: ins.rowCount ?? 0 },
      });
      return { ...r.rows[0], created_items: ins.rowCount ?? 0 };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/scan', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = scanSchema.parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      assertStocktakeAccess(plan, auth, await workerDepartmentId(client, tenantId, auth.userId));
      const input = await enrichScanMaster(client, tenantId, b);
      const result = await processScan(client, tenantId, plan, input, actorOf(auth), {
        channel: auth.channel ?? 'pc',
      });
      const stats = await statsFor(client, tenantId, plan.id);
      return { ...result, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

// RFID/UHF 手持机一次读多枚标签后批量回传；每枚都走 processScan，重复 EPC 只更新同一条明细。
router.post('/assets/stocktakes/:id/scan-batch', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = scanBatchSchema.parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      assertStocktakeAccess(plan, auth, await workerDepartmentId(client, tenantId, auth.userId));
      // 一次预加载资产/标签/盘点明细/幂等键；逐条仍走 processScan，流水最后合并成一条 INSERT。
      const cache = await preloadScanCache(client, tenantId, plan.id, b.items);
      const logs: ScanLogRow[] = [];
      const results: Array<{ kind: 'asset' | 'surplus'; item: any; duplicate?: boolean }> = [];
      for (const raw of b.items) {
        const input = await enrichScanMaster(client, tenantId, { ...raw, scan_method: raw.scan_method ?? b.scan_method });
        results.push(await processScan(client, tenantId, plan, input, actorOf(auth), {
          cache,
          logCollector: logs,
          channel: auth.channel ?? 'pc',
        }));
      }
      await flushScanLogs(client, tenantId, plan.id, logs);
      const stats = await statsFor(client, tenantId, plan.id);
      return { results, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

router.patch('/assets/stocktakes/:id/items/:itemId', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = patchItemSchema.parse(req.body);
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      // 与单扫/批扫同一把计划锁：避免大批量扫码期间单条修正被缓存覆盖。
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'running' && plan.status !== 'submitted') {
        throw new AppError('CONFLICT', '当前盘点状态不允许修改明细', 409);
      }
      const cur = await client.query(
        `SELECT * FROM asset_stocktake_item WHERE id=$1 AND tenant_id=$2 AND stocktake_id=$3`,
        [req.params.itemId, tenantId, plan.id],
      );
      if (cur.rowCount === 0) throw new AppError('NOT_FOUND', 'stocktake item not found', 404);
      const old = cur.rows[0];
      // PATCH 语义：字段省略 → 保留原值；显式 null → 清空；提供 ID/文本 → 必须命中主数据并归一化。
      let actualLocation = old.actual_location;
      let actualLocationId = old.actual_location_id;
      if (b.actual_location_id !== undefined || b.actual_location !== undefined) {
        actualLocation = null;
        actualLocationId = b.actual_location_id ?? null;
        if (b.actual_location_id) {
          const l = await client.query(
            `SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
            [tenantId, b.actual_location_id],
          );
          if (l.rowCount === 0) throw new AppError('BAD_PARAM', '实际位置不存在或已停用', 400);
          actualLocation = await locationPath(client, tenantId, b.actual_location_id);
        } else if (b.actual_location) {
          const l = await client.query(
            `SELECT id FROM location_dict
              WHERE tenant_id=$1 AND enabled=true AND (name=$2 OR code=$2)
              LIMIT 2`,
            [tenantId, b.actual_location],
          );
          if (l.rowCount === 0) throw new AppError('BAD_PARAM', '实际位置不在主数据中，请从位置主数据选择', 400);
          if ((l.rowCount ?? 0) > 1) throw new AppError('BAD_PARAM', '实际位置名称重复，请用主数据 ID 选择', 400);
          actualLocationId = l.rows[0].id;
          actualLocation = await locationPath(client, tenantId, actualLocationId);
        }
      }
      let actualResponsible = old.actual_responsible;
      let actualResponsibleWorkerId = old.actual_responsible_worker_id;
      if (b.actual_responsible_worker_id !== undefined || b.actual_responsible !== undefined) {
        actualResponsible = null;
        actualResponsibleWorkerId = b.actual_responsible_worker_id ?? null;
        if (b.actual_responsible_worker_id) {
          const w = await client.query(
            `SELECT name FROM worker WHERE tenant_id=$1 AND id=$2 AND active=true LIMIT 1`,
            [tenantId, b.actual_responsible_worker_id],
          );
          if (w.rowCount === 0) throw new AppError('BAD_PARAM', '实际责任人不存在或已停用', 400);
          actualResponsible = w.rows[0].name;
        } else if (b.actual_responsible) {
          const w = await client.query(
            `SELECT id, name FROM worker
              WHERE tenant_id=$1 AND active=true AND (id=$2 OR name=$2)
              LIMIT 2`,
            [tenantId, b.actual_responsible],
          );
          if (w.rowCount === 0) throw new AppError('BAD_PARAM', '实际责任人不在人员主数据中，请从人员主数据选择', 400);
          if ((w.rowCount ?? 0) > 1) throw new AppError('BAD_PARAM', '实际责任人名称重复，请用人员主数据 ID 选择', 400);
          actualResponsibleWorkerId = w.rows[0].id;
          actualResponsible = w.rows[0].name;
        }
      }
      const actualStatus = b.actual_status !== undefined ? b.actual_status : old.actual_status;
      const diff = diffResult(
        { location: old.expected_location, status: old.expected_status, responsible: old.expected_responsible },
        { location: actualLocation, status: actualStatus, responsible: actualResponsible },
      );
      const r = await client.query(
        `UPDATE asset_stocktake_item
            SET actual_location=$3, actual_location_id=$9,
                actual_status=$4, actual_responsible=$5, actual_responsible_worker_id=$10,
                result=$6,
                note=CASE WHEN $7 THEN $8 ELSE note END,
                updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        // PATCH 语义：note 省略 → 保留原备注；显式 null → 清空；字符串 → 覆盖。
        [old.id, tenantId, actualLocation, actualStatus, actualResponsible, diff.result,
          b.note !== undefined, b.note ?? diff.note, actualLocationId, actualResponsibleWorkerId],
      );
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/submit', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'running') throw new AppError('CONFLICT', '只有进行中的盘点可以提交', 409);
      // 提交即“盘完”：仍未扫的预期资产统一记盘亏，避免 pending 永远悬空。
      await client.query(
        `UPDATE asset_stocktake_item
            SET result='missing', note=COALESCE(note, '盘点结束未扫描'), updated_at=now()
          WHERE tenant_id=$1 AND stocktake_id=$2 AND result='pending'`,
        [tenantId, plan.id],
      );
      const r = await client.query(
        `UPDATE asset_stocktake
            SET status='submitted', submitted_at=now(), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [plan.id, tenantId],
      );
      const stats = await statsFor(client, tenantId, plan.id);
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset_stocktake', entityId: plan.id, type: 'asset_stocktake_submitted',
        actor: actorOf(auth), payload: { code: plan.code, stats },
      });
      return { ...r.rows[0], stats };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/approve', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : null;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'submitted') throw new AppError('CONFLICT', '只有已提交的盘点可以审批', 409);
      if (plan.created_by && plan.created_by === actorOf(auth)) {
        throw new AppError('FORBIDDEN', '盘点创建人不能审批自己的盘点，请由另一名资产管理员审批', 403);
      }
      const items = (await client.query(
        `SELECT * FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2 AND asset_id IS NOT NULL`,
        [tenantId, plan.id],
      )).rows;
      let adjusted = 0;
      for (const item of items) {
        const sets: string[] = [];
        const params: unknown[] = [item.asset_id, tenantId];
        const set = (col: string, value: unknown) => { params.push(value); sets.push(`${col}=$${params.length}`); };
        if (item.result === 'location_mismatch' && item.actual_location != null) {
          set('location', item.actual_location);
          if (item.actual_location_id) set('location_id', item.actual_location_id);
        }
        if (item.result === 'status_mismatch' && item.actual_status != null && ASSET_STATUSES.includes(item.actual_status)) set('status', item.actual_status);
        if (item.result === 'responsible_mismatch' && item.actual_responsible != null) {
          set('responsible_user', item.actual_responsible);
          if (item.actual_responsible_worker_id) set('responsible_worker_id', item.actual_responsible_worker_id);
        }
        if (item.result === 'missing') set('status', 'disabled');
        if (sets.length === 0) continue;
        sets.push('updated_at=now()');
        const r = await client.query(
          `UPDATE asset SET ${sets.join(', ')} WHERE id=$1 AND tenant_id=$2
             RETURNING id, location, status, responsible_user`,
          params,
        );
        if (r.rowCount) {
          adjusted += 1;
          await emitDomainEvent(client, {
            tenantId, entityType: 'asset', entityId: item.asset_id, type: 'asset_stocktake_adjusted',
            actor: actorOf(auth), payload: {
              stocktake_id: plan.id, result: item.result,
              expected: { location: item.expected_location, status: item.expected_status, responsible: item.expected_responsible },
              actual: { location: item.actual_location, status: item.actual_status, responsible: item.actual_responsible },
            },
          });
        }
      }
      const r = await client.query(
        `UPDATE asset_stocktake
            SET status='approved', decided_at=now(), decided_by=$3, decision_note=$4, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [plan.id, tenantId, actorOf(auth), note],
      );
      const stats = await statsFor(client, tenantId, plan.id);
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset_stocktake', entityId: plan.id, type: 'asset_stocktake_approved',
        actor: actorOf(auth), payload: { code: plan.code, stats, adjusted },
      });
      return { ...r.rows[0], stats, adjusted };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/reject', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : null;
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'submitted') throw new AppError('CONFLICT', '只有已提交的盘点可以驳回', 409);
      if (plan.created_by && plan.created_by === actorOf(auth)) {
        throw new AppError('FORBIDDEN', '盘点创建人不能审批自己的盘点', 403);
      }
      const r = await client.query(
        `UPDATE asset_stocktake
            SET status='rejected', decided_at=now(), decided_by=$3, decision_note=$4, updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [plan.id, tenantId, actorOf(auth), note],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset_stocktake', entityId: plan.id, type: 'asset_stocktake_rejected',
        actor: actorOf(auth), payload: { code: plan.code, note },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/cancel', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (!['draft', 'running', 'rejected'].includes(plan.status)) {
        throw new AppError('CONFLICT', '当前状态不能取消', 409);
      }
      const r = await client.query(
        `UPDATE asset_stocktake SET status='cancelled', updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [plan.id, tenantId],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset_stocktake', entityId: plan.id, type: 'asset_stocktake_cancelled',
        actor: actorOf(auth), payload: { code: plan.code },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

const STOCKTAKE_CSV: CsvField[] = [
  { key: 'asset_no', label: '资产编号' },
  { key: 'asset_name', label: '资产名称' },
  { key: 'expected_location', label: '账面位置' },
  { key: 'actual_location', label: '实际位置' },
  { key: 'expected_status', label: '账面状态' },
  { key: 'actual_status', label: '实际状态' },
  { key: 'expected_responsible', label: '账面责任人' },
  { key: 'actual_responsible', label: '实际责任人' },
  { key: 'result', label: '盘点结果' },
  { key: 'surplus_tag', label: '盘盈标签' },
  { key: 'scanned_at', label: '扫描时间' },
  { key: 'scanned_by', label: '扫描人' },
  { key: 'note', label: '备注' },
];

router.get('/assets/stocktakes/:id/export', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const { plan, items } = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const p = await getPlan(client, tenantId, req.params.id);
      const rows = (await client.query(
        `SELECT * FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2 ORDER BY asset_no NULLS LAST, asset_no`,
        [tenantId, p.id],
      )).rows;
      return { plan: p, items: rows };
    });
    const lines = [csvHeader(STOCKTAKE_CSV)];
    for (const row of items) lines.push(csvRowLine(row, STOCKTAKE_CSV));
    const csv = '\ufeff' + lines.join('\r\n') + '\r\n';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="stocktake-${plan.code}.csv"`);
    return res.send(csv);
  } catch (e) { next(e); }
});

// ============ 标签绑定/解绑（为后续 NFC/UHF 做准备） ============

const tagSchema = z.object({
  tag_type: z.enum(['qr', 'nfc', 'uhf', 'ble']),
  tag_value: z.string().trim().min(1).max(200),
  epc: z.string().trim().max(200).optional(),
  tid: z.string().trim().max(200).optional(),
  is_primary: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

router.get('/assets/:id/tags', pcOnly, async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const items = await withTenantClient(tenantId, async (client) => {
      const a = await client.query(`SELECT id FROM asset WHERE id=$1 AND tenant_id=$2`, [req.params.id, tenantId]);
      if (a.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
      return (await client.query(
        `SELECT * FROM asset_tag WHERE tenant_id=$1 AND asset_id=$2 ORDER BY status='active' DESC, bound_at DESC`,
        [tenantId, req.params.id],
      )).rows;
    });
    return res.json({ ok: true, code: 0, items });
  } catch (e) { next(e); }
});

router.post('/assets/:id/tags', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = tagSchema.parse(req.body);
    const item = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const a = await client.query(`SELECT id FROM asset WHERE id=$1 AND tenant_id=$2`, [req.params.id, tenantId]);
      if (a.rowCount === 0) throw new AppError('NOT_FOUND', 'asset not found', 404);
      if (b.is_primary) {
        await client.query(
          `UPDATE asset_tag SET is_primary=false
            WHERE tenant_id=$1 AND asset_id=$2 AND status='active'`,
          [tenantId, req.params.id],
        );
      }
      const r = await client.query(
        `INSERT INTO asset_tag (tenant_id, asset_id, tag_type, tag_value, epc, tid, is_primary, metadata, bound_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [tenantId, req.params.id, b.tag_type, b.tag_value, b.epc ?? null, b.tid ?? null,
          b.is_primary ?? false, JSON.stringify(b.metadata ?? {}), actorOf(auth)],
      );
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: req.params.id, type: 'asset_tag_bound',
        actor: actorOf(auth), payload: { tag_type: b.tag_type, tag_value: b.tag_value, epc: b.epc ?? null },
      });
      return r.rows[0];
    });
    return res.status(201).json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.delete('/assets/tags/:tagId', pcOnly, async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const r = await client.query(
        `UPDATE asset_tag SET status='void', unbound_at=now(), unbound_by=$3, is_primary=false
          WHERE id=$1 AND tenant_id=$2 AND status='active' RETURNING *`,
        [req.params.tagId, tenantId, actorOf(auth)],
      );
      if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'active tag not found', 404);
      await emitDomainEvent(client, {
        tenantId, entityType: 'asset', entityId: r.rows[0].asset_id, type: 'asset_tag_unbound',
        actor: actorOf(auth), payload: { tag_id: r.rows[0].id, tag_type: r.rows[0].tag_type, tag_value: r.rows[0].tag_value },
      });
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.get('/assets/by-tag', pcOnly, async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const tag = typeof req.query.tag === 'string' ? req.query.tag.trim() : '';
    if (!tag) throw new AppError('BAD_PARAM', 'tag is required', 400);
    const out = await withTenantClient(tenantId, async (client) => {
      const r = await client.query(
        `SELECT t.id AS tag_id, t.tag_type, t.tag_value, t.epc, t.is_primary, a.*
           FROM asset_tag t JOIN asset a ON a.id=t.asset_id AND a.tenant_id=t.tenant_id
          WHERE t.tenant_id=$1 AND t.status='active' AND (t.tag_value=$2 OR t.epc=$2)
          LIMIT 1`,
        [tenantId, tag],
      );
      if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'tag not bound', 404);
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

export default router;
