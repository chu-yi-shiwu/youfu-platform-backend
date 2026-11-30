// 移动盘点执行面（H5 / 微信小程序共用）。
//
// 设计边界：
//   - 只做“执行”：列计划、看进度、扫码/批扫/离线补传；
//   - 创建/启动/提交/审批/修正/导出仍在 PC /assets/stocktakes（asset.manage）；
//   - 可见性：指定账号 > 指定科室 > 租户级；admin 全量；
//   - 扫码规则、差异判定、盘盈、流水、client_scan_id 幂等全部复用
//     services/assetStocktakeCore.ts，移动端不另造一套口径。
import { Router } from 'express';
import { z } from 'zod';
import { withTenantClient } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { isAdmin, requireAnyPermission } from '../middleware/role.js';
import { requireChannel } from '../middleware/channel.js';
import { requireModuleWrites } from '../middleware/moduleGuard.js';
import {
  getPlan,
  statsFor,
  scanSchema,
  scanBatchSchema,
  preloadScanCache,
  flushScanLogs,
  processScan,
  enrichScanMaster,
  workerDepartmentId,
  canAccessStocktake,
  assertStocktakeAccess,
  actorOf,
  type ScanLogRow,
} from '../services/assetStocktakeCore.js';

const router = Router();
router.use('/mobile/stocktakes', requireModuleWrites('asset'));
// 移动执行面只接受 H5 / 小程序 token；PC 管理 token 走 /assets/stocktakes。
router.use('/mobile/stocktakes', requireChannel('h5', 'mp'));

/**
 * 非 admin 必须有已绑定、启用中的人员档案；否则无法确定科室范围。
 * admin 允许无档案（用于巡检/兜底），但不跳过资产模块与权限点。
 */
async function mobileContext(
  client: any,
  tenantId: string,
  auth: any,
): Promise<{ deptId: string | null }> {
  const deptId = await workerDepartmentId(client, tenantId, auth.userId);
  if (!isAdmin(auth.role)) {
    const w = await client.query(
      `SELECT 1 FROM worker
        WHERE tenant_id=$1 AND account_id=$2 AND active=true
        LIMIT 1`,
      [tenantId, auth.userId],
    );
    if (!w.rowCount) {
      throw new AppError('FORBIDDEN', '当前账号未绑定人员档案，不能执行盘点', 403);
    }
  }
  return { deptId };
}

function paging(req: any): { limit: number; offset: number } {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  return { limit, offset };
}

// ============ 我的盘点计划 ============
router.get('/mobile/stocktakes', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const { limit, offset } = paging(req);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const { deptId } = await mobileContext(client, tenantId, auth);
      const params: unknown[] = [tenantId, isAdmin(auth.role), auth.userId ?? null, deptId];
      const where = `
        s.tenant_id=$1
        AND s.status NOT IN ('draft','cancelled')
        AND (
          $2::boolean
          OR s.assigned_account_id=$3
          OR (s.assigned_account_id IS NULL
              AND (s.assigned_department_id IS NULL OR s.assigned_department_id=$4))
        )`;
      const totalR = await client.query(
        `SELECT count(*)::int AS total FROM asset_stocktake s WHERE ${where}`,
        params,
      );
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
          WHERE ${where}
          ORDER BY CASE s.status WHEN 'running' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END,
                   s.created_at DESC
          LIMIT $5 OFFSET $6`,
        [...params, limit, offset],
      );
      return { items: r.rows, total: totalR.rows[0]?.total ?? 0, limit, offset };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

// ============ 计划详情（移动端精简：统计 + 最近流水，不返回 5000 条明细） ============
router.get('/mobile/stocktakes/:id', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const { deptId } = await mobileContext(client, tenantId, auth);
      const plan = await getPlan(client, tenantId, req.params.id);
      if (!canAccessStocktake(plan, auth, deptId)) {
        // 不暴露“计划存在但你没权限”，避免枚举。
        throw new AppError('NOT_FOUND', 'stocktake not found', 404);
      }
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
      const stats = await statsFor(client, tenantId, plan.id);
      const recent = await client.query(
        `SELECT l.id, l.asset_id, l.tag_value, l.scan_method, l.channel,
                l.scanned_by, l.scanned_at,
                i.asset_no, i.asset_name, i.result
           FROM asset_stocktake_scan_log l
           LEFT JOIN asset_stocktake_item i
             ON i.tenant_id=l.tenant_id AND i.stocktake_id=l.stocktake_id
            AND ((i.asset_id IS NOT NULL AND i.asset_id=l.asset_id)
                 OR (i.asset_id IS NULL AND i.surplus_tag=l.tag_value))
          WHERE l.tenant_id=$1 AND l.stocktake_id=$2
          ORDER BY l.scanned_at DESC, l.id DESC
          LIMIT 20`,
        [tenantId, plan.id],
      );
      return {
        ...plan,
        assigned_username: assignedUsername,
        assigned_department_name: assignedDepartmentName,
        stats,
        recent_scans: recent.rows,
        can_scan: plan.status === 'running',
      };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

// ============ 计划明细（分页/搜索，供移动端查待盘资产） ============
router.get('/mobile/stocktakes/:id/items', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const q = z.object({
      result: z.enum(['pending', 'normal', 'missing', 'surplus', 'mismatch']).optional(),
      q: z.string().trim().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const { deptId } = await mobileContext(client, tenantId, auth);
      const plan = await getPlan(client, tenantId, req.params.id);
      if (!canAccessStocktake(plan, auth, deptId)) {
        throw new AppError('NOT_FOUND', 'stocktake not found', 404);
      }
      const clauses = ['tenant_id=$1', 'stocktake_id=$2'];
      const params: unknown[] = [tenantId, plan.id];
      if (q.result === 'mismatch') {
        clauses.push(`result IN ('location_mismatch','status_mismatch','responsible_mismatch')`);
      } else if (q.result) {
        params.push(q.result);
        clauses.push(`result=$${params.length}`);
      }
      if (q.q) {
        params.push(`%${q.q}%`);
        clauses.push(`(asset_no ILIKE $${params.length} OR asset_name ILIKE $${params.length})`);
      }
      const where = clauses.join(' AND ');
      const totalR = await client.query(
        `SELECT count(*)::int AS total FROM asset_stocktake_item WHERE ${where}`,
        params,
      );
      const rows = await client.query(
        `SELECT * FROM asset_stocktake_item
          WHERE ${where}
          ORDER BY result='pending' DESC, asset_no NULLS LAST, asset_no
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, q.limit, q.offset],
      );
      return { items: rows.rows, total: totalR.rows[0]?.total ?? 0, limit: q.limit, offset: q.offset };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

// ============ 扫码（单条） ============
router.post('/mobile/stocktakes/:id/scan', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = scanSchema.parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      const { deptId } = await mobileContext(client, tenantId, auth);
      assertStocktakeAccess(plan, auth, deptId);
      const input = await enrichScanMaster(client, tenantId, b);
      const result = await processScan(client, tenantId, plan, input, actorOf(auth), {
        channel: auth.channel ?? 'h5',
      });
      const stats = await statsFor(client, tenantId, plan.id);
      return { ...result, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

// ============ 批扫 / 离线队列补传 ============
router.post('/mobile/stocktakes/:id/scan-batch', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = scanBatchSchema.parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      const { deptId } = await mobileContext(client, tenantId, auth);
      assertStocktakeAccess(plan, auth, deptId);
      const cache = await preloadScanCache(client, tenantId, plan.id, b.items);
      const logs: ScanLogRow[] = [];
      const results: Array<{ kind: 'asset' | 'surplus'; item: any; duplicate?: boolean }> = [];
      for (const raw of b.items) {
        const input = await enrichScanMaster(client, tenantId, { ...raw, scan_method: raw.scan_method ?? b.scan_method });
        results.push(await processScan(client, tenantId, plan, input, actorOf(auth), {
          cache,
          logCollector: logs,
          channel: auth.channel ?? 'h5',
        }));
      }
      await flushScanLogs(client, tenantId, plan.id, logs);
      const stats = await statsFor(client, tenantId, plan.id);
      return { results, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

export default router;
