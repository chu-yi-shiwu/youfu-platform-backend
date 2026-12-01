// 服务-需求匹配率（D-015 口径 A）PGlite 回归。
// 覆盖：目录 id/code 两种口径、首派命中/未命中、技能原因退回、无技能要求目录不计入分母。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { serviceDemandMatchMetrics } from '../services/serviceDemandMatch.js';

let db: PGlite;
const T = 't-match';
const asClient = () => db as unknown as PoolClient;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE fault_category (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL,
      code text NOT NULL,
      name text NOT NULL,
      enabled boolean NOT NULL DEFAULT true,
      skill_tags jsonb
    );
    CREATE TABLE worker (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      skill_tags text[] NOT NULL DEFAULT '{}'
    );
    CREATE TABLE work_orders (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      catalog text
    );
    CREATE TABLE ticket_event (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      work_order_id text NOT NULL,
      type text NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.query(
    `INSERT INTO fault_category (id, tenant_id, code, name, enabled, skill_tags) VALUES
      ('11111111-1111-4111-8111-111111111111',$1,'hvac','空调',true,$2::jsonb),
      ('22222222-2222-4222-8222-222222222222',$1,'plumb','水暖',true,'[]'::jsonb)`,
    [T, JSON.stringify(['hvac'])],
  );
  await db.query(
    `INSERT INTO worker (id, tenant_id, skill_tags) VALUES
      ('w-hit',$1,ARRAY['hvac']),
      ('w-miss',$1,ARRAY['plumbing'])`,
    [T],
  );
  await db.query(
    `INSERT INTO work_orders (id, tenant_id, catalog) VALUES
      ('wo-hit',$1,'11111111-1111-4111-8111-111111111111'),
      ('wo-miss',$1,'hvac'),
      ('wo-return',$1,'hvac'),
      ('wo-generic',$1,'plumb')`,
    [T],
  );
  await db.query(
    `INSERT INTO ticket_event (tenant_id, work_order_id, type, payload, created_at) VALUES
      ($1,'wo-hit','assign',$2::jsonb,now()-interval '2 hour'),
      ($1,'wo-miss','assign',$3::jsonb,now()-interval '2 hour'),
      ($1,'wo-return','assign',$2::jsonb,now()-interval '2 hour'),
      ($1,'wo-return','transition',$4::jsonb,now()-interval '1 hour'),
      ($1,'wo-generic','assign',$3::jsonb,now()-interval '2 hour')`,
    [
      T,
      JSON.stringify({ fields: { assignee: 'w-hit' } }),
      JSON.stringify({ fields: { assignee: 'w-miss' } }),
      JSON.stringify({ fields: { return_reason: '技能不匹配，派错人了' } }),
    ],
  );
});

afterAll(async () => {
  await db.close();
});

describe('serviceDemandMatchMetrics', () => {
  it('口径 A：首次派单命中技能，且技能原因退回不计入调整后分子', async () => {
    const m = await serviceDemandMatchMetrics(asClient(), T, { days: 30 });
    expect(m.dispatched_total).toBe(4);
    expect(m.skill_required_total).toBe(3);
    expect(m.first_dispatch_hit).toBe(2);
    expect(m.hit_without_skill_return).toBe(1);
    expect(m.skill_mismatch_return).toBe(1);
    expect(m.match_rate).toBe(0.6667);
    expect(m.adjusted_match_rate).toBe(0.3333);
  });

  it('目录无技能要求时不计入分母（避免恒真虚高）', async () => {
    const m = await serviceDemandMatchMetrics(asClient(), T, { days: 30 });
    // wo-generic 已派单，但 plumb 的 skill_tags=[]，只体现在 dispatched_total
    expect(m.dispatched_total - m.skill_required_total).toBe(1);
  });

  it('跨租户隔离：其他租户同一周期无数据', async () => {
    const m = await serviceDemandMatchMetrics(asClient(), 't-other', { days: 30 });
    expect(m.dispatched_total).toBe(0);
    expect(m.match_rate).toBeNull();
  });
});
