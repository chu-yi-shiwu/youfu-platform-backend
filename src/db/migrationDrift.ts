// 迁移账本 + 关键 Schema 漂移门禁（2026-11-29）
//
// 背景（P0）：
//   仓库已有 128-134，但主库 _migrations 没有登记，Schema 也不存在；
//   全量单测仍全绿，因为 PGlite 测试自己建表，没人对 live 账本/产物做对账。
//   文档还写着“128 已应用”，直到人工审查才发现。
//
// 本门禁回答两个问题，任一不满足即 fail-closed：
//   1) 仓库里的每个迁移文件是否都已登记到 _migrations；
//      账本里多出来的名字是否是有据可查的历史改名别名（不是凭空多出来的）。
//   2) 近期的关键 Schema 产物是否真实存在（表/列/索引/约束/函数/触发器/RLS）。
//
// 用法：
//   npm run migration:drift                 # 读仓库文件 + migration-contract.json
//   node dist/db/migrationDrift.js          # 读构建产物 dist/migration-manifest.json
//   node dist/db/migrationDrift.js --json   # 机器可读证据
//
// 连接使用 PG* / DATABASE_URL 环境变量；只读检查，每个 probe 单独 BEGIN READ ONLY。
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { listMigrationFiles, listUnrecognizedSqlFiles } from './migrationFiles.js';

export interface LegacyAlias {
  replacedBy: string;
  reason?: string;
}

export interface SchemaCheck {
  id: string;
  description: string;
  sql: string;
}

export interface MigrationContract {
  version: number;
  legacyAliases: Record<string, LegacyAlias>;
  schemaChecks: SchemaCheck[];
}

export interface MigrationManifest extends MigrationContract {
  generatedAt?: string;
  files: string[];
}

export interface LedgerDiff {
  missing: string[];
  unknown: string[];
  aliasProblems: string[];
}

export interface SchemaCheckResult extends SchemaCheck {
  ok: boolean;
  error?: string;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * 纯函数对账：repo 文件 ↔ _migrations 账本 ↔ 历史别名。
 * 不连接数据库，便于用负控制测试证明“缺一个迁移就会红”。
 */
export function diffMigrationLedger(
  repoFiles: readonly string[],
  ledgerNames: readonly string[],
  aliases: Record<string, LegacyAlias> = {},
): LedgerDiff {
  const repo = new Set(repoFiles.map((x) => x.trim()).filter(Boolean));
  const ledger = new Set(ledgerNames.map((x) => x.trim()).filter(Boolean));

  const missing = sortedUnique([...repo].filter((f) => !ledger.has(f)));
  const unknown = sortedUnique(
    [...ledger].filter((f) => !repo.has(f) && !Object.prototype.hasOwnProperty.call(aliases, f)),
  );

  const aliasProblems: string[] = [];
  for (const [oldName, alias] of Object.entries(aliases)) {
    if (repo.has(oldName)) {
      aliasProblems.push(`${oldName} 仍在仓库中，不能同时声明为历史别名`);
    }
    if (!alias?.replacedBy) {
      aliasProblems.push(`${oldName} 缺少 replacedBy`);
    } else if (!repo.has(alias.replacedBy)) {
      aliasProblems.push(`${oldName} 指向的 ${alias.replacedBy} 不在仓库中`);
    }
    if (!ledger.has(oldName)) {
      aliasProblems.push(`${oldName} 已声明为历史别名，但 _migrations 中没有该记录`);
    }
  }

  return { missing, unknown, aliasProblems: aliasProblems.sort((a, b) => a.localeCompare(b)) };
}

const WRITE_KEYWORD =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|analyze|reindex|cluster|refresh)\b/i;

/** Schema probe 必须是单条只读 SELECT/WITH；防止契约文件被误写成清理脚本。 */
export function assertReadOnlyCheckSql(sql: string): void {
  const s = sql.trim();
  if (!/^(select|with)\b/i.test(s)) {
    throw new Error('schema check 必须以 SELECT/WITH 开头');
  }
  if (s.includes(';')) {
    throw new Error('schema check 不允许分号或多语句');
  }
  if (WRITE_KEYWORD.test(s)) {
    throw new Error('schema check 含写操作关键字');
  }
}

/**
 * 逐个执行 schema probe。单个 probe 失败不影响其余 probe 的结论，
 * 但整体仍会判红——避免“第一个错误把后面全部遮住”。
 * 查询函数应使用只读事务（CLI 中每个 probe 单独 BEGIN READ ONLY）。
 */
export async function runSchemaChecks(
  query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>,
  checks: readonly SchemaCheck[],
): Promise<SchemaCheckResult[]> {
  const out: SchemaCheckResult[] = [];
  for (const check of checks) {
    try {
      assertReadOnlyCheckSql(check.sql);
      const result = await query(check.sql);
      const row = result.rows[0] ?? {};
      out.push({ ...check, ok: row.ok === true });
    } catch (e: any) {
      out.push({ ...check, ok: false, error: e?.message ?? String(e) });
    }
  }
  return out;
}

/** 读取构建产物里的 manifest；开发态则从仓库根读取 contract + 文件清单。 */
export function loadManifest(manifestPath?: string): { manifest: MigrationManifest; source: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiledManifest = join(here, '..', 'migration-manifest.json');

  if (manifestPath) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as MigrationManifest;
    return { manifest, source: manifestPath };
  }
  if (existsSync(compiledManifest)) {
    const manifest = JSON.parse(readFileSync(compiledManifest, 'utf8')) as MigrationManifest;
    return { manifest, source: compiledManifest };
  }

  const root = join(here, '..', '..');
  const contract = JSON.parse(
    readFileSync(join(root, 'migration-contract.json'), 'utf8'),
  ) as MigrationContract;
  const unrecognized = listUnrecognizedSqlFiles(root);
  if (unrecognized.length > 0) {
    throw new Error(`仓根存在不符合迁移命名的 SQL：${unrecognized.join(', ')}`);
  }
  return {
    manifest: { ...contract, files: listMigrationFiles(root) },
    source: `repo:${root}`,
  };
}

interface CliSummary {
  ok: boolean;
  source: string;
  repoFiles: number;
  ledgerEntries: number;
  aliases: number;
  missing: string[];
  unknown: string[];
  aliasProblems: string[];
  schema: { total: number; passed: number; failed: string[] };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const manifestIdx = args.indexOf('--manifest');
  const manifestPath = manifestIdx >= 0 ? args[manifestIdx + 1] : undefined;

  let loaded: { manifest: MigrationManifest; source: string };
  try {
    loaded = loadManifest(manifestPath);
  } catch (e: any) {
    console.error(`[migration-drift] 读取迁移清单失败：${e?.message ?? String(e)}`);
    process.exitCode = 2;
    return;
  }

  const pool = new Pool({ application_name: 'youfu-migration-drift' });
  try {
    const client = await pool.connect();
    try {
      const ledgerRes = await client.query<{ name: string }>('SELECT name FROM _migrations ORDER BY name');
      const diff = diffMigrationLedger(
        loaded.manifest.files,
        ledgerRes.rows.map((r) => r.name),
        loaded.manifest.legacyAliases,
      );

      // 每个 probe 单独只读事务：任何一条被写成写操作会在数据库层被拒绝，
      // 且不会因为前一条报错而污染后一条。
      const readOnlyQuery = async (sql: string) => {
        await client.query('BEGIN READ ONLY');
        try {
          const result = await client.query(sql);
          await client.query('ROLLBACK');
          return result;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw e;
        }
      };

      const schema = await runSchemaChecks(readOnlyQuery, loaded.manifest.schemaChecks);
      const failedChecks = schema.filter((c) => !c.ok);
      const ok =
        diff.missing.length === 0 &&
        diff.unknown.length === 0 &&
        diff.aliasProblems.length === 0 &&
        failedChecks.length === 0;

      const summary: CliSummary = {
        ok,
        source: loaded.source,
        repoFiles: loaded.manifest.files.length,
        ledgerEntries: ledgerRes.rows.length,
        aliases: Object.keys(loaded.manifest.legacyAliases).length,
        missing: diff.missing,
        unknown: diff.unknown,
        aliasProblems: diff.aliasProblems,
        schema: {
          total: schema.length,
          passed: schema.length - failedChecks.length,
          failed: failedChecks.map((c) => c.id),
        },
      };

      if (json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `[migration-drift] source=${summary.source} repo=${summary.repoFiles} ledger=${summary.ledgerEntries} aliases=${summary.aliases}`,
        );
        if (diff.missing.length) console.error(`  未登记迁移: ${diff.missing.join(', ')}`);
        if (diff.unknown.length) console.error(`  账本多余且非别名: ${diff.unknown.join(', ')}`);
        for (const p of diff.aliasProblems) console.error(`  别名问题: ${p}`);
        for (const c of failedChecks) {
          console.error(`  Schema 缺失: ${c.id} — ${c.description}${c.error ? `（${c.error}）` : ''}`);
        }
        if (ok) {
          console.log(
            `[migration-drift] PASS：${summary.repoFiles}/${summary.repoFiles} 迁移已登记，${summary.schema.passed}/${summary.schema.total} 个 Schema probe 通过`,
          );
        } else {
          console.error('[migration-drift] FAIL：账本或关键 Schema 与仓库不一致');
        }
      }
      process.exitCode = ok ? 0 : 1;
    } finally {
      client.release();
    }
  } catch (e: any) {
    console.error(`[migration-drift] 数据库检查失败：${e?.message ?? String(e)}`);
    process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;
if (isMain) {
  main().catch((e) => {
    console.error(`[migration-drift] 未处理异常：${e?.message ?? String(e)}`);
    process.exitCode = 2;
  });
}
