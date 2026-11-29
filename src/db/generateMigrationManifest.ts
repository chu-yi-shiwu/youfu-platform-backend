// 构建时生成 dist/migration-manifest.json（单一事实源：仓库迁移文件 + 契约）。
// 发布 artifact 自带迁移清单，部署机无需依赖仓库 SQL 文件即可做账本/Schema 对账。
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertReadOnlyCheckSql, type MigrationContract, type MigrationManifest } from './migrationDrift.js';
import { listMigrationFiles, listUnrecognizedSqlFiles } from './migrationFiles.js';

const rootArgIdx = process.argv.indexOf('--root');
const root = resolve(rootArgIdx >= 0 ? (process.argv[rootArgIdx + 1] ?? '.') : '.');

const contract = JSON.parse(
  readFileSync(join(root, 'migration-contract.json'), 'utf8'),
) as MigrationContract;

if (!Array.isArray(contract.schemaChecks) || contract.schemaChecks.length === 0) {
  throw new Error('migration-contract.json 缺少 schemaChecks');
}
const ids = new Set<string>();
for (const check of contract.schemaChecks) {
  if (!check.id || !check.description || !check.sql) {
    throw new Error(`schema check 字段不完整: ${JSON.stringify(check)}`);
  }
  if (ids.has(check.id)) throw new Error(`schema check id 重复: ${check.id}`);
  ids.add(check.id);
  assertReadOnlyCheckSql(check.sql);
}

const unrecognized = listUnrecognizedSqlFiles(root);
if (unrecognized.length > 0) {
  throw new Error(`仓根存在不符合迁移命名的 SQL：${unrecognized.join(', ')}`);
}
const files = listMigrationFiles(root);
if (files.length === 0) throw new Error('未发现任何迁移文件，拒绝生成空清单');

const manifest: MigrationManifest = {
  version: contract.version,
  generatedAt: new Date().toISOString(),
  files,
  legacyAliases: contract.legacyAliases,
  schemaChecks: contract.schemaChecks,
};
writeFileSync(join(root, 'dist', 'migration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `[migration-manifest] files=${files.length} aliases=${Object.keys(manifest.legacyAliases).length} schemaChecks=${manifest.schemaChecks.length}`,
);
