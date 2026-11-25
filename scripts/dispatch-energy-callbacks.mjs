import crypto from 'node:crypto';
import pg from 'pg';

const baseUrl = (process.env.ENERGY_PLATFORM_WEBHOOK_URL || '').replace(/\/+$/, '');
const secret = process.env.ENERGY_WEBHOOK_SECRET;
if (!baseUrl || !secret) {
  console.error('必须设置 ENERGY_PLATFORM_WEBHOOK_URL / ENERGY_WEBHOOK_SECRET');
  process.exit(2);
}

const maxAttempts = Math.max(Number(process.env.ENERGY_CALLBACK_MAX_ATTEMPTS ?? 5), 1);
const limit = Math.min(Math.max(Number(process.env.ENERGY_CALLBACK_LIMIT ?? 20), 1), 100);
const timeoutMs = Math.max(Number(process.env.ENERGY_CALLBACK_TIMEOUT_MS ?? 10000), 1000);

// energy_callback_outbox 启用 RLS（youfu_app 仅见本租户）；投递器必须使用
// owner/BYPASSRLS 连接，否则会 0 行空跑。显式 fail-closed。
const callbackDbUrl = process.env.ENERGY_CALLBACK_DATABASE_URL || process.env.DATABASE_URL;
const pool = callbackDbUrl
  ? new pg.Pool({ connectionString: callbackDbUrl, max: 2 })
  : new pg.Pool({ max: 2 });

const role = await pool.query(
  'select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user',
);
if (!role.rows[0] || (!role.rows[0].rolsuper && !role.rows[0].rolbypassrls)) {
  console.error('energy callback 投递连接必须能绕过 RLS（owner 或 BYPASSRLS），当前角色不能');
  await pool.end();
  process.exit(2);
}

function sign(ts, body) {
  return crypto.createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex');
}

try {
  await pool.query(
    `update energy_callback_outbox
        set delivery_status = 'retry', last_error = 'sending timeout'
      where delivery_status = 'sending' and next_attempt_at < now()`,
  );

  const client = await pool.connect();
  let rows = [];
  try {
    await client.query('BEGIN');
    const picked = await client.query(
      `select * from energy_callback_outbox
        where delivery_status in ('pending','retry') and next_attempt_at <= now()
        order by next_attempt_at, created_at
        limit $1
        for update skip locked`,
      [limit],
    );
    rows = picked.rows;
    if (rows.length > 0) {
      await client.query(
        `update energy_callback_outbox
            set delivery_status = 'sending',
                next_attempt_at = now() + interval '10 minutes'
          where event_id = any($1::text[])`,
        [rows.map((r) => r.event_id)],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }

  let sent = 0;
  let retry = 0;
  let deadLetter = 0;
  for (const row of rows) {
    const body = JSON.stringify(row.payload);
    const ts = Date.now();
    const topic = row.payload?.topic;
    const endpoint = topic === 'settlement.status'
      ? '/integrations/settlements/events'
      : '/integrations/work-orders/events';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-energy-timestamp': String(ts),
          'x-energy-signature': sign(ts, body),
          'idempotency-key': String(row.event_id),
        },
        body,
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`energy target ${response.status}: ${text.slice(0, 300)}`);
      }
      await pool.query(
        `update energy_callback_outbox
            set delivery_status = 'sent', attempts = attempts + 1,
                sent_at = now(), last_error = null
          where event_id = $1`,
        [row.event_id],
      );
      sent += 1;
    } catch (e) {
      const message = e?.name === 'AbortError' ? 'request timeout' : (e?.message ?? String(e));
      const attempts = row.attempts + 1;
      if (attempts >= maxAttempts) {
        await pool.query(
          `update energy_callback_outbox
              set delivery_status = 'dead_letter', attempts = $2, last_error = $3
            where event_id = $1`,
          [row.event_id, attempts, message],
        );
        deadLetter += 1;
      } else {
        const delayMs = Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000);
        await pool.query(
          `update energy_callback_outbox
              set delivery_status = 'retry', attempts = $2, last_error = $3,
                  next_attempt_at = now() + ($4 || ' milliseconds')::interval
            where event_id = $1`,
          [row.event_id, attempts, message, String(delayMs)],
        );
        retry += 1;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  console.log(JSON.stringify({ ok: true, picked: rows.length, sent, retry, deadLetter }));
} catch (e) {
  console.error(JSON.stringify({ ok: false, message: e?.message ?? String(e) }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
