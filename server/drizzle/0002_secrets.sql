-- A6: encrypted secrets (decision 240). Each row holds one secret of one tenant, such as the Gmail
-- app password or the AI key, sealed with AES-256-GCM by the server before it reaches the database.
-- The database never sees a plain value or a key. key_version names the master key that sealed the
-- row, so keys can be rotated: servers holding only the old key stop writing, rows are re-sealed with
-- the new key, then the old key is retired.
CREATE TABLE secrets (
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  name         text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$'),
  key_version  integer NOT NULL CHECK (key_version > 0),
  nonce        bytea NOT NULL CHECK (length(nonce) = 12),
  ciphertext   bytea NOT NULL,
  auth_tag     bytea NOT NULL CHECK (length(auth_tag) = 16),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);
--> statement-breakpoint
ALTER TABLE secrets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE secrets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON secrets
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON secrets TO nambox_app;
--> statement-breakpoint
-- Backups read sealed rows only; the keys never live in the database.
GRANT SELECT ON secrets TO nambox_verify;
