// 迁移账本 + 关键 Schema 漂移门禁的负控制测试。
// 这些用例必须能在「少一个迁移」「账本多一个幽灵」「关键表缺失」时变红，
// 否则门禁本身只是 happy path 装饰。
import { describe, expect, it, vi } from 'vitest';
import {
  assertReadOnlyCheckSql,
  diffMigrationLedger,
  runSchemaChecks,
  type LegacyAlias,
} from '../db/migrationDrift.js';

const aliases: Record<string, LegacyAlias> = {
  '033_asset_material_enhance.sql': { replacedBy: '036_asset_material_granularity.sql' },
  '053b_review_fixes.sql': { replacedBy: '106_review_fixes_additive.sql' },
};
const repo = [
  '036_asset_material_granularity.sql',
  '106_review_fixes_additive.sql',
  '128_task_stats_indexes_and_energy_time.sql',
  '129_energy_callback_outbox.sql',
];
const ledger = [...repo, ...Object.keys(aliases)];

describe('diffMigrationLedger', () => {
  it('完整账本 + 有据历史别名：无漂移', () => {
    const diff = diffMigrationLedger(repo, ledger, aliases);
    expect(diff).toEqual({ missing: [], unknown: [], aliasProblems: [] });
  });

  it('负控制：仓库新增迁移未登记 → missing 命中', () => {
    const diff = diffMigrationLedger([...repo, '130_new.sql'], ledger, aliases);
    expect(diff.missing).toEqual(['130_new.sql']);
    expect(diff.unknown).toEqual([]);
  });

  it('负控制：账本出现无据名字 → unknown 命中', () => {
    const diff = diffMigrationLedger(repo, [...ledger, '999_ghost.sql'], aliases);
    expect(diff.unknown).toEqual(['999_ghost.sql']);
    expect(diff.missing).toEqual([]);
  });

  it('负控制：别名指向仓库不存在的迁移 → aliasProblems 命中', () => {
    const diff = diffMigrationLedger(repo, ledger, {
      ...aliases,
      '000_old.sql': { replacedBy: '000_missing.sql' },
    });
    expect(diff.aliasProblems.join('\n')).toContain('000_old.sql 指向的 000_missing.sql 不在仓库中');
    expect(diff.aliasProblems.join('\n')).toContain('000_old.sql 已声明为历史别名，但 _migrations 中没有该记录');
  });

  it('负控制：别名仍在仓库中 → aliasProblems 命中，防止把现行迁移误当历史别名', () => {
    const diff = diffMigrationLedger(repo, ledger, {
      '128_task_stats_indexes_and_energy_time.sql': {
        replacedBy: '129_energy_callback_outbox.sql',
      },
    });
    expect(diff.aliasProblems.join('\n')).toContain('仍在仓库中，不能同时声明为历史别名');
  });
});

describe('runSchemaChecks', () => {
  const checks = [
    { id: 'a', description: 'A', sql: 'SELECT true AS ok' },
    { id: 'b', description: 'B', sql: 'SELECT false AS ok' },
  ];

  it('逐条执行；false 的 probe 记为失败，不影响后续 probe', async () => {
    const query = vi.fn(async (sql: string) => ({ rows: [{ ok: sql.includes('false') ? false : true }] }));
    const results = await runSchemaChecks(query, checks);
    expect(results.map((r) => [r.id, r.ok])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('负控制：probe 抛错也记为失败，并继续执行后面的 probe', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('true')) throw new Error('relation does not exist');
      return { rows: [{ ok: true }] };
    });
    const results = await runSchemaChecks(query, checks);
    expect(results[0]).toMatchObject({ id: 'a', ok: false, error: 'relation does not exist' });
    expect(results[1]).toMatchObject({ id: 'b', ok: true });
  });

  it('负控制：写操作/多语句 probe 被拒绝，不会下发到数据库', async () => {
    const query = vi.fn(async () => ({ rows: [{ ok: true }] }));
    const results = await runSchemaChecks(query, [
      { id: 'write', description: 'write', sql: 'UPDATE energy_callback_outbox SET status = status' },
      { id: 'multi', description: 'multi', sql: 'SELECT 1 AS ok; SELECT 2 AS ok' },
    ]);
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('assertReadOnlyCheckSql', () => {
  it('允许单条 SELECT/WITH', () => {
    expect(() => assertReadOnlyCheckSql('SELECT 1 AS ok')).not.toThrow();
    expect(() => assertReadOnlyCheckSql('WITH x AS (SELECT 1) SELECT true AS ok FROM x')).not.toThrow();
  });

  it('负控制：拒绝写关键字、分号和非 SELECT 开头', () => {
    expect(() => assertReadOnlyCheckSql('DELETE FROM x')).toThrow();
    expect(() => assertReadOnlyCheckSql('SELECT 1 AS ok;')).toThrow();
    expect(() => assertReadOnlyCheckSql('SHOW search_path')).toThrow();
  });
});
