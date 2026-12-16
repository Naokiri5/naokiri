import { createHash, type Hash } from 'node:crypto';
import { existsSync, lstatSync, linkSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { ensureStorageDirectory, hashPrivateStorageFile, readPrivateStorageFile } from './storagePaths.js';

const sha256 = /^[a-f0-9]{64}$/;
const requiredChecks = ['manifest', 'checksum', 'key', 'decrypt', 'integrity', 'foreign keys', 'schema', 'audit chain', 'decision memory chain'];
export const quoteIdentifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const within = (base: string, path: string) => {
  const rel = relative(base, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};

export interface RestoreMarker {
  schema: number;
  sourceSha256: string;
  sourceDatabaseSha256: string;
  stagedDatabaseSha256: string;
  verification: { name: string; ok: boolean }[];
  productionReady: false;
}
function readMarker(dir: string): RestoreMarker {
  const marker = JSON.parse(readPrivateStorageFile(join(dir, 'restore.json'))) as RestoreMarker;
  if (!marker || marker.productionReady !== false || !Number.isSafeInteger(marker.schema) || marker.schema < 1
      || !sha256.test(marker.sourceSha256) || !sha256.test(marker.sourceDatabaseSha256)
      || marker.sourceDatabaseSha256 !== marker.stagedDatabaseSha256
      || !Array.isArray(marker.verification) || !marker.verification.every(c => c?.ok === true)
      || !requiredChecks.every(name => marker.verification.filter(c => c.name === name).length === 1))
    throw new Error('Incomplete or invalid staged restore marker');
  return marker;
}

export interface Column { name: string; type: string; pk: number; hidden: number }
export interface Table { name: string; type: string; wr: number }
export interface TableInventory {
  name: string;
  kind: 'data' | 'sequence' | 'rebuild-index';
  columns?: { name: string; declaredType: string; primaryKeyOrder: number }[];
  rows?: string;
  dataSha256?: string;
  ordering?: string[];
}
function frame(hash: Hash, tag: string, bytes: Buffer) {
  // Typed, length-prefixed values distinguish NULL, integer, real, text and BLOB.
  hash.update(tag + ':' + bytes.length + ':');
  hash.update(bytes);
}
function hashValue(hash: Hash, value: SQLOutputValue) {
  if (value === null) frame(hash, 'null', Buffer.alloc(0));
  else if (typeof value === 'bigint') frame(hash, 'int', Buffer.from(value.toString()));
  else if (typeof value === 'number') {
    const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); frame(hash, 'real', bytes);
  } else if (typeof value === 'string') frame(hash, 'text', Buffer.from(value));
  else if (value instanceof Uint8Array) frame(hash, 'blob', Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  else throw new Error('Unexpected SQLite storage class');
}
export function snapshotTables(db: DatabaseSync): Table[] {
  return db.prepare("SELECT name,type,wr FROM pragma_table_list WHERE schema='main' AND name NOT IN ('sqlite_schema','sqlite_temp_schema') ORDER BY name COLLATE BINARY").all() as unknown as Table[];
}
export function snapshotSchema(db: DatabaseSync) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name COLLATE BINARY').all();
}
export function tableColumns(db: DatabaseSync, table: string): Column[] {
  return (db.prepare('SELECT name, type, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid').all(table) as unknown as Column[])
    .filter(c => c.hidden !== 1);
}
/** Shared typed encoding for source inventory and destination reconciliation. */
export function createTableDigest(columnNames: string[]) {
  const digest = createHash('sha256');
  frame(digest, 'columns', Buffer.from(JSON.stringify(columnNames)));
  let count = 0n;
  return {
    add(row: Record<string, SQLOutputValue>) {
      frame(digest, 'row', Buffer.alloc(0));
      for (const name of columnNames) hashValue(digest, row[name]);
      count += 1n;
    },
    finish() { return { rows: count.toString(), dataSha256: digest.digest('hex') }; },
  };
}
export function inventoryTable(db: DatabaseSync, table: Table): TableInventory {
  if (table.type === 'virtual' || table.type === 'shadow') return { name: table.name, kind: 'rebuild-index' };
  const columns = tableColumns(db, table.name);
  if (!columns.length) throw new Error('Table inventory lacks columns');
  const pk = columns.filter(c => c.pk > 0).sort((a,b) => a.pk - b.pk).map(c => c.name);
  // A rowid tie-breaker makes nullable/non-unique legacy keys deterministic; rowids are
  // snapshot-local, so a target importer must retain the source ordering for such tables.
  const rowid = ['rowid','_rowid_','oid'].find(alias => !columns.some(c => c.name.toLowerCase() === alias));
  if (!table.wr && !rowid) throw new Error('Cannot determine stable row ordering');
  const ordering = [...pk, ...(!table.wr ? [rowid!] : [])];
  if (!ordering.length) throw new Error('Cannot determine stable row ordering');
  const projection = columns.map(c => quoteIdentifier(c.name)).join(', ');
  const order = ordering.map(name => quoteIdentifier(name) + ' COLLATE BINARY').join(', ');
  const query = db.prepare(`SELECT ${projection} FROM ${quoteIdentifier(table.name)} ORDER BY ${order}`);
  query.setReadBigInts(true);
  const digest = createTableDigest(columns.map(c => c.name));
  for (const row of query.iterate()) digest.add(row);
  return { name: table.name, kind: table.name === 'sqlite_sequence' ? 'sequence' : 'data',
    columns: columns.map(c => ({ name: c.name, declaredType: c.type, primaryKeyOrder: c.pk })),
    ...digest.finish(), ordering };
}

/**
 * Inventory only an isolated, previously authenticated staged snapshot. Never import
 * the live DB or config, start an engine, export row values or create missing storage.
 * This report is migration evidence, not a destination comparison or LIVE certificate.
 */
export function openVerifiedStagedSnapshot(directory: string) {
  if (process.env.MIA_OFFLINE !== '1') throw new Error('Migration inventory requires MIA_OFFLINE=1');
  const requested = resolve(directory);
  if (!lstatSync(requested, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Staged restore directory does not exist');
  const dir = ensureStorageDirectory(requested);
  const active = resolve(process.env.MIA_DATA_DIR || fileURLToPath(new URL('../../../data', import.meta.url)));
  const activePath = existsSync(active) ? realpathSync(active) : active;
  if (within(activePath, dir) || within(dir, activePath)) throw new Error('Migration inventory must be isolated from active data');
  if (process.geteuid && (lstatSync(dir).mode & 0o077) !== 0) throw new Error('Staged restore directory must be private');
  const marker = readMarker(dir);
  const file = join(dir, 'mia.db');
  const checkSnapshot = () => {
    for (const suffix of ['-wal', '-shm', '-journal'])
      if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new Error('Staged database has active SQLite sidecars');
    if (hashPrivateStorageFile(file) !== marker.stagedDatabaseSha256) throw new Error('Staged database checksum does not match restore marker');
  };
  checkSnapshot();
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
    const schema = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version;
    if (schema !== marker.schema) throw new Error('Staged schema version does not match restore marker');
    return { dir, db, marker, checkSnapshot };
  } catch (error) { db.close(); throw error; }
}

export function writeMigrationInventory(directory: string) {
  const { dir, db, marker, checkSnapshot } = openVerifiedStagedSnapshot(directory);
  const target = join(dir, 'inventory.json');
  let tables: TableInventory[];
  let schemaSha256: string;
  try {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('Migration inventory already exists');
    schemaSha256 = createHash('sha256').update(JSON.stringify(snapshotSchema(db))).digest('hex');
    tables = snapshotTables(db).map(table => inventoryTable(db, table));
  } finally { db.close(); }
  checkSnapshot();
  const report = { format: 'mia-migration-inventory-v1', schema: marker.schema, sourceSha256: marker.sourceSha256,
    databaseSha256: marker.stagedDatabaseSha256, schemaSha256, tables, productionReady: false,
    destinationVerified: false, evidenceKeyVerified: false };
  // Publish once, without overwriting a prior result or exposing private report data.
  const staging = mkdtempSync(join(dir, '.inventory-'));
  try {
    const pending = join(staging, 'inventory.json');
    writeFileSync(pending, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    linkSync(pending, target);
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return report;
}
