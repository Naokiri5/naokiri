/**
 * F6.01 - canonical financial writer inventory.
 *
 * Every server module that writes a financial table (directly through static SQL, or indirectly through the
 * canonical ledger write helpers) is listed here with its store, its PostgreSQL rehearsal counterpart and the open
 * Phase 6 work package that still separates it from a production PostgreSQL writer. The test compares the
 * inventory with the measured source tree in both directions, so adding a writer, moving one, or leaving a stale
 * entry fails CI until this owner map is updated.
 *
 * Limits: the scan sees static SQL literals and the leading segment of templates (see ast-scan.ts). It does not
 * prove the absence of dynamically constructed SQL; it is an ownership map, not a capability sandbox.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINANCIAL_TABLES, scanTree, type FileScan } from './ast-scan.js';

type Tree = Map<string, FileScan>;
const SERVER = fileURLToPath(new URL('../src/', import.meta.url));

/** Canonical ledger write helpers: importing one makes the caller an indirect ledger_entries writer. */
const LEDGER_WRITERS = ['ledger', 'appendLedgerEntry'] as const;
const LEDGER_MODULE = 'portfolio/ledger.ts';

interface WriterEntry {
  /** sqlite: incumbent runtime writer. postgres: isolated rehearsal writer. schema: append-only migration backfill. */
  store: 'sqlite' | 'postgres' | 'schema';
  /** Financial tables written by static SQL in this file. */
  tables: readonly string[];
  /** Ledger helpers this file calls (indirect ledger_entries writes). */
  via?: readonly (typeof LEDGER_WRITERS)[number][];
  /** For sqlite writers: the PostgreSQL rehearsal module covering the same tables, or null when none exists. */
  pg?: string | null;
  /** For sqlite writers: what still separates this writer from a production PostgreSQL writer, by work package. */
  gap?: string;
}

const FINANCIAL_WRITERS: Readonly<Record<string, WriterEntry>> = {
  'exec/oms.ts': {
    store: 'sqlite', tables: ['orders', 'fills', 'positions', 'paper_bundle_receipts', 'paper_bundle_legs'], via: ['ledger'], pg: null,
    gap: 'F6.02/F6.05: exit and post-authorization entry settlement have a PostgreSQL rehearsal port (exec/postgresSettlement.ts, shared exec/settlementContract.ts); recorded rejections, the owner approval lifecycle and atomic PAPER bundles (exec/postgresBundle.ts, shared exec/bundleContract.ts) are ported too; the risk gate and admission on PostgreSQL state and reservation are unported, and there is no single-writer switch.',
  },
  'exec/incidents.ts': {
    store: 'sqlite', tables: ['protection_incidents'], pg: 'exec/postgresIncidents.ts',
    gap: 'F6.02: PostgreSQL latch shares exec/incidentContract.ts but is not yet committed inside the PostgreSQL OMS exit transaction it guards.',
  },
  'risk/policy.ts': {
    store: 'sqlite', tables: ['risk_policy_versions'], pg: 'risk/postgresPolicy.ts',
    gap: 'F6.02/F6.04: PostgreSQL acceptance is ported for rehearsal (append-only, audited, settlement lock order); no environment/account scope and no single-writer switch.',
  },
  'portfolio/ledger.ts': {
    store: 'sqlite', tables: ['ledger_entries'], pg: 'portfolio/postgresAllocation.ts',
    gap: 'F6.02: PostgreSQL covers owner allocation, the OMS BUY/SELL/FEE entries (exec/postgresSettlement.ts) and the settings-held portfolio marks (portfolio/postgresMarks.ts, shared portfolio/marksContract.ts) for rehearsal only; no single-writer switch.',
  },
  'portfolio/allocation.ts': {
    store: 'sqlite', tables: [], via: ['appendLedgerEntry'], pg: 'portfolio/postgresAllocation.ts',
    gap: 'F6.02/F6.03: rehearsal takes table locks, not the common account-row lock all financial writers must share.',
  },
  'ops/durableSession.ts': {
    store: 'sqlite', tables: ['brainos_sessions', 'brainos_session_events', 'orders'], pg: 'ops/postgresDurableSession.ts',
    gap: 'F6.03/F6.04: drain cancels orders outside the shared account lock order; no environment/account scope.',
  },
  'ops/laneCheckpoint.ts': {
    store: 'sqlite', tables: ['brainos_lane_checkpoints'], pg: 'ops/postgresLaneCheckpoint.ts',
    gap: 'F6.06: PostgreSQL dispatch outbox exists for rehearsal only; no hosted transport consumes it.',
  },
  'ops/lease.ts': {
    store: 'sqlite', tables: ['runtime_leases', 'runtime_lease_epochs'], pg: 'ops/postgresLease.ts',
    gap: 'F6.08: PostgreSQL lease lacks approved roles, TLS/pooling qualification and cutover.',
  },
  'exec/postgresBundle.ts': { store: 'postgres', tables: ['paper_bundle_legs', 'paper_bundle_receipts'] },
  'exec/postgresEmergency.ts': { store: 'postgres', tables: ['orders'] },
  'exec/postgresIncidents.ts': { store: 'postgres', tables: ['protection_incidents'] },
  'exec/postgresSettlement.ts': { store: 'postgres', tables: ['fills', 'ledger_entries', 'orders', 'positions'] },
  'exec/postgresStopMonitor.ts': { store: 'postgres', tables: ['orders', 'positions'] },
  'ops/postgresDurableSession.ts': { store: 'postgres', tables: ['brainos_sessions', 'brainos_session_events', 'orders'] },
  'ops/postgresLaneCheckpoint.ts': { store: 'postgres', tables: ['brainos_lane_checkpoints', 'brainos_lane_dispatches'] },
  'ops/postgresLease.ts': { store: 'postgres', tables: ['runtime_leases', 'runtime_lease_epochs'] },
  'portfolio/postgresAllocation.ts': { store: 'postgres', tables: ['ledger_entries'] },
  'risk/postgresPolicy.ts': { store: 'postgres', tables: ['risk_policy_versions'] },
  'db/migrations.ts': { store: 'schema', tables: ['brainos_sessions', 'brainos_session_events', 'ledger_entries'] },
};

/** The API's store seam and the PostgreSQL writers its PostgreSQL branch may call (docs/brainos/API_POSTGRES_PLAN.md). */
const API_STORE_SEAM: Readonly<Record<string, readonly string[]>> = {
  'api/routes.ts': ['exec/postgresEmergency.ts'],
};

const sorted = (xs: Iterable<string>) => [...xs].sort();

/** Measured financial writes per file: direct static SQL plus indirect ledger helper calls. */
function measureWriters(tree: Tree): Record<string, { tables: string[]; via: string[] }> {
  const out: Record<string, { tables: string[]; via: string[] }> = {};
  for (const f of tree.values()) {
    const tables = sorted([...f.sqlWrites].filter(t => FINANCIAL_TABLES.has(t)));
    const via = f.file === LEDGER_MODULE ? [] : sorted((f.importedNames.get(LEDGER_MODULE) ?? []).filter(n => (LEDGER_WRITERS as readonly string[]).includes(n)));
    if (tables.length || via.length) out[f.file] = { tables, via };
  }
  return out;
}

/** Every violation of the inventory contract, as readable strings (empty when the map matches the tree). */
function inventoryViolations(tree: Tree, inventory: Readonly<Record<string, WriterEntry>>): string[] {
  const measured = measureWriters(tree), problems: string[] = [];
  for (const [file, m] of Object.entries(measured)) {
    const e = inventory[file];
    if (!e) { problems.push(`${file} writes ${[...m.tables, ...m.via.map(v => `ledger via ${v}`)].join(', ')} but is not in the financial writer inventory`); continue; }
    if (sorted(e.tables).join() !== m.tables.join()) problems.push(`${file} writes [${m.tables}] but inventory lists [${sorted(e.tables)}]`);
    if (sorted(e.via ?? []).join() !== m.via.join()) problems.push(`${file} calls ledger helpers [${m.via}] but inventory lists [${sorted(e.via ?? [])}]`);
  }
  for (const file of Object.keys(inventory)) if (!measured[file]) problems.push(`${file} is in the inventory but no longer writes a financial table`);
  for (const [file, e] of Object.entries(inventory)) {
    if (e.store !== 'sqlite') continue;
    if (!e.gap || !/F6\.0[1-8]/.test(e.gap)) problems.push(`${file} must name its open F6 work package`);
    if (e.pg === undefined) problems.push(`${file} must state its PostgreSQL counterpart or null`);
    if (!e.pg) continue;
    const pg = inventory[e.pg];
    if (pg?.store !== 'postgres') { problems.push(`${file} counterpart ${e.pg} is not an inventoried PostgreSQL writer`); continue; }
    const direct = e.tables.length ? e.tables : (e.via?.length ? ['ledger_entries'] : []);
    const missing = direct.filter(t => !pg.tables.includes(t));
    if (missing.length) problems.push(`${file} counterpart ${e.pg} does not write [${missing}]`);
  }
  // PostgreSQL rehearsal writers stay isolated: only other rehearsal modules may import them, plus the API store seam
  // (G3 API step 2), which reaches them only when buildApp was given PostgreSQL stores; buildApp refuses that outside
  // offline rehearsal (api-stores.test.ts). Each writer the seam may use is listed here by name.
  const pgWriters = new Set(Object.entries(inventory).filter(([, e]) => e.store === 'postgres').map(([f]) => f));
  for (const f of tree.values()) {
    if (/^(ops|portfolio|exec|risk|decision|ditas|qci)\/postgres[A-Za-z]*\.ts$/.test(f.file)) continue;
    const seam = API_STORE_SEAM[f.file] ?? [];
    for (const r of f.resolved) if (pgWriters.has(r) && !seam.includes(r)) problems.push(`${f.file} imports PostgreSQL rehearsal writer ${r}`);
  }
  return problems;
}

describe('F6.01 financial writer inventory', () => {
  const tree = scanTree(SERVER);

  it('matches every measured financial writer in server/src, in both directions', () => {
    expect(inventoryViolations(tree, FINANCIAL_WRITERS)).toEqual([]);
  });

  it('records the canonical OMS as the only runtime order/fill/position writer; PostgreSQL covers exit settlement in rehearsal only', () => {
    const unported = Object.entries(FINANCIAL_WRITERS).filter(([, e]) => e.store === 'sqlite' && e.pg === null).map(([f]) => f);
    expect(sorted(unported)).toEqual(['exec/oms.ts']);
    const fillWriters = Object.entries(measureWriters(tree)).filter(([, m]) => m.tables.some(t => t === 'fills' || t === 'positions')).map(([f]) => f);
    expect(fillWriters.filter(f => FINANCIAL_WRITERS[f]?.store === 'sqlite')).toEqual(['exec/oms.ts']);
    expect(sorted(fillWriters)).toEqual(['exec/oms.ts', 'exec/postgresSettlement.ts', 'exec/postgresStopMonitor.ts']);
  });

  it('scans a meaningful tree', () => { expect(tree.size).toBeGreaterThan(100); });
});

describe('F6.01 inventory catches deliberate drift', () => {
  let root = '';
  const tree = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(root, 'case-'));
    for (const [path, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), body); }
    return scanTree(dir);
  };
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'mia-f601-')); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const ledgerModule = { 'portfolio/ledger.ts': `export function ledger() { return 'INSERT INTO ledger_entries(id) VALUES (?)'; }\nexport function appendLedgerEntry() {}` };
  const base: Record<string, WriterEntry> = {
    'portfolio/ledger.ts': { store: 'sqlite', tables: ['ledger_entries'], pg: null, gap: 'F6.02: test' },
  };

  it('accepts a tree that matches its inventory', () => {
    expect(inventoryViolations(tree(ledgerModule), base)).toEqual([]);
  });

  it('rejects an uninventoried direct writer, including quoted and schema-qualified SQL', () => {
    const v = inventoryViolations(tree({ ...ledgerModule, 'bot/sneaky.ts': `export const q = 'UPDATE main."positions" SET qty=?';` }), base);
    expect(v).toEqual(['bot/sneaky.ts writes positions but is not in the financial writer inventory']);
  });

  it('rejects an uninventoried indirect ledger writer through an aliased import', () => {
    const v = inventoryViolations(tree({ ...ledgerModule, 'api/pay.ts': `import { ledger as pay } from '../portfolio/ledger.js'; export const run = () => pay();` }), base);
    expect(v).toEqual(['api/pay.ts writes ledger via ledger but is not in the financial writer inventory']);
  });

  it('ignores SELECT-only access and type-only imports', () => {
    const v = inventoryViolations(tree({ ...ledgerModule,
      'api/read.ts': `import type { ledger } from '../portfolio/ledger.js'; export const q = 'SELECT * FROM orders WHERE id=?';` }), base);
    expect(v).toEqual([]);
  });

  it('rejects stale entries, table mismatches and missing work-package references', () => {
    const v = inventoryViolations(tree(ledgerModule), {
      'portfolio/ledger.ts': { store: 'sqlite', tables: ['ledger_entries', 'fills'], pg: null, gap: 'later' },
      'exec/gone.ts': { store: 'sqlite', tables: ['orders'], pg: null, gap: 'F6.02: gone' },
    });
    expect(v).toEqual([
      'portfolio/ledger.ts writes [ledger_entries] but inventory lists [fills,ledger_entries]',
      'exec/gone.ts is in the inventory but no longer writes a financial table',
      'portfolio/ledger.ts must name its open F6 work package',
    ]);
  });

  it('rejects a PostgreSQL counterpart that does not cover the incumbent tables', () => {
    const files = { ...ledgerModule, 'portfolio/postgresAllocation.ts': `export const q = 'INSERT INTO audit_log(id) VALUES ($1)';` };
    const v = inventoryViolations(tree(files), {
      'portfolio/ledger.ts': { store: 'sqlite', tables: ['ledger_entries'], pg: 'portfolio/postgresAllocation.ts', gap: 'F6.02: x' },
    });
    expect(v).toEqual(['portfolio/ledger.ts counterpart portfolio/postgresAllocation.ts is not an inventoried PostgreSQL writer']);
    const pgFiles = { ...ledgerModule, 'ops/postgresLease.ts': `export const q = 'UPDATE runtime_leases SET epoch=$1';` };
    expect(inventoryViolations(tree(pgFiles), {
      'portfolio/ledger.ts': { store: 'sqlite', tables: ['ledger_entries'], pg: 'ops/postgresLease.ts', gap: 'F6.02: x' },
      'ops/postgresLease.ts': { store: 'postgres', tables: ['runtime_leases'] },
    })).toEqual(['portfolio/ledger.ts counterpart ops/postgresLease.ts does not write [ledger_entries]']);
  });

  it('rejects a runtime module importing a PostgreSQL rehearsal writer', () => {
    const files = { ...ledgerModule,
      'ops/postgresLease.ts': `export const q = 'UPDATE runtime_leases SET epoch=$1';`,
      'bot/bot.ts': `import { q } from '../ops/postgresLease.js'; export const x = q;` };
    const v = inventoryViolations(tree(files), { ...base, 'ops/postgresLease.ts': { store: 'postgres', tables: ['runtime_leases'] } });
    expect(v).toEqual(['bot/bot.ts imports PostgreSQL rehearsal writer ops/postgresLease.ts']);
  });
});
