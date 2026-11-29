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
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { withTenantClient } from '../db/pool.js';
import { AppError } from '../middleware/error.js';
import { isAdmin, requireAnyPermission, requirePermission } from '../middleware/role.js';
import { emitDomainEvent } from '../db/eventBus.js';
import { requireModuleWrites } from '../middleware/moduleGuard.js';
import { csvHeader, csvRowLine, type CsvField } from '../services/csvUtil.js';

const router = Router();
router.use(requireModuleWrites('asset'));

const ASSET_STATUSES = ['in_use', 'repairing', 'standby', 'disabled', 'disposed'] as const;
// 盘点扫码不能把资产直接改成 disposed；处置必须走 /assets/:id/dispose 保留原因/方式/残值。
const SCAN_STATUSES = ['in_use', 'repairing', 'standby', 'disabled'] as const;
const SCAN_METHODS = ['qr', 'nfc', 'uhf', 'ble', 'manual'] as const;

const scopeSchema = z.object({
  type: z.enum(['all', 'department', 'location', 'category']),
  value: z.string().trim().max(200).optional(),
}).superRefine((v, ctx) => {
  if (v.type !== 'all' && !v.value) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '盘点范围不是全部时必须填写范围值' });
  }
});

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  scope: scopeSchema,
  note: z.string().trim().max(1000).optional(),
  // 可选指定执行人账号（username）；留空 = 现有租户级“有执行权限即可扫码”。
  assigned_username: z.string().trim().max(64).optional(),
});

const scanSchema = z.object({
  code: z.string().trim().max(200).optional(),
  asset_id: z.string().uuid().optional(),
  tag_value: z.string().trim().max(200).optional(),
  epc: z.string().trim().max(200).optional(),
  scan_method: z.enum(SCAN_METHODS).optional(),
  location: z.string().trim().max(200).optional(),
  status: z.enum(SCAN_STATUSES).optional(),
  responsible_user: z.string().trim().max(100).optional(),
  note: z.string().trim().max(500).optional(),
}).superRefine((v, ctx) => {
  if (!v.code && !v.asset_id && !v.tag_value && !v.epc) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '至少提供 code / asset_id / tag_value / epc 之一' });
  }
});

const patchItemSchema = z.object({
  actual_location: z.string().trim().max(200).nullable().optional(),
  actual_status: z.enum(SCAN_STATUSES).nullable().optional(),
  actual_responsible: z.string().trim().max(100).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

type ScopeRow = { type: 'all' | 'department' | 'location' | 'category'; value?: string };

function actorOf(auth: any): string {
  return String(auth?.username || auth?.userId || auth?.role || 'system');
}

function stocktakeCode(): string {
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `ST-${day}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

function scopeWhere(scope: ScopeRow, params: unknown[]): string {
  if (scope.type === 'all') return '';
  if (!scope.value) throw new AppError('BAD_PARAM', '盘点范围缺少 value', 400);
  params.push(scope.value);
  const p = `$${params.length}`;
  if (scope.type === 'department') return `AND department = ${p}`;
  if (scope.type === 'location') return `AND location = ${p}`;
  return `AND financial_category = ${p}`;
}

async function getPlan(client: PoolClient, tenantId: string, id: string, forUpdate = false): Promise<any> {
  if (!z.string().uuid().safeParse(id).success) throw new AppError('BAD_PARAM', 'invalid stocktake id', 400);
  const r = await client.query(
    `SELECT * FROM asset_stocktake WHERE id=$1 AND tenant_id=$2${forUpdate ? ' FOR UPDATE' : ''}`,
    [id, tenantId],
  );
  if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'stocktake not found', 404);
  return r.rows[0];
}

/** 指定执行人后，只有该账号或 admin 能扫码；留空保持现有租户级行为。 */
function assertStocktakeAssignee(plan: any, auth: any): void {
  if (!plan.assigned_account_id) return;
  if (auth?.userId && String(auth.userId) === String(plan.assigned_account_id)) return;
  if (isAdmin(auth?.role)) return;
  throw new AppError('FORBIDDEN', '该盘点已指定执行人，当前账号不能扫码', 403);
}

async function statsFor(client: PoolClient, tenantId: string, id: string) {
  const r = await client.query(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE result='pending')::int AS pending,
       count(*) FILTER (WHERE result='normal')::int AS normal,
       count(*) FILTER (WHERE result='missing')::int AS missing,
       count(*) FILTER (WHERE result='surplus')::int AS surplus,
       count(*) FILTER (WHERE result IN ('location_mismatch','status_mismatch','responsible_mismatch'))::int AS mismatch,
       count(*) FILTER (WHERE scanned_at IS NOT NULL)::int AS scanned
     FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2`,
    [tenantId, id],
  );
  return r.rows[0] ?? { total: 0, pending: 0, normal: 0, missing: 0, surplus: 0, mismatch: 0, scanned: 0 };
}

interface ScanLogRow {
  assetId: string | null;
  tagValue: string | null;
  scanMethod: string | null;
  actor: string;
  raw: unknown;
}

/** 批量扫描时先把流水收集起来，最后一条 INSERT 落库；单扫仍即时写。 */
async function logScan(
  client: PoolClient,
  tenantId: string,
  stocktakeId: string,
  assetId: string | null,
  tagValue: string | null,
  scanMethod: string | null,
  actor: string,
  raw: unknown,
  collector?: ScanLogRow[],
) {
  if (collector) {
    collector.push({ assetId, tagValue, scanMethod, actor, raw });
    return;
  }
  await client.query(
    `INSERT INTO asset_stocktake_scan_log
       (tenant_id, stocktake_id, asset_id, tag_value, scan_method, scanned_by, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, stocktakeId, assetId, tagValue, scanMethod, actor, JSON.stringify(raw ?? {})],
  );
}

async function flushScanLogs(
  client: PoolClient,
  tenantId: string,
  stocktakeId: string,
  rows: ScanLogRow[],
) {
  if (rows.length === 0) return;
  const placeholders = rows.map((_, i) => {
    const base = i * 7;
    return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7}::jsonb)`;
  }).join(',');
  const params = rows.flatMap((r) => [
    tenantId,
    stocktakeId,
    r.assetId,
    r.tagValue,
    r.scanMethod,
    r.actor,
    JSON.stringify(r.raw ?? {}),
  ]);
  await client.query(
    `INSERT INTO asset_stocktake_scan_log
       (tenant_id, stocktake_id, asset_id, tag_value, scan_method, scanned_by, raw)
     VALUES ${placeholders}`,
    params,
  );
}

function diffResult(expected: { location?: string | null; status?: string | null; responsible?: string | null }, actual: { location?: string | null; status?: string | null; responsible?: string | null }) {
  const eq = (a?: string | null, b?: string | null) => String(a ?? '').trim() === String(b ?? '').trim();
  const notes: string[] = [];
  if (!eq(expected.location, actual.location)) notes.push('位置不符');
  if (!eq(expected.status, actual.status)) notes.push('状态不符');
  if (!eq(expected.responsible, actual.responsible)) notes.push('责任人不符');
  if (notes.length === 0) return { result: 'normal', note: null as string | null };
  return {
    result: notes.includes('位置不符') ? 'location_mismatch'
      : notes.includes('状态不符') ? 'status_mismatch'
        : 'responsible_mismatch',
    note: notes.join('；'),
  };
}

type ScanInput = z.infer<typeof scanSchema>;

/**
 * 批量预加载缓存：把“每条扫码都要查资产/查明细”的次数从 O(n) 降到 O(1) 组查询。
 * 单扫不传 cache，仍走原来的实时查询；批扫先 preloadScanCache，再逐条 processScan。
 */
interface ScanCache {
  assetsById: Map<string, any | null>;
  assetsByValue: Map<string, any | null>;
  itemsByAsset: Map<string, any>;
  itemsBySurplus: Map<string, any>;
}

function scanTagValue(b: ScanInput): string | null {
  return b.epc || b.tag_value || b.code || null;
}

function scanMethodOf(b: ScanInput): string {
  return b.scan_method || (b.epc ? 'uhf' : b.tag_value ? 'nfc' : b.asset_id ? 'manual' : 'qr');
}

function stripAstPrefix(value: string): string {
  return value.replace(/^AST-/, '');
}

async function preloadScanCache(
  client: PoolClient,
  tenantId: string,
  stocktakeId: string,
  inputs: ScanInput[],
): Promise<ScanCache> {
  const cache: ScanCache = {
    assetsById: new Map(),
    assetsByValue: new Map(),
    itemsByAsset: new Map(),
    itemsBySurplus: new Map(),
  };

  const items = await client.query(
    `SELECT * FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2`,
    [tenantId, stocktakeId],
  );
  for (const row of items.rows) {
    if (row.asset_id) cache.itemsByAsset.set(String(row.asset_id), row);
    else if (row.surplus_tag) cache.itemsBySurplus.set(String(row.surplus_tag), row);
  }

  const assetIds = [...new Set(inputs.map((b) => b.asset_id).filter(Boolean))] as string[];
  if (assetIds.length > 0) {
    const r = await client.query(
      `SELECT * FROM asset WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
      [tenantId, assetIds],
    );
    for (const id of assetIds) cache.assetsById.set(id, null);
    for (const row of r.rows) cache.assetsById.set(String(row.id), row);
  }

  const values = [...new Set(
    inputs.filter((b) => !b.asset_id).map(scanTagValue).filter(Boolean) as string[],
  )];
  if (values.length > 0) {
    const tagRows = await client.query(
      `SELECT t.tag_value, t.epc, a.*
         FROM asset_tag t
         JOIN asset a ON a.id=t.asset_id AND a.tenant_id=t.tenant_id
        WHERE t.tenant_id=$1 AND t.status='active'
          AND (t.tag_value = ANY($2::text[]) OR t.epc = ANY($2::text[]))
        ORDER BY t.is_primary DESC`,
      [tenantId, values],
    );
    for (const row of tagRows.rows) {
      for (const key of [row.tag_value, row.epc]) {
        if (key && !cache.assetsByValue.has(String(key))) {
          cache.assetsByValue.set(String(key), row);
        }
      }
    }

    const unresolved = values.filter((v) => !cache.assetsByValue.has(v));
    if (unresolved.length > 0) {
      const stripped = [...new Set(unresolved.map(stripAstPrefix))];
      const assetRows = await client.query(
        `SELECT * FROM asset
          WHERE tenant_id=$1
            AND (qr_code = ANY($2::text[]) OR asset_no = ANY($2::text[])
                 OR sno = ANY($2::text[]) OR asset_no = ANY($3::text[]))`,
        [tenantId, unresolved, stripped],
      );
      for (const row of assetRows.rows) {
        for (const v of unresolved) {
          if (cache.assetsByValue.has(v)) continue;
          if (v === row.qr_code || v === row.asset_no || v === row.sno || stripAstPrefix(v) === row.asset_no) {
            cache.assetsByValue.set(v, row);
          }
        }
      }
    }

    for (const v of values) {
      if (!cache.assetsByValue.has(v)) cache.assetsByValue.set(v, null);
    }
  }

  return cache;
}

/**
 * 单条扫码的唯一实现。单扫与 RFID 批扫都走这里，保证：
 * - 同一资产重复扫只更新同一条明细；
 * - 未知标签/范围外资产记盘盈；
 * - 位置/状态/责任人差异用同一 diffResult；
 * - 原始扫描流水都落 asset_stocktake_scan_log。
 *
 * cache/logCollector 只由批扫传入：批扫预加载资产/明细并把流水合并成一条 INSERT，
 * 但每条的实际值计算、差异结果、upsert 仍走这里，避免单扫/批扫两套口径。
 */
async function processScan(
  client: PoolClient,
  tenantId: string,
  plan: { id: string; status: string },
  b: ScanInput,
  actor: string,
  cache?: ScanCache,
  logCollector?: ScanLogRow[],
): Promise<{ kind: 'asset' | 'surplus'; item: any }> {
  if (plan.status !== 'running') throw new AppError('CONFLICT', '盘点未在进行中', 409);

  const tagValue = scanTagValue(b);
  const scanMethod = scanMethodOf(b);
  let asset: any = null;

  if (b.asset_id) {
    if (cache?.assetsById.has(b.asset_id)) {
      asset = cache.assetsById.get(b.asset_id) ?? null;
    } else {
      const r = await client.query(`SELECT * FROM asset WHERE id=$1 AND tenant_id=$2`, [b.asset_id, tenantId]);
      asset = r.rows[0] ?? null;
      cache?.assetsById.set(b.asset_id, asset);
    }
  } else if (tagValue) {
    if (cache?.assetsByValue.has(tagValue)) {
      asset = cache.assetsByValue.get(tagValue) ?? null;
    } else {
      const r = await client.query(
        `SELECT a.* FROM asset_tag t
           JOIN asset a ON a.id=t.asset_id AND a.tenant_id=t.tenant_id
          WHERE t.tenant_id=$1 AND t.status='active'
            AND (t.tag_value=$2 OR (t.epc IS NOT NULL AND t.epc=$2))
          ORDER BY t.is_primary DESC LIMIT 1`,
        [tenantId, tagValue],
      );
      asset = r.rows[0] ?? null;
      if (!asset) {
        const a = await client.query(
          `SELECT * FROM asset
            WHERE tenant_id=$1
              AND (qr_code=$2 OR asset_no=$2 OR sno=$2 OR asset_no=regexp_replace($2,'^AST-',''))
            LIMIT 1`,
          [tenantId, tagValue],
        );
        asset = a.rows[0] ?? null;
      }
      cache?.assetsByValue.set(tagValue, asset);
    }
  }

  if (!asset) {
    const surplusTag = tagValue || b.asset_id || 'unknown';
    let item = cache?.itemsBySurplus.get(surplusTag);
    if (item) {
      const r = await client.query(
        `UPDATE asset_stocktake_item
            SET result='surplus', scan_method=$3, scanned_at=now(), scanned_by=$4,
                actual_location=COALESCE($5, actual_location),
                actual_status=COALESCE($6, actual_status),
                actual_responsible=COALESCE($7, actual_responsible),
                note=COALESCE($8, note), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [item.id, tenantId, scanMethod, actor, b.location ?? null, b.status ?? null,
          b.responsible_user ?? null, b.note ?? null],
      );
      item = r.rows[0];
    } else {
      const r = await client.query(
        `INSERT INTO asset_stocktake_item
           (tenant_id, stocktake_id, asset_id, asset_name, actual_location, actual_status,
            actual_responsible, scan_method, scanned_at, scanned_by, result, surplus_tag, note)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,now(),$8,'surplus',$9,$10) RETURNING *`,
        [tenantId, plan.id, '未登记标签', b.location ?? null, b.status ?? null, b.responsible_user ?? null,
          scanMethod, actor, surplusTag, b.note ?? '扫描到未登记标签'],
      );
      item = r.rows[0];
    }
    cache?.itemsBySurplus.set(surplusTag, item);
    await logScan(client, tenantId, plan.id, null, surplusTag, scanMethod, actor, b, logCollector);
    return { kind: 'surplus', item };
  }

  let item = cache?.itemsByAsset.get(String(asset.id));
  if (!item) {
    const itemR = await client.query(
      `SELECT * FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2 AND asset_id=$3`,
      [tenantId, plan.id, asset.id],
    );
    item = itemR.rows[0] ?? null;
  }
  if (!item) {
    // 扫到本次范围外的已登记资产：记盘盈/跨范围，不静默忽略。
    const r = await client.query(
      `INSERT INTO asset_stocktake_item
         (tenant_id, stocktake_id, asset_id, asset_no, asset_name,
          expected_location, expected_department, expected_status, expected_responsible,
          actual_location, actual_status, actual_responsible, scan_method, scanned_at, scanned_by,
          result, surplus_tag, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),$14,'surplus',$15,$16) RETURNING *`,
      [tenantId, plan.id, asset.id, asset.asset_no, asset.name, asset.location, asset.department,
        asset.status, asset.responsible_user, b.location ?? asset.location, b.status ?? asset.status,
        b.responsible_user ?? asset.responsible_user, scanMethod, actor, tagValue,
        b.note ?? '扫描到本次范围外资产'],
    );
    item = r.rows[0];
  } else {
    const actualLocation = b.location ?? item.expected_location ?? asset.location ?? null;
    const actualStatus = b.status ?? item.expected_status ?? asset.status ?? null;
    const actualResponsible = b.responsible_user ?? item.expected_responsible ?? asset.responsible_user ?? null;
    const diff = diffResult(
      { location: item.expected_location, status: item.expected_status, responsible: item.expected_responsible },
      { location: actualLocation, status: actualStatus, responsible: actualResponsible },
    );
    const r = await client.query(
      `UPDATE asset_stocktake_item
          SET actual_location=$3, actual_status=$4, actual_responsible=$5,
              scan_method=$6, scanned_at=now(), scanned_by=$7, result=$8,
              note=COALESCE($9, note), updated_at=now()
        WHERE id=$1 AND tenant_id=$2 RETURNING *`,
      [item.id, tenantId, actualLocation, actualStatus, actualResponsible, scanMethod,
        actor, diff.result, b.note ?? diff.note],
    );
    item = r.rows[0];
  }
  cache?.itemsByAsset.set(String(asset.id), item);
  await logScan(client, tenantId, plan.id, asset.id, tagValue, scanMethod, actor, b, logCollector);
  return { kind: item.result === 'surplus' ? 'surplus' : 'asset', item };
}

router.get('/assets/stocktakes', async (req, res, next) => {
  try {
    const tenantId = res.locals.auth.tenantId;
    const items = await withTenantClient(tenantId, async (client) => {
      const r = await client.query(
        `SELECT s.*, au.username AS assigned_username,
                COALESCE(x.total,0)::int AS total,
                COALESCE(x.pending,0)::int AS pending,
                COALESCE(x.normal,0)::int AS normal,
                COALESCE(x.missing,0)::int AS missing,
                COALESCE(x.surplus,0)::int AS surplus,
                COALESCE(x.mismatch,0)::int AS mismatch,
                COALESCE(x.scanned,0)::int AS scanned
           FROM asset_stocktake s
           LEFT JOIN account_user au ON au.id=s.assigned_account_id AND au.tenant_id=s.tenant_id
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

router.post('/assets/stocktakes', async (req, res, next) => {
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
      const r = await client.query(
        `INSERT INTO asset_stocktake
           (tenant_id, code, name, scope_type, scope, status, created_by, assigned_account_id)
         VALUES ($1,$2,$3,$4,$5,'draft',$6,$7) RETURNING *`,
        [tenantId, stocktakeCode(), b.name, b.scope.type, JSON.stringify(b.scope), actorOf(auth), assignedAccountId],
      );
      return r.rows[0];
    });
    return res.status(201).json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.get('/assets/stocktakes/:id', async (req, res, next) => {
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
      const stats = await statsFor(client, tenantId, req.params.id);
      const items = (await client.query(
        `SELECT * FROM asset_stocktake_item
          WHERE tenant_id=$1 AND stocktake_id=$2
          ORDER BY result='pending' DESC, result='surplus' DESC, asset_no NULLS LAST, asset_no
          LIMIT 5000`,
        [tenantId, req.params.id],
      )).rows;
      return { ...plan, assigned_username: assignedUsername, stats, items };
    });
    return res.json({ ok: true, code: 0, item: out });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/start', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const out = await withTenantClient(tenantId, async (client) => {
      await requirePermission(auth, client, 'asset.manage');
      const plan = await getPlan(client, tenantId, req.params.id, true);
      if (plan.status !== 'draft') throw new AppError('CONFLICT', '只有草稿盘点可以启动', 409);
      const scope = (plan.scope ?? {}) as ScopeRow;
      const params: unknown[] = [tenantId, plan.id];
      const cond = scopeWhere(scope, params);
      const ins = await client.query(
        `INSERT INTO asset_stocktake_item
           (tenant_id, stocktake_id, asset_id, asset_no, asset_name,
            expected_location, expected_department, expected_status, expected_responsible, result)
         SELECT $1,$2,id,asset_no,name,location,department,status,responsible_user,'pending'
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

router.post('/assets/stocktakes/:id/scan', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = scanSchema.parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      assertStocktakeAssignee(plan, auth);
      const result = await processScan(client, tenantId, plan, b, actorOf(auth));
      const stats = await statsFor(client, tenantId, plan.id);
      return { ...result, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

// RFID/UHF 手持机一次读多枚标签后批量回传；每枚都走 processScan，重复 EPC 只更新同一条明细。
router.post('/assets/stocktakes/:id/scan-batch', async (req, res, next) => {
  try {
    const auth = res.locals.auth;
    const tenantId = auth.tenantId;
    const b = z.object({
      items: z.array(scanSchema).min(1).max(500),
      scan_method: z.enum(SCAN_METHODS).optional(),
    }).parse(req.body);
    const out = await withTenantClient(tenantId, async (client) => {
      await requireAnyPermission(auth, client, ['asset.manage', 'asset.stocktake.execute']);
      const plan = await getPlan(client, tenantId, req.params.id, true);
      assertStocktakeAssignee(plan, auth);
      // 一次预加载资产/标签/盘点明细；逐条仍走 processScan，流水最后合并成一条 INSERT。
      const cache = await preloadScanCache(client, tenantId, plan.id, b.items);
      const logs: ScanLogRow[] = [];
      const results: Array<{ kind: 'asset' | 'surplus'; item: any }> = [];
      for (const raw of b.items) {
        const input = { ...raw, scan_method: raw.scan_method ?? b.scan_method };
        results.push(await processScan(client, tenantId, plan, input, actorOf(auth), cache, logs));
      }
      await flushScanLogs(client, tenantId, plan.id, logs);
      const stats = await statsFor(client, tenantId, plan.id);
      return { results, stats };
    });
    return res.json({ ok: true, code: 0, ...out });
  } catch (e) { next(e); }
});

router.patch('/assets/stocktakes/:id/items/:itemId', async (req, res, next) => {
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
      const actualLocation = b.actual_location !== undefined ? b.actual_location : old.actual_location;
      const actualStatus = b.actual_status !== undefined ? b.actual_status : old.actual_status;
      const actualResponsible = b.actual_responsible !== undefined ? b.actual_responsible : old.actual_responsible;
      const diff = diffResult(
        { location: old.expected_location, status: old.expected_status, responsible: old.expected_responsible },
        { location: actualLocation, status: actualStatus, responsible: actualResponsible },
      );
      const r = await client.query(
        `UPDATE asset_stocktake_item
            SET actual_location=$3, actual_status=$4, actual_responsible=$5,
                result=$6,
                note=CASE WHEN $7 THEN $8 ELSE note END,
                updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        // PATCH 语义：note 省略 → 保留原备注；显式 null → 清空；字符串 → 覆盖。
        [old.id, tenantId, actualLocation, actualStatus, actualResponsible, diff.result,
          b.note !== undefined, b.note ?? diff.note],
      );
      return r.rows[0];
    });
    return res.json({ ok: true, code: 0, item });
  } catch (e) { next(e); }
});

router.post('/assets/stocktakes/:id/submit', async (req, res, next) => {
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

router.post('/assets/stocktakes/:id/approve', async (req, res, next) => {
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
        if (item.result === 'location_mismatch' && item.actual_location != null) set('location', item.actual_location);
        if (item.result === 'status_mismatch' && item.actual_status != null && ASSET_STATUSES.includes(item.actual_status)) set('status', item.actual_status);
        if (item.result === 'responsible_mismatch' && item.actual_responsible != null) set('responsible_user', item.actual_responsible);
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

router.post('/assets/stocktakes/:id/reject', async (req, res, next) => {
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

router.post('/assets/stocktakes/:id/cancel', async (req, res, next) => {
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

router.get('/assets/stocktakes/:id/export', async (req, res, next) => {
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

router.get('/assets/:id/tags', async (req, res, next) => {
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

router.post('/assets/:id/tags', async (req, res, next) => {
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

router.delete('/assets/tags/:tagId', async (req, res, next) => {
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

router.get('/assets/by-tag', async (req, res, next) => {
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
