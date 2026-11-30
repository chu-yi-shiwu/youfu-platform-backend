// 固定资产盘点领域服务（PC 管理端与移动执行端共用）。
//
// 为什么单独抽出：PC 的 /assets/stocktakes 与移动端 /mobile/stocktakes 必须共享
// 同一套“范围快照、差异判定、盘盈、流水、幂等”口径。路由层只负责鉴权、渠道、
// HTTP 形状；任何“扫到什么算什么”的规则只能在这里改一次。
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/error.js';
import { isAdmin } from '../middleware/role.js';
import { locationPath } from './assetMasterData.js';

export const ASSET_STATUSES = ['in_use', 'repairing', 'standby', 'disabled', 'disposed'] as const;
// 盘点扫码不能把资产直接改成 disposed；处置必须走 /assets/:id/dispose 保留原因/方式/残值。
export const SCAN_STATUSES = ['in_use', 'repairing', 'standby', 'disabled'] as const;
export const SCAN_METHODS = ['qr', 'nfc', 'uhf', 'ble', 'manual'] as const;

export const scopeSchema = z.object({
  type: z.enum(['all', 'department', 'location', 'category']),
  // 新 UI 传主数据 ID；value 仅兼容历史计划/旧调用。
  id: z.string().uuid().optional(),
  value: z.string().trim().max(200).optional(),
}).superRefine((v, ctx) => {
  if (v.type !== 'all' && !v.id && !v.value) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '盘点范围不是全部时必须选择主数据' });
  }
});

export const scanSchema = z.object({
  code: z.string().trim().max(200).optional(),
  asset_id: z.string().uuid().optional(),
  tag_value: z.string().trim().max(200).optional(),
  epc: z.string().trim().max(200).optional(),
  scan_method: z.enum(SCAN_METHODS).optional(),
  location: z.string().trim().max(200).optional(),
  status: z.enum(SCAN_STATUSES).optional(),
  responsible_user: z.string().trim().max(100).optional(),
  location_id: z.string().uuid().optional(),
  responsible_worker_id: z.string().trim().max(100).optional(),
  note: z.string().trim().max(500).optional(),
  // 移动端离线队列的幂等键：同一条扫码重试不会重复写流水/重复计数。
  client_scan_id: z.string().uuid().optional(),
}).superRefine((v, ctx) => {
  if (!v.code && !v.asset_id && !v.tag_value && !v.epc) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '至少提供 code / asset_id / tag_value / epc 之一' });
  }
});

export const scanBatchSchema = z.object({
  items: z.array(scanSchema).min(1).max(500),
  scan_method: z.enum(SCAN_METHODS).optional(),
});

export const patchItemSchema = z.object({
  actual_location: z.string().trim().max(200).nullable().optional(),
  actual_location_id: z.string().uuid().nullable().optional(),
  actual_status: z.enum(SCAN_STATUSES).nullable().optional(),
  actual_responsible: z.string().trim().max(100).nullable().optional(),
  actual_responsible_worker_id: z.string().trim().max(100).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

export type ScopeRow = { type: 'all' | 'department' | 'location' | 'category'; value?: string };
export type ScanInput = z.infer<typeof scanSchema>;
export type ScanKind = 'asset' | 'surplus';

export interface ScanResult {
  kind: ScanKind;
  item: any;
  duplicate?: boolean;
}

export interface ScanLogRow {
  assetId: string | null;
  tagValue: string | null;
  scanMethod: string | null;
  actor: string;
  raw: unknown;
  clientScanId: string | null;
  channel: string | null;
}

/**
 * 批量预加载缓存：把“每条扫码都要查资产/查明细/查幂等键”的次数从 O(n) 降到 O(1) 组查询。
 * 单扫不传 cache，仍走实时查询；批扫先 preloadScanCache，再逐条 processScan。
 */
export interface ScanCache {
  assetsById: Map<string, any | null>;
  assetsByValue: Map<string, any | null>;
  itemsByAsset: Map<string, any>;
  itemsBySurplus: Map<string, any>;
  logsByClientId: Map<string, any>;
}

export interface ProcessScanOptions {
  cache?: ScanCache;
  logCollector?: ScanLogRow[];
  channel?: string | null;
}

export function actorOf(auth: any): string {
  return String(auth?.username || auth?.userId || auth?.role || 'system');
}

export function stocktakeCode(): string {
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `ST-${day}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

export function scopeWhere(scope: ScopeRow, params: unknown[]): string {
  if (scope.type === 'all') return '';
  if (!scope.value) throw new AppError('BAD_PARAM', '盘点范围缺少 value', 400);
  params.push(scope.value);
  const p = `$${params.length}`;
  if (scope.type === 'department') return `AND department = ${p}`;
  if (scope.type === 'location') return `AND location = ${p}`;
  return `AND financial_category = ${p}`;
}

export async function getPlan(client: PoolClient, tenantId: string, id: string, forUpdate = false): Promise<any> {
  if (!z.string().uuid().safeParse(id).success) throw new AppError('BAD_PARAM', 'invalid stocktake id', 400);
  const r = await client.query(
    `SELECT * FROM asset_stocktake WHERE id=$1 AND tenant_id=$2${forUpdate ? ' FOR UPDATE' : ''}`,
    [id, tenantId],
  );
  if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'stocktake not found', 404);
  return r.rows[0];
}

/**
 * 移动端/PC 执行端统一可见性：
 *   1) admin 全量；
 *   2) 指定账号 → 只该账号；
 *   3) 指定科室 → 该科室的已绑定 worker；
 *   4) 都为空 → 租户级（有 asset.stocktake.execute 即可）。
 * 账号优先于科室：指定了个人就不再按科室放行，避免“个人计划被同科室其他人扫”。
 */
export function canAccessStocktake(plan: any, auth: any, workerDepartmentId: string | null): boolean {
  if (isAdmin(auth?.role)) return true;
  if (plan.assigned_account_id) {
    return !!auth?.userId && String(auth.userId) === String(plan.assigned_account_id);
  }
  if (plan.assigned_department_id) {
    return !!workerDepartmentId && String(workerDepartmentId) === String(plan.assigned_department_id);
  }
  return true;
}

export function assertStocktakeAccess(plan: any, auth: any, workerDepartmentId: string | null): void {
  if (canAccessStocktake(plan, auth, workerDepartmentId)) return;
  throw new AppError('FORBIDDEN', '该盘点未分配给当前账号/科室，不能执行', 403);
}

/** 当前登录账号绑定的人员档案科室；没有绑定返回 null。 */
export async function workerDepartmentId(
  client: PoolClient,
  tenantId: string,
  accountId?: string,
): Promise<string | null> {
  // dev/test 可能传非 UUID 身份；直接返回 null，避免 uuid 列比较炸 22P02。
  if (!accountId || !z.string().uuid().safeParse(accountId).success) return null;
  const r = await client.query(
    `SELECT department_id FROM worker
      WHERE tenant_id=$1 AND account_id=$2 AND active=true
      LIMIT 1`,
    [tenantId, accountId],
  );
  return r.rows[0]?.department_id ?? null;
}

export async function statsFor(client: PoolClient, tenantId: string, id: string) {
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
  clientScanId: string | null,
  channel: string | null,
  collector?: ScanLogRow[],
) {
  if (collector) {
    collector.push({ assetId, tagValue, scanMethod, actor, raw, clientScanId, channel });
    return;
  }
  await client.query(
    `INSERT INTO asset_stocktake_scan_log
       (tenant_id, stocktake_id, asset_id, tag_value, scan_method, scanned_by, raw, client_scan_id, channel)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [tenantId, stocktakeId, assetId, tagValue, scanMethod, actor, JSON.stringify(raw ?? {}), clientScanId, channel],
  );
}

export async function flushScanLogs(
  client: PoolClient,
  tenantId: string,
  stocktakeId: string,
  rows: ScanLogRow[],
) {
  if (rows.length === 0) return;
  const placeholders = rows.map((_, i) => {
    const base = i * 9;
    return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7}::jsonb,$${base + 8},$${base + 9})`;
  }).join(',');
  const params = rows.flatMap((r) => [
    tenantId,
    stocktakeId,
    r.assetId,
    r.tagValue,
    r.scanMethod,
    r.actor,
    JSON.stringify(r.raw ?? {}),
    r.clientScanId,
    r.channel,
  ]);
  await client.query(
    `INSERT INTO asset_stocktake_scan_log
       (tenant_id, stocktake_id, asset_id, tag_value, scan_method, scanned_by, raw, client_scan_id, channel)
     VALUES ${placeholders}`,
    params,
  );
}

export function diffResult(
  expected: { location?: string | null; status?: string | null; responsible?: string | null },
  actual: { location?: string | null; status?: string | null; responsible?: string | null },
) {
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

/** 扫码/修正传主数据 ID 时，解析出文本快照；未知 ID 直接拒绝。 */
export async function enrichScanMaster(
  client: PoolClient,
  tenantId: string,
  b: any,
): Promise<any> {
  // 旧客户端只传文本时，必须命中主数据并归一化；未知文本直接拒绝，
  // 不允许“扫到什么写什么”再次污染实际位置/责任人。
  if (!b.location_id && b.location) {
    const r = await client.query(
      `SELECT id FROM location_dict
        WHERE tenant_id=$1 AND enabled=true AND (name=$2 OR code=$2)
        LIMIT 2`,
      [tenantId, String(b.location).trim()],
    );
    if (r.rowCount === 0) throw new AppError('BAD_PARAM', '实际位置不在主数据中，请从位置主数据选择', 400);
    if ((r.rowCount ?? 0) > 1) throw new AppError('BAD_PARAM', '实际位置名称重复，请用主数据 ID 选择', 400);
    b.location_id = r.rows[0].id;
  }
  if (b.location_id) {
    const r = await client.query(
      `SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, b.location_id],
    );
    if (r.rowCount === 0) throw new AppError('BAD_PARAM', '实际位置不存在或已停用', 400);
    b.location = await locationPath(client, tenantId, b.location_id);
  }
  if (!b.responsible_worker_id && b.responsible_user) {
    const r = await client.query(
      `SELECT id, name FROM worker
        WHERE tenant_id=$1 AND active=true AND (id=$2 OR name=$2)
        LIMIT 2`,
      [tenantId, String(b.responsible_user).trim()],
    );
    if (r.rowCount === 0) throw new AppError('BAD_PARAM', '实际责任人不在人员主数据中，请从人员主数据选择', 400);
    if ((r.rowCount ?? 0) > 1) throw new AppError('BAD_PARAM', '实际责任人名称重复，请用人员主数据 ID 选择', 400);
    b.responsible_worker_id = r.rows[0].id;
    b.responsible_user = r.rows[0].name;
  }
  if (b.responsible_worker_id) {
    const r = await client.query(
      `SELECT name FROM worker WHERE tenant_id=$1 AND id=$2 AND active=true LIMIT 1`,
      [tenantId, b.responsible_worker_id],
    );
    if (r.rowCount === 0) throw new AppError('BAD_PARAM', '实际责任人不存在或已停用', 400);
    b.responsible_user = r.rows[0].name;
  }
  return b;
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

export async function preloadScanCache(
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
    logsByClientId: new Map(),
  };

  const items = await client.query(
    `SELECT * FROM asset_stocktake_item WHERE tenant_id=$1 AND stocktake_id=$2`,
    [tenantId, stocktakeId],
  );
  for (const row of items.rows) {
    if (row.asset_id) cache.itemsByAsset.set(String(row.asset_id), row);
    else if (row.surplus_tag) cache.itemsBySurplus.set(String(row.surplus_tag), row);
  }

  const clientIds = [...new Set(inputs.map((b) => b.client_scan_id).filter(Boolean))] as string[];
  if (clientIds.length > 0) {
    const logs = await client.query(
      `SELECT * FROM asset_stocktake_scan_log
        WHERE tenant_id=$1 AND stocktake_id=$2 AND client_scan_id = ANY($3::uuid[])`,
      [tenantId, stocktakeId, clientIds],
    );
    for (const row of logs.rows) {
      if (row.client_scan_id) cache.logsByClientId.set(String(row.client_scan_id), row);
    }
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

async function duplicateResult(
  client: PoolClient,
  tenantId: string,
  stocktakeId: string,
  log: any,
): Promise<ScanResult> {
  let item: any = null;
  if (log.asset_id) {
    const r = await client.query(
      `SELECT * FROM asset_stocktake_item
        WHERE tenant_id=$1 AND stocktake_id=$2 AND asset_id=$3`,
      [tenantId, stocktakeId, log.asset_id],
    );
    item = r.rows[0] ?? null;
  } else if (log.tag_value) {
    const r = await client.query(
      `SELECT * FROM asset_stocktake_item
        WHERE tenant_id=$1 AND stocktake_id=$2 AND surplus_tag=$3`,
      [tenantId, stocktakeId, log.tag_value],
    );
    item = r.rows[0] ?? null;
  }
  return { kind: log.asset_id ? 'asset' : 'surplus', item, duplicate: true };
}

/**
 * 单条扫码的唯一实现。单扫、批扫、移动端离线补传都走这里，保证：
 * - 同一资产重复扫只更新同一条明细；
 * - 未知标签/范围外资产记盘盈；
 * - 位置/状态/责任人差异用同一 diffResult；
 * - 原始扫描流水都落 asset_stocktake_scan_log；
 * - 带 client_scan_id 的重试幂等，不重复写流水。
 *
 * cache/logCollector 只由批扫传入：批扫预加载资产/明细/幂等键并把流水合并成一条 INSERT，
 * 但每条的实际值计算、差异结果、upsert 仍走这里，避免单扫/批扫两套口径。
 */
export async function processScan(
  client: PoolClient,
  tenantId: string,
  plan: { id: string; status: string },
  b: ScanInput,
  actor: string,
  opts: ProcessScanOptions = {},
): Promise<ScanResult> {
  if (plan.status !== 'running') throw new AppError('CONFLICT', '盘点未在进行中', 409);

  const { cache, logCollector, channel } = opts;
  const clientScanId = b.client_scan_id ?? null;

  // 幂等：同一 client_scan_id 已落流水 → 直接返回既有明细，不再改数/不再记流水。
  if (clientScanId) {
    const cached = cache?.logsByClientId.get(clientScanId);
    if (cached) return duplicateResult(client, tenantId, plan.id, cached);
    const existing = await client.query(
      `SELECT * FROM asset_stocktake_scan_log
        WHERE tenant_id=$1 AND stocktake_id=$2 AND client_scan_id=$3
        LIMIT 1`,
      [tenantId, plan.id, clientScanId],
    );
    if (existing.rowCount && existing.rows[0]) {
      cache?.logsByClientId.set(clientScanId, existing.rows[0]);
      return duplicateResult(client, tenantId, plan.id, existing.rows[0]);
    }
  }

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
                actual_location_id=COALESCE($9, actual_location_id),
                actual_responsible_worker_id=COALESCE($10, actual_responsible_worker_id),
                note=COALESCE($8, note), updated_at=now()
          WHERE id=$1 AND tenant_id=$2 RETURNING *`,
        [item.id, tenantId, scanMethod, actor, b.location ?? null, b.status ?? null,
          b.responsible_user ?? null, b.note ?? null, b.location_id ?? null,
          b.responsible_worker_id ?? null],
      );
      item = r.rows[0];
    } else {
      const r = await client.query(
        `INSERT INTO asset_stocktake_item
           (tenant_id, stocktake_id, asset_id, asset_name, actual_location, actual_status,
            actual_responsible, actual_location_id, actual_responsible_worker_id,
            scan_method, scanned_at, scanned_by, result, surplus_tag, note)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,now(),$10,'surplus',$11,$12) RETURNING *`,
        [tenantId, plan.id, '未登记标签', b.location ?? null, b.status ?? null, b.responsible_user ?? null,
          b.location_id ?? null, b.responsible_worker_id ?? null,
          scanMethod, actor, surplusTag, b.note ?? '扫描到未登记标签'],
      );
      item = r.rows[0];
    }
    cache?.itemsBySurplus.set(surplusTag, item);
    await logScan(client, tenantId, plan.id, null, surplusTag, scanMethod, actor, b,
      clientScanId, channel ?? null, logCollector);
    if (clientScanId && cache) {
      cache.logsByClientId.set(clientScanId, { asset_id: null, tag_value: surplusTag });
    }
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
          expected_department_id, expected_location_id, expected_responsible_worker_id,
          actual_location, actual_location_id, actual_status, actual_responsible,
          actual_responsible_worker_id, scan_method, scanned_at, scanned_by,
          result, surplus_tag, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,now(),$19,'surplus',$20,$21) RETURNING *`,
      [tenantId, plan.id, asset.id, asset.asset_no, asset.name, asset.location, asset.department,
        asset.status, asset.responsible_user, asset.department_id, asset.location_id, asset.responsible_worker_id,
        b.location ?? asset.location, b.location_id ?? asset.location_id, b.status ?? asset.status,
        b.responsible_user ?? asset.responsible_user, b.responsible_worker_id ?? asset.responsible_worker_id,
        scanMethod, actor, tagValue, b.note ?? '扫描到本次范围外资产'],
    );
    item = r.rows[0];
  } else {
    const actualLocation = b.location ?? item.expected_location ?? asset.location ?? null;
    const actualLocationId = b.location_id ?? item.expected_location_id ?? asset.location_id ?? null;
    const actualStatus = b.status ?? item.expected_status ?? asset.status ?? null;
    const actualResponsible = b.responsible_user ?? item.expected_responsible ?? asset.responsible_user ?? null;
    const actualResponsibleWorkerId = b.responsible_worker_id ?? item.expected_responsible_worker_id ?? asset.responsible_worker_id ?? null;
    const diff = diffResult(
      { location: item.expected_location, status: item.expected_status, responsible: item.expected_responsible },
      { location: actualLocation, status: actualStatus, responsible: actualResponsible },
    );
    const r = await client.query(
      `UPDATE asset_stocktake_item
          SET actual_location=$3, actual_location_id=$10, actual_status=$4, actual_responsible=$5,
              actual_responsible_worker_id=$11,
              scan_method=$6, scanned_at=now(), scanned_by=$7, result=$8,
              note=COALESCE($9, note), updated_at=now()
        WHERE id=$1 AND tenant_id=$2 RETURNING *`,
      [item.id, tenantId, actualLocation, actualStatus, actualResponsible, scanMethod,
        actor, diff.result, b.note ?? diff.note, actualLocationId, actualResponsibleWorkerId],
    );
    item = r.rows[0];
  }
  cache?.itemsByAsset.set(String(asset.id), item);
  await logScan(client, tenantId, plan.id, asset.id, tagValue, scanMethod, actor, b,
    clientScanId, channel ?? null, logCollector);
  if (clientScanId && cache) {
    cache.logsByClientId.set(clientScanId, { asset_id: asset.id, tag_value: tagValue });
  }
  return { kind: item.result === 'surplus' ? 'surplus' : 'asset', item };
}
