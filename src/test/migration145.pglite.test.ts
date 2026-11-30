// 145_asset_master_data.sql 真执行验证（PGlite + 真 SQL）。
//
// 目的：资产主数据 ID 化不是“UI 下拉”改动，迁移必须同时证明：
//   ① 资产/借出/调拨/盘点/明细的 ID 列与外键真的建成；
//   ② 旧文本只做一次性回填，回填后关联到 dept/worker/location_dict/supplier/asset_category；
//   ③ 迁移可重复执行，不重复建字典、不丢关联；
//   ④ 无法唯一命中 worker 的历史文本保持 NULL，不靠模糊匹配硬猜。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { stripPsqlMeta } from '../db/psqlMeta.js';

const ROOT = join(__dirname, '..', '..');
const SQL = stripPsqlMeta(readFileSync(join(ROOT, '145_asset_master_data.sql'), 'utf8')).sql;

const T = 't-asset-master-145';
const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const D_EXISTING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const L2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let db: PGlite;

async function q(sql: string, params?: any[]): Promise<{ rows: any[] }> {
  return db.query(sql, params) as unknown as Promise<{ rows: any[] }>;
}

async function seed(): Promise<void> {
  await db.exec(`
    CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS text
      LANGUAGE sql STABLE AS $$
        SELECT COALESCE(current_setting('app.tenant_id', true), '')::text;
      $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='youfu_app') THEN
        CREATE ROLE youfu_app NOLOGIN;
      END IF;
    END $$;

    CREATE TABLE dept (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      name text NOT NULL,
      code text,
      remark text,
      is_default boolean NOT NULL DEFAULT false,
      enabled boolean NOT NULL DEFAULT true,
      UNIQUE (tenant_id, id)
    );
    CREATE TABLE worker (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      name text NOT NULL,
      active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE supplier (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      name text NOT NULL,
      enabled boolean NOT NULL DEFAULT true
    );
    CREATE TABLE location_dict (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      code text NOT NULL,
      name text NOT NULL,
      category text,
      enabled boolean NOT NULL DEFAULT true,
      UNIQUE (tenant_id, code)
    );
    CREATE TABLE asset (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_no text,
      name text NOT NULL,
      financial_category text,
      supplier text,
      warranty_vendor text,
      department text,
      location text,
      responsible_user text,
      status text NOT NULL DEFAULT 'in_use'
    );
    CREATE TABLE asset_loan (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id),
      borrower_name text NOT NULL,
      department text,
      status text NOT NULL DEFAULT 'borrowed'
    );
    CREATE TABLE asset_transfer_request (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      asset_id uuid NOT NULL REFERENCES asset(id),
      from_location text,
      to_location text NOT NULL,
      status text NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE asset_stocktake (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      code text NOT NULL,
      name text NOT NULL,
      scope_type text NOT NULL,
      scope jsonb NOT NULL DEFAULT '{}'::jsonb
    );
    CREATE TABLE asset_stocktake_item (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      stocktake_id uuid NOT NULL REFERENCES asset_stocktake(id),
      asset_id uuid REFERENCES asset(id),
      expected_department text,
      expected_location text,
      expected_responsible text,
      actual_location text,
      actual_responsible text
    );
  `);

  await q(`INSERT INTO dept (id, tenant_id, name) VALUES ($1,$2,'后勤设备科')`, [D_EXISTING, T]);
  await q(`INSERT INTO worker (id, tenant_id, name) VALUES
    ('HQ016',$1,'liu-'), ('HQ017',$1,'zhang-'), ('HQ018',$1,'王五')`, [T]);
  await q(`INSERT INTO asset (id, tenant_id, asset_no, name, financial_category, supplier, warranty_vendor, department, location, responsible_user)
    VALUES
      ($1,$3,'ASSET-1','呼吸机','医疗设备','某供应商','某保修商','呼吸重症科','住院楼 2F 护士站','liu'),
      ($2,$3,'ASSET-2','输液泵','医疗设备','某供应商','某保修商','后勤设备科','库房','unknown-person')`,
  [A1, A2, T]);
  await q(`INSERT INTO asset_loan (tenant_id, asset_id, borrower_name, department) VALUES ($1,$2,'liu-','后勤设备科')`, [T, A1]);
  await q(`INSERT INTO asset_transfer_request (tenant_id, asset_id, from_location, to_location)
    VALUES ($1,$2,'住院楼 2F 护士站','库房')`, [T, A1]);
  await q(`INSERT INTO asset_stocktake (tenant_id, code, name, scope_type, scope)
    VALUES ($1,'ST-1','季度盘点','department','{"type":"department","value":"后勤设备科"}')`, [T]);
  await q(`INSERT INTO asset_stocktake_item
    (tenant_id, stocktake_id, asset_id, expected_department, expected_location, expected_responsible, actual_location, actual_responsible)
    SELECT $1, id, $2, '后勤设备科', '住院楼 2F 护士站', 'liu-', '库房', '王五'
      FROM asset_stocktake WHERE tenant_id=$1 AND code='ST-1'`, [T, A1]);
}

beforeAll(async () => {
  db = new PGlite();
  await seed();
  await db.exec(SQL);
  await db.exec(SQL); // 幂等：第二遍必须不报错且不重复建字典
});

afterAll(async () => {
  await db.close();
});

describe('145 · 资产主数据 ID 化与旧文本回填', () => {
  it('资产 6 个主数据 ID 列全部回填，位置/分类/供应商字典自动建立', async () => {
    const r = await q(`SELECT * FROM asset WHERE id=$1`, [A1]);
    const a = r.rows[0];
    expect(a.department_id).toBeTruthy();
    expect(a.responsible_worker_id).toBe('HQ016');
    expect(a.location_id).toBeTruthy();
    expect(a.category_id).toBeTruthy();
    expect(a.supplier_id).toBeTruthy();
    expect(a.warranty_supplier_id).toBeTruthy();

    const d = await q(`SELECT name FROM dept WHERE id=$1`, [a.department_id]);
    expect(d.rows[0].name).toBe('呼吸重症科');
    const c = await q(`SELECT name FROM asset_category WHERE id=$1`, [a.category_id]);
    expect(c.rows[0].name).toBe('医疗设备');
    const l = await q(`SELECT name, category FROM location_dict WHERE id=$1`, [a.location_id]);
    expect(l.rows[0]).toEqual({ name: '住院楼 2F 护士站', category: '待整理' });
  });

  it('无法唯一命中的历史责任人保持 NULL，不拿模糊文本硬猜', async () => {
    const r = await q(`SELECT responsible_worker_id FROM asset WHERE id=$1`, [A2]);
    expect(r.rows[0].responsible_worker_id).toBeNull();
  });

  it('借出/调拨/盘点范围/盘点明细的执行对象也改为主数据 ID', async () => {
    const loan = await q(`SELECT borrower_worker_id, department_id FROM asset_loan WHERE tenant_id=$1`, [T]);
    expect(loan.rows[0].borrower_worker_id).toBe('HQ016');
    expect(loan.rows[0].department_id).toBe(D_EXISTING);

    const tr = await q(`SELECT from_location_id, to_location_id FROM asset_transfer_request WHERE tenant_id=$1`, [T]);
    const l1 = await q(`SELECT id FROM location_dict WHERE tenant_id=$1 AND name=$2`, [T, '住院楼 2F 护士站']);
    const l2 = await q(`SELECT id FROM location_dict WHERE tenant_id=$1 AND name=$2`, [T, '库房']);
    expect(tr.rows[0].from_location_id).toBe(l1.rows[0].id);
    expect(tr.rows[0].to_location_id).toBe(l2.rows[0].id);

    const st = await q(`SELECT scope_department_id FROM asset_stocktake WHERE tenant_id=$1`, [T]);
    expect(st.rows[0].scope_department_id).toBe(D_EXISTING);

    const item = await q(`SELECT * FROM asset_stocktake_item WHERE tenant_id=$1`, [T]);
    expect(item.rows[0].expected_department_id).toBe(D_EXISTING);
    expect(item.rows[0].expected_location_id).toBe(l1.rows[0].id);
    expect(item.rows[0].expected_responsible_worker_id).toBe('HQ016');
    expect(item.rows[0].actual_location_id).toBe(l2.rows[0].id);
    expect(item.rows[0].actual_responsible_worker_id).toBe('HQ018');
  });

  it('幂等重跑不重复建字典；asset_category 启用 RLS 且有租户隔离策略', async () => {
    const cat = await q(`SELECT count(*)::int AS n FROM asset_category WHERE tenant_id=$1 AND name='医疗设备'`, [T]);
    expect(cat.rows[0].n).toBe(1);
    const dept = await q(`SELECT count(*)::int AS n FROM dept WHERE tenant_id=$1 AND name='呼吸重症科'`, [T]);
    expect(dept.rows[0].n).toBe(1);
    const loc = await q(`SELECT count(*)::int AS n FROM location_dict WHERE tenant_id=$1 AND name='住院楼 2F 护士站'`, [T]);
    expect(loc.rows[0].n).toBe(1);
    const rls = await q(`SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('public.asset_category')`);
    expect(rls.rows[0].relrowsecurity).toBe(true);
    const policy = await q(`SELECT 1 FROM pg_policy WHERE polrelid=to_regclass('public.asset_category') AND polname='asset_category_tenant_isolation'`);
    expect(policy.rows).toHaveLength(1);
  });

  it('位置分级列与父级外键真实存在', async () => {
    const col = await q(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema='public' AND table_name='location_dict' AND column_name IN ('parent_id','sort_order')`);
    expect(col.rows[0].n).toBe(2);
    const fk = await q(`SELECT 1 FROM pg_constraint WHERE conname='location_dict_parent_fk'`);
    expect(fk.rows).toHaveLength(1);
  });

  it('migration-contract 的 145 探针在真执行后全部通过（防止探针 SQL 自己写错）', async () => {
    const contract = JSON.parse(readFileSync(join(ROOT, 'migration-contract.json'), 'utf8'));
    const checks = (contract.schemaChecks as Array<{ id: string; sql: string }>)
      .filter((c) => c.id.startsWith('asset.master_'));
    expect(checks.length).toBe(6);
    for (const c of checks) {
      const r = await q(c.sql);
      expect(r.rows[0]?.ok, c.id).toBe(true);
    }
  });
});
