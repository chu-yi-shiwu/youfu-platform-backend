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
    CREATE TABLE workflow_def (
      tenant_id text NOT NULL,
      entity_type text NOT NULL,
      version int NOT NULL DEFAULT 1,
      def jsonb NOT NULL DEFAULT '{}'::jsonb,
      UNIQUE (tenant_id, entity_type)
    );
    CREATE TABLE workflow_def_history (
      tenant_id text NOT NULL,
      entity_type text NOT NULL,
      version int NOT NULL,
      def jsonb NOT NULL,
      UNIQUE (tenant_id, entity_type, version)
    );
    CREATE TABLE work_orders (
      id            text PRIMARY KEY,
      tenant_id     text NOT NULL,
      order_no      text NOT NULL,
      business_type text NOT NULL,
      status        text NOT NULL,
      ext           jsonb NOT NULL DEFAULT '{}'::jsonb,
      assignee_id   text,
      def_version   int NOT NULL DEFAULT 0,
      lifecycle_phase text,
      updated_at    timestamptz NOT NULL DEFAULT now()
    );
  `);
  await db.exec(readMigration('129_energy_callback_outbox.sql'));
  await db.exec(`
    CREATE TABLE settlement (
      id text PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL
    );
    CREATE TABLE settlement_item (
      id text PRIMARY KEY, tenant_id text NOT NULL, settlement_id text NOT NULL,
      work_order_id text NOT NULL, amount numeric(18,2) NOT NULL
    );
  `);
  await db.exec(readMigration('130_energy_settlement_callback.sql'));
  await db.exec(readMigration('131_work_order_lifecycle_phase.sql'));
  await db.exec(readMigration('132_work_order_phase_hardening.sql'));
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
    expect(row.phase).toBe('created');
    expect(row.payload.phase).toBe('created');
    expect(row.payload.previous_phase).toBeNull();
    expect(row.payload.milestone).toBe('created');
    expect(row.payload.raw_status).toBe('draft');
    expect(row.payload.workflow_version).toBe(0);
  });

  it('状态变化追加事件；同状态不重复', async () => {
    await db.query("update work_orders set status='processing', updated_at=now() where id='WO-E-1'");
    await db.query("update work_orders set status='processing', updated_at=now() where id='WO-E-1'");
    const r = await db.query<any>('select status, phase, milestone, previous_phase from energy_callback_outbox order by created_at');
    expect(r.rows.map((x) => x.status)).toEqual(['draft', 'processing']);
    expect(r.rows[1].phase).toBe('started');
    expect(r.rows[1].previous_phase).toBe('created');
    expect(r.rows[1].milestone).toBe('started');
  });

  it('自定义状态必须由 statePhases 映射；未映射的能源单 fail-closed', async () => {
    await db.query(
      `insert into workflow_def (tenant_id, entity_type, version, def)
       values ('t-c','work_order',3,
               '{"initial":"draft","states":["draft","pending_recheck","completed"],
                 "transitions":[],"config":{"doneStates":["completed"],
                 "statePhases":{"pending_recheck":"submitted"}}}'::jsonb)`,
    );
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, def_version, ext)
       values ('WO-C-1','t-c','WO_C1','energy_collection','pending_recheck',3,
               '{"energy_task_ref":"TASK-C-1"}'::jsonb)`,
    );
    const r = await db.query<any>(
      "select phase, milestone from energy_callback_outbox where work_order_id='WO-C-1'",
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].phase).toBe('submitted');
    expect(r.rows[0].milestone).toBe('submitted');

    await expect(
      db.query(
        `insert into work_orders (id, tenant_id, order_no, business_type, status, def_version, ext)
         values ('WO-C-2','t-c','WO_C2','energy_collection','ghost',3,
                 '{"energy_task_ref":"TASK-C-2"}'::jsonb)`,
      ),
    ).rejects.toThrow(/has no lifecycle phase/);
  });

  it('结算 confirmed 为 energy 工单生成 settlement.status 事件', async () => {
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, ext)
       values ('WO-S-1','t-e','WO_S1','energy_collection','completed',
               '{"energy_task_ref":"TASK-S-1","energy_link_id":"WOL-S-1",
                 "energy_publisher_tenant_id":"t-pub",
                 "energy_execution_tenant_id":"t-exec",
                 "energy_reward_quote":{"currency":"CNY"}}'::jsonb)`,
    );
    await db.query("insert into settlement (id, tenant_id, status) values ('STL-1','t-e','draft')");
    await db.query(
      "insert into settlement_item (id, tenant_id, settlement_id, work_order_id, amount) values ('STL-ITEM-1','t-e','STL-1','WO-S-1',1200)",
    );
    await db.query("update settlement set status='confirmed' where id='STL-1'");
    const r = await db.query<any>(
      "select * from energy_callback_outbox where work_order_id='WO-S-1' and payload->>'topic'='settlement.status'",
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].task_ref).toBe('TASK-S-1');
    expect(Number(r.rows[0].payload.amount)).toBe(1200);
    expect(r.rows[0].payload.status).toBe('payee_confirmed');
    expect(r.rows[0].payload.payer_tenant_id).toBe('t-pub');
    expect(r.rows[0].payload.payee_tenant_id).toBe('t-exec');
  });

  it('同状态改派也发回调，milestone=reassigned', async () => {
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, assignee_id, ext)
       values ('WO-R-2','t-r','WO_R2','energy_collection','assigned','W-1',
               '{"energy_task_ref":"TASK-R-2"}'::jsonb)`,
    );
    await db.query("update work_orders set assignee_id='W-2', updated_at=now() where id='WO-R-2'");
    await db.query('update work_orders set assignee_id=null, updated_at=now() where id=\'WO-R-2\'');
    const r = await db.query<any>(
      "select phase, milestone, payload from energy_callback_outbox where work_order_id='WO-R-2' order by created_at",
    );
    expect(r.rows).toHaveLength(3);
    expect(r.rows[1].phase).toBe('assigned');
    expect(r.rows[1].milestone).toBe('reassigned');
    expect(r.rows[1].payload.assignee_worker_ref).toBe('W-2');
    expect(r.rows[2].milestone).toBe('updated');
    expect(r.rows[2].payload.assignee_worker_ref).toBeNull();
  });

  it('内置状态 phase 不可被 statePhases 覆盖', async () => {
    await db.query(
      `insert into workflow_def (tenant_id, entity_type, version, def)
       values ('t-ov','work_order',1,
               '{"initial":"draft","states":["draft","assigned"],"transitions":[],
                 "config":{"doneStates":["assigned"],"statePhases":{"assigned":"closed"}}}'::jsonb)`,
    );
    await db.query(
      `insert into work_orders (id, tenant_id, order_no, business_type, status, def_version, ext)
       values ('WO-OV-1','t-ov','WO_OV1','energy_collection','assigned',1,
               '{"energy_task_ref":"TASK-OV-1"}'::jsonb)`,
    );
    const r = await db.query<any>("select lifecycle_phase from work_orders where id='WO-OV-1'");
    expect(r.rows[0].lifecycle_phase).toBe('assigned');
  });

  it('内置状态默认映射与 TS 单一事实源逐字一致', async () => {
    const { DEFAULT_STATE_PHASES } = await import('../engine/stateMachine.js');
    const entries = Object.entries(DEFAULT_STATE_PHASES);
    for (let i = 0; i < entries.length; i += 1) {
      const [status] = entries[i];
      await db.query(
        `insert into work_orders (id, tenant_id, order_no, business_type, status, ext)
         values ($1,$2,$3,'energy_collection',$4,$5::jsonb)`,
        [`WO-MAP-${i}`, 't-map', `WO_MAP_${i}`, status, JSON.stringify({ energy_task_ref: `TASK-MAP-${i}` })],
      );
    }
    const r = await db.query<any>(
      "select id, status, lifecycle_phase from work_orders where tenant_id='t-map'",
    );
    expect(r.rows).toHaveLength(entries.length);
    const byId = new Map(r.rows.map((row: any) => [row.id, row.lifecycle_phase]));
    for (let i = 0; i < entries.length; i += 1) {
      expect(byId.get(`WO-MAP-${i}`)).toBe(entries[i][1]);
    }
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
