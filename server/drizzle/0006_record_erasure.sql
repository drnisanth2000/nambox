-- Erasure (§11.4, decision 246): the one audited path that removes a record's content from its history.
--
-- Versions, proposal snapshots and telemetry stay append-only for every ordinary write. A transaction may
-- blank them only after it has written its own record.erase audit event naming the record, and named
-- that event in the setting nambox.erase_event. Even then a row can only be emptied, once: sender,
-- subject, text, attachments and changes go; ids, hashes, sequence numbers and times stay, so the audit
-- chain still verifies. audit_events itself is never touched. Nothing here deletes a row.

ALTER TABLE record_versions ADD COLUMN erased_at timestamptz;
--> statement-breakpoint
ALTER TABLE proposal_items ADD COLUMN erased_at timestamptz;
--> statement-breakpoint
ALTER TABLE proposals ADD COLUMN erased_at timestamptz;
--> statement-breakpoint
ALTER TABLE action_proposals ADD COLUMN erased_at timestamptz;
--> statement-breakpoint

-- The record this transaction is erasing, or NULL. Valid only when the named event is a record.erase
-- event of this tenant, naming a record, and written by this very transaction: stamped with this
-- transaction's now(), and still the tenant's latest event (appending takes the head row's lock and keeps
-- it to commit, so no other transaction can have appended since). xmin is not used: an event appended
-- after a savepoint carries the subtransaction's id, not pg_current_xact_id().
CREATE FUNCTION erasing_record(tenant uuid) RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE
  run_event uuid := nullif(current_setting('nambox.erase_event', true), '')::uuid;
  target uuid;
BEGIN
  IF run_event IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT (e.detail ->> 'record_id')::uuid INTO target
    FROM audit_events e
   WHERE e.id = run_event AND e.tenant_id = tenant
     AND e.action = 'record.erase'
     AND e.at = now()
     AND e.seq = (SELECT h.last_seq FROM audit_heads h WHERE h.tenant_id = tenant);
  RETURN target;
END
$$;
--> statement-breakpoint

-- Versions: no delete ever; an update only empties the content of a version of the record being
-- erased, once.
DROP TRIGGER record_versions_append_only ON record_versions;
--> statement-breakpoint
CREATE TRIGGER record_versions_no_delete
  BEFORE DELETE ON record_versions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE FUNCTION erase_version_only() RETURNS trigger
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
     OR (to_jsonb(NEW) - 'fields' - 'fields_enc' - 'body' - 'body_enc' - 'attachments' - 'erased_at')
        IS DISTINCT FROM
        (to_jsonb(OLD) - 'fields' - 'fields_enc' - 'body' - 'body_enc' - 'attachments' - 'erased_at') THEN
    RAISE EXCEPTION 'an erasure only empties a version''s content, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER record_versions_erase_only
  BEFORE UPDATE ON record_versions
  FOR EACH ROW EXECUTE FUNCTION erase_version_only();
--> statement-breakpoint

-- Proposal snapshots: the same rule for the items about the record being erased.
DROP TRIGGER proposal_items_append_only ON proposal_items;
--> statement-breakpoint
CREATE TRIGGER proposal_items_no_delete
  BEFORE DELETE ON proposal_items
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE FUNCTION erase_item_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF erasing_record(OLD.tenant_id) IS DISTINCT FROM OLD.record_id THEN
    RAISE EXCEPTION 'proposal_items is append-only: only an audited erasure empties a snapshot'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.erased_at IS NOT NULL
     OR NEW.erased_at IS NULL
     OR EXISTS (SELECT 1 FROM proposals p WHERE p.id = OLD.proposal_id AND p.state = 'pending')
     OR NEW.fields <> '{}'::jsonb OR NEW.fields_enc IS NOT NULL
     OR NEW.body <> '' OR NEW.attachments <> '[]'::jsonb OR NEW.changes <> '[]'::jsonb
     OR (to_jsonb(NEW) - 'fields' - 'fields_enc' - 'body' - 'attachments' - 'changes' - 'erased_at')
        IS DISTINCT FROM
        (to_jsonb(OLD) - 'fields' - 'fields_enc' - 'body' - 'attachments' - 'changes' - 'erased_at') THEN
    RAISE EXCEPTION 'an erasure only empties a settled snapshot''s content, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER proposal_items_erase_only
  BEFORE UPDATE ON proposal_items
  FOR EACH ROW EXECUTE FUNCTION erase_item_only();
--> statement-breakpoint

-- Proposal headers: the rationale and the owner's note may quote the mail. Under an erasure of a
-- record the proposal touches, they are replaced by a fixed marker and nothing else moves.
CREATE OR REPLACE FUNCTION check_proposal_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target uuid := erasing_record(OLD.tenant_id);
BEGIN
  IF target IS NOT NULL AND EXISTS (
       SELECT 1 FROM proposal_items i WHERE i.proposal_id = OLD.id AND i.record_id = target) THEN
    IF OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL
       OR OLD.state = 'pending'
       OR NEW.rationale <> '[erased]' OR NEW.owner_note IS NOT NULL
       OR (to_jsonb(NEW) - 'rationale' - 'owner_note' - 'erased_at')
          IS DISTINCT FROM (to_jsonb(OLD) - 'rationale' - 'owner_note' - 'erased_at') THEN
      RAISE EXCEPTION 'an erasure only empties a settled proposal''s text, once' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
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

-- Actions about the record: params keep only ids (mail_id, mail_ids, after_action_id); the rationale
-- and the owner's note are replaced. Only actions already settled: a pending or still-waiting action is
-- left alone, so erasure never changes what the owner is being asked.
CREATE OR REPLACE FUNCTION check_action_decision() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target uuid := erasing_record(OLD.tenant_id);
BEGIN
  IF target IS NOT NULL AND (OLD.about_record_id = target OR OLD.params ->> 'mail_id' = target::text) THEN
    IF OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL
       OR OLD.state = 'pending' OR (OLD.state = 'approved' AND OLD.outcome IS NULL)
       OR NEW.params IS DISTINCT FROM (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb)
                                         FROM jsonb_each(OLD.params) AS p(k, v)
                                        WHERE k IN ('mail_id', 'mail_ids', 'after_action_id'))
       OR NEW.rationale <> '[erased]' OR NEW.owner_note IS NOT NULL
       OR (to_jsonb(NEW) - 'params' - 'rationale' - 'owner_note' - 'erased_at')
          IS DISTINCT FROM (to_jsonb(OLD) - 'params' - 'rationale' - 'owner_note' - 'erased_at') THEN
      RAISE EXCEPTION 'an erasure only empties a settled action''s text, once'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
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

-- Telemetry: "object_id is set to NULL when its record is erased" (§ telemetry, erasure). The 13-month
-- clearing keeps its own event; an erasure clears the rows naming the erased record, at any age.
CREATE OR REPLACE FUNCTION telemetry.only_clear_object_id() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  run_event uuid := nullif(current_setting('nambox.clear_event', true), '')::uuid;
BEGIN
  IF NOT (OLD.object_id IS NOT NULL AND NEW.object_id IS NULL
          AND (to_jsonb(NEW) - 'object_id') = (to_jsonb(OLD) - 'object_id')) THEN
    RAISE EXCEPTION 'telemetry is append-only: the only allowed update sets object_id to null'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF run_event IS NULL AND erasing_record(OLD.tenant_id) = OLD.object_id THEN
    RETURN NEW;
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

-- Column grants: the app may write only the columns an erasure empties.
GRANT UPDATE (fields, fields_enc, body, body_enc, attachments, erased_at) ON record_versions TO nambox_app;
--> statement-breakpoint
GRANT UPDATE (fields, fields_enc, body, attachments, changes, erased_at) ON proposal_items TO nambox_app;
