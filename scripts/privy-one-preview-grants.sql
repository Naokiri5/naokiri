-- Apply as the owner of the isolated Privy One rehearsal schema after provisioning its login role.
-- The privileges match privy-wallet-preview-grants.sql. The schema, role and policies are separate.
BEGIN;

REVOKE ALL ON SCHEMA mia_rehearsal_privy_one_preview FROM PUBLIC;
GRANT USAGE ON SCHEMA mia_rehearsal_privy_one_preview TO mia_wallet_privy_one_preview;

GRANT SELECT (key, value), INSERT (key, value, updated_at), UPDATE (value, updated_at)
ON mia_rehearsal_privy_one_preview.settings TO mia_wallet_privy_one_preview;
ALTER TABLE mia_rehearsal_privy_one_preview.settings ENABLE ROW LEVEL SECURITY;
-- The owner binding (privy_link) and the operator's one-time MFA setup code (privy_mfa_enroll_v1) can be read and
-- locked but never created; the setup code may only be overwritten (marked consumed). The runtime owns its own
-- throttle and authenticator rows.
DROP POLICY IF EXISTS privy_one_preview_settings_read ON mia_rehearsal_privy_one_preview.settings;
CREATE POLICY privy_one_preview_settings_read ON mia_rehearsal_privy_one_preview.settings
  FOR SELECT TO mia_wallet_privy_one_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1',
    'privy_mfa_v1', 'privy_mfa_throttle_v1', 'privy_mfa_enroll_v1'));
DROP POLICY IF EXISTS privy_one_preview_settings_insert ON mia_rehearsal_privy_one_preview.settings;
CREATE POLICY privy_one_preview_settings_insert ON mia_rehearsal_privy_one_preview.settings
  FOR INSERT TO mia_wallet_privy_one_preview WITH CHECK (key IN ('privy_auth_throttle_v1', 'privy_mfa_v1', 'privy_mfa_throttle_v1'));
DROP POLICY IF EXISTS privy_one_preview_settings_update ON mia_rehearsal_privy_one_preview.settings;
CREATE POLICY privy_one_preview_settings_update ON mia_rehearsal_privy_one_preview.settings
  FOR UPDATE TO mia_wallet_privy_one_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1',
    'privy_mfa_v1', 'privy_mfa_throttle_v1', 'privy_mfa_enroll_v1'))
  WITH CHECK (key IN ('privy_auth_throttle_v1', 'privy_mfa_v1', 'privy_mfa_throttle_v1')
    OR (key = 'privy_mfa_enroll_v1' AND value LIKE '{"consumedAt":%'));

GRANT SELECT (token_hash, expires_at), INSERT (token_hash, created_at, expires_at), DELETE
ON mia_rehearsal_privy_one_preview.sessions TO mia_wallet_privy_one_preview;

GRANT SELECT (id, hash), INSERT (ts, actor, action, detail, prev_hash, hash), UPDATE
ON mia_rehearsal_privy_one_preview.audit_log TO mia_wallet_privy_one_preview;
GRANT USAGE ON SEQUENCE mia_rehearsal_privy_one_preview.audit_log_id_seq TO mia_wallet_privy_one_preview;
ALTER TABLE mia_rehearsal_privy_one_preview.audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS privy_one_preview_audit_read ON mia_rehearsal_privy_one_preview.audit_log;
CREATE POLICY privy_one_preview_audit_read ON mia_rehearsal_privy_one_preview.audit_log
  FOR SELECT TO mia_wallet_privy_one_preview USING (true);
DROP POLICY IF EXISTS privy_one_preview_audit_append ON mia_rehearsal_privy_one_preview.audit_log;
CREATE POLICY privy_one_preview_audit_append ON mia_rehearsal_privy_one_preview.audit_log
  FOR INSERT TO mia_wallet_privy_one_preview WITH CHECK (
    (actor = 'owner' AND action IN ('auth.login', 'auth.mfa.enroll.begin', 'auth.mfa.enrolled', 'auth.mfa.verified'))
    OR (actor = 'anonymous' AND action IN ('auth.login.failed', 'auth.mfa.failed'))
  );

COMMIT;
