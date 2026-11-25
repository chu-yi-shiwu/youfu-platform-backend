// 133 energy callback FIFO —— 同一工单只发最早未终结事件。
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
    CREATE TABLE energy_callback_outbox (
      event_id        text PRIMARY KEY,
      work_order_id   text NOT NULL,
      delivery_status text NOT NULL,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      seq             bigserial
    );
  `);
  await db.exec(readMigration('133_energy_callback_fifo.sql'));
  await db.exec(`
    INSERT INTO energy_callback_outbox (event_id, work_order_id, delivery_status) VALUES
      ('W1-A','W1','pending'),
      ('W1-B','W1','pending'),
      ('W2-C','W2','pending');
    INSERT INTO energy_callback_outbox (event_id, work_order_id, delivery_status, next_attempt_at) VALUES
      ('W3-D','W3','retry', now() + interval '10 minutes'),
      ('W3-E','W3','pending', now());
  `);
  return db;
}

describe('133 energy callback FIFO', () => {
  let db: PGlite;
  beforeAll(async () => { db = await makeDb(); });

  it('每个工单只返回最早未终结事件；retry 头阻塞后续', async () => {
    const r = await db.query<any>('select * from energy_callback_due(10) order by out_seq');
    expect(r.rows.map((x) => x.out_event_id)).toEqual(['W1-A', 'W2-C']);
  });

  it('头发送成功后下一条成为头', async () => {
    await db.query("update energy_callback_outbox set delivery_status='sent' where event_id='W1-A'");
    const r = await db.query<any>('select * from energy_callback_due(10) order by out_seq');
    expect(r.rows.map((x) => x.out_event_id)).toEqual(['W1-B', 'W2-C']);
  });

  it('头处于 sending 时后续仍被阻塞', async () => {
    await db.query("update energy_callback_outbox set delivery_status='sending' where event_id='W2-C'");
    const r = await db.query<any>('select * from energy_callback_due(10) order by out_seq');
    expect(r.rows.map((x) => x.out_event_id)).toEqual(['W1-B']);
  });

  it('retry 头到期后放行；dead_letter 后下一条成为头', async () => {
    await db.query("update energy_callback_outbox set delivery_status='sent' where event_id='W3-D'");
    const r1 = await db.query<any>('select * from energy_callback_due(10) order by out_seq');
    expect(r1.rows.map((x) => x.out_event_id)).toEqual(['W1-B', 'W3-E']);

    await db.query("update energy_callback_outbox set delivery_status='dead_letter' where event_id='W1-B'");
    const r2 = await db.query<any>('select * from energy_callback_due(10) order by out_seq');
    expect(r2.rows.map((x) => x.out_event_id)).toEqual(['W3-E']);
  });

  it('limit 生效', async () => {
    await db.query("update energy_callback_outbox set delivery_status='pending' where event_id in ('W1-B','W2-C')");
    const r = await db.query<any>('select * from energy_callback_due(1)');
    expect(r.rows).toHaveLength(1);
  });
});
