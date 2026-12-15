-- C6: rules, correction learning, and suggestion overrides per tenant.
-- Tenant-scoped with forced row-level security (§11.5). Runs as nambox_migrate.

CREATE TABLE rules (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  name        text NOT NULL CHECK (length(btrim(name)) > 0),
  source      text NOT NULL CHECK (source IN ('owner', 'learned')),
  enabled     boolean NOT NULL DEFAULT true,
  when_clause jsonb NOT NULL CHECK (jsonb_typeof(when_clause) = 'object'),
  then_clause jsonb NOT NULL CHECK (jsonb_typeof(then_clause) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id)
);
--> statement-breakpoint
CREATE INDEX rules_tenant_created ON rules (tenant_id, created_at, id);
--> statement-breakpoint

-- Tracks identical owner corrections per pattern + target; 2 corrections trigger "Always …?".
CREATE TABLE rule_corrections (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  pattern_kind     text NOT NULL CHECK (pattern_kind IN ('sender', 'recipient', 'subject_has')),
  pattern_value    text NOT NULL CHECK (length(btrim(pattern_value)) > 0),
  target_kind      text NOT NULL CHECK (target_kind IN ('tag', 'action')),
  target_value     text NOT NULL CHECK (length(btrim(target_value)) > 0),
  correction_count integer NOT NULL DEFAULT 1 CHECK (correction_count >= 0),
  offer_state      text NOT NULL DEFAULT 'none'
                   CHECK (offer_state IN ('none', 'offered', 'accepted', 'dismissed')),
  rule_id          uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, pattern_kind, pattern_value, target_kind, target_value),
  FOREIGN KEY (rule_id, tenant_id) REFERENCES rules (id, tenant_id) ON DELETE SET NULL (rule_id)
);
--> statement-breakpoint
CREATE INDEX rule_corrections_tenant_state ON rule_corrections (tenant_id, offer_state);
--> statement-breakpoint

-- Records overridden suggestions so the same suggestion is not offered again for that case.
CREATE TABLE suggestion_overrides (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  case_key         text NOT NULL CHECK (length(btrim(case_key)) > 0),
  suggestion_kind  text NOT NULL CHECK (suggestion_kind IN ('tag', 'action')),
  suggestion_value text NOT NULL CHECK (length(btrim(suggestion_value)) > 0),
  source           text NOT NULL CHECK (source IN ('owner', 'learned', 'pattern', 'ai', 'suggestion')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, case_key, suggestion_kind, suggestion_value)
);
--> statement-breakpoint
CREATE INDEX suggestion_overrides_tenant_case ON suggestion_overrides (tenant_id, case_key);
--> statement-breakpoint

ALTER TABLE rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE rules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON rules
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

ALTER TABLE rule_corrections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE rule_corrections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON rule_corrections
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

ALTER TABLE suggestion_overrides ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE suggestion_overrides FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON suggestion_overrides
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON rules, rule_corrections, suggestion_overrides TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON rules, rule_corrections, suggestion_overrides TO nambox_verify;
