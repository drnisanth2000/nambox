-- A3: content proposals (§11.3), action proposals (§11.8), idempotency keys,
-- the kill switch (178) and each tenant's registry. Same rules as 0000: every
-- table is tenant-scoped, with forced row-level security and composite tenant
-- foreign keys (§11.5). Runs as nambox_migrate.

-- PROVISIONAL: the registry is one document per tenant until §11.6's registry
-- tables are built; the server reads it, the app never writes it.
CREATE TABLE registries (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id),
  registry  jsonb NOT NULL CHECK (jsonb_typeof(registry) = 'object')
);
--> statement-breakpoint

-- A proposal's items are the snapshot the owner approves: written once, never
-- changed. Only the decision columns move, and only away from pending.
CREATE TABLE proposals (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  state        text NOT NULL
               CHECK (state IN ('pending', 'approved', 'refused', 'superseded', 'expired')),
  origin       text NOT NULL CHECK (origin IN ('rule', 'agent', 'owner_edit', 'revert')),
  on_behalf_of text,
  rationale    text NOT NULL,
  items        jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL,
  decided_at   timestamptz,
  owner_note   text,
  UNIQUE (id, tenant_id),
  CHECK ((state = 'pending') = (decided_at IS NULL))
);
--> statement-breakpoint
CREATE INDEX proposals_tenant_created ON proposals (tenant_id, created_at);
--> statement-breakpoint
-- The waiting list and the expiry sweep read pending proposals by expiry.
CREATE INDEX proposals_tenant_state_expires ON proposals (tenant_id, state, expires_at);
--> statement-breakpoint

CREATE TABLE action_proposals (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  action_type     text NOT NULL CHECK (action_type ~ '^[a-z_]+\.[a-z_]+$'),
  params          jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object'),
  action_hash     text NOT NULL CHECK (action_hash ~ '^[0-9a-f]{64}$'),
  state           text NOT NULL
                  CHECK (state IN ('pending', 'approved', 'refused', 'superseded', 'expired')),
  origin          text NOT NULL CHECK (origin IN ('rule', 'agent', 'owner')),
  on_behalf_of    text,
  rationale       text NOT NULL,
  expires_at      timestamptz NOT NULL,
  about_record_id uuid,
  created_at      timestamptz NOT NULL,
  decided_at      timestamptz,
  outcome         text CHECK (outcome IN ('committed', 'failed')),
  receipt         jsonb,
  owner_note      text,
  UNIQUE (id, tenant_id),
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  -- an outcome only after approval: nothing runs that the owner did not approve
  CHECK (outcome IS NULL OR state = 'approved'),
  -- a receipt comes with its outcome, never alone
  CHECK ((outcome IS NULL) = (receipt IS NULL))
);
--> statement-breakpoint
ALTER TABLE action_proposals
  ADD CONSTRAINT action_proposals_about_fk
  FOREIGN KEY (about_record_id, tenant_id) REFERENCES records (id, tenant_id);
--> statement-breakpoint
CREATE INDEX action_proposals_tenant_created ON action_proposals (tenant_id, created_at);
--> statement-breakpoint
CREATE INDEX action_proposals_about ON action_proposals (about_record_id, tenant_id);
--> statement-breakpoint
-- The expiry sweep reads by state; an action that waits on another is found by that other's id.
CREATE INDEX action_proposals_tenant_state ON action_proposals (tenant_id, state, expires_at);
--> statement-breakpoint
CREATE INDEX action_proposals_after ON action_proposals (tenant_id, (params ->> 'after_action_id'));
--> statement-breakpoint

-- One stored outcome per idempotency key, value or refusal: a retry with the
-- same key gets the same answer and writes nothing (§11.7).
CREATE TABLE idempotency_keys (
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  key        text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  ok         boolean NOT NULL,
  response   jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);
--> statement-breakpoint

CREATE TABLE kill_switches (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants (id),
  is_on      boolean NOT NULL DEFAULT false,
  changed_at timestamptz
);
--> statement-breakpoint

-- 0000 left audit_events.proposal_id without its foreign key until now.
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_proposal_fk
  FOREIGN KEY (proposal_id, tenant_id) REFERENCES proposals (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE INDEX audit_events_proposal ON audit_events (proposal_id, tenant_id);
--> statement-breakpoint

-- Snapshots stay as written; a decision moves a proposal on from pending once.
CREATE FUNCTION check_proposal_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'a decided proposal does not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.state = 'pending' THEN
    RAISE EXCEPTION 'a pending proposal changes only by being decided' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - 'state' - 'decided_at' - 'owner_note')
     IS DISTINCT FROM (to_jsonb(OLD) - 'state' - 'decided_at' - 'owner_note') THEN
    RAISE EXCEPTION 'only the decision of a proposal changes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER proposals_decision
  BEFORE UPDATE ON proposals
  FOR EACH ROW EXECUTE FUNCTION check_proposal_decision();
--> statement-breakpoint

-- An action is decided once; an approved one then gets its outcome once.
CREATE FUNCTION check_action_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'state' - 'decided_at' - 'owner_note' - 'outcome' - 'receipt')
     IS DISTINCT FROM (to_jsonb(OLD) - 'state' - 'decided_at' - 'owner_note' - 'outcome' - 'receipt') THEN
    RAISE EXCEPTION 'only the decision and outcome of an action change'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.state = 'pending' AND NEW.state = 'pending' THEN
    RAISE EXCEPTION 'a pending action changes only by being decided' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.state <> 'pending' AND (NEW.state, NEW.decided_at, NEW.owner_note)
       IS DISTINCT FROM (OLD.state, OLD.decided_at, OLD.owner_note) THEN
    RAISE EXCEPTION 'a decided action is not decided again' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.outcome IS NOT NULL AND (NEW.outcome, NEW.receipt) IS DISTINCT FROM (OLD.outcome, OLD.receipt) THEN
    RAISE EXCEPTION 'an action''s outcome is written once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER action_proposals_decision
  BEFORE UPDATE ON action_proposals
  FOR EACH ROW EXECUTE FUNCTION check_action_decision();
--> statement-breakpoint
CREATE TRIGGER proposals_no_delete
  BEFORE DELETE ON proposals
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER action_proposals_no_delete
  BEFORE DELETE ON action_proposals
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER idempotency_keys_no_update
  BEFORE UPDATE ON idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- Row-level security (§11.5), as in 0000.
ALTER TABLE registries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE registries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON registries
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE proposals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE proposals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON proposals
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE action_proposals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE action_proposals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON action_proposals
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON idempotency_keys
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE kill_switches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE kill_switches FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON kill_switches
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

GRANT SELECT ON registries TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON proposals, action_proposals TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON idempotency_keys TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON kill_switches TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON registries, proposals, action_proposals, idempotency_keys, kill_switches
  TO nambox_verify;

--> statement-breakpoint

-- Decision 239: version sources use the client contract's names, the latest. create is a record's
-- first version, approval an approved proposal, owner_edit the owner's own edit. import, revert and
-- system stay allowed for the tickets that will write them (mail import, revert).
ALTER TABLE record_versions DROP CONSTRAINT record_versions_source_check;
--> statement-breakpoint
ALTER TABLE record_versions ADD CONSTRAINT record_versions_source_check
  CHECK (source IN ('create', 'approval', 'owner_edit', 'import', 'revert', 'system'));
