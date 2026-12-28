// Round-3 (R3-04, D1, D2, C5): Canonical Postgres-backed tenant TaxonomyService.
// Persists workspaces, NamBox labels (`nb_labels`), and tags in a single canonical `records` row
// (`kind = 'taxonomy_config'`) with immutable `record_versions` and hash-chained `audit_events`
// under tenant RLS (§11.5, V2-25). Zero new SQL migrations or tables.
import type { Sql, TransactionSql } from 'postgres';
import type { Registry } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, type Actor } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  TAXONOMY_CONFIG_SECRET_KEY,
  matchRecipientProfile,
  validateRecipientProfiles,
  type MatchedRecipientProfile,
  type RecipientProfile,
  type SecretStoreLike,
  type TaxonomyConfig,
  type TaxonomyItem,
} from './SettingsConfigService.js';

export { matchRecipientProfile, validateRecipientProfiles };
export type { MatchedRecipientProfile, RecipientProfile, TaxonomyConfig, TaxonomyItem };

export const TAXONOMY_CONFIG_KIND = 'taxonomy_config' as const;
export type TaxonomyGroup = 'workspaces' | 'nb_labels' | 'tags';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TAXONOMY_ITEMS = 60;
const MAX_LABEL_CHARS = 60;
const MAX_ITEM_ALIASES = 20;

const GROUP_PREFIX: Record<TaxonomyGroup, string> = {
  workspaces: 'ws',
  nb_labels: 'lbl',
  tags: 'tag',
};

const DEFAULT_PASTEL_COLORS = [
  '#E8F0FE',
  '#DFF3E9',
  '#FDEFD0',
  '#EDE6FB',
  '#FAE7E7',
  '#E0F2FE',
] as const;

const DEFAULT_TAXONOMY: TaxonomyConfig = {
  workspaces: [
    { id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false },
    { id: 'ws-home-bills', name: 'Home & Bills', color: '#FDEFD0', archived: false },
    { id: 'ws-education', name: 'Education', color: '#EDE6FB', archived: false },
    { id: 'ws-personal', name: 'Personal', color: '#DFF3E9', archived: false },
  ],
  tags: [
    { id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false },
    { id: 'tag-tax', name: 'Tax', color: '#FAE7E7', archived: false },
    { id: 'tag-finance', name: 'Finance', color: '#DFF3E9', archived: false },
    { id: 'tag-credentials', name: 'Credentials', color: '#EDE6FB', archived: false },
  ],
  nb_labels: [
    { id: 'lbl-needs-reply', name: 'Needs reply', color: '#E8F0FE', archived: false },
    { id: 'lbl-waiting', name: 'Waiting on', color: '#FDEFD0', archived: false },
    { id: 'lbl-filed', name: 'Filed', color: '#DFF3E9', archived: false },
  ],
};

/** Shared advisory lock key for tenant taxonomy mutations (compatible with SetupService). */
export function taxonomyAdvisoryLockKey(tenantId: string): string {
  return `${tenantId}:taxonomy_config`;
}

function cloneItem(item: TaxonomyItem): TaxonomyItem {
  return {
    id: item.id,
    name: item.name,
    color: item.color,
    archived: item.archived,
    ...(item.aliases && item.aliases.length > 0 ? { aliases: [...item.aliases] } : {}),
  };
}

function cloneDefaultTaxonomy(): TaxonomyConfig {
  return {
    workspaces: DEFAULT_TAXONOMY.workspaces.map(cloneItem),
    tags: DEFAULT_TAXONOMY.tags.map(cloneItem),
    nb_labels: DEFAULT_TAXONOMY.nb_labels.map(cloneItem),
  };
}

function makeUniqueSlugId(
  prefix: string,
  name: string,
  usedLowerIds: Set<string>,
  fallbackIndex: number,
): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(fallbackIndex);
  const base = `${prefix}-${slug}`.slice(0, 64);
  let candidate = base;
  let suffix = 2;
  while (usedLowerIds.has(candidate.toLowerCase())) {
    const tail = `-${suffix++}`;
    candidate = `${base.slice(0, 64 - tail.length)}${tail}`;
  }
  usedLowerIds.add(candidate.toLowerCase());
  return candidate;
}

function collectNormalizedAliases(
  sources: readonly (unknown[] | undefined)[],
  currentId: string,
  currentName: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>([currentId.toLowerCase(), currentName.toLowerCase()]);
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const raw of src) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > MAX_LABEL_CHARS || CONTROL_RE.test(trimmed)) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(trimmed);
      if (out.length >= MAX_ITEM_ALIASES) return out;
    }
  }
  return out;
}

function normalizeTaxonomyList(
  raw: unknown,
  group: TaxonomyGroup,
  existingList: readonly TaxonomyItem[] = [],
): TaxonomyItem[] {
  if (!Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', `${group} must be an array`);
  }
  if (raw.length > MAX_TAXONOMY_ITEMS) {
    throw new ApiError(422, 'invalid_params', `At most ${MAX_TAXONOMY_ITEMS} items are allowed in ${group}`);
  }
  const existingById = new Map<string, TaxonomyItem>();
  const reservedExistingIds = new Set<string>();
  for (const item of existingList) {
    const lowerId = item.id.toLowerCase();
    existingById.set(lowerId, item);
    reservedExistingIds.add(lowerId);
  }

  const out: TaxonomyItem[] = [];
  const seenNames = new Set<string>();
  const assignedIds = new Set<string>();
  const prefix = GROUP_PREFIX[group];

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiError(422, 'invalid_params', `Each item in ${group} must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || name.length > MAX_LABEL_CHARS || CONTROL_RE.test(name)) {
      throw new ApiError(
        422,
        'invalid_params',
        `Each item in ${group} needs a name (1-${MAX_LABEL_CHARS} chars)`,
      );
    }
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seenNames.add(nameKey);

    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const matchedExisting = rawId ? existingById.get(rawId.toLowerCase()) : undefined;

    let finalId: string;
    if (matchedExisting && !assignedIds.has(matchedExisting.id.toLowerCase())) {
      // D2: preserve immutable canonical ID on rename (name updates, ID never changes).
      finalId = matchedExisting.id;
      assignedIds.add(finalId.toLowerCase());
    } else {
      const blockedIds = new Set<string>([...reservedExistingIds, ...assignedIds]);
      if (rawId && VALID_ID_RE.test(rawId)) {
        let candidate = rawId.slice(0, 64);
        let suffix = 2;
        while (blockedIds.has(candidate.toLowerCase())) {
          const tail = `-${suffix++}`;
          candidate = `${rawId.slice(0, 64 - tail.length)}${tail}`;
        }
        finalId = candidate;
      } else {
        finalId = makeUniqueSlugId(prefix, name, blockedIds, i + 1);
      }
      assignedIds.add(finalId.toLowerCase());
    }

    const color = typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color.trim())
      ? obj.color.trim().toUpperCase()
      : (matchedExisting?.color ?? DEFAULT_PASTEL_COLORS[out.length % DEFAULT_PASTEL_COLORS.length]!);

    // Qodo #1: preserve prior names as aliases on rename so existing records tagged with the
    // previous display name remain queryable under both the immutable ID and new display name.
    const renamedPrior = matchedExisting && matchedExisting.name.toLowerCase() !== nameKey
      ? [matchedExisting.name]
      : undefined;
    const aliases = collectNormalizedAliases(
      [
        matchedExisting?.aliases,
        renamedPrior,
        Array.isArray(obj.aliases) ? obj.aliases : undefined,
      ],
      finalId,
      name,
    );

    out.push({
      id: finalId,
      name,
      color,
      archived: obj.archived === true,
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  }

  // Strip any historical alias that now collides with an active item's current name.
  const activeNames = new Set(
    out.filter((item) => !item.archived).map((item) => item.name.toLowerCase()),
  );
  for (const item of out) {
    if (!item.aliases || item.aliases.length === 0) continue;
    const filtered = item.aliases.filter((a) => !activeNames.has(a.toLowerCase()));
    if (filtered.length > 0) {
      item.aliases = filtered;
    } else {
      delete item.aliases;
    }
  }

  return out;
}

function normalizeTaxonomyConfig(raw: unknown, existing?: TaxonomyConfig): TaxonomyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const fallback = existing ?? cloneDefaultTaxonomy();
  const nb_labels = obj.nb_labels === undefined
    ? fallback.nb_labels.map(cloneItem)
    : normalizeTaxonomyList(obj.nb_labels, 'nb_labels', existing?.nb_labels);

  const recipient_profiles = obj.recipient_profiles === undefined
    ? existing?.recipient_profiles?.map((p) => ({ ...p, email_addresses: [...p.email_addresses] }))
    : validateRecipientProfiles(obj.recipient_profiles);

  if (recipient_profiles) {
    const existingNames = new Set(nb_labels.map((l) => l.name.toLowerCase()));
    const existingIds = new Set(nb_labels.map((l) => l.id.toLowerCase()));
    for (const profile of recipient_profiles) {
      if (profile.archived) continue;
      const labelName = profile.display_label.slice(0, 50).trim();
      if (!labelName || existingNames.has(labelName.toLowerCase())) continue;
      if (nb_labels.length >= MAX_TAXONOMY_ITEMS) {
        throw new ApiError(422, 'invalid_params', `At most ${MAX_TAXONOMY_ITEMS} items are allowed in nb_labels`);
      }
      existingNames.add(labelName.toLowerCase());
      const finalId = makeUniqueSlugId('lbl-rcpt', profile.ai_alias, existingIds, nb_labels.length + 1);
      nb_labels.push({
        id: finalId,
        name: labelName,
        color: '#E0F2FE',
        archived: false,
      });
    }
  }

  return {
    workspaces: obj.workspaces === undefined
      ? fallback.workspaces.map(cloneItem)
      : normalizeTaxonomyList(obj.workspaces, 'workspaces', existing?.workspaces),
    tags: obj.tags === undefined
      ? fallback.tags.map(cloneItem)
      : normalizeTaxonomyList(obj.tags, 'tags', existing?.tags),
    nb_labels,
    ...(recipient_profiles !== undefined ? { recipient_profiles } : {}),
  };
}

function serializeTaxonomyItems(items: readonly TaxonomyItem[]): Json[] {
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    color: item.color,
    archived: item.archived,
    ...(item.aliases && item.aliases.length > 0 ? { aliases: item.aliases } : {}),
  }));
}

function serializeRecipientProfiles(profiles: readonly RecipientProfile[]): Json[] {
  return profiles.map((p) => ({
    id: p.id,
    email_addresses: [...p.email_addresses],
    display_label: p.display_label,
    ai_alias: p.ai_alias,
    ai_role: p.ai_role,
    ...(p.default_workspace !== undefined ? { default_workspace: p.default_workspace } : {}),
    ...(p.filing_subfolder !== undefined ? { filing_subfolder: p.filing_subfolder } : {}),
    ...(p.archived ? { archived: true } : {}),
  }));
}

function toRecordFields(config: TaxonomyConfig): Record<string, Json> {
  return {
    workspaces: serializeTaxonomyItems(config.workspaces),
    tags: serializeTaxonomyItems(config.tags),
    nb_labels: serializeTaxonomyItems(config.nb_labels),
    ...(config.recipient_profiles !== undefined
      ? { recipient_profiles: serializeRecipientProfiles(config.recipient_profiles) }
      : {}),
  };
}

interface StoredTaxonomyRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
}

export interface TaxonomyServiceOptions {
  sql: Sql;
  tenantId: string;
  /** Optional legacy SecretStore for one-time lazy migration from `taxonomy_config` secret key. */
  secrets?: Pick<SecretStoreLike, 'get'>;
}

export class TaxonomyService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly secrets: Pick<SecretStoreLike, 'get'> | undefined;

  constructor(opts: TaxonomyServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.secrets = opts.secrets;
  }

  private get ownerActor(): Actor {
    return { id: this.tenantId, kind: 'owner' };
  }

  private async lockTaxonomy(tx: TransactionSql): Promise<void> {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${taxonomyAdvisoryLockKey(this.tenantId)}, 0))`;
  }

  /**
   * Acquires the shared per-tenant registry advisory lock (same key as SetupService and ServerApi)
   * BEFORE any write that locks `audit_heads`, preventing lock-order inversion deadlocks.
   */
  private async lockRegistry(tx: TransactionSql): Promise<void> {
    await tx`SELECT pg_advisory_xact_lock(72491, hashtext(${this.tenantId}))`;
  }

  /**
   * Qodo #3 + CR Major #1: Synchronizes `registries.registry` `workspace_tags` facet `options`
   * inside the same transaction with active (non-archived) workspace names plus their historical
   * rename `aliases` (deduped case-insensitively), so existing mail tagged with a pre-rename name
   * remains valid on subsequent writes (`tagMail` / `editRecord`) while archived workspaces stay hidden.
   */
  private async syncRegistryWorkspaceOptions(
    tx: TransactionSql,
    workspaces: readonly TaxonomyItem[],
  ): Promise<void> {
    const [row] = await tx<{ registry: Registry }[]>`
      SELECT registry FROM registries WHERE tenant_id = ${this.tenantId} FOR UPDATE
    `;
    if (!row) return;
    const registry = structuredClone(row.registry);
    const def = registry.facets?.find((f) => f.key === 'workspace_tags');
    if (!def) return;
    const optionNames: string[] = [];
    const seenLower = new Set<string>();
    const activeWorkspaces = workspaces.filter((w) => !w.archived);
    for (const ws of activeWorkspaces) {
      const lower = ws.name.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        optionNames.push(ws.name);
      }
    }
    for (const ws of activeWorkspaces) {
      for (const alias of ws.aliases ?? []) {
        const trimmed = alias.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          optionNames.push(trimmed);
        }
      }
    }
    def.options = optionNames.map((name, position) => ({ key: name, label: name, position }));
    await tx`
      UPDATE registries
         SET registry = ${JSON.stringify(registry)}::text::jsonb
       WHERE tenant_id = ${this.tenantId}
    `;
  }

  private async readCurrentRow(tx: TransactionSql): Promise<StoredTaxonomyRow | null> {
    const [row] = await tx<StoredTaxonomyRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id AND v.tenant_id = r.tenant_id
       WHERE r.kind = ${TAXONOMY_CONFIG_KIND}
         AND r.deleted_at IS NULL
       ORDER BY r.created_at ASC
       LIMIT 1
    `;
    return row ?? null;
  }

  private parseRow(row: StoredTaxonomyRow): TaxonomyConfig {
    try {
      return normalizeTaxonomyConfig(row.fields);
    } catch {
      return cloneDefaultTaxonomy();
    }
  }

  private async readLegacySecret(): Promise<TaxonomyConfig | null> {
    if (!this.secrets) return null;
    // Propagate transient SecretStore/DB errors so getTaxonomyConfig() never commits defaults
    // that would permanently shadow an existing legacy SecretStore taxonomy.
    const raw = await this.secrets.get(this.tenantId, TAXONOMY_CONFIG_SECRET_KEY);
    if (!raw) return null;
    try {
      return normalizeTaxonomyConfig(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }

  private async mergeSetupWorkspaces(tx: TransactionSql, base: TaxonomyConfig): Promise<TaxonomyConfig> {
    try {
      const [setupRow] = await tx<{ workspaces: Array<{ name?: unknown }> }[]>`
        SELECT workspaces FROM setups LIMIT 1
      `;
      if (!setupRow || !Array.isArray(setupRow.workspaces) || setupRow.workspaces.length === 0) {
        return base;
      }
      const nextWorkspaces = base.workspaces.map(cloneItem);
      const seenNames = new Set(nextWorkspaces.map((w) => w.name.toLowerCase()));
      const seenIds = new Set(nextWorkspaces.map((w) => w.id.toLowerCase()));
      for (const entry of setupRow.workspaces) {
        if (!entry || typeof entry !== 'object') continue;
        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (!name || name.length > MAX_LABEL_CHARS || CONTROL_RE.test(name)) continue;
        if (seenNames.has(name.toLowerCase())) continue;
        if (nextWorkspaces.length >= MAX_TAXONOMY_ITEMS) break;
        seenNames.add(name.toLowerCase());
        const id = makeUniqueSlugId('ws', name, seenIds, nextWorkspaces.length + 1);
        nextWorkspaces.push({
          id,
          name,
          color: DEFAULT_PASTEL_COLORS[nextWorkspaces.length % DEFAULT_PASTEL_COLORS.length]!,
          archived: false,
        });
      }
      return {
        workspaces: nextWorkspaces,
        tags: base.tags.map(cloneItem),
        nb_labels: base.nb_labels.map(cloneItem),
      };
    } catch {
      return base;
    }
  }

  /**
   * Returns the tenant's canonical taxonomy config. On first access when no `taxonomy_config`
   * record exists yet, lazily migrates any legacy SecretStore config (and merges SetupService
   * workspaces if present) or seeds defaults into canonical Postgres `records`/`record_versions`.
   */
  async getTaxonomyConfig(): Promise<TaxonomyConfig> {
    const existing = await withTenant(this.sql, this.tenantId, (tx) => this.readCurrentRow(tx));
    if (existing) {
      return this.parseRow(existing);
    }

    // Read legacy SecretStore outside the advisory-locked transaction to avoid nested pool pressure.
    const legacy = await this.readLegacySecret();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await this.lockTaxonomy(tx);
      const concurrent = await this.readCurrentRow(tx);
      if (concurrent) {
        return this.parseRow(concurrent);
      }
      const seeded = await this.mergeSetupWorkspaces(tx, legacy ?? cloneDefaultTaxonomy());
      await createRecord(tx, this.tenantId, {
        kind: TAXONOMY_CONFIG_KIND,
        actor: this.ownerActor,
        source: 'system',
        action: legacy ? 'taxonomy.migrate' : 'taxonomy.seed',
        content: {
          fields: toRecordFields(seeded),
          body: '',
          attachments: [],
          trashed: false,
        },
      });
      return seeded;
    });
  }

  /**
   * Saves updated tenant taxonomy to canonical `records`/`record_versions`/`audit_events`,
   * preserving immutable item IDs and prior-name aliases on rename (D2, Qodo #1), and syncing
   * active workspace names to `registries` `workspace_tags` options in the same transaction (Qodo #3).
   */
  async saveTaxonomyConfig(raw: unknown): Promise<TaxonomyConfig> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
    }

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await this.lockTaxonomy(tx);
      await this.lockRegistry(tx);
      const existingRow = await this.readCurrentRow(tx);
      const existingConfig = existingRow ? this.parseRow(existingRow) : undefined;
      const next = normalizeTaxonomyConfig(raw, existingConfig);
      if (existingRow) {
        await changeRecord(tx, this.tenantId, {
          recordId: existingRow.record_id,
          baseVersionId: existingRow.version_id,
          actor: this.ownerActor,
          source: 'owner_edit',
          action: 'taxonomy.update',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      } else {
        await createRecord(tx, this.tenantId, {
          kind: TAXONOMY_CONFIG_KIND,
          actor: this.ownerActor,
          source: 'owner_edit',
          action: 'taxonomy.create',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      }
      await this.syncRegistryWorkspaceOptions(tx, next.workspaces);
      return next;
    });
  }

  /**
   * Qodo #2: Merges workspace names saved via SetupService (`POST /api/v1/setup`) into the
   * canonical `taxonomy_config` record so setup workspaces added after an initial sidebar fetch
   * always appear in the sidebar and registry.
   */
  async syncSetupWorkspaces(names: readonly string[]): Promise<TaxonomyConfig> {
    const cleanedNames = names
      .map((n) => (typeof n === 'string' ? n.trim() : ''))
      .filter((n) => n.length > 0 && n.length <= MAX_LABEL_CHARS && !CONTROL_RE.test(n));
    if (cleanedNames.length === 0) {
      return this.getTaxonomyConfig();
    }

    await this.getTaxonomyConfig();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await this.lockTaxonomy(tx);
      await this.lockRegistry(tx);
      const existingRow = await this.readCurrentRow(tx);
      const current = existingRow ? this.parseRow(existingRow) : cloneDefaultTaxonomy();
      const nextWorkspaces = current.workspaces.map(cloneItem);
      const usedIds = new Set(nextWorkspaces.map((w) => w.id.toLowerCase()));
      let changed = false;

      for (const name of cleanedNames) {
        const lower = name.toLowerCase();
        const matchIdx = nextWorkspaces.findIndex((w) => w.name.toLowerCase() === lower);
        if (matchIdx !== -1) {
          const existingWs = nextWorkspaces[matchIdx]!;
          if (existingWs.archived) {
            nextWorkspaces[matchIdx] = { ...existingWs, archived: false };
            changed = true;
          }
          continue;
        }
        if (nextWorkspaces.length >= MAX_TAXONOMY_ITEMS) break;
        const id = makeUniqueSlugId('ws', name, usedIds, nextWorkspaces.length + 1);
        nextWorkspaces.push({
          id,
          name,
          color: DEFAULT_PASTEL_COLORS[nextWorkspaces.length % DEFAULT_PASTEL_COLORS.length]!,
          archived: false,
        });
        changed = true;
      }

      if (!changed) {
        await this.syncRegistryWorkspaceOptions(tx, current.workspaces);
        return current;
      }

      const next: TaxonomyConfig = {
        workspaces: nextWorkspaces,
        tags: current.tags.map(cloneItem),
        nb_labels: current.nb_labels.map(cloneItem),
        ...(current.recipient_profiles !== undefined
          ? { recipient_profiles: current.recipient_profiles.map((p) => ({ ...p, email_addresses: [...p.email_addresses] })) }
          : {}),
      };

      if (existingRow) {
        await changeRecord(tx, this.tenantId, {
          recordId: existingRow.record_id,
          baseVersionId: existingRow.version_id,
          actor: this.ownerActor,
          source: 'system',
          action: 'taxonomy.sync_setup',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      } else {
        await createRecord(tx, this.tenantId, {
          kind: TAXONOMY_CONFIG_KIND,
          actor: this.ownerActor,
          source: 'system',
          action: 'taxonomy.sync_setup',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      }

      await this.syncRegistryWorkspaceOptions(tx, next.workspaces);
      return next;
    });
  }

  /**
   * Idempotently adds a single item to `workspaces`, `nb_labels`, or `tags`.
   * - Active case-insensitive match: returns `{ item, taxonomy, created: false }` without writing.
   * - Archived case-insensitive match: unarchives in-place preserving immutable `id` (D2).
   * - New item: appends with a clean slug `id` + pastel color.
   * When `group === 'workspaces'`, also syncs `registries` `workspace_tags` options in the same tx.
   */
  async addTaxonomyItem(
    group: TaxonomyGroup,
    label: string,
    color?: string,
  ): Promise<{ item: TaxonomyItem; taxonomy: TaxonomyConfig; created: boolean }> {
    if (group !== 'workspaces' && group !== 'nb_labels' && group !== 'tags') {
      throw new ApiError(422, 'invalid_params', 'group must be "workspaces", "nb_labels", or "tags"');
    }
    const trimmed = typeof label === 'string' ? label.trim() : '';
    if (!trimmed || trimmed.length > MAX_LABEL_CHARS || CONTROL_RE.test(trimmed)) {
      throw new ApiError(
        422,
        'invalid_params',
        `Label must be between 1 and ${MAX_LABEL_CHARS} characters without control characters`,
      );
    }
    if (color !== undefined && color.trim() !== '' && !HEX_COLOR_RE.test(color.trim())) {
      throw new ApiError(422, 'invalid_params', 'Color must be a 6-digit hex color like #E8F0FE');
    }

    // Ensure one-time lazy migration/seeding runs first if no canonical record exists yet.
    await this.getTaxonomyConfig();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await this.lockTaxonomy(tx);
      if (group === 'workspaces') {
        await this.lockRegistry(tx);
      }
      const existingRow = await this.readCurrentRow(tx);
      const current = existingRow ? this.parseRow(existingRow) : cloneDefaultTaxonomy();
      const list = current[group];

      const existingIdx = list.findIndex(
        (entry) => entry.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (existingIdx !== -1) {
        const existingItem = list[existingIdx]!;
        if (!existingItem.archived) {
          return { item: cloneItem(existingItem), taxonomy: current, created: false };
        }
        const unarchived: TaxonomyItem = {
          ...cloneItem(existingItem),
          name: trimmed,
          color: color && HEX_COLOR_RE.test(color.trim())
            ? color.trim().toUpperCase()
            : existingItem.color,
          archived: false,
        };
        const updatedList = list.map((entry, idx) => (idx === existingIdx ? unarchived : cloneItem(entry)));
        const next: TaxonomyConfig = {
          workspaces: group === 'workspaces' ? updatedList : current.workspaces.map(cloneItem),
          tags: group === 'tags' ? updatedList : current.tags.map(cloneItem),
          nb_labels: group === 'nb_labels' ? updatedList : current.nb_labels.map(cloneItem),
          ...(current.recipient_profiles !== undefined
            ? { recipient_profiles: current.recipient_profiles.map((p) => ({ ...p, email_addresses: [...p.email_addresses] })) }
            : {}),
        };
        if (existingRow) {
          await changeRecord(tx, this.tenantId, {
            recordId: existingRow.record_id,
            baseVersionId: existingRow.version_id,
            actor: this.ownerActor,
            source: 'owner_edit',
            action: 'taxonomy.item_unarchive',
            content: {
              fields: toRecordFields(next),
              body: '',
              attachments: [],
              trashed: false,
            },
          });
        } else {
          await createRecord(tx, this.tenantId, {
            kind: TAXONOMY_CONFIG_KIND,
            actor: this.ownerActor,
            source: 'owner_edit',
            action: 'taxonomy.item_unarchive',
            content: {
              fields: toRecordFields(next),
              body: '',
              attachments: [],
              trashed: false,
            },
          });
        }
        if (group === 'workspaces') {
          await this.syncRegistryWorkspaceOptions(tx, next.workspaces);
        }
        return { item: unarchived, taxonomy: next, created: true };
      }

      if (list.length >= MAX_TAXONOMY_ITEMS) {
        throw new ApiError(422, 'invalid_params', `At most ${MAX_TAXONOMY_ITEMS} items are allowed in ${group}`);
      }

      const usedIds = new Set(list.map((entry) => entry.id.toLowerCase()));
      const newId = makeUniqueSlugId(GROUP_PREFIX[group], trimmed, usedIds, list.length + 1);
      const chosenColor = color && HEX_COLOR_RE.test(color.trim())
        ? color.trim().toUpperCase()
        : DEFAULT_PASTEL_COLORS[list.length % DEFAULT_PASTEL_COLORS.length]!;

      const newItem: TaxonomyItem = {
        id: newId,
        name: trimmed,
        color: chosenColor,
        archived: false,
      };

      const next: TaxonomyConfig = {
        workspaces: group === 'workspaces' ? [...current.workspaces.map(cloneItem), newItem] : current.workspaces.map(cloneItem),
        tags: group === 'tags' ? [...current.tags.map(cloneItem), newItem] : current.tags.map(cloneItem),
        nb_labels: group === 'nb_labels' ? [...current.nb_labels.map(cloneItem), newItem] : current.nb_labels.map(cloneItem),
        ...(current.recipient_profiles !== undefined
          ? { recipient_profiles: current.recipient_profiles.map((p) => ({ ...p, email_addresses: [...p.email_addresses] })) }
          : {}),
      };

      if (existingRow) {
        await changeRecord(tx, this.tenantId, {
          recordId: existingRow.record_id,
          baseVersionId: existingRow.version_id,
          actor: this.ownerActor,
          source: 'owner_edit',
          action: 'taxonomy.item_add',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      } else {
        await createRecord(tx, this.tenantId, {
          kind: TAXONOMY_CONFIG_KIND,
          actor: this.ownerActor,
          source: 'owner_edit',
          action: 'taxonomy.item_add',
          content: {
            fields: toRecordFields(next),
            body: '',
            attachments: [],
            trashed: false,
          },
        });
      }

      if (group === 'workspaces') {
        await this.syncRegistryWorkspaceOptions(tx, next.workspaces);
      }

      return { item: newItem, taxonomy: next, created: true };
    });
  }
}
