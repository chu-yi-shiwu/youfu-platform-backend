// 资产主数据解析/选项单一事实源。
//
// 规则（2026-11-30 产品确认）：
//   - 部门以 dept 为准；责任人以 worker 为准；位置以 location_dict（支持 parent_id 分级）为准；
//   - 财务分类以 asset_category 为准；供应商/保修商以 supplier 为准；
//   - 资产管理员维护主数据，入库时可补录；
//   - 借用人只允许内部 worker，不允许外部自由文本。
import type { PoolClient } from 'pg';
import { AppError } from '../middleware/error.js';

export interface AssetMasterIds {
  department_id?: string | null;
  responsible_worker_id?: string | null;
  location_id?: string | null;
  category_id?: string | null;
  supplier_id?: string | null;
  warranty_supplier_id?: string | null;
}

export interface AssetMasterResolved {
  department_id: string | null;
  department: string | null;
  responsible_worker_id: string | null;
  responsible_user: string | null;
  location_id: string | null;
  location: string | null;
  category_id: string | null;
  financial_category: string | null;
  supplier_id: string | null;
  supplier: string | null;
  warranty_supplier_id: string | null;
  warranty_vendor: string | null;
}

export interface MasterOption {
  id: string;
  name: string;
  code?: string | null;
  parent_id?: string | null;
  category?: string | null;
  path?: string;
  department_id?: string | null;
  department_name?: string | null;
  phone?: string | null;
  username?: string | null;
}

async function one(client: PoolClient, sql: string, params: unknown[]): Promise<any | null> {
  const r = await client.query(sql, params);
  return r.rows[0] ?? null;
}

/** 位置全路径：根 / 子 / 孙；用于下拉与文本快照。 */
export async function locationPath(
  client: PoolClient,
  tenantId: string,
  locationId?: string | null,
): Promise<string | null> {
  if (!locationId) return null;
  const r = await client.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, name, 0 AS depth
         FROM location_dict
        WHERE tenant_id=$1 AND id=$2
       UNION ALL
       SELECT l.id, l.parent_id, l.name, up.depth + 1
         FROM location_dict l
         JOIN up ON l.id = up.parent_id AND l.tenant_id=$1
        WHERE up.depth < 20
     )
     SELECT string_agg(name, ' / ' ORDER BY depth DESC) AS path FROM up`,
    [tenantId, locationId],
  );
  return r.rows[0]?.path ?? null;
}

/** 解析并校验资产主数据 ID；未提供的保持 null，不把自由文本写进主数据列。 */
export async function resolveAssetMaster(
  client: PoolClient,
  tenantId: string,
  input: AssetMasterIds,
): Promise<AssetMasterResolved> {
  const out: AssetMasterResolved = {
    department_id: null, department: null,
    responsible_worker_id: null, responsible_user: null,
    location_id: null, location: null,
    category_id: null, financial_category: null,
    supplier_id: null, supplier: null,
    warranty_supplier_id: null, warranty_vendor: null,
  };

  if (input.department_id) {
    const d = await one(client,
      `SELECT id, name FROM dept WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, input.department_id]);
    if (!d) throw new AppError('BAD_PARAM', '部门不存在或已停用，请从部门主数据选择', 400);
    out.department_id = d.id;
    out.department = d.name;
  }

  if (input.responsible_worker_id) {
    const w = await one(client,
      `SELECT id, name FROM worker WHERE tenant_id=$1 AND id=$2 AND active=true LIMIT 1`,
      [tenantId, input.responsible_worker_id]);
    if (!w) throw new AppError('BAD_PARAM', '责任人不存在或已停用，请从人员主数据选择', 400);
    out.responsible_worker_id = w.id;
    out.responsible_user = w.name;
  }

  if (input.location_id) {
    const l = await one(client,
      `SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, input.location_id]);
    if (!l) throw new AppError('BAD_PARAM', '位置不存在或已停用，请从位置主数据选择', 400);
    out.location_id = l.id;
    out.location = await locationPath(client, tenantId, l.id);
  }

  if (input.category_id) {
    const c = await one(client,
      `SELECT id, name FROM asset_category WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, input.category_id]);
    if (!c) throw new AppError('BAD_PARAM', '财务分类不存在或已停用，请从分类主数据选择', 400);
    out.category_id = c.id;
    out.financial_category = c.name;
  }

  if (input.supplier_id) {
    const s = await one(client,
      `SELECT id, name FROM supplier WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, input.supplier_id]);
    if (!s) throw new AppError('BAD_PARAM', '供应商不存在或已停用，请从供应商主数据选择', 400);
    out.supplier_id = s.id;
    out.supplier = s.name;
  }

  if (input.warranty_supplier_id) {
    const s = await one(client,
      `SELECT id, name FROM supplier WHERE tenant_id=$1 AND id=$2 AND enabled=true LIMIT 1`,
      [tenantId, input.warranty_supplier_id]);
    if (!s) throw new AppError('BAD_PARAM', '保修商不存在或已停用，请从供应商主数据选择', 400);
    out.warranty_supplier_id = s.id;
    out.warranty_vendor = s.name;
  }

  return out;
}

/** 位置子树 ID（含自身）：盘点按父级位置时包含所有下级房间。 */
export async function locationSubtreeIds(
  client: PoolClient,
  tenantId: string,
  locationId: string,
): Promise<string[]> {
  const r = await client.query(
    `WITH RECURSIVE tree AS (
       SELECT id FROM location_dict WHERE tenant_id=$1 AND id=$2
       UNION ALL
       SELECT l.id FROM location_dict l JOIN tree ON l.parent_id=tree.id AND l.tenant_id=$1
        WHERE l.enabled=true
     )
     SELECT id FROM tree`,
    [tenantId, locationId],
  );
  return r.rows.map((x: any) => x.id);
}

/** 资产表单/盘点范围/借出/调拨共用的主数据选项。 */
export async function getAssetMasterOptions(
  client: PoolClient,
  tenantId: string,
): Promise<{
  departments: MasterOption[];
  workers: MasterOption[];
  locations: MasterOption[];
  categories: MasterOption[];
  suppliers: MasterOption[];
}> {
  const [departments, workers, locations, categories, suppliers] = await Promise.all([
    client.query(
      `SELECT id, name, code FROM dept
        WHERE tenant_id=$1 AND enabled=true
        ORDER BY is_default DESC, name`,
      [tenantId],
    ),
    client.query(
      `SELECT w.id, w.name, w.phone, a.username, w.department_id, d.name AS department_name
         FROM worker w
         LEFT JOIN dept d ON d.id=w.department_id AND d.tenant_id=w.tenant_id
         LEFT JOIN account_user a ON a.id::text=w.account_id AND a.tenant_id=w.tenant_id
        WHERE w.tenant_id=$1 AND w.active=true
        ORDER BY d.name NULLS LAST, w.name`,
      [tenantId],
    ),
    client.query(
      `WITH RECURSIVE tree AS (
         SELECT id, parent_id, name, code, category, enabled,
                name::text AS path, 0 AS depth
           FROM location_dict
          WHERE tenant_id=$1 AND parent_id IS NULL
         UNION ALL
         SELECT l.id, l.parent_id, l.name, l.code, l.category, l.enabled,
                tree.path || ' / ' || l.name, tree.depth + 1
           FROM location_dict l
           JOIN tree ON l.parent_id = tree.id AND l.tenant_id=$1
          WHERE l.enabled = true AND tree.depth < 20
       )
       SELECT id, name, code, parent_id, category, path
         FROM tree
        WHERE enabled=true
        ORDER BY path`,
      [tenantId],
    ),
    client.query(
      `SELECT id, name, code FROM asset_category
        WHERE tenant_id=$1 AND enabled=true
        ORDER BY sort_order, name`,
      [tenantId],
    ),
    client.query(
      `SELECT id, name FROM supplier
        WHERE tenant_id=$1 AND enabled=true
        ORDER BY name`,
      [tenantId],
    ),
  ]);

  return {
    departments: departments.rows,
    workers: workers.rows,
    locations: locations.rows,
    categories: categories.rows,
    suppliers: suppliers.rows,
  };
}

/** CSV/历史文本导入：按名称/编码/位置全路径解析到 ID；未知返回 null，由调用方报行错误。 */
export async function loadMasterLookups(client: PoolClient, tenantId: string) {
  const [depts, workers, locations, categories, suppliers] = await Promise.all([
    client.query(`SELECT id, name, code FROM dept WHERE tenant_id=$1`, [tenantId]),
    client.query(`SELECT id, name FROM worker WHERE tenant_id=$1`, [tenantId]),
    client.query(
      `WITH RECURSIVE tree AS (
         SELECT id, name, code, name::text AS path, 0 AS depth
           FROM location_dict
          WHERE tenant_id=$1 AND parent_id IS NULL
         UNION ALL
         SELECT l.id, l.name, l.code, tree.path || ' / ' || l.name, tree.depth + 1
           FROM location_dict l
           JOIN tree ON l.parent_id = tree.id AND l.tenant_id=$1
          WHERE tree.depth < 20
       )
       SELECT id, name, code, path FROM tree`,
      [tenantId],
    ),
    client.query(`SELECT id, name, code FROM asset_category WHERE tenant_id=$1`, [tenantId]),
    client.query(`SELECT id, name FROM supplier WHERE tenant_id=$1`, [tenantId]),
  ]);
  const map = (rows: any[], kind: string) => {
    const byName = new Map<string, string>();
    const byCode = new Map<string, string>();
    const addName = (raw: unknown, id: string) => {
      if (!raw) return;
      const k = String(raw).trim().toLowerCase();
      if (!k) return;
      if (byName.has(k) && byName.get(k) !== '__AMBIGUOUS__') byName.set(k, '__AMBIGUOUS__');
      else if (!byName.has(k)) byName.set(k, id);
    };
    for (const r of rows) {
      addName(r.name, r.id);
      // 位置允许用“楼栋 / 楼层 / 房间”全路径导入；重名叶子节点仍可通过路径唯一命中。
      if (kind === 'location' && r.path && String(r.path) !== String(r.name)) addName(r.path, r.id);
      if (r.code) byCode.set(String(r.code).trim().toLowerCase(), r.id);
    }
    return { kind, byName, byCode };
  };
  return {
    departments: map(depts.rows, 'department'),
    workers: map(workers.rows, 'worker'),
    locations: map(locations.rows, 'location'),
    categories: map(categories.rows, 'category'),
    suppliers: map(suppliers.rows, 'supplier'),
  };
}

export function lookupMaster(
  lookup: { byName: Map<string, string>; byCode: Map<string, string> },
  value: string | null | undefined,
): { id: string | null; ambiguous: boolean } {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return { id: null, ambiguous: false };
  const id = lookup.byCode.get(v) ?? lookup.byName.get(v) ?? null;
  return { id: id === '__AMBIGUOUS__' ? null : id, ambiguous: id === '__AMBIGUOUS__' };
}
