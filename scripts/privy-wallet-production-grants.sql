-- Apply as the owner of the production wallet identity schema (mia_rehearsal_wallet_production) after provisioning its login role.
-- Generated from privy-wallet-preview-grants.sql with only schema, role and policy names changed;
-- server/test/privy-wallet-grants.test.ts keeps the two files identical in every other respect.
-- The wallet runtime can lock the owner row and append audit entries. RLS restricts the corresponding writes.
BEGIN;

REVOKE ALL ON SCHEMA mia_rehearsal_wallet_production FROM PUBLIC;
GRANT USAGE ON SCHEMA mia_rehearsal_wallet_production TO mia_wallet_production;

GRANT SELECT (key, value), INSERT (key, value, updated_at), UPDATE (value, updated_at)
ON mia_rehearsal_wallet_production.settings TO mia_wallet_production;
ALTER TABLE mia_rehearsal_wallet_production.settings ENABLE ROW LEVEL SECURITY;
-- The owner binding (privy_link) and the operator's one-time MFA setup code (privy_mfa_enroll_v1) can be read and
-- locked but never created; the setup code may only be overwritten (marked consumed). The runtime owns its own
-- throttle and authenticator rows.
DROP POLICY IF EXISTS wallet_production_settings_read ON mia_rehearsal_wallet_production.settings;
CREATE POLICY wallet_production_settings_read ON mia_rehearsal_wallet_production.settings
  FOR SELECT TO mia_wallet_production USING (key IN ('privy_link', 'privy_auth_throttle_v1',
    'privy_mfa_v1', 'privy_mfa_throttle_v1', 'privy_mfa_enroll_v1'));
DROP POLICY IF EXISTS wallet_production_settings_insert ON mia_rehearsal_wallet_production.settings;
CREATE POLICY wallet_production_settings_insert ON mia_rehearsal_wallet_production.settings
  FOR INSERT TO mia_wallet_production WITH CHECK (key IN ('privy_auth_throttle_v1', 'privy_mfa_v1', 'privy_mfa_throttle_v1'));
DROP POLICY IF EXISTS wallet_production_settings_update ON mia_rehearsal_wallet_production.settings;
CREATE POLICY wallet_production_settings_update ON mia_rehearsal_wallet_production.settings
  FOR UPDATE TO mia_wallet_production USING (key IN ('privy_link', 'privy_auth_throttle_v1',
    'privy_mfa_v1', 'privy_mfa_throttle_v1', 'privy_mfa_enroll_v1'))
  WITH CHECK (key IN ('privy_auth_throttle_v1', 'privy_mfa_v1', 'privy_mfa_throttle_v1')
    OR (key = 'privy_mfa_enroll_v1' AND value LIKE '{"consumedAt":%'));

GRANT SELECT (token_hash, expires_at), INSERT (token_hash, created_at, expires_at), DELETE
ON mia_rehearsal_wallet_production.sessions TO mia_wallet_production;

GRANT SELECT (id, hash), INSERT (ts, actor, action, detail, prev_hash, hash), UPDATE
ON mia_rehearsal_wallet_production.audit_log TO mia_wallet_production;
GRANT USAGE ON SEQUENCE mia_rehearsal_wallet_production.audit_log_id_seq TO mia_wallet_production;
ALTER TABLE mia_rehearsal_wallet_production.audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS wallet_production_audit_read ON mia_rehearsal_wallet_production.audit_log;
CREATE POLICY wallet_production_audit_read ON mia_rehearsal_wallet_production.audit_log
  FOR SELECT TO mia_wallet_production USING (true);
DROP POLICY IF EXISTS wallet_production_audit_append ON mia_rehearsal_wallet_production.audit_log;
CREATE POLICY wallet_production_audit_append ON mia_rehearsal_wallet_production.audit_log
  FOR INSERT TO mia_wallet_production WITH CHECK (
    (actor = 'owner' AND action IN ('auth.login', 'auth.mfa.enroll.begin', 'auth.mfa.enrolled', 'auth.mfa.verified'))
    OR (actor = 'anonymous' AND action IN ('auth.login.failed', 'auth.mfa.failed'))
  );

COMMIT;
