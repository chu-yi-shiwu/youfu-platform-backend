// Cross-repo contract fixture (P2-C5).
// 与 energy-platform-v3/contracts 保持同一份 JSON + hash。
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const contractPath = join(ROOT, 'contracts', 'energy-work-order-v1.json');
const hashPath = join(ROOT, 'contracts', 'energy-work-order-v1.sha256');

const { LIFECYCLE_PHASES, DEFAULT_STATE_PHASES } = await import('../engine/stateMachine.js');

const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
const PINNED_HASH = 'fde08c83bcf53f40963291fdf19c45655437ff11e371951469f59106a02ff26f';

describe('energy-work-order-v1 contract (youfu side)', () => {
  it('fixture hash is pinned', () => {
    const expected = readFileSync(hashPath, 'utf8').trim();
    const actual = createHash('sha256')
      .update(readFileSync(contractPath))
      .digest('hex');
    expect(expected).toBe(PINNED_HASH);
    expect(actual).toBe(PINNED_HASH);
  });

  it('phase enum matches code', () => {
    expect(contract.phases).toEqual(LIFECYCLE_PHASES);
    for (const phase of Object.values(DEFAULT_STATE_PHASES)) {
      expect(contract.phases).toContain(phase);
    }
  });

  it('SQL default phase map matches TS DEFAULT_STATE_PHASES', () => {
    const sql = readFileSync(join(ROOT, '132_work_order_phase_hardening.sql'), 'utf8');
    const pairs = [...sql.matchAll(/WHEN\s+'([a-z_]+)'\s+THEN\s+'([a-z]+)'/g)]
      .map((m) => [m[1], m[2]] as const);
    const map = new Map(pairs);
    for (const [status, phase] of Object.entries(DEFAULT_STATE_PHASES)) {
      expect(map.get(status)).toBe(phase);
    }
  });

  it('assignment/claim sources include both sides', () => {
    expect(contract.assignmentSources).toEqual(['energy', 'youfu', 'uone', 'direct']);
    expect(contract.claimSources).toEqual(expect.arrayContaining(['claim', 'dispatch', 'direct', 'youfu']));
  });

  it('command paths and required fields are present', () => {
    for (const key of ['assign', 'cancel', 'settlementConfirm']) {
      expect(contract.commands[key].path).toMatch(/^\/api\/v1\//);
      expect(Array.isArray(contract.commands[key].required)).toBe(true);
      expect(contract.commands[key].required.length).toBeGreaterThan(0);
    }
    expect(contract.commands.assign.required).toContain('assignment_seq');
    expect(contract.workOrderCreate.optional).toContain('form_url');
  });
});
