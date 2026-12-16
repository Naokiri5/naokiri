#!/usr/bin/env node
// Checks every package version pinned in package-lock.json against the OSV vulnerability database (api.osv.dev).
// Complements `npm audit` (GitHub advisories only) with OSV, including malicious-package (MAL-) reports.
// Fails on HIGH or CRITICAL advisories, on any malicious-package report, and when OSV cannot be reached:
// a scan that could not run is not a clean scan. Lower severities are listed but do not fail.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OSV = 'https://api.osv.dev/v1';
const BATCH = 1000;
const BLOCKING = new Set(['HIGH', 'CRITICAL']);

/** Unique npm name@version pairs from a lockfile v2/v3, skipping workspace links. */
export function lockPackages(lock) {
  const seen = new Map();
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const at = path.lastIndexOf('node_modules/');
    if (at < 0 || entry.link || typeof entry.version !== 'string') continue;
    const name = path.slice(at + 'node_modules/'.length);
    seen.set(`${name}@${entry.version}`, { name, version: entry.version });
  }
  return [...seen.values()].sort((a, b) => (a.name + a.version).localeCompare(b.name + b.version));
}

/** Severity label of one OSV record; MAL- reports are always blocking. */
export function classify(vuln) {
  if (String(vuln.id).startsWith('MAL-')) return 'MALICIOUS';
  const label = String(vuln.database_specific?.severity ?? '').toUpperCase();
  return label === 'MODERATE' ? 'MEDIUM' : (label || 'UNKNOWN');
}

export function isBlocking(severity) {
  return severity === 'MALICIOUS' || BLOCKING.has(severity);
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`OSV ${res.status} for ${url}`);
  return res.json();
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`OSV ${res.status} for ${url}`);
  return res.json();
}

async function main() {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const packages = lockPackages(lock);
  const hits = new Map(); // vuln id -> affected name@version list
  for (let i = 0; i < packages.length; i += BATCH) {
    const chunk = packages.slice(i, i + BATCH);
    const { results } = await post(`${OSV}/querybatch`, { queries: chunk.map(p => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })) });
    if (!Array.isArray(results) || results.length !== chunk.length) throw new Error('OSV returned an incomplete batch');
    results.forEach((r, j) => {
      if (r.next_page_token) throw new Error(`OSV paginated results for ${chunk[j].name}; refusing a partial scan`);
      for (const v of r.vulns ?? []) hits.set(v.id, [...(hits.get(v.id) ?? []), `${chunk[j].name}@${chunk[j].version}`]);
    });
  }
  const rows = [];
  for (const [id, affected] of hits) rows.push({ id, severity: classify(await get(`${OSV}/vulns/${encodeURIComponent(id)}`)), affected });
  rows.sort((a, b) => Number(isBlocking(b.severity)) - Number(isBlocking(a.severity)) || a.id.localeCompare(b.id));
  for (const r of rows) console.log(`${isBlocking(r.severity) ? 'BLOCK' : 'note '} ${r.severity.padEnd(9)} ${r.id}  ${r.affected.join(', ')}`);
  const blocking = rows.filter(r => isBlocking(r.severity));
  if (blocking.length) {
    console.error(`OSV scan failed: ${blocking.length} high, critical or malicious finding(s) in ${packages.length} packages.`);
    process.exit(1);
  }
  console.log(`OSV scan clean of high/critical/malicious findings (${packages.length} packages, ${rows.length} lower-severity note(s)).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`OSV scan could not complete: ${error.message}`); process.exit(1); });
}
