// Fail-closed freshness gate for docs/openapi.json.
// Regenerates with the committed x-generated-at timestamp (so timestamps never cause noise)
// and compares the full spec. Catches route/comment/line-number drift that the endpoint-set
// coverage test intentionally does not check.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const specPath = join(root, 'docs', 'openapi.json');

let original;
try {
  original = JSON.parse(readFileSync(specPath, 'utf8'));
} catch (e) {
  console.error(`[openapi-fresh] cannot read ${specPath}: ${e?.message ?? e}`);
  process.exit(1);
}
const generatedAt = original?.info?.['x-generated-at'];
if (!generatedAt) {
  console.error('[openapi-fresh] docs/openapi.json missing info.x-generated-at');
  process.exit(1);
}

execFileSync(process.execPath, [join(root, 'tools', 'generate_openapi.mjs')], {
  cwd: root,
  env: { ...process.env, OPENAPI_GENERATED_AT: generatedAt },
  stdio: 'inherit',
});

const generated = JSON.parse(readFileSync(specPath, 'utf8'));
const strip = (value) => JSON.stringify(value, (key, v) => (key === 'x-generated-at' ? undefined : v));
if (strip(original) !== strip(generated)) {
  console.error('[openapi-fresh] docs/openapi.json is stale. Run `node tools/generate_openapi.mjs` and commit the result.');
  process.exit(1);
}
console.log('[openapi-fresh] spec is up to date');
