-- D2: Mac helper pairing codes, paired helper devices, and approved helper job queue.
-- Every table is tenant-scoped with forced row-level security (§11.5). Runs as nambox_migrate.

CREATE TABLE helper_pairing_codes (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  code_hash   text NOT NULL,
  device_name text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code_hash)
);
--> statement-breakpoint
ALTER TABLE helper_pairing_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE helper_pairing_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON helper_pairing_codes
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON helper_pairing_codes TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON helper_pairing_codes TO nambox_verify;
--> statement-breakpoint

CREATE TABLE helper_devices (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  name         text NOT NULL,
  token_hash   text NOT NULL,
  paired_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at   timestamptz,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, token_hash)
);
--> statement-breakpoint
ALTER TABLE helper_devices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE helper_devices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON helper_devices
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON helper_devices TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON helper_devices TO nambox_verify;
--> statement-breakpoint

CREATE TABLE helper_jobs (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  action_proposal_id   uuid NOT NULL,
  action_type          text NOT NULL CHECK (action_type IN ('pdf.file', 'file.cleanup', 'agent.handoff')),
  params               jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  state                text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed', 'succeeded', 'failed')),
  claimed_by_device_id uuid,
  claimed_at           timestamptz,
  lease_expires_at     timestamptz,
  completed_at         timestamptz,
  receipt              jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
  error_message        text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, action_proposal_id),
  FOREIGN KEY (action_proposal_id, tenant_id) REFERENCES action_proposals (id, tenant_id),
  FOREIGN KEY (claimed_by_device_id, tenant_id) REFERENCES helper_devices (id, tenant_id)
);
--> statement-breakpoint
CREATE INDEX helper_jobs_claim_idx ON helper_jobs (tenant_id, state, created_at, id);
--> statement-breakpoint
ALTER TABLE helper_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE helper_jobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON helper_jobs
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON helper_jobs TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON helper_jobs TO nambox_verify;
