-- GB2 (V2-24, V2-25, V2-34): canonical record metadata, knowledge graph edges,
-- Decision 155 partial indexes, erasure trigger update, and plain security_invoker SQL views.
-- Zero duplicate tables; zero materialized views over tenant tables (§11.5).

ALTER TABLE record_versions
  ADD COLUMN occurred_at timestamptz,
  ADD COLUMN source_date date,
  ADD COLUMN record_kind text,
  ADD COLUMN source_channel text,
  ADD COLUMN retention_mode text NOT NULL DEFAULT 'normal'
    CHECK (retention_mode IN ('normal', 'ephemeral', 'archived')),
  ADD COLUMN media_types text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN workspaces text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN department text,
  ADD COLUMN people text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN participants jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(participants) = 'array'),
  ADD COLUMN waiting_on text,
  ADD COLUMN due_at timestamptz,
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN sensitivity text NOT NULL DEFAULT 'normal'
    CHECK (sensitivity IN ('normal', 'sensitive', 'phi', 'vault'));
--> statement-breakpoint

-- Keep Decision 246 erasure intact for the new V2-34 metadata columns:
-- an audited record.erase blanks them once, while ordinary writes remain refused.
CREATE OR REPLACE FUNCTION erase_version_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF erasing_record(OLD.tenant_id) IS DISTINCT FROM OLD.record_id THEN
    RAISE EXCEPTION 'record_versions is append-only: only an audited erasure empties a version'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.erased_at IS NOT NULL
     OR NEW.erased_at IS NULL
     OR NEW.fields <> '{}'::jsonb OR NEW.fields_enc IS NOT NULL
     OR NEW.body <> '' OR NEW.body_enc IS NOT NULL OR NEW.attachments <> '[]'::jsonb
     OR (NEW.occurred_at IS NOT NULL AND NEW.occurred_at IS DISTINCT FROM OLD.occurred_at)
     OR (NEW.source_date IS NOT NULL AND NEW.source_date IS DISTINCT FROM OLD.source_date)
     OR (NEW.record_kind IS NOT NULL AND NEW.record_kind IS DISTINCT FROM OLD.record_kind)
     OR (NEW.source_channel IS NOT NULL AND NEW.source_channel IS DISTINCT FROM OLD.source_channel)
     OR (NEW.retention_mode <> 'normal' AND NEW.retention_mode IS DISTINCT FROM OLD.retention_mode)
     OR (NEW.media_types <> '{}'::text[] AND NEW.media_types IS DISTINCT FROM OLD.media_types)
     OR (NEW.workspaces <> '{}'::text[] AND NEW.workspaces IS DISTINCT FROM OLD.workspaces)
     OR (NEW.department IS NOT NULL AND NEW.department IS DISTINCT FROM OLD.department)
     OR (NEW.people <> '{}'::text[] AND NEW.people IS DISTINCT FROM OLD.people)
     OR (NEW.tags <> '{}'::text[] AND NEW.tags IS DISTINCT FROM OLD.tags)
     OR (NEW.participants <> '[]'::jsonb AND NEW.participants IS DISTINCT FROM OLD.participants)
     OR (NEW.waiting_on IS NOT NULL AND NEW.waiting_on IS DISTINCT FROM OLD.waiting_on)
     OR (NEW.due_at IS NOT NULL AND NEW.due_at IS DISTINCT FROM OLD.due_at)
     OR (NEW.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at)
     OR (NEW.sensitivity <> 'normal' AND NEW.sensitivity IS DISTINCT FROM OLD.sensitivity)
     OR (to_jsonb(NEW)
         - 'fields' - 'fields_enc' - 'body' - 'body_enc' - 'attachments' - 'erased_at'
         - 'occurred_at' - 'source_date' - 'record_kind' - 'source_channel' - 'retention_mode'
         - 'media_types' - 'workspaces' - 'department' - 'people' - 'tags' - 'participants'
         - 'waiting_on' - 'due_at' - 'completed_at' - 'sensitivity')
        IS DISTINCT FROM
        (to_jsonb(OLD)
         - 'fields' - 'fields_enc' - 'body' - 'body_enc' - 'attachments' - 'erased_at'
         - 'occurred_at' - 'source_date' - 'record_kind' - 'source_channel' - 'retention_mode'
         - 'media_types' - 'workspaces' - 'department' - 'people' - 'tags' - 'participants'
         - 'waiting_on' - 'due_at' - 'completed_at' - 'sensitivity') THEN
    RAISE EXCEPTION 'an erasure only empties a version''s content, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Ensure legacy (pre-0009) erasure UPDATEs that only clear the original 6 columns
  -- still leave every V2 metadata column completely blanked.
  NEW.occurred_at := NULL;
  NEW.source_date := NULL;
  NEW.record_kind := NULL;
  NEW.source_channel := NULL;
  NEW.retention_mode := 'normal';
  NEW.media_types := '{}'::text[];
  NEW.workspaces := '{}'::text[];
  NEW.department := NULL;
  NEW.people := '{}'::text[];
  NEW.tags := '{}'::text[];
  NEW.participants := '[]'::jsonb;
  NEW.waiting_on := NULL;
  NEW.due_at := NULL;
  NEW.completed_at := NULL;
  NEW.sensitivity := 'normal';
  RETURN NEW;
END
$$;
--> statement-breakpoint

GRANT UPDATE (
  occurred_at, source_date, record_kind, source_channel, retention_mode,
  media_types, workspaces, department, people, tags, participants,
  waiting_on, due_at, completed_at, sensitivity
) ON record_versions TO nambox_app;
--> statement-breakpoint

-- Knowledge graph edges between canonical records (§11.5 composite FKs, RLS forced, append-only).
CREATE TABLE record_relations (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  from_record_id uuid NOT NULL,
  to_record_id   uuid NOT NULL,
  relation_type  text NOT NULL
                 CHECK (relation_type IN (
                   'references', 'replies_to', 'depends_on', 'blocks',
                   'supersedes', 'related_to', 'part_of', 'derived_from'
                 )),
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  audit_event_id uuid NOT NULL,
  UNIQUE (tenant_id, from_record_id, to_record_id, relation_type),
  CHECK (from_record_id <> to_record_id),
  FOREIGN KEY (from_record_id, tenant_id) REFERENCES records (id, tenant_id),
  FOREIGN KEY (to_record_id, tenant_id) REFERENCES records (id, tenant_id),
  FOREIGN KEY (audit_event_id, tenant_id) REFERENCES audit_events (id, tenant_id)
    DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint

CREATE TRIGGER record_relations_append_only
  BEFORE UPDATE OR DELETE ON record_relations
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint

ALTER TABLE record_relations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE record_relations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON record_relations
  FOR ALL TO nambox_app, nambox_verify
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
--> statement-breakpoint

GRANT SELECT, INSERT ON record_relations TO nambox_app;
--> statement-breakpoint
GRANT SELECT ON record_relations TO nambox_verify;
--> statement-breakpoint

-- Composite & partial GIN indexes for <50ms reads on 1,000+ records.
-- Per Decision 155, phi/vault rows are excluded from filter/sort/group indexes.
CREATE INDEX idx_records_tenant_kind_active
  ON records (tenant_id, kind, id DESC)
  WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX idx_rv_tenant_record_seq
  ON record_versions (tenant_id, record_id, seq DESC);
--> statement-breakpoint
CREATE INDEX idx_rv_tenant_occurred
  ON record_versions (tenant_id, occurred_at DESC, record_id DESC)
  WHERE sensitivity NOT IN ('phi', 'vault')
    AND fields_enc IS NULL
    AND NOT (jsonb_typeof(fields->'held') = 'string' AND btrim(fields->>'held') <> '')
    AND lower(btrim(coalesce(fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault');
--> statement-breakpoint
CREATE INDEX idx_rv_tenant_due
  ON record_versions (tenant_id, due_at ASC)
  WHERE due_at IS NOT NULL AND completed_at IS NULL
    AND sensitivity NOT IN ('phi', 'vault')
    AND fields_enc IS NULL
    AND NOT (jsonb_typeof(fields->'held') = 'string' AND btrim(fields->>'held') <> '')
    AND lower(btrim(coalesce(fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault');
--> statement-breakpoint
CREATE INDEX idx_rv_workspaces_gin
  ON record_versions USING gin (workspaces)
  WHERE sensitivity NOT IN ('phi', 'vault')
    AND fields_enc IS NULL
    AND NOT (jsonb_typeof(fields->'held') = 'string' AND btrim(fields->>'held') <> '')
    AND lower(btrim(coalesce(fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault');
--> statement-breakpoint
CREATE INDEX idx_rv_tags_gin
  ON record_versions USING gin (tags)
  WHERE sensitivity NOT IN ('phi', 'vault')
    AND fields_enc IS NULL
    AND NOT (jsonb_typeof(fields->'held') = 'string' AND btrim(fields->>'held') <> '')
    AND lower(btrim(coalesce(fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault');
--> statement-breakpoint
CREATE INDEX idx_rv_people_gin
  ON record_versions USING gin (people)
  WHERE sensitivity NOT IN ('phi', 'vault')
    AND fields_enc IS NULL
    AND NOT (jsonb_typeof(fields->'held') = 'string' AND btrim(fields->>'held') <> '')
    AND lower(btrim(coalesce(fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault');
--> statement-breakpoint
CREATE INDEX idx_relations_from
  ON record_relations (tenant_id, from_record_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX idx_relations_to
  ON record_relations (tenant_id, to_record_id, created_at DESC);
--> statement-breakpoint

-- Plain read-only SQL VIEWs with security_invoker = true (never materialized views, §11.5).
CREATE VIEW v_current_records WITH (security_invoker = true) AS
SELECT r.id,
       r.tenant_id,
       r.kind,
       r.current_version_id,
       r.created_at,
       r.deleted_at,
       v.seq,
       v.trashed,
       v.trashed_at,
       v.fields,
       v.attachments,
       v.content_hash,
       v.created_at AS version_created_at,
       v.source,
       v.erased_at,
       v.occurred_at,
       v.source_date,
       v.record_kind,
       v.source_channel,
       v.retention_mode,
       v.media_types,
       CASE
         WHEN v.erased_at IS NOT NULL
           OR v.fields_enc IS NOT NULL
           OR v.sensitivity IN ('phi', 'vault')
           OR (jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '')
           OR lower(btrim(coalesce(v.fields->>'sensitivity', 'normal'))) IN ('phi', 'vault')
         THEN '{}'::text[]
         WHEN cardinality(v.workspaces) > 0 THEN v.workspaces
         ELSE coalesce(
           CASE
             WHEN jsonb_typeof(v.fields->'workspaces') = 'array' AND jsonb_array_length(v.fields->'workspaces') > 0
             THEN nullif(ARRAY(
               SELECT DISTINCT btrim(elem #>> '{}')
                 FROM jsonb_array_elements(v.fields->'workspaces') AS elem
                WHERE jsonb_typeof(elem) = 'string' AND btrim(elem #>> '{}') <> ''
             ), '{}'::text[])
             ELSE NULL
           END,
           CASE
             WHEN jsonb_typeof(v.fields->'workspace_tags') = 'array' AND jsonb_array_length(v.fields->'workspace_tags') > 0
             THEN nullif(ARRAY(
               SELECT DISTINCT btrim(elem #>> '{}')
                 FROM jsonb_array_elements(v.fields->'workspace_tags') AS elem
                WHERE jsonb_typeof(elem) = 'string' AND btrim(elem #>> '{}') <> ''
             ), '{}'::text[])
             ELSE NULL
           END,
           '{}'::text[]
         )
       END AS workspaces,
       v.department,
       v.people,
       v.tags,
       v.participants,
       v.waiting_on,
       v.due_at,
       v.completed_at,
       CASE
         WHEN v.sensitivity <> 'normal' THEN v.sensitivity
         WHEN v.erased_at IS NULL AND (
           v.fields_enc IS NOT NULL
           OR (jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '')
         )
         THEN 'phi'
         WHEN v.erased_at IS NULL AND lower(btrim(coalesce(v.fields->>'sensitivity', 'normal'))) IN ('sensitive', 'phi', 'vault')
         THEN lower(btrim(v.fields->>'sensitivity'))
         ELSE v.sensitivity
       END AS sensitivity
  FROM records r
  JOIN record_versions v
    ON v.id = r.current_version_id
   AND v.tenant_id = r.tenant_id;
--> statement-breakpoint

CREATE VIEW v_outbox_ledger WITH (security_invoker = true) AS
SELECT id,
       tenant_id,
       action_type,
       state,
       outcome,
       origin,
       rationale,
       about_record_id,
       created_at,
       decided_at,
       expires_at,
       erased_at
  FROM action_proposals;
--> statement-breakpoint

CREATE VIEW v_lifemap_open_loops WITH (security_invoker = true) AS
SELECT *
  FROM v_current_records
 WHERE deleted_at IS NULL
   AND NOT trashed
   AND completed_at IS NULL
   AND (waiting_on IS NOT NULL OR due_at IS NOT NULL)
   AND sensitivity NOT IN ('phi', 'vault');
--> statement-breakpoint

CREATE VIEW v_lifemap_money WITH (security_invoker = true) AS
SELECT *
  FROM v_current_records
 WHERE deleted_at IS NULL
   AND NOT trashed
   AND sensitivity NOT IN ('phi', 'vault')
   AND (record_kind IN ('receipt', 'invoice', 'payment', 'upi', 'bill')
        OR 'money' = ANY (tags)
        OR 'finance' = ANY (workspaces));
--> statement-breakpoint

CREATE VIEW v_lifemap_subscriptions WITH (security_invoker = true) AS
SELECT *
  FROM v_current_records
 WHERE deleted_at IS NULL
   AND NOT trashed
   AND sensitivity NOT IN ('phi', 'vault')
   AND (record_kind = 'subscription' OR 'subscription' = ANY (tags));
--> statement-breakpoint

CREATE VIEW v_lifemap_deals WITH (security_invoker = true) AS
SELECT *
  FROM v_current_records
 WHERE deleted_at IS NULL
   AND NOT trashed
   AND sensitivity NOT IN ('phi', 'vault')
   AND (kind = 'deal' OR record_kind = 'deal' OR 'deal' = ANY (tags));
--> statement-breakpoint

GRANT SELECT ON
  v_current_records,
  v_outbox_ledger,
  v_lifemap_open_loops,
  v_lifemap_money,
  v_lifemap_subscriptions,
  v_lifemap_deals
TO nambox_app, nambox_verify;
