/**
 * Backup command line (works while the server runs: the snapshot is a consistent read).
 *   create             write a backup to MIA_BACKUP_DIR (default <data>/backups), verify it, prune to MIA_BACKUP_KEEP
 *   verify <file>      restore check of one backup file (exit 1 if any check fails)
 *   stage <file> <new-directory>  isolated encrypted restore rehearsal (offline only)
 *   inventory <staged-directory>  write a private row/schema inventory without opening runtime storage
 *   import-postgres <staged-directory> <mia_rehearsal_name> [--dry-run]  isolated PostgreSQL import and reconciliation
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
    else { console.error('usage: backup create | verify <file> | stage <file> <new-directory> | inventory <staged-directory> | import-postgres <staged-directory> <mia_rehearsal_name> [--dry-run] | list'); process.exitCode = 2; }
  }
} catch (e: any) { console.error(`✖ ${e?.message ?? e}`); process.exitCode = 1; }
finally { closeDb?.(); }
