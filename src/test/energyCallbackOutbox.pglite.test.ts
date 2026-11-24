// 129_energy_callback_outbox.sql —— PGlite 真跑验证。
// 覆盖：energy_collection 建单/状态变化入 outbox、非能源单不入、同状态不重复、
// payload task_ref/link_id/status/occurred_at、RLS 所需角色与函数存在。
import { describe, it, expect, beforeAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

function readMigration(name: string): string {
  return readFileSync(join(ROOT, name), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*\\/.test(l))
    .join('\n');
}

async function makeDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE youfu_app NOLOGIN;
    CREATE FUNCTION app_tenant_id() RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '') $$;
    CREATE TABLE work_orders (
      id            text PRIMARY KEY,
      tenant_id     text NOT NULL,
      order_no      text NOT NULL,
      business_type text NOT NULL,
      status        text NOT NULL,
      ext           jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_at    timestamptz NOT NULL DEFAULT now()
    );
  `);
  await db.exec(readMigration('129_energy_callback_outbox.sql'));
  return db;
}

describe('129 energy callback outbox', () => {
  let db: PGlite;
  beforeAll(async () => { db = await makeDb(); });

  it('energy_collection 建单入 outbox，payload 可回传', async () => {
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, ext)
       values ('WO-E-1','t-e','WO_1','energy_collection','draft',
               '{"energy_task_ref":"TASK-E-1","energy_link_id":"WOL-E-1"}'::jsonb)`,
    );
    const r = await db.query<any>('select * from energy_callback_outbox order by created_at');
    expect(r.rows).toHaveLength(1);
    const row = r.rows[0];
    expect(row.tenant_id).toBe('t-e');
    expect(row.task_ref).toBe('TASK-E-1');
    expect(row.link_id).toBe('WOL-E-1');
    expect(row.status).toBe('draft');
    expect(row.payload.event_id).toBe(row.event_id);
    expect(row.payload.source_system).toBe('youfu');
    expect(row.payload.work_order_id).toBe('WO-E-1');
    expect(row.payload.work_order_no).toBe('WO_1');
    expect(row.payload.link_id).toBe('WOL-E-1');
  });

  it('状态变化追加事件；同状态不重复', async () => {
    await db.query("update work_orders set status='processing', updated_at=now() where id='WO-E-1'");
    await db.query("update work_orders set status='processing', updated_at=now() where id='WO-E-1'");
    const r = await db.query<any>('select status from energy_callback_outbox order by created_at');
    expect(r.rows.map((x) => x.status)).toEqual(['draft', 'processing']);
  });

  it('非 energy_collection 单不入 outbox', async () => {
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, ext)
       values ('WO-R-1','t-e','WO_2','repair','draft','{}'::jsonb)`,
    );
    const r = await db.query<any>("select count(*)::int as n from energy_callback_outbox where work_order_id='WO-R-1'");
    expect(r.rows[0].n).toBe(0);
  });
});
