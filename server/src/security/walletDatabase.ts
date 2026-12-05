import pg from 'pg';
import type { PgQuery } from '../ops/postgresMigration.js';

type DatabaseCause = 'connect_timeout' | 'connect_network' | 'connect_auth' | 'connect_tls' | 'database_rejected' | 'database_unknown';
type DatabaseStage = 'connect' | 'begin' | 'query' | 'commit' | 'rollback' | 'close';
export type WalletDatabaseEvent = {
  stage: DatabaseStage; outcome: 'connect_retry' | 'close_failed'; cause: DatabaseCause; attempt: number;
};
export type WalletDatabaseReport = (event: WalletDatabaseEvent) => void;

/** Carries only a fixed category across the HTTP boundary, never driver messages or connection details. */
export class WalletDatabaseFailure extends Error {
  constructor(public readonly stage: DatabaseStage, public readonly category: DatabaseCause) {
    super('Wallet database dependency unavailable');
  }
}

function databaseCause(error: unknown): DatabaseCause {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  // pg.Client emits this exact message when its connectionTimeoutMillis timer expires.
  if (code === 'ETIMEDOUT' || (error instanceof Error && error.message === 'timeout expired')) return 'connect_timeout';
  if (code === 'ECONNRESET' || code === 'EAI_AGAIN') return 'connect_network';
  if (code === '28P01' || code === '28000') return 'connect_auth';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || code === 'CERT_HAS_EXPIRED' ||
      code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
      code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY') return 'connect_tls';
  if (code === '42501' || code === '42P01' || code === '53300' || code === '57P03' || code === '57014') return 'database_rejected';
  return 'database_unknown';
}

/**
 * Retry only a failed connection, before any SQL can run. Once work begins, its outcome must never be replayed:
 * a disconnected COMMIT may already have issued a session or revoked one. Keep both attempts and backoff bounded.
 */
export async function withWalletDatabase<T>(
  config: { connectionString: string; applicationName: string }, work: (query: PgQuery) => Promise<T>,
  report?: WalletDatabaseReport,
): Promise<T> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const db = new pg.Client({ connectionString: config.connectionString, connectionTimeoutMillis: 3500,
      statement_timeout: 10_000, application_name: config.applicationName });
    let connectionError: Error | undefined;
    db.on('error', error => { connectionError = error; });
    try {
      await db.connect();
    } catch (error) {
      const failure = new WalletDatabaseFailure('connect', databaseCause(error));
      let closed = true;
      try { await db.end(); }
      catch (closeError) {
        closed = false;
        report?.({ stage: 'close', outcome: 'close_failed', cause: databaseCause(closeError), attempt });
      }
      if (closed && attempt === 1 && (failure.category === 'connect_timeout' || failure.category === 'connect_network')) {
        report?.({ stage: 'connect', outcome: 'connect_retry', cause: failure.category, attempt });
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      throw failure;
    }

    let queryFailure: WalletDatabaseFailure | undefined;
    let workFailed = false;
    const query: PgQuery = async (sql, params = []) => {
      try {
        if (connectionError) throw connectionError;
        return (await db.query(sql, params)).rows;
      } catch (error) {
        const stage = sql === 'BEGIN' ? 'begin' : sql === 'COMMIT' ? 'commit' : sql === 'ROLLBACK' ? 'rollback' : 'query';
        queryFailure = new WalletDatabaseFailure(stage, databaseCause(error));
        throw queryFailure;
      }
    };
    try {
      return await work(query);
    } catch (error) {
      workFailed = true;
      // The transaction guard deliberately replaces uncertain BEGIN/COMMIT errors. Retain their safe category.
      throw queryFailure ?? error;
    } finally {
      try { await db.end(); }
      catch (error) {
        if (!workFailed) throw new WalletDatabaseFailure('close', databaseCause(error));
        report?.({ stage: 'close', outcome: 'close_failed', cause: databaseCause(error), attempt });
      }
    }
  }
  throw new WalletDatabaseFailure('connect', 'database_unknown');
}
