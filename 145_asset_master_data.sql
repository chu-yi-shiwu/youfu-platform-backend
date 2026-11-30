-- 145_asset_master_data.sql — 2026-11-30
-- 资产主数据 ID 化：
--   department_id            -> dept
--   responsible_worker_id    -> worker
--   location_id              -> location_dict（支持 parent_id 自定义分级）
--   category_id              -> asset_category（新财务分类字典）
--   supplier_id / warranty_supplier_id -> supplier
-- 同时把借出、调拨、盘点的执行对象改为 ID；旧文本列保留为历史快照，
-- 新写入由服务端从主数据派生，不再接受自由文本作为主数据输入。
-- 现有文本只在迁移时做一次回填/建字典，之后字典是唯一事实源。
BEGIN;

-- ============ 主数据表/层级 ============
CREATE TABLE IF NOT EXISTS asset_category (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  code        text,
  name        text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

ALTER TABLE asset_category ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_category_tenant_isolation ON asset_category;
CREATE POLICY asset_category_tenant_isolation ON asset_category
  FOR ALL TO youfu_app
  USING (tenant_id = app_tenant_id())
  WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_category TO youfu_app;

CREATE INDEX IF NOT EXISTS idx_asset_category_tenant_enabled
  ON asset_category (tenant_id, enabled, sort_order, name);

ALTER TABLE location_dict
  ADD COLUMN IF NOT EXISTS parent_id uuid;

ALTER TABLE location_dict
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_location_dict_parent
  ON location_dict (tenant_id, parent_id, sort_order, name);

-- 复合外键需要租户内唯一；id 本身是 PK，这里只是补 (tenant_id,id) 约束。
CREATE UNIQUE INDEX IF NOT EXISTS ux_worker_tenant_id ON worker (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_supplier_tenant_id ON supplier (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_location_dict_tenant_id ON location_dict (tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_asset_category_tenant_id ON asset_category (tenant_id, id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'location_dict_parent_fk') THEN
    ALTER TABLE location_dict
      ADD CONSTRAINT location_dict_parent_fk
      FOREIGN KEY (tenant_id, parent_id) REFERENCES location_dict (tenant_id, id);
  END IF;
END $$;

-- ============ 资产主数据列 ============
ALTER TABLE asset ADD COLUMN IF NOT EXISTS department_id uuid;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS responsible_worker_id text;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS location_id uuid;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS category_id uuid;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS supplier_id uuid;
ALTER TABLE asset ADD COLUMN IF NOT EXISTS warranty_supplier_id uuid;

CREATE INDEX IF NOT EXISTS idx_asset_department_id ON asset (tenant_id, department_id);
CREATE INDEX IF NOT EXISTS idx_asset_responsible_worker ON asset (tenant_id, responsible_worker_id);
CREATE INDEX IF NOT EXISTS idx_asset_location_id ON asset (tenant_id, location_id);
CREATE INDEX IF NOT EXISTS idx_asset_category_id ON asset (tenant_id, category_id);
CREATE INDEX IF NOT EXISTS idx_asset_supplier_id ON asset (tenant_id, supplier_id);
CREATE INDEX IF NOT EXISTS idx_asset_warranty_supplier ON asset (tenant_id, warranty_supplier_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_department_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_department_fk
      FOREIGN KEY (tenant_id, department_id) REFERENCES dept (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_responsible_worker_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_responsible_worker_fk
      FOREIGN KEY (tenant_id, responsible_worker_id) REFERENCES worker (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_location_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_location_fk
      FOREIGN KEY (tenant_id, location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_category_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_category_fk
      FOREIGN KEY (tenant_id, category_id) REFERENCES asset_category (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_supplier_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_supplier_fk
      FOREIGN KEY (tenant_id, supplier_id) REFERENCES supplier (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_warranty_supplier_fk') THEN
    ALTER TABLE asset ADD CONSTRAINT asset_warranty_supplier_fk
      FOREIGN KEY (tenant_id, warranty_supplier_id) REFERENCES supplier (tenant_id, id);
  END IF;
END $$;

-- ============ 借出/调拨/盘点执行对象 ID ============
ALTER TABLE asset_loan ADD COLUMN IF NOT EXISTS borrower_worker_id text;
ALTER TABLE asset_loan ADD COLUMN IF NOT EXISTS department_id uuid;
CREATE INDEX IF NOT EXISTS idx_asset_loan_borrower ON asset_loan (tenant_id, borrower_worker_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_loan_borrower_worker_fk') THEN
    ALTER TABLE asset_loan ADD CONSTRAINT asset_loan_borrower_worker_fk
      FOREIGN KEY (tenant_id, borrower_worker_id) REFERENCES worker (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_loan_department_fk') THEN
    ALTER TABLE asset_loan ADD CONSTRAINT asset_loan_department_fk
      FOREIGN KEY (tenant_id, department_id) REFERENCES dept (tenant_id, id);
  END IF;
END $$;

ALTER TABLE asset_transfer_request ADD COLUMN IF NOT EXISTS from_location_id uuid;
ALTER TABLE asset_transfer_request ADD COLUMN IF NOT EXISTS to_location_id uuid;
CREATE INDEX IF NOT EXISTS idx_asset_transfer_to_location ON asset_transfer_request (tenant_id, to_location_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_transfer_from_location_fk') THEN
    ALTER TABLE asset_transfer_request ADD CONSTRAINT asset_transfer_from_location_fk
      FOREIGN KEY (tenant_id, from_location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_transfer_to_location_fk') THEN
    ALTER TABLE asset_transfer_request ADD CONSTRAINT asset_transfer_to_location_fk
      FOREIGN KEY (tenant_id, to_location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
END $$;

ALTER TABLE asset_stocktake ADD COLUMN IF NOT EXISTS scope_department_id uuid;
ALTER TABLE asset_stocktake ADD COLUMN IF NOT EXISTS scope_location_id uuid;
ALTER TABLE asset_stocktake ADD COLUMN IF NOT EXISTS scope_category_id uuid;
CREATE INDEX IF NOT EXISTS idx_asset_stocktake_scope_dept ON asset_stocktake (tenant_id, scope_department_id);
CREATE INDEX IF NOT EXISTS idx_asset_stocktake_scope_loc ON asset_stocktake (tenant_id, scope_location_id);
CREATE INDEX IF NOT EXISTS idx_asset_stocktake_scope_cat ON asset_stocktake (tenant_id, scope_category_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_stocktake_scope_dept_fk') THEN
    ALTER TABLE asset_stocktake ADD CONSTRAINT asset_stocktake_scope_dept_fk
      FOREIGN KEY (tenant_id, scope_department_id) REFERENCES dept (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_stocktake_scope_loc_fk') THEN
    ALTER TABLE asset_stocktake ADD CONSTRAINT asset_stocktake_scope_loc_fk
      FOREIGN KEY (tenant_id, scope_location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'asset_stocktake_scope_cat_fk') THEN
    ALTER TABLE asset_stocktake ADD CONSTRAINT asset_stocktake_scope_cat_fk
      FOREIGN KEY (tenant_id, scope_category_id) REFERENCES asset_category (tenant_id, id);
  END IF;
END $$;

ALTER TABLE asset_stocktake_item ADD COLUMN IF NOT EXISTS expected_department_id uuid;
ALTER TABLE asset_stocktake_item ADD COLUMN IF NOT EXISTS expected_location_id uuid;
ALTER TABLE asset_stocktake_item ADD COLUMN IF NOT EXISTS expected_responsible_worker_id text;
ALTER TABLE asset_stocktake_item ADD COLUMN IF NOT EXISTS actual_location_id uuid;
ALTER TABLE asset_stocktake_item ADD COLUMN IF NOT EXISTS actual_responsible_worker_id text;
CREATE INDEX IF NOT EXISTS idx_stocktake_item_expected_loc ON asset_stocktake_item (tenant_id, expected_location_id);
CREATE INDEX IF NOT EXISTS idx_stocktake_item_actual_loc ON asset_stocktake_item (tenant_id, actual_location_id);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocktake_item_expected_dept_fk') THEN
    ALTER TABLE asset_stocktake_item ADD CONSTRAINT stocktake_item_expected_dept_fk
      FOREIGN KEY (tenant_id, expected_department_id) REFERENCES dept (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocktake_item_expected_loc_fk') THEN
    ALTER TABLE asset_stocktake_item ADD CONSTRAINT stocktake_item_expected_loc_fk
      FOREIGN KEY (tenant_id, expected_location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocktake_item_actual_loc_fk') THEN
    ALTER TABLE asset_stocktake_item ADD CONSTRAINT stocktake_item_actual_loc_fk
      FOREIGN KEY (tenant_id, actual_location_id) REFERENCES location_dict (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocktake_item_expected_worker_fk') THEN
    ALTER TABLE asset_stocktake_item ADD CONSTRAINT stocktake_item_expected_worker_fk
      FOREIGN KEY (tenant_id, expected_responsible_worker_id) REFERENCES worker (tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stocktake_item_actual_worker_fk') THEN
    ALTER TABLE asset_stocktake_item ADD CONSTRAINT stocktake_item_actual_worker_fk
      FOREIGN KEY (tenant_id, actual_responsible_worker_id) REFERENCES worker (tenant_id, id);
  END IF;
END $$;

-- ============ 一次性回填：从旧文本建字典/关联 ============
INSERT INTO asset_category (tenant_id, name)
SELECT DISTINCT tenant_id, btrim(financial_category)
  FROM asset
 WHERE btrim(coalesce(financial_category, '')) <> ''
ON CONFLICT (tenant_id, name) DO NOTHING;

INSERT INTO supplier (tenant_id, name, enabled)
SELECT DISTINCT a.tenant_id, btrim(a.supplier), true
  FROM asset a
 WHERE btrim(coalesce(a.supplier, '')) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM supplier s
      WHERE s.tenant_id = a.tenant_id AND s.name = btrim(a.supplier)
   );

INSERT INTO supplier (tenant_id, name, enabled)
SELECT DISTINCT a.tenant_id, btrim(a.warranty_vendor), true
  FROM asset a
 WHERE btrim(coalesce(a.warranty_vendor, '')) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM supplier s
      WHERE s.tenant_id = a.tenant_id AND s.name = btrim(a.warranty_vendor)
   );

INSERT INTO dept (tenant_id, name, code, is_default, enabled, remark)
SELECT DISTINCT a.tenant_id, btrim(a.department), NULL, false, true, 'migrated from asset.department'
  FROM asset a
 WHERE btrim(coalesce(a.department, '')) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM dept d
      WHERE d.tenant_id = a.tenant_id AND d.name = btrim(a.department)
   );

WITH vals AS (
  SELECT DISTINCT tenant_id, btrim(location) AS name
    FROM asset
   WHERE btrim(coalesce(location, '')) <> ''
)
INSERT INTO location_dict (tenant_id, code, name, category, enabled)
SELECT v.tenant_id, 'LEGACY-' || substr(md5(v.name), 1, 10), v.name, '待整理', true
  FROM vals v
 WHERE NOT EXISTS (
   SELECT 1 FROM location_dict l
    WHERE l.tenant_id = v.tenant_id AND l.name = v.name
 )
ON CONFLICT (tenant_id, code) DO NOTHING;

UPDATE asset a SET department_id = d.id
  FROM dept d
 WHERE a.tenant_id = d.tenant_id
   AND a.department_id IS NULL
   AND btrim(coalesce(a.department, '')) = d.name;

UPDATE asset a SET location_id = l.id
  FROM location_dict l
 WHERE a.tenant_id = l.tenant_id
   AND a.location_id IS NULL
   AND btrim(coalesce(a.location, '')) = l.name;

UPDATE asset a SET category_id = c.id
  FROM asset_category c
 WHERE a.tenant_id = c.tenant_id
   AND a.category_id IS NULL
   AND btrim(coalesce(a.financial_category, '')) = c.name;

UPDATE asset a SET supplier_id = s.id
  FROM supplier s
 WHERE a.tenant_id = s.tenant_id
   AND a.supplier_id IS NULL
   AND btrim(coalesce(a.supplier, '')) = s.name;

UPDATE asset a SET warranty_supplier_id = s.id
  FROM supplier s
 WHERE a.tenant_id = s.tenant_id
   AND a.warranty_supplier_id IS NULL
   AND btrim(coalesce(a.warranty_vendor, '')) = s.name;

-- 责任人：先精确匹配；再对唯一归一化名称匹配（如 liu / liu-）。
UPDATE asset a SET responsible_worker_id = w.id
  FROM worker w
 WHERE a.tenant_id = w.tenant_id
   AND a.responsible_worker_id IS NULL
   AND btrim(coalesce(a.responsible_user, '')) = w.name;

UPDATE asset a SET responsible_worker_id = w.id
  FROM worker w
 WHERE a.tenant_id = w.tenant_id
   AND a.responsible_worker_id IS NULL
   AND btrim(coalesce(a.responsible_user, '')) <> ''
   AND lower(regexp_replace(btrim(a.responsible_user), '[^a-zA-Z0-9]', '', 'g'))
       = lower(regexp_replace(btrim(w.name), '[^a-zA-Z0-9]', '', 'g'))
   AND (
     SELECT count(*) FROM worker w2
      WHERE w2.tenant_id = a.tenant_id
        AND lower(regexp_replace(btrim(w2.name), '[^a-zA-Z0-9]', '', 'g'))
            = lower(regexp_replace(btrim(a.responsible_user), '[^a-zA-Z0-9]', '', 'g'))
   ) = 1;

UPDATE asset_loan l SET department_id = d.id
  FROM dept d
 WHERE l.tenant_id = d.tenant_id
   AND l.department_id IS NULL
   AND btrim(coalesce(l.department, '')) = d.name;

UPDATE asset_loan l SET borrower_worker_id = w.id
  FROM worker w
 WHERE l.tenant_id = w.tenant_id
   AND l.borrower_worker_id IS NULL
   AND btrim(coalesce(l.borrower_name, '')) = w.name;

UPDATE asset_transfer_request t SET from_location_id = l.id
  FROM location_dict l
 WHERE t.tenant_id = l.tenant_id
   AND t.from_location_id IS NULL
   AND btrim(coalesce(t.from_location, '')) = l.name;

UPDATE asset_transfer_request t SET to_location_id = l.id
  FROM location_dict l
 WHERE t.tenant_id = l.tenant_id
   AND t.to_location_id IS NULL
   AND btrim(coalesce(t.to_location, '')) = l.name;

UPDATE asset_stocktake s SET scope_department_id = d.id
  FROM dept d
 WHERE s.tenant_id = d.tenant_id
   AND s.scope_type = 'department'
   AND s.scope_department_id IS NULL
   AND btrim(coalesce(s.scope->>'value', '')) = d.name;

UPDATE asset_stocktake s SET scope_location_id = l.id
  FROM location_dict l
 WHERE s.tenant_id = l.tenant_id
   AND s.scope_type = 'location'
   AND s.scope_location_id IS NULL
   AND btrim(coalesce(s.scope->>'value', '')) = l.name;

UPDATE asset_stocktake s SET scope_category_id = c.id
  FROM asset_category c
 WHERE s.tenant_id = c.tenant_id
   AND s.scope_type = 'category'
   AND s.scope_category_id IS NULL
   AND btrim(coalesce(s.scope->>'value', '')) = c.name;

UPDATE asset_stocktake_item i SET expected_department_id = d.id
  FROM dept d
 WHERE i.tenant_id = d.tenant_id
   AND i.expected_department_id IS NULL
   AND btrim(coalesce(i.expected_department, '')) = d.name;

UPDATE asset_stocktake_item i SET expected_location_id = l.id
  FROM location_dict l
 WHERE i.tenant_id = l.tenant_id
   AND i.expected_location_id IS NULL
   AND btrim(coalesce(i.expected_location, '')) = l.name;

UPDATE asset_stocktake_item i SET actual_location_id = l.id
  FROM location_dict l
 WHERE i.tenant_id = l.tenant_id
   AND i.actual_location_id IS NULL
   AND btrim(coalesce(i.actual_location, '')) = l.name;

UPDATE asset_stocktake_item i SET expected_responsible_worker_id = w.id
  FROM worker w
 WHERE i.tenant_id = w.tenant_id
   AND i.expected_responsible_worker_id IS NULL
   AND btrim(coalesce(i.expected_responsible, '')) = w.name;

UPDATE asset_stocktake_item i SET actual_responsible_worker_id = w.id
  FROM worker w
 WHERE i.tenant_id = w.tenant_id
   AND i.actual_responsible_worker_id IS NULL
   AND btrim(coalesce(i.actual_responsible, '')) = w.name;

COMMIT;
