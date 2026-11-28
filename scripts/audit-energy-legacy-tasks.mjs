#!/usr/bin/env node
/**
 * 旧 H5 能耗任务审计（只读）。
 *
 *   DATABASE_URL=... node scripts/audit-energy-legacy-tasks.mjs
 *
 * 输出：
 *   v3        form_url 含 v3=1（新原生表单）
 *   legacy    有 form_url，但不是 v3（旧 H5 长尾）
 *   missing   没有 form_url（更早期任务）
 *
 * 不打印一次性 code / token，只输出 host + 路径。
 */
import pg from 'pg';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || undefined,
  max: 2,
  options: '-c search_path=public',
});

function classify(formUrl) {
  if (!formUrl) return { kind: 'missing', host: null, path: null };
  try {
    const u = new URL(String(formUrl));
    const v3 = u.searchParams.get('v3') === '1';
    return {
      kind: v3 ? 'v3' : 'legacy',
      host: u.hostname,
      path: u.pathname,
    };
  } catch {
    return { kind: 'legacy', host: null, path: null };
  }
}

try {
  const rows = (await pool.query(
    `select id::text as id, status, data
       from business_flow_tasks
      where entity_type = 'energy_collection'
      order by created_at`,
  )).rows;
  const items = rows.map((r) => {
    const data = r.data && typeof r.data === 'object' ? r.data : {};
    const c = classify(data.form_url);
    return {
      id: r.id == null ? null : String(r.id),
      status: r.status,
      task_ref: data.task_ref ?? null,
      template_code: data.template_code ?? null,
      kind: c.kind,
      form_host: c.host,
      form_path: c.path,
    };
  });
  const counts = items.reduce((acc, x) => {
    acc[x.kind] = (acc[x.kind] || 0) + 1;
    return acc;
  }, {});
  console.log(JSON.stringify({ ok: true, total: items.length, counts, items }, null, 2));
  if ((counts.legacy || 0) > 0 || (counts.missing || 0) > 0) {
    console.log('HINT: 旧 H5 任务建议逐批关闭/迁移；设置 ENERGY_REQUIRE_V3_FORM=true 可阻止新增 legacy 派单。');
  }
} catch (e) {
  console.error(JSON.stringify({ ok: false, message: e?.message ?? String(e) }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
