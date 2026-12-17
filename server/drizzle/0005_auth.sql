-- A5: passkey credentials, single-use WebAuthn challenges, and opaque-token sessions.
-- Every table is tenant-scoped with forced row-level security (§11.5). Runs as nambox_migrate.

CREATE TABLE auth_passkeys (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  credential_id  text NOT NULL,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0 CHECK (counter >= 0),
  transports     jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(transports) = 'array'),
  device_name    text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, credential_id)
);
--> statement-breakpoint
ALTER TABLE auth_passkeys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE auth_passkeys FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON auth_passkeys
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON auth_passkeys TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON auth_passkeys TO nambox_verify;
--> statement-breakpoint

CREATE TABLE auth_challenges (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  kind       text NOT NULL CHECK (kind IN ('register', 'authenticate')),
  challenge  text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE auth_challenges ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE auth_challenges FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON auth_challenges
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_challenges TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON auth_challenges TO nambox_verify;
--> statement-breakpoint

CREATE TABLE auth_sessions (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  passkey_id   uuid NOT NULL,
  token_hash   text NOT NULL,
  device_name  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  UNIQUE (tenant_id, token_hash),
  FOREIGN KEY (passkey_id, tenant_id) REFERENCES auth_passkeys (id, tenant_id)
);
--> statement-breakpoint
ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE auth_sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON auth_sessions
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON auth_sessions TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON auth_sessions TO nambox_verify;
