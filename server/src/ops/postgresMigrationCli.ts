import pg from 'pg';
import { importPostgresSnapshot, type PostgresMigrationOptions } from './postgresMigration.js';

export async function migrateToPostgres(directory: string, schema: string, options: PostgresMigrationOptions = {}) {
  const raw = process.env.MIA_POSTGRES_MIGRATION_URL;
  if (!raw || process.env.MIA_OFFLINE !== '1') throw new Error('Offline import requires a dedicated MIA_POSTGRES_MIGRATION_URL');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid dedicated migration URL'); }
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname.slice(1))
    throw new Error('Invalid dedicated migration URL');
  for (const key of url.searchParams.keys()) {
    if (!['sslmode','application_name'].includes(key)) throw new Error('Unsupported migration connection option');
  }
  // Do not let URL options weaken TLS or redirect the transaction search path.
  if (url.searchParams.has('sslmode') && !['require','verify-ca','verify-full'].includes(url.searchParams.get('sslmode')!))
    throw new Error('Migration requires verified TLS');
  url.searchParams.delete('sslmode');
  const client = new pg.Client({connectionString:url.toString(),ssl:{rejectUnauthorized:true},
    connectionTimeoutMillis:10000,statement_timeout:120000,application_name:'mia-offline-migration'});
  try {
    await client.connect();
  } catch { throw new Error('Cannot connect to the dedicated migration database with verified TLS'); }
  try {
    return await importPostgresSnapshot(directory,schema,async(sql,params=[]) => (await client.query(sql,params)).rows, options);
  } finally { await client.end(); }
}
