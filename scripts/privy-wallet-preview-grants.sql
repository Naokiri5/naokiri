-- Apply as the owner of an isolated canonical rehearsal schema after provisioning its login role.
-- The wallet runtime can lock the owner row and append audit entries. RLS restricts the corresponding writes.
BEGIN;

REVOKE ALL ON SCHEMA mia_rehearsal_wallet_access FROM PUBLIC;
GRANT USAGE ON SCHEMA mia_rehearsal_wallet_access TO mia_wallet_preview;

GRANT SELECT (key, value), INSERT (key, value, updated_at), UPDATE (value, updated_at)
ON mia_rehearsal_wallet_access.settings TO mia_wallet_preview;
ALTER TABLE mia_rehearsal_wallet_access.settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY wallet_preview_settings_read ON mia_rehearsal_wallet_access.settings
  FOR SELECT TO mia_wallet_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1'));
CREATE POLICY wallet_preview_settings_insert ON mia_rehearsal_wallet_access.settings
  FOR INSERT TO mia_wallet_preview WITH CHECK (key = 'privy_auth_throttle_v1');
CREATE POLICY wallet_preview_settings_update ON mia_rehearsal_wallet_access.settings
  FOR UPDATE TO mia_wallet_preview USING (key IN ('privy_link', 'privy_auth_throttle_v1'))
  WITH CHECK (key = 'privy_auth_throttle_v1');

GRANT SELECT (token_hash, expires_at), INSERT (token_hash, created_at, expires_at), DELETE
ON mia_rehearsal_wallet_access.sessions TO mia_wallet_preview;

GRANT SELECT (id, hash), INSERT (ts, actor, action, detail, prev_hash, hash), UPDATE
ON mia_rehearsal_wallet_access.audit_log TO mia_wallet_preview;
GRANT USAGE ON SEQUENCE mia_rehearsal_wallet_access.audit_log_id_seq TO mia_wallet_preview;
ALTER TABLE mia_rehearsal_wallet_access.audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY wallet_preview_audit_read ON mia_rehearsal_wallet_access.audit_log
  FOR SELECT TO mia_wallet_preview USING (true);
CREATE POLICY wallet_preview_audit_append ON mia_rehearsal_wallet_access.audit_log
  FOR INSERT TO mia_wallet_preview WITH CHECK (
    (actor = 'owner' AND action = 'auth.login') OR (actor = 'anonymous' AND action = 'auth.login.failed')
  );

COMMIT;
