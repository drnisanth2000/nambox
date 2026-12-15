-- NamBox core schema: tenants, records, versions, the audit log (§11.1, §11.4,
-- §11.5) and the telemetry schema (brief "Telemetry schema", STATUS.md, 235).
-- Runs as nambox_migrate, which owns every table. The roles themselves are
-- created by server/src/db/roles.ts, outside migrations, because roles belong
-- to the whole Postgres cluster and not to one database.

-- ---------------------------------------------------------------------------
-- Tenant context (§11.5): read through one STABLE helper. A missing setting is
-- null, and null fails every policy, so a job that forgot it reads nothing.
-- ---------------------------------------------------------------------------
CREATE FUNCTION app_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;
--> statement-breakpoint

-- Raised by every append-only trigger, whatever the role (§11.4).
CREATE FUNCTION refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Tenants
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  id         uuid PRIMARY KEY,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Records and their immutable versions (§11.1)
-- ---------------------------------------------------------------------------
CREATE TABLE records (
  id                 uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenants (id),
  kind               text NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  current_version_id uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- a mirror of the current version's trashed flag, written only with the
  -- pointer swap; nothing reads it as truth
  deleted_at         timestamptz,
  UNIQUE (id, tenant_id)
);
--> statement-breakpoint

CREATE TABLE record_versions (
  id                uuid PRIMARY KEY,
  record_id         uuid NOT NULL,
  tenant_id         uuid NOT NULL,
  seq               integer NOT NULL CHECK (seq >= 1),
  parent_version_id uuid,
  trashed           boolean NOT NULL DEFAULT false,
  trashed_at        timestamptz,
  fields            jsonb NOT NULL DEFAULT '{}'::jsonb,
  fields_enc        jsonb,
  body              text NOT NULL DEFAULT '',
  body_enc          bytea,
  attachments       jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_hash      text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  source            text NOT NULL
                    CHECK (source IN ('approval', 'import', 'revert', 'system')),
  -- every version is written by a decision that has its own audit event
  audit_event_id    uuid NOT NULL,
  UNIQUE (record_id, seq),
  UNIQUE (id, tenant_id),
  CHECK ((seq = 1) = (parent_version_id IS NULL)),
  CHECK (jsonb_typeof(fields) = 'object'),
  CHECK (jsonb_typeof(attachments) = 'array'),
  CHECK (trashed OR trashed_at IS NULL)
);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- The audit log (§11.4): append-only, never purged (151)
-- ---------------------------------------------------------------------------
CREATE TABLE audit_events (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  seq          bigint NOT NULL CHECK (seq >= 1),
  at           timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  actor_kind   text NOT NULL CHECK (actor_kind IN ('owner', 'agent', 'rule', 'system')),
  on_behalf_of uuid,
  -- PROVISIONAL: §11.4 lists eight actions; imports and telemetry erasures
  -- need more, so the list is not fixed by a CHECK until the brief settles it.
  action       text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  outcome      text NOT NULL
               CHECK (outcome IN ('committed', 'refused', 'expired', 'conflicted', 'failed')),
  -- the proposals table arrives in A3, which adds the composite foreign key
  proposal_id  uuid,
  record_id    uuid,
  version_id   uuid,
  content_hash text CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  reason       text,
  detail       jsonb,
  receipt      jsonb,
  prev_hash    text CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  event_hash   text NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (tenant_id, seq),
  UNIQUE (id, tenant_id),
  CHECK ((actor_kind = 'system') OR actor_id IS NOT NULL),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);
--> statement-breakpoint

CREATE TABLE audit_heads (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id),
  last_seq  bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_hash text CHECK (last_hash ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint

-- Composite foreign keys: every foreign key carries tenant_id (§11.5).
ALTER TABLE records
  ADD CONSTRAINT records_current_version_fk
  FOREIGN KEY (current_version_id, tenant_id)
  REFERENCES record_versions (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE record_versions
  ADD CONSTRAINT record_versions_record_fk
  FOREIGN KEY (record_id, tenant_id) REFERENCES records (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE record_versions
  ADD CONSTRAINT record_versions_parent_fk
  FOREIGN KEY (parent_version_id, tenant_id) REFERENCES record_versions (id, tenant_id);
--> statement-breakpoint
ALTER TABLE record_versions
  ADD CONSTRAINT record_versions_audit_event_fk
  FOREIGN KEY (audit_event_id, tenant_id) REFERENCES audit_events (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_record_fk
  FOREIGN KEY (record_id, tenant_id) REFERENCES records (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_version_fk
  FOREIGN KEY (version_id, tenant_id) REFERENCES record_versions (id, tenant_id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Integrity triggers
-- ---------------------------------------------------------------------------

-- A version is numbered from its parent, inside the same record.
CREATE FUNCTION check_version_parent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent record_versions%ROWTYPE;
BEGIN
  IF NEW.parent_version_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO parent FROM record_versions WHERE id = NEW.parent_version_id;
  IF NOT FOUND OR parent.record_id <> NEW.record_id OR NEW.seq <> parent.seq + 1 THEN
    RAISE EXCEPTION 'a version must follow its parent in the same record'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER record_versions_parent
  BEFORE INSERT ON record_versions
  FOR EACH ROW EXECUTE FUNCTION check_version_parent();
--> statement-breakpoint

-- Versions are immutable. (The re-encryption carve-out of decision 157 is a
-- later, named migration.)
CREATE TRIGGER record_versions_append_only
  BEFORE UPDATE OR DELETE ON record_versions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- A newly written version must be the record's current version when the
-- transaction commits: no version is written on the side.
CREATE FUNCTION check_version_is_current() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM records r
     WHERE r.id = NEW.record_id AND r.current_version_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'a new version must become its record''s current version'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER record_versions_current
  AFTER INSERT ON record_versions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_version_is_current();
--> statement-breakpoint

-- A record's first version is seq 1 of that same record, and deleted_at
-- mirrors that version's trashed flag from the start.
CREATE FUNCTION check_record_first_version() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  first record_versions%ROWTYPE;
BEGIN
  SELECT * INTO first FROM record_versions v
   WHERE v.id = NEW.current_version_id AND v.record_id = NEW.id AND v.seq = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a new record must start at its own first version'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.deleted_at IS NOT NULL) <> first.trashed THEN
    RAISE EXCEPTION 'deleted_at must mirror the current version''s trashed flag'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER records_first_version
  AFTER INSERT ON records
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_record_first_version();
--> statement-breakpoint

-- A record changes only by moving its pointer to a new child version, and
-- deleted_at only mirrors that version's trashed flag.
CREATE FUNCTION check_record_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  next record_versions%ROWTYPE;
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.kind <> OLD.kind
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a record''s identity never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.current_version_id = OLD.current_version_id THEN
    RAISE EXCEPTION 'a record change needs a new version'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO next FROM record_versions WHERE id = NEW.current_version_id;
  IF NOT FOUND OR next.record_id <> NEW.id
     OR next.parent_version_id IS DISTINCT FROM OLD.current_version_id THEN
    RAISE EXCEPTION 'a record change needs a new version that follows the current one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.deleted_at IS NOT NULL) <> next.trashed THEN
    RAISE EXCEPTION 'deleted_at must mirror the current version''s trashed flag'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER records_change
  BEFORE UPDATE ON records
  FOR EACH ROW EXECUTE FUNCTION check_record_change();
--> statement-breakpoint
CREATE TRIGGER records_no_delete
  BEFORE DELETE ON records
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- The audit chain: an event must continue its tenant's chain exactly. The
-- application takes the head with SELECT ... FOR UPDATE, last in its
-- transaction (§11.4). The check runs before the insert; the head moves only
-- after the row is really stored, so an insert that is skipped (ON CONFLICT
-- DO NOTHING) cannot move it.
CREATE FUNCTION check_audit_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  head audit_heads%ROWTYPE;
BEGIN
  SELECT * INTO head FROM audit_heads WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no audit head for this tenant' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.seq <> head.last_seq + 1 OR NEW.prev_hash IS DISTINCT FROM head.last_hash THEN
    RAISE EXCEPTION 'an audit event must continue its tenant''s chain'
      USING ERRCODE = 'check_violation';
  END IF;
  -- an event's time is its transaction's time, never a value the writer chose
  IF NEW.at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'an audit event''s time is its transaction''s time'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_chain
  BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION check_audit_chain();
--> statement-breakpoint
CREATE FUNCTION advance_audit_head() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE audit_heads SET last_seq = NEW.seq, last_hash = NEW.event_hash
   WHERE tenant_id = NEW.tenant_id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_advance_head
  AFTER INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION advance_audit_head();
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- The head moves forward only, one step at a time, never back, and only onto
-- an event that is stored: a direct UPDATE cannot advance it past the chain.
CREATE FUNCTION check_audit_head() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.last_seq <> OLD.last_seq + 1 THEN
    RAISE EXCEPTION 'the audit head only moves forward one event at a time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM audit_events e
     WHERE e.tenant_id = NEW.tenant_id AND e.seq = NEW.last_seq
       AND e.event_hash = NEW.last_hash
  ) THEN
    RAISE EXCEPTION 'the audit head only moves onto a stored event'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_heads_forward
  BEFORE UPDATE ON audit_heads
  FOR EACH ROW EXECUTE FUNCTION check_audit_head();
--> statement-breakpoint
CREATE TRIGGER audit_heads_no_delete
  BEFORE DELETE ON audit_heads
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Row-level security (§11.5): forced, with USING and WITH CHECK on every
-- tenant table. audit_events gets SELECT and INSERT only.
-- ---------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants
  USING (id = app_tenant()) WITH CHECK (id = app_tenant());
--> statement-breakpoint
ALTER TABLE records ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE records FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON records
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE record_versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE record_versions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON record_versions
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE audit_heads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_heads FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON audit_heads
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_read ON audit_events FOR SELECT
  USING (tenant_id = app_tenant());
--> statement-breakpoint
CREATE POLICY tenant_append ON audit_events FOR INSERT
  WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Telemetry (brief "Telemetry schema"; STATUS.md; decision 235). Append-only,
-- non-phi, no object content. Own schema, same tenancy.
-- ---------------------------------------------------------------------------
CREATE SCHEMA telemetry;
--> statement-breakpoint

CREATE TABLE telemetry.engine_events (
  event_id          uuid PRIMARY KEY,
  tenant_id         uuid NOT NULL REFERENCES tenants (id),
  object_id         uuid,
  attempt_seq       smallint NOT NULL CHECK (attempt_seq BETWEEN 1 AND 3),
  arrived_at        timestamptz NOT NULL,
  decided_at        timestamptz,
  channel           text NOT NULL,
  box               text NOT NULL,
  engine            text NOT NULL CHECK (engine IN ('rule', 'learned', 'llm')),
  outcome           text NOT NULL CHECK (outcome IN ('resolved', 'abstained', 'no_match')),
  confidence        numeric,
  model             text,
  prompt_tokens     integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  cost_micros       bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  -- the proposals and SOP tables arrive later and add their foreign keys
  proposal_id       uuid,
  shape_id          uuid NOT NULL,
  sop_id            uuid,
  novel_shape       boolean NOT NULL,
  -- PROVISIONAL: the brief lists promoted/holdout; the side-by-side study
  -- (228, 229) changes the arms, so no CHECK until C7 settles them.
  arm               text NOT NULL,
  seed_version      smallint NOT NULL,
  phi               boolean NOT NULL DEFAULT false CHECK (phi = false),
  UNIQUE (event_id, tenant_id),
  CHECK (engine = 'learned' OR confidence IS NULL),
  CHECK (engine = 'llm' OR (model IS NULL AND prompt_tokens IS NULL
                             AND completion_tokens IS NULL))
);
--> statement-breakpoint
ALTER TABLE telemetry.engine_events
  ADD CONSTRAINT engine_events_object_fk
  FOREIGN KEY (object_id, tenant_id) REFERENCES records (id, tenant_id);
--> statement-breakpoint

CREATE TABLE telemetry.owner_decisions (
  decision_id      uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  event_id         uuid NOT NULL,
  action           text NOT NULL CHECK (action IN ('approved', 'edited', 'rejected')),
  matched_proposal boolean NOT NULL,
  decided_at       timestamptz NOT NULL,
  FOREIGN KEY (event_id, tenant_id)
    REFERENCES telemetry.engine_events (event_id, tenant_id)
);
--> statement-breakpoint
-- the retention purge looks decisions up by their engine event
CREATE INDEX owner_decisions_event ON telemetry.owner_decisions (event_id, tenant_id);
--> statement-breakpoint
-- Lookups by the columns that foreign keys, retention and listings read.
CREATE INDEX records_tenant_deleted ON records (tenant_id, deleted_at);
--> statement-breakpoint
CREATE INDEX records_current_version ON records (current_version_id, tenant_id);
--> statement-breakpoint
CREATE INDEX record_versions_tenant_record ON record_versions (tenant_id, record_id);
--> statement-breakpoint
CREATE INDEX record_versions_parent ON record_versions (parent_version_id, tenant_id);
--> statement-breakpoint
CREATE INDEX record_versions_audit_event ON record_versions (audit_event_id, tenant_id);
--> statement-breakpoint
CREATE INDEX engine_events_tenant_arrived ON telemetry.engine_events (tenant_id, arrived_at);
--> statement-breakpoint
CREATE INDEX engine_events_object ON telemetry.engine_events (object_id, tenant_id);
--> statement-breakpoint

CREATE TABLE telemetry.sop_events (
  sop_event_id uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  sop_id       uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('created', 'shadow_started', 'graduated',
                 'paused', 'resumed', 'overridden', 'updated', 'retired')),
  -- a plain reference, not a foreign key: SOP events are kept forever (236)
  -- while engine events are purged at 24 months, so this may name a purged
  -- event. A foreign key would block that purge or delete the SOP event.
  event_id     uuid,
  at           timestamptz NOT NULL
);
--> statement-breakpoint

-- Kept monthly aggregates, written before each purge and never purged.
-- A plain table, because §11.5 bars materialized views over tenant tables.
CREATE TABLE telemetry.monthly_aggregates (
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  month           date NOT NULL CHECK (month = date_trunc('month', month)::date),
  arm             text NOT NULL,
  objects_arrived bigint NOT NULL CHECK (objects_arrived >= 0),
  needed_model    bigint NOT NULL CHECK (needed_model >= 0),
  touch_rate      numeric,
  llm_calls       bigint NOT NULL CHECK (llm_calls >= 0),
  cost_micros     bigint NOT NULL CHECK (cost_micros >= 0),
  written_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, month, arm)
);
--> statement-breakpoint

-- One month key everywhere, in UTC, so the view, the kept aggregates and the
-- purge agree whatever the session's time zone.
CREATE FUNCTION telemetry.month_of(at timestamptz) RETURNS date
LANGUAGE sql IMMUTABLE AS $$ SELECT date_trunc('month', at AT TIME ZONE 'UTC')::date $$;
--> statement-breakpoint

-- PROVISIONAL: the view's definitions of "needed the model" and the touch
-- rate follow the brief's twelve-month design; C7 revisits them for the
-- side-by-side study (228, 229).
CREATE VIEW telemetry.monthly_touch_rate WITH (security_invoker = true) AS
SELECT tenant_id,
       telemetry.month_of(arrived_at) AS month,
       arm,
       count(*) FILTER (WHERE attempt_seq = 1) AS objects_arrived,
       count(*) FILTER (WHERE engine = 'llm' AND outcome = 'resolved') AS needed_model,
       (count(*) FILTER (WHERE engine = 'llm' AND outcome = 'resolved'))::numeric
         / nullif(count(*) FILTER (WHERE attempt_seq = 1), 0) AS touch_rate,
       count(*) FILTER (WHERE engine = 'llm') AS llm_calls,
       coalesce(sum(cost_micros), 0)::bigint AS cost_micros
  FROM telemetry.engine_events
 GROUP BY tenant_id, telemetry.month_of(arrived_at), arm;
--> statement-breakpoint

-- The one allowed update anywhere in telemetry: object_id to NULL, nothing
-- else changed (STATUS.md), 13 months after arrival, in a transaction that has
-- already written its own telemetry.clear_object_id audit event, listing the
-- rows it clears, and named it in nambox.clear_event. PROVISIONAL: the "record erased" path arrives with
-- erasure itself, which adds its own condition here.
CREATE FUNCTION telemetry.only_clear_object_id() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  run_event uuid := nullif(current_setting('nambox.clear_event', true), '')::uuid;
BEGIN
  IF NOT (OLD.object_id IS NOT NULL AND NEW.object_id IS NULL
          AND (to_jsonb(NEW) - 'object_id') = (to_jsonb(OLD) - 'object_id')) THEN
    RAISE EXCEPTION 'telemetry is append-only: the only allowed update sets object_id to null'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.arrived_at >= now() - interval '13 months' THEN
    RAISE EXCEPTION 'object_id is cleared only 13 months after arrival'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- written by this very transaction (its xmin), not just at the same time
  IF run_event IS NULL OR NOT EXISTS (
    SELECT 1 FROM audit_events e
     WHERE e.id = run_event AND e.tenant_id = OLD.tenant_id
       AND e.action = 'telemetry.clear_object_id'
       AND e.xmin = pg_current_xact_id()::xid
       -- and the event names this very row, so it authorizes nothing else
       AND e.detail -> 'event_ids' ? OLD.event_id::text
  ) THEN
    RAISE EXCEPTION 'clearing object_id must first write its own audit event'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- A month whose aggregates are kept is closed: a late row would be purged
-- without ever being counted. Rows and the aggregate meet on one lock per
-- tenant, month and arm: rows take it shared, the aggregate exclusive, so a
-- row still being written is either counted or refused, never missed.
-- The checks rely on read committed, where each query reads what is
-- committed once the lock is held; a later snapshot could miss the other side,
-- so both triggers refuse any other isolation level.
-- The key spells the month as year*100+month, a number, so no session setting
-- (DateStyle) can give two sessions two keys for one month.
CREATE FUNCTION telemetry.month_lock(tenant uuid, month date, arm text) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$
  SELECT hashtextextended('telemetry.month:' || tenant::text || ':'
    || (extract(year FROM month)::int * 100 + extract(month FROM month)::int)::text
    || ':' || arm, 0)
$$;
--> statement-breakpoint
CREATE FUNCTION telemetry.require_read_committed() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'telemetry rows and aggregates are written at read committed only'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION telemetry.refuse_closed_month() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM telemetry.require_read_committed();
  PERFORM pg_advisory_xact_lock_shared(
    telemetry.month_lock(NEW.tenant_id, telemetry.month_of(NEW.arrived_at), NEW.arm));
  IF EXISTS (
    SELECT 1 FROM telemetry.monthly_aggregates a
     WHERE a.tenant_id = NEW.tenant_id AND a.month = telemetry.month_of(NEW.arrived_at)
       AND a.arm = NEW.arm
  ) THEN
    RAISE EXCEPTION 'that month''s aggregates are already kept; a late row cannot join it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER engine_events_closed_month
  BEFORE INSERT ON telemetry.engine_events
  FOR EACH ROW EXECUTE FUNCTION telemetry.refuse_closed_month();
--> statement-breakpoint
-- A kept aggregate must count every row of its month and arm, as committed
-- once no row of that month is still being written.
CREATE FUNCTION telemetry.check_aggregate() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  live record;
BEGIN
  PERFORM telemetry.require_read_committed();
  PERFORM pg_advisory_xact_lock(telemetry.month_lock(NEW.tenant_id, NEW.month, NEW.arm));
  SELECT coalesce(sum(v.objects_arrived), 0) AS objects_arrived,
         coalesce(sum(v.needed_model), 0) AS needed_model,
         coalesce(sum(v.llm_calls), 0) AS llm_calls,
         coalesce(sum(v.cost_micros), 0) AS cost_micros
    INTO live
    FROM telemetry.monthly_touch_rate v
   WHERE v.tenant_id = NEW.tenant_id AND v.month = NEW.month AND v.arm = NEW.arm;
  IF (NEW.objects_arrived, NEW.needed_model, NEW.llm_calls, NEW.cost_micros)
     IS DISTINCT FROM (live.objects_arrived::bigint, live.needed_model::bigint,
                       live.llm_calls::bigint, live.cost_micros::bigint) THEN
    RAISE EXCEPTION 'a kept aggregate must count every row of its month'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER monthly_aggregates_complete
  BEFORE INSERT ON telemetry.monthly_aggregates
  FOR EACH ROW EXECUTE FUNCTION telemetry.check_aggregate();
--> statement-breakpoint
CREATE TRIGGER engine_events_update
  BEFORE UPDATE ON telemetry.engine_events
  FOR EACH ROW EXECUTE FUNCTION telemetry.only_clear_object_id();
--> statement-breakpoint
-- One clearing event covers exactly one UPDATE statement, and that statement
-- clears every row the event lists. The proof is in the rows themselves, not
-- in the setting: before the statement no listed row may be cleared yet, and
-- after it every listed row must be. A second statement under the same event,
-- with the setting put back, finds listed rows already cleared and is refused.
CREATE FUNCTION telemetry.listed_rows(run_event uuid) RETURNS TABLE (cleared boolean)
LANGUAGE sql STABLE AS $$
  SELECT t.object_id IS NULL
    FROM audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(e.detail -> 'event_ids') AS l(id)
    JOIN telemetry.engine_events t ON t.event_id = l.id::uuid AND t.tenant_id = e.tenant_id
   WHERE e.id = run_event AND e.action = 'telemetry.clear_object_id'
$$;
--> statement-breakpoint
CREATE FUNCTION telemetry.check_clear_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  run_event uuid := nullif(current_setting('nambox.clear_event', true), '')::uuid;
BEGIN
  IF run_event IS NOT NULL AND EXISTS (
    SELECT 1 FROM telemetry.listed_rows(run_event) r WHERE r.cleared
  ) THEN
    RAISE EXCEPTION 'this clearing event has already been used'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER engine_events_update_unspent
  BEFORE UPDATE ON telemetry.engine_events
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry.check_clear_event();
--> statement-breakpoint
CREATE FUNCTION telemetry.spend_clear_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  run_event uuid := nullif(current_setting('nambox.clear_event', true), '')::uuid;
BEGIN
  IF run_event IS NOT NULL AND EXISTS (
    SELECT 1 FROM telemetry.listed_rows(run_event) r WHERE NOT r.cleared
  ) THEN
    RAISE EXCEPTION 'a clearing event''s statement must clear every row it lists'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('nambox.clear_event', '', true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER engine_events_update_spent
  AFTER UPDATE ON telemetry.engine_events
  FOR EACH STATEMENT EXECUTE FUNCTION telemetry.spend_clear_event();
--> statement-breakpoint
CREATE TRIGGER owner_decisions_no_update
  BEFORE UPDATE ON telemetry.owner_decisions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER sop_events_no_update
  BEFORE UPDATE ON telemetry.sop_events
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER monthly_aggregates_append_only
  BEFORE UPDATE OR DELETE ON telemetry.monthly_aggregates
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

-- The two named purges (decision 235, STATUS.md). Only the purge role
-- deletes. Every delete must sit in a transaction that has already written
-- its run's telemetry.purge audit event and named it in nambox.purge_event.
-- A retention delete needs rows past 24 months whose month's aggregates are
-- already kept; a named phi migration (nambox.phi_migration) may remove any
-- row. sop_events are not purged by retention (decision 236): the SOP list
-- must stay rebuildable from them alone.
CREATE FUNCTION telemetry.check_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  arrived timestamptz;
  row_arm text;
  run_event uuid := nullif(current_setting('nambox.purge_event', true), '')::uuid;
  phi_run boolean := coalesce(current_setting('nambox.phi_migration', true), '') <> '';
BEGIN
  IF current_user <> 'nambox_purge' THEN
    RAISE EXCEPTION 'only the purge role deletes telemetry rows (235)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF run_event IS NULL OR NOT EXISTS (
    SELECT 1 FROM audit_events e
     WHERE e.id = run_event AND e.tenant_id = OLD.tenant_id AND e.action = 'telemetry.purge'
       -- written by this run's own transaction, so an earlier run's event,
       -- or one from another session, cannot be named
       AND e.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'a telemetry purge must first write its own audit event'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF phi_run THEN
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'engine_events' THEN
    arrived := OLD.arrived_at;
    row_arm := OLD.arm;
  ELSIF TG_TABLE_NAME = 'owner_decisions' THEN
    SELECT e.arrived_at, e.arm INTO arrived, row_arm FROM telemetry.engine_events e
     WHERE e.event_id = OLD.event_id AND e.tenant_id = OLD.tenant_id;
  ELSE
    RAISE EXCEPTION 'sop_events are kept; only a named phi migration removes them'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF arrived IS NULL OR arrived >= now() - interval '24 months' THEN
    RAISE EXCEPTION 'only rows past 24 months are purged'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM telemetry.monthly_aggregates a
     WHERE a.tenant_id = OLD.tenant_id
       AND a.month = telemetry.month_of(arrived)
       AND a.arm = row_arm
  ) THEN
    RAISE EXCEPTION 'write that month''s aggregates for this arm before purging it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER engine_events_purge
  BEFORE DELETE ON telemetry.engine_events
  FOR EACH ROW EXECUTE FUNCTION telemetry.check_purge();
--> statement-breakpoint
CREATE TRIGGER owner_decisions_purge
  BEFORE DELETE ON telemetry.owner_decisions
  FOR EACH ROW EXECUTE FUNCTION telemetry.check_purge();
--> statement-breakpoint
CREATE TRIGGER sop_events_purge
  BEFORE DELETE ON telemetry.sop_events
  FOR EACH ROW EXECUTE FUNCTION telemetry.check_purge();
--> statement-breakpoint

ALTER TABLE telemetry.engine_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE telemetry.engine_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON telemetry.engine_events
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE telemetry.owner_decisions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE telemetry.owner_decisions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON telemetry.owner_decisions
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE telemetry.sop_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE telemetry.sop_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON telemetry.sop_events
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint
ALTER TABLE telemetry.monthly_aggregates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE telemetry.monthly_aggregates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON telemetry.monthly_aggregates
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Grants. nambox_migrate owns everything; nothing else owns anything.
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON SCHEMA telemetry FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public, telemetry TO nambox_app, nambox_verify, nambox_purge;
--> statement-breakpoint

GRANT SELECT ON tenants TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON records TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON record_versions TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON audit_events TO nambox_app;
--> statement-breakpoint
GRANT SELECT, UPDATE ON audit_heads TO nambox_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON telemetry.engine_events, telemetry.owner_decisions,
  telemetry.sop_events TO nambox_app;
--> statement-breakpoint
-- The kept aggregates are written only by the retention run (nambox_purge).
GRANT SELECT ON telemetry.monthly_aggregates TO nambox_app;
--> statement-breakpoint
GRANT UPDATE (object_id) ON telemetry.engine_events TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON telemetry.monthly_touch_rate TO nambox_app;
--> statement-breakpoint

GRANT SELECT ON ALL TABLES IN SCHEMA public TO nambox_verify;
--> statement-breakpoint
GRANT SELECT ON ALL TABLES IN SCHEMA telemetry TO nambox_verify;
--> statement-breakpoint

GRANT SELECT, DELETE ON telemetry.engine_events, telemetry.owner_decisions,
  telemetry.sop_events TO nambox_purge;
--> statement-breakpoint
GRANT SELECT, INSERT ON telemetry.monthly_aggregates TO nambox_purge;
--> statement-breakpoint
GRANT SELECT ON telemetry.monthly_touch_rate TO nambox_purge;
--> statement-breakpoint
-- the purge run writes its own audit event, like any other decision
GRANT SELECT, INSERT ON audit_events TO nambox_purge;
--> statement-breakpoint
GRANT SELECT, UPDATE ON audit_heads TO nambox_purge;
