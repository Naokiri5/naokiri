/** Incumbent SQLite reader for the account protection facts (BrainOS G2). */
import { all, get } from '../db/db.js';
import { accountProtectionFacts, accountProtectionParams, accountProtectionQueries, type AccountProtectionArgs, type AccountProtectionFacts } from './accountProtectionContract.js';

const Q = accountProtectionQueries('sqlite');

export function readAccountProtectionSqlite(args: AccountProtectionArgs): AccountProtectionFacts {
  const p = accountProtectionParams(args);
  return accountProtectionFacts({
    control: get<{ value: unknown }>(Q.control, ...p.control),
    unresolved: get<{ count: unknown }>(Q.unresolved, ...p.unresolved),
    incident: get<{ id: unknown }>(Q.incident, ...p.incident),
    unprotected: all<{ id: unknown }>(Q.unprotected, ...p.unprotected),
  });
}
