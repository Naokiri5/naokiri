import { z } from 'zod';
import { sha256 } from '../core/util.js';
import type { PgQuery } from '../ops/postgresMigration.js';
import { researchSnapshotSchema, type ResearchSnapshot } from './snapshot.js';

/**
 * Append-only research snapshot store on the free PostgreSQL tier. It lives in its own schema and holds
 * evidence only: no session, order, ledger or credential data.
 */
export const RESEARCH_SCHEMA = 'mia_research';
export const RESEARCH_APPLICATION_NAME = 'mia_research_snapshots';
export const RESEARCH_RETENTION_MS = 7 * 24 * 60 * 60_000;

export type ResearchDatabase = { connectionString: string; applicationName: string };

/**
 * Accept only a TLS-verified Neon connection string. Connection-string overrides of TLS verification are discarded,
 * and any other host is refused so a mistyped value can never send the snapshot elsewhere.
 */
/** The research store must use its own least-privilege role, never the database owner or the identity store's role. */
export const RESEARCH_DATABASE_ROLE = 'mia_research';

export function researchDatabase(raw: string | undefined): ResearchDatabase | null {
  const url = URL.parse(raw?.trim() ?? '');
  if (!url || url.protocol !== 'postgresql:' || url.username !== RESEARCH_DATABASE_ROLE || !url.password || !url.hostname.endsWith('.neon.tech') ||
      url.pathname.length < 2) return null;
  url.search = '';
  url.searchParams.set('sslmode', 'verify-full');
  return { connectionString: url.href, applicationName: RESEARCH_APPLICATION_NAME };
}

export interface StoredResearchSnapshot { id: string; capturedAt: Date; snapshot: ResearchSnapshot }

const row = z.object({ id: z.union([z.string(), z.number()]).transform(String), captured_at: z.date(), payload: z.unknown() });

export class PostgresResearchStore {
  constructor(private readonly query: PgQuery) {}

  /** Idempotent: safe to run on every scheduled pass. */
  async bootstrap(): Promise<void> {
    // PostgreSQL checks database CREATE before IF NOT EXISTS. The hosted role
    // owns a pre-provisioned schema and needs no database-wide CREATE grant.
    const [schema] = await this.query('SELECT to_regnamespace($1) IS NULL AS missing', [RESEARCH_SCHEMA]);
    if (schema.missing === true) await this.query(`CREATE SCHEMA IF NOT EXISTS ${RESEARCH_SCHEMA}`);
    await this.query(`CREATE TABLE IF NOT EXISTS ${RESEARCH_SCHEMA}.snapshots (
      id bigserial PRIMARY KEY,
      captured_at timestamptz NOT NULL,
      schema_version text NOT NULL,
      payload jsonb NOT NULL,
      payload_sha256 text NOT NULL
    )`);
    await this.query(`CREATE INDEX IF NOT EXISTS snapshots_captured_at_idx ON ${RESEARCH_SCHEMA}.snapshots (captured_at DESC)`);
  }

  async append(snapshot: ResearchSnapshot): Promise<string> {
    const valid = researchSnapshotSchema.parse(snapshot);
    const payload = JSON.stringify(valid);
    const rows = await this.query(
      `INSERT INTO ${RESEARCH_SCHEMA}.snapshots (captured_at, schema_version, payload, payload_sha256)
       VALUES ($1, $2, $3::jsonb, $4) RETURNING id`,
      [valid.capturedAt, valid.schemaVersion, payload, sha256(payload)]);
    return String((rows[0] as { id: string | number }).id);
  }

  /** Newest snapshot, re-validated on read; a row that no longer satisfies the schema is an error, not data. */
  async latest(): Promise<StoredResearchSnapshot | null> {
    const rows = await this.query(
      `SELECT id, captured_at, payload FROM ${RESEARCH_SCHEMA}.snapshots ORDER BY captured_at DESC, id DESC LIMIT 1`);
    if (!rows.length) return null;
    const stored = row.parse(rows[0]);
    return { id: stored.id, capturedAt: stored.captured_at, snapshot: researchSnapshotSchema.parse(stored.payload) };
  }

  /**
   * Delete rows older than the retention window. The row latest() returns (newest capture, not newest insert) is always
   * kept, so a late-arriving older snapshot can never cause the current one to be pruned. Returns the deleted count.
   */
  async prune(now: number, keepMs = RESEARCH_RETENTION_MS): Promise<number> {
    const rows = await this.query(
      `WITH removed AS (
         DELETE FROM ${RESEARCH_SCHEMA}.snapshots
         WHERE captured_at < $1
           AND id <> (SELECT id FROM ${RESEARCH_SCHEMA}.snapshots ORDER BY captured_at DESC, id DESC LIMIT 1)
         RETURNING 1)
       SELECT count(*)::int AS removed FROM removed`,
      [new Date(now - keepMs).toISOString()]);
    return Number((rows[0] as { removed: number | string }).removed);
  }
}
