-- A4: first-run setup state per tenant (workspaces, addresses, PDF folders).
-- Tenant-scoped with forced row-level security (§11.5). Runs as nambox_migrate.

CREATE TABLE setups (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants (id),
  done        boolean NOT NULL DEFAULT false,
  workspaces  jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(workspaces) = 'array'),
  pdf_folders jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pdf_folders) = 'array'),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE setups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE setups FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON setups
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON setups TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON setups TO nambox_verify;
--> statement-breakpoint
-- submitSetup syncs workspace_tags options in registries while preserving tags in use.
GRANT UPDATE ON registries TO nambox_app;
