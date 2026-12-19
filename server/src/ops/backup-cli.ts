/**
 * Backup command line (works while the server runs: the snapshot is a consistent read).
 *   create             write a backup to MIA_BACKUP_DIR (default <data>/backups), verify it, prune to MIA_BACKUP_KEEP
 *   verify <file>      restore check of one backup file (exit 1 if any check fails)
 *   stage <file> <new-directory>  isolated encrypted restore rehearsal (offline only)
 *   inventory <staged-directory>  write a private row/schema inventory without opening runtime storage
 *   import-postgres <staged-directory> <mia_rehearsal_name> [--dry-run]  isolated PostgreSQL import and reconciliation
 *   integrity-postgres <mia_rehearsal_name>                   takeover integrity checks on an imported schema (read only)
 *   compare-postgres <staged-directory> <mia_rehearsal_name> [--final]  the staged SQLite copy and the schema, side by side (read only);
 *                      --final also fails while the book is not flat and settled (cutover copy)
 *   rehearse-engine <mia_rehearsal_name>                      one offline engine tick on the schema; books nothing
 *   list               list complete backups, newest first
 * Online and production backups require MIA_BACKUP_KEY in the environment.
 */
import { existsSync } from 'node:fs';
import type { VerifyResult } from './backup.js';

const [cmd, arg, destination, ...extra] = process.argv.slice(2);
function print(v: VerifyResult) {
  for (const c of v.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
  console.log(v.ok ? `Restore check passed: ${v.file}` : `Restore check FAILED: ${v.file}`);
}
let closeDb: (() => void) | undefined;
try {
  if (cmd === 'inventory') {
    if (!arg || destination || extra.length) throw new Error('usage: backup inventory <staged-directory>');
    const { writeMigrationInventory } = await import('./migrationInventory.js');
    const report = writeMigrationInventory(arg);
    console.log(`Migration inventory created: schema v${report.schema}, ${report.tables.length} catalogued tables. Destination and production readiness are NOT certified.`);
  } else if (cmd === 'import-postgres') {
    if (!arg || !destination || extra.length > 1 || (extra.length === 1 && extra[0] !== '--dry-run'))
      throw new Error('usage: backup import-postgres <staged-directory> <mia_rehearsal_name> [--dry-run]');
    const { migrateToPostgres } = await import('./postgresMigrationCli.js');
    const report = await migrateToPostgres(arg,destination,{ dryRun: extra[0] === '--dry-run' });
    console.log(report.persisted
      ? `PostgreSQL import verified and persisted: ${report.verifiedTables.length} tables. Production runtime is NOT activated.`
      : `PostgreSQL dry run verified and rolled back: ${report.verifiedTables.length} tables. Nothing persisted; production runtime is NOT activated.`);
  } else if (cmd === 'integrity-postgres' || cmd === 'compare-postgres' || cmd === 'rehearse-engine') {
    const schema = cmd === 'compare-postgres' ? destination : arg;
    const staged = cmd === 'compare-postgres' ? arg : undefined;
    const final = cmd === 'compare-postgres' && extra.length === 1 && extra[0] === '--final';
    if (!schema || (extra.length && !final) || (cmd !== 'compare-postgres' && destination))
      throw new Error(`usage: backup ${cmd} ${cmd === 'compare-postgres' ? '<staged-directory> ' : ''}<mia_rehearsal_name>${cmd === 'compare-postgres' ? ' [--final]' : ''}`);
    const { withMigrationDatabase } = await import('./postgresMigrationCli.js');
    const { PostgresRehearsalSession } = await import('./postgresRehearsalSession.js');
    const tools = await import('./postgresRehearsalTools.js');
    // Open (and checksum) the staged copy before connecting, so a bad directory fails without touching PostgreSQL.
    const snapshot = staged ? (await import('./migrationInventory.js')).openVerifiedStagedSnapshot(staged) : undefined;
    try {
      const ok = await withMigrationDatabase(`mia-rehearsal-${cmd}`, async query => {
        const session = new PostgresRehearsalSession(query, schema);
        if (cmd === 'integrity-postgres') {
          const result = await tools.rehearsalIntegrity(session);
          for (const c of result.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
          console.log(result.ok ? `Integrity checks passed on ${schema}.` : `Integrity checks FAILED on ${schema}.`);
          return result.ok;
        }
        if (cmd === 'compare-postgres') {
          const report = await tools.compareStores(snapshot!.db, snapshot!.marker.schema, session);
          for (const d of report.differences) console.log(`  ✗ ${d.field}: sqlite=${String(d.sqlite)} postgres=${String(d.postgres)}`);
          for (const t of report.tablesDiffering) console.log(`  ✗ table ${t}: rows or content differ`);
          for (const b of report.cutoverBlockers) console.log(`  ${final ? '✗' : '!'} not ready to switch: ${b}`);
          console.log(`  tables compared by content: ${report.tablesCompared}`);
          console.log(`  rows: ${Object.entries(report.postgres.rows).map(([t, n]) => `${t}=${n}`).join(' ')}`);
          console.log(`  paper cash units: ${report.postgres.cashUnits}; last audit hash: ${report.postgres.lastAuditHash ?? 'none'}`);
          console.log(report.equal ? `Stores match (${schema}).` : `Stores DIFFER: ${report.differences.length} field(s), ${report.tablesDiffering.length} table(s).`);
          if (final && report.cutoverBlockers.length) console.log('Not a cutover copy: the book is not flat and settled.');
          return report.equal && (!final || report.cutoverBlockers.length === 0);
        }
        const report = await tools.rehearseEngine(session);
        for (const lane of report.tick.lanes) console.log(`  ${lane.status === 'FAILED' ? '✗' : '·'} ${lane.lane}: ${lane.status}${lane.reason ? ` (${lane.reason})` : ''}`);
        for (const problem of report.problems) console.log(`  ✗ ${problem}`);
        console.log(report.ok ? `Engine rehearsal passed on ${schema}; lease released, nothing booked.` : `Engine rehearsal FAILED on ${schema}${report.leaseReleased ? '' : ' (lease NOT released; it expires after its TTL)'}.`);
        return report.ok;
      });
      process.exitCode = ok ? 0 : 1;
    } finally { snapshot?.db.close(); }
  } else {
    // Reject invalid staging calls before importing modules that initialize runtime storage.
    const evidence = process.env.MIA_EVIDENCE_KEY;
    if (cmd === 'stage') {
      if (process.env.MIA_OFFLINE !== '1') throw new Error('Staged restore requires MIA_OFFLINE=1');
      if (process.env.MIA_DATA_DIR && !existsSync(process.env.MIA_DATA_DIR))
        throw new Error('Configured MIA_DATA_DIR does not exist; use an existing source directory or unset it for isolated staging.');
      if (!arg || !destination || extra.length) throw new Error('usage: backup stage <file> <new-directory>');
      if (!process.env.MIA_BACKUP_KEY || !evidence || !/^[0-9a-fA-F]{64,}$/.test(evidence) || evidence.length % 2)
        throw new Error('Set the original MIA_BACKUP_KEY and MIA_EVIDENCE_KEY through a private environment before staging.');
    }
    const { backupKey, createVerifiedBackup, listBackups, pruneBackups, stageBackupRestore, verifyBackup } = await import('./backup.js');
    ({ closeDb } = await import('../db/db.js'));
    if (cmd === 'create') {
      const { manifest, verification } = createVerifiedBackup(); print(verification);
      const removed = pruneBackups(undefined, undefined, manifest.createdAt); if (removed.length) console.log(`Pruned ${removed.length} old backup(s).`);
    } else if (cmd === 'verify' && arg) { const v = verifyBackup(arg); print(v); process.exitCode = v.ok ? 0 : 1; }
    else if (cmd === 'stage' && arg && destination && extra.length === 0) {
      const key = backupKey();
      if (!key || !evidence)
        throw new Error('Set the original MIA_BACKUP_KEY and MIA_EVIDENCE_KEY through a private environment before staging.');
      const manifest = stageBackupRestore(arg, destination, key, Buffer.from(evidence, 'hex'));
      console.log(`Staged verified snapshot schema v${manifest.schema} in a new isolated directory. Production readiness is NOT certified.`);
    }
    else if (cmd === 'list') { for (const m of listBackups()) console.log(`${new Date(m.createdAt).toISOString()}  ${m.file}  ${m.bytes} bytes  schema v${m.schema}${m.encrypted ? '  encrypted' : ''}`); }
    else { console.error('usage: backup create | verify <file> | stage <file> <new-directory> | inventory <staged-directory> | import-postgres <staged-directory> <mia_rehearsal_name> [--dry-run] | integrity-postgres <mia_rehearsal_name> | compare-postgres <staged-directory> <mia_rehearsal_name> [--final] | rehearse-engine <mia_rehearsal_name> | list'); process.exitCode = 2; }
  }
} catch (e: any) { console.error(`✖ ${e?.message ?? e}`); process.exitCode = 1; }
finally { closeDb?.(); }
