-- Apply as the owner of the isolated Privy One rehearsal schema after provisioning its login role.
-- The privileges match privy-wallet-preview-grants.sql. The schema, role and policies are separate.
BEGIN;

REVOKE ALL ON SCHEMA mia_rehearsal_privy_one_preview FROM PUBLIC;
GRANT USAGE ON SCHEMA mia_rehearsal_privy_one_preview TO mia_wallet_privy_one_preview;

GRANT SELECT (key, value), INSERT (key, value, updated_at), UPDATE (value, updated_at)
ON mia_rehearsal_privy_one_preview.settings TO mia_wallet_privy_one_preview;
ALTER TABLE mia_rehearsal_privy_one_preview.settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY privy_one_preview_settings_read ON mia_rehearsal_privy_one_preview.settings
  FOR SELECT TO mia_wallet_privy_one_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1'));
CREATE POLICY privy_one_preview_settings_insert ON mia_rehearsal_privy_one_preview.settings
  FOR INSERT TO mia_wallet_privy_one_preview WITH CHECK (key = 'privy_auth_throttle_v1');
CREATE POLICY privy_one_preview_settings_update ON mia_rehearsal_privy_one_preview.settings
  FOR UPDATE TO mia_wallet_privy_one_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1'))
  WITH CHECK (key = 'privy_auth_throttle_v1');

GRANT SELECT (token_hash, expires_at), INSERT (token_hash, created_at, expires_at), DELETE
ON mia_rehearsal_privy_one_preview.sessions TO mia_wallet_privy_one_preview;

GRANT SELECT (id, hash), INSERT (ts, actor, action, detail, prev_hash, hash), UPDATE
ON mia_rehearsal_privy_one_preview.audit_log TO mia_wallet_privy_one_preview;
GRANT USAGE ON SEQUENCE mia_rehearsal_privy_one_preview.audit_log_id_seq TO mia_wallet_privy_one_preview;
ALTER TABLE mia_rehearsal_privy_one_preview.audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY privy_one_preview_audit_read ON mia_rehearsal_privy_one_preview.audit_log
  FOR SELECT TO mia_wallet_privy_one_preview USING (true);
CREATE POLICY privy_one_preview_audit_append ON mia_rehearsal_privy_one_preview.audit_log
  FOR INSERT TO mia_wallet_privy_one_preview WITH CHECK (
    (actor = 'owner' AND action = 'auth.login') OR (actor = 'anonymous' AND action = 'auth.login.failed')
  );

COMMIT;
