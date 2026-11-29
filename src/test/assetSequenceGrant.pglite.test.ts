// 141 序列授权迁移：没有 136 的表权限补齐时，youfu_app 写 bigserial 会 42501。
// 这是真实 PG UAT 发现的缺口；PGlite 用普通表测试默认超级用户，必须显式建角色并检查序列权限。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const ROOT = join(__dirname, '..', '..');
const migration = readFileSync(join(ROOT, '141_asset_stocktake_sequence_grants.sql'), 'utf8');

describe('141 asset stocktake sequence grants', () => {
  it('负控制：未应用前 youfu_app 无 USAGE；应用后 USAGE/SELECT 通过', async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE ROLE youfu_app;
        CREATE TABLE asset_stocktake_scan_log (
          id bigserial PRIMARY KEY,
          tenant_id text NOT NULL
        );
      `);

      const before = await db.query<{ ok: boolean }>(
        `SELECT has_sequence_privilege('youfu_app','asset_stocktake_scan_log_id_seq','USAGE') AS ok`,
      );
      expect(before.rows[0].ok).toBe(false);

      await db.exec(migration);

      const after = await db.query<{ ok: boolean }>(
        `SELECT has_sequence_privilege('youfu_app','asset_stocktake_scan_log_id_seq','USAGE') AS ok`,
      );
      expect(after.rows[0].ok).toBe(true);
    } finally {
      await db.close();
    }
  });
});
