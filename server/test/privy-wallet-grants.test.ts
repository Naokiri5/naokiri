import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../../scripts/${name}`, import.meta.url), 'utf8');
const body = (sql: string) => sql.split('\n').filter(line => !line.startsWith('--')).join('\n');

describe('wallet deployment grants', () => {
  it('match the reviewed preview grants exactly apart from schema, role and policy names', () => {
    const preview = body(read('privy-wallet-preview-grants.sql'));
    const production = body(read('privy-wallet-production-grants.sql'));
    expect(production).toBe(preview.replaceAll('mia_rehearsal_wallet_access', 'mia_rehearsal_wallet_production')
      .replaceAll('mia_wallet_preview', 'mia_wallet_production').replaceAll('wallet_preview_', 'wallet_production_'));
    expect(production).not.toMatch(/preview|wallet_access/);
  });

  it('scopes the Privy One preview to the same privileges in its own schema and role', () => {
    const preview = body(read('privy-wallet-preview-grants.sql'));
    const privyOne = body(read('privy-one-preview-grants.sql'));
    expect(privyOne).toBe(preview.replaceAll('mia_rehearsal_wallet_access', 'mia_rehearsal_privy_one_preview')
      .replaceAll('mia_wallet_preview', 'mia_wallet_privy_one_preview').replaceAll('wallet_preview_', 'privy_one_preview_'));
    expect(privyOne).not.toMatch(/mia_wallet_preview|wallet_access|production/);
  });
});
