import {
  bigint, boolean, customType, date, integer, jsonb, numeric, pgSchema, pgTable,
  smallint, text, timestamp, uuid,
} from 'drizzle-orm/pg-core';

/**
 * Typed table definitions for queries. The tables themselves are created by
 * the hand-written SQL in server/drizzle/, which also holds the triggers,
 * policies and grants that drizzle cannot express. A test checks that every
 * column here exists in the migrated database.
 */

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const tz = { withTimezone: true } as const;

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const records = pgTable('records', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind').notNull(),
  currentVersionId: uuid('current_version_id').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  deletedAt: timestamp('deleted_at', tz),
});

export const recordVersions = pgTable('record_versions', {
  id: uuid('id').primaryKey(),
  recordId: uuid('record_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  seq: integer('seq').notNull(),
  parentVersionId: uuid('parent_version_id'),
  trashed: boolean('trashed').notNull(),
  trashedAt: timestamp('trashed_at', tz),
  fields: jsonb('fields').notNull(),
  fieldsEnc: jsonb('fields_enc'),
  body: text('body').notNull(),
  bodyEnc: bytea('body_enc'),
  attachments: jsonb('attachments').notNull(),
  contentHash: text('content_hash').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  createdBy: uuid('created_by'),
  source: text('source').notNull(),
  auditEventId: uuid('audit_event_id').notNull(),
  erasedAt: timestamp('erased_at', tz),
  occurredAt: timestamp('occurred_at', tz),
  sourceDate: date('source_date'),
  recordKind: text('record_kind'),
  sourceChannel: text('source_channel'),
  retentionMode: text('retention_mode').notNull(),
  mediaTypes: text('media_types').array().notNull(),
  workspaces: text('workspaces').array().notNull(),
  department: text('department'),
  people: text('people').array().notNull(),
  tags: text('tags').array().notNull(),
  participants: jsonb('participants').notNull(),
  waitingOn: text('waiting_on'),
  dueAt: timestamp('due_at', tz),
  completedAt: timestamp('completed_at', tz),
  sensitivity: text('sensitivity').notNull(),
});

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  seq: bigint('seq', { mode: 'bigint' }).notNull(),
  at: timestamp('at', tz).notNull(),
  actorId: uuid('actor_id'),
  actorKind: text('actor_kind').notNull(),
  onBehalfOf: uuid('on_behalf_of'),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  proposalId: uuid('proposal_id'),
  recordId: uuid('record_id'),
  versionId: uuid('version_id'),
  contentHash: text('content_hash'),
  reason: text('reason'),
  detail: jsonb('detail'),
  receipt: jsonb('receipt'),
  prevHash: text('prev_hash'),
  eventHash: text('event_hash').notNull(),
});

export const auditHeads = pgTable('audit_heads', {
  tenantId: uuid('tenant_id').primaryKey(),
  lastSeq: bigint('last_seq', { mode: 'bigint' }).notNull(),
  lastHash: text('last_hash'),
});

export const telemetry = pgSchema('telemetry');

export const engineEvents = telemetry.table('engine_events', {
  eventId: uuid('event_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  objectId: uuid('object_id'),
  attemptSeq: smallint('attempt_seq').notNull(),
  arrivedAt: timestamp('arrived_at', tz).notNull(),
  decidedAt: timestamp('decided_at', tz),
  channel: text('channel').notNull(),
  box: text('box').notNull(),
  engine: text('engine').notNull(),
  outcome: text('outcome').notNull(),
  confidence: numeric('confidence'),
  model: text('model'),
  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  costMicros: bigint('cost_micros', { mode: 'bigint' }).notNull(),
  proposalId: uuid('proposal_id'),
  shapeId: uuid('shape_id').notNull(),
  sopId: uuid('sop_id'),
  novelShape: boolean('novel_shape').notNull(),
  arm: text('arm').notNull(),
  seedVersion: smallint('seed_version').notNull(),
  phi: boolean('phi').notNull(),
});

export const ownerDecisions = telemetry.table('owner_decisions', {
  decisionId: uuid('decision_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  eventId: uuid('event_id').notNull(),
  action: text('action').notNull(),
  matchedProposal: boolean('matched_proposal').notNull(),
  decidedAt: timestamp('decided_at', tz).notNull(),
});

export const sopEvents = telemetry.table('sop_events', {
  sopEventId: uuid('sop_event_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  sopId: uuid('sop_id').notNull(),
  kind: text('kind').notNull(),
  eventId: uuid('event_id'),
  at: timestamp('at', tz).notNull(),
});

export const monthlyAggregates = telemetry.table('monthly_aggregates', {
  tenantId: uuid('tenant_id').notNull(),
  month: date('month').notNull(),
  arm: text('arm').notNull(),
  objectsArrived: bigint('objects_arrived', { mode: 'bigint' }).notNull(),
  neededModel: bigint('needed_model', { mode: 'bigint' }).notNull(),
  touchRate: numeric('touch_rate'),
  llmCalls: bigint('llm_calls', { mode: 'bigint' }).notNull(),
  costMicros: bigint('cost_micros', { mode: 'bigint' }).notNull(),
  writtenAt: timestamp('written_at', tz).notNull(),
});

export const registries = pgTable('registries', {
  tenantId: uuid('tenant_id').primaryKey(),
  registry: jsonb('registry').notNull(),
});

export const proposals = pgTable('proposals', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  state: text('state').notNull(),
  origin: text('origin').notNull(),
  onBehalfOf: text('on_behalf_of'),
  rationale: text('rationale').notNull(),
  expiresAt: timestamp('expires_at', tz).notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  decidedAt: timestamp('decided_at', tz),
  ownerNote: text('owner_note'),
  erasedAt: timestamp('erased_at', tz),
});

export const proposalItems = pgTable('proposal_items', {
  proposalId: uuid('proposal_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  position: integer('position').notNull(),
  recordId: uuid('record_id').notNull(),
  kind: text('kind').notNull(),
  baseVersionId: uuid('base_version_id'),
  baseContentHash: text('base_content_hash'),
  fields: jsonb('fields').notNull(),
  fieldsEnc: jsonb('fields_enc'),
  body: text('body').notNull(),
  attachments: jsonb('attachments').notNull(),
  trashed: boolean('trashed').notNull(),
  contentHash: text('content_hash').notNull(),
  changes: jsonb('changes').notNull(),
  erasedAt: timestamp('erased_at', tz),
});

export const actionProposals = pgTable('action_proposals', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  actionType: text('action_type').notNull(),
  params: jsonb('params').notNull(),
  actionHash: text('action_hash').notNull(),
  state: text('state').notNull(),
  origin: text('origin').notNull(),
  onBehalfOf: text('on_behalf_of'),
  rationale: text('rationale').notNull(),
  expiresAt: timestamp('expires_at', tz).notNull(),
  aboutRecordId: uuid('about_record_id'),
  createdAt: timestamp('created_at', tz).notNull(),
  decidedAt: timestamp('decided_at', tz),
  outcome: text('outcome'),
  receipt: jsonb('receipt'),
  ownerNote: text('owner_note'),
  erasedAt: timestamp('erased_at', tz),
});

export const idempotencyKeys = pgTable('idempotency_keys', {
  tenantId: uuid('tenant_id').notNull(),
  key: text('key').notNull(),
  ok: boolean('ok').notNull(),
  response: jsonb('response').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const killSwitches = pgTable('kill_switches', {
  tenantId: uuid('tenant_id').primaryKey(),
  isOn: boolean('is_on').notNull(),
  changedAt: timestamp('changed_at', tz),
});

export const secrets = pgTable('secrets', {
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  keyVersion: integer('key_version').notNull(),
  nonce: bytea('nonce').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  authTag: bytea('auth_tag').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  updatedAt: timestamp('updated_at', tz).notNull(),
});

export const setups = pgTable('setups', {
  tenantId: uuid('tenant_id').primaryKey(),
  done: boolean('done').notNull(),
  workspaces: jsonb('workspaces').notNull(),
  pdfFolders: jsonb('pdf_folders').notNull(),
  updatedAt: timestamp('updated_at', tz).notNull(),
});

export const authPasskeys = pgTable('auth_passkeys', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  credentialId: text('credential_id').notNull(),
  publicKey: bytea('public_key').notNull(),
  counter: bigint('counter', { mode: 'number' }).notNull(),
  transports: jsonb('transports').notNull(),
  deviceName: text('device_name').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  lastUsedAt: timestamp('last_used_at', tz),
  revokedAt: timestamp('revoked_at', tz),
});

export const authChallenges = pgTable('auth_challenges', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text('kind').notNull(),
  challenge: text('challenge').notNull(),
  expiresAt: timestamp('expires_at', tz).notNull(),
  usedAt: timestamp('used_at', tz),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const authSessions = pgTable('auth_sessions', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  passkeyId: uuid('passkey_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  deviceName: text('device_name').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  lastSeenAt: timestamp('last_seen_at', tz).notNull(),
  expiresAt: timestamp('expires_at', tz).notNull(),
  revokedAt: timestamp('revoked_at', tz),
});

export const helperPairingCodes = pgTable('helper_pairing_codes', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  codeHash: text('code_hash').notNull(),
  deviceName: text('device_name').notNull(),
  expiresAt: timestamp('expires_at', tz).notNull(),
  usedAt: timestamp('used_at', tz),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const helperDevices = pgTable('helper_devices', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  pairedAt: timestamp('paired_at', tz).notNull(),
  lastSeenAt: timestamp('last_seen_at', tz),
  revokedAt: timestamp('revoked_at', tz),
});

export const helperJobs = pgTable('helper_jobs', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  actionProposalId: uuid('action_proposal_id').notNull(),
  actionType: text('action_type').notNull(),
  params: jsonb('params').notNull(),
  state: text('state').notNull(),
  targetDeviceId: uuid('target_device_id'),
  claimId: uuid('claim_id'),
  claimedByDeviceId: uuid('claimed_by_device_id'),
  claimedAt: timestamp('claimed_at', tz),
  leaseExpiresAt: timestamp('lease_expires_at', tz),
  completedAt: timestamp('completed_at', tz),
  receipt: jsonb('receipt'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const rules = pgTable('rules', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  source: text('source').notNull(),
  enabled: boolean('enabled').notNull(),
  whenClause: jsonb('when_clause').notNull(),
  thenClause: jsonb('then_clause').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  updatedAt: timestamp('updated_at', tz).notNull(),
});

export const ruleCorrections = pgTable('rule_corrections', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  patternKind: text('pattern_kind').notNull(),
  patternValue: text('pattern_value').notNull(),
  targetKind: text('target_kind').notNull(),
  targetValue: text('target_value').notNull(),
  correctionCount: integer('correction_count').notNull(),
  offerState: text('offer_state').notNull(),
  ruleId: uuid('rule_id'),
  createdAt: timestamp('created_at', tz).notNull(),
  updatedAt: timestamp('updated_at', tz).notNull(),
});

export const suggestionOverrides = pgTable('suggestion_overrides', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  caseKey: text('case_key').notNull(),
  suggestionKind: text('suggestion_kind').notNull(),
  suggestionValue: text('suggestion_value').notNull(),
  source: text('source').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
});

export const recordRelations = pgTable('record_relations', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  fromRecordId: uuid('from_record_id').notNull(),
  toRecordId: uuid('to_record_id').notNull(),
  relationType: text('relation_type').notNull(),
  createdAt: timestamp('created_at', tz).notNull(),
  createdBy: uuid('created_by'),
  auditEventId: uuid('audit_event_id').notNull(),
});

/** Every table defined above, for the column check. */
export const ALL_TABLES = {
  'public.tenants': tenants,
  'public.records': records,
  'public.record_versions': recordVersions,
  'public.record_relations': recordRelations,
  'public.audit_events': auditEvents,
  'public.audit_heads': auditHeads,
  'telemetry.engine_events': engineEvents,
  'telemetry.owner_decisions': ownerDecisions,
  'telemetry.sop_events': sopEvents,
  'telemetry.monthly_aggregates': monthlyAggregates,
  'public.registries': registries,
  'public.proposals': proposals,
  'public.proposal_items': proposalItems,
  'public.action_proposals': actionProposals,
  'public.idempotency_keys': idempotencyKeys,
  'public.kill_switches': killSwitches,
  'public.secrets': secrets,
  'public.setups': setups,
  'public.rules': rules,
  'public.rule_corrections': ruleCorrections,
  'public.suggestion_overrides': suggestionOverrides,
  'public.auth_passkeys': authPasskeys,
  'public.auth_challenges': authChallenges,
  'public.auth_sessions': authSessions,
  'public.helper_pairing_codes': helperPairingCodes,
  'public.helper_devices': helperDevices,
  'public.helper_jobs': helperJobs,
} as const;
