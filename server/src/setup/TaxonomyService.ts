// Round-3 (R3-04, D1, D2, C5): Canonical Postgres-backed tenant TaxonomyService.
// Persists workspaces, NamBox labels (`nb_labels`), and tags in a single canonical `records` row
// (`kind = 'taxonomy_config'`) with immutable `record_versions` and hash-chained `audit_events`
// under tenant RLS (§11.5, V2-25). Zero new SQL migrations or tables.
import type { Sql, TransactionSql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, type Actor } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  TAXONOMY_CONFIG_SECRET_KEY,
  type SecretStoreLike,
  type TaxonomyConfig,
  type TaxonomyItem,
} from './SettingsConfigService.js';

export type { TaxonomyConfig, TaxonomyItem };

export const TAXONOMY_CONFIG_KIND = 'taxonomy_config' as const;
export type TaxonomyGroup = 'workspaces' | 'nb_labels' | 'tags';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TAXONOMY_ITEMS = 60;
const MAX_LABEL_CHARS = 60;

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

function cloneDefaultTaxonomy(): TaxonomyConfig {
  return {
    workspaces: DEFAULT_TAXONOMY.workspaces.map((w) => ({ ...w })),
    tags: DEFAULT_TAXONOMY.tags.map((t) => ({ ...t })),
    nb_labels: DEFAULT_TAXONOMY.nb_labels.map((l) => ({ ...l })),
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
  for (const item of existingList) {
    existingById.set(item.id.toLowerCase(), item);
  }

  const out: TaxonomyItem[] = [];
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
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
    if (matchedExisting && !seenIds.has(matchedExisting.id.toLowerCase())) {
      // D2: preserve immutable canonical ID on rename (name updates, ID never changes).
      finalId = matchedExisting.id;
      seenIds.add(finalId.toLowerCase());
    } else if (rawId && VALID_ID_RE.test(rawId)) {
      let candidate = rawId.slice(0, 64);
      let suffix = 2;
      while (seenIds.has(candidate.toLowerCase())) {
        const tail = `-${suffix++}`;
        candidate = `${rawId.slice(0, 64 - tail.length)}${tail}`;
      }
      finalId = candidate;
      seenIds.add(finalId.toLowerCase());
    } else {
      finalId = makeUniqueSlugId(prefix, name, seenIds, i + 1);
    }

    const color = typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color.trim())
      ? obj.color.trim().toUpperCase()
      : (matchedExisting?.color ?? DEFAULT_PASTEL_COLORS[out.length % DEFAULT_PASTEL_COLORS.length]!);

    out.push({
      id: finalId,
      name,
      color,
      archived: obj.archived === true,
    });
  }
  return out;
}

function normalizeTaxonomyConfig(raw: unknown, existing?: TaxonomyConfig): TaxonomyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const fallback = existing ?? cloneDefaultTaxonomy();
  return {
    workspaces: obj.workspaces === undefined
      ? fallback.workspaces.map((w) => ({ ...w }))
      : normalizeTaxonomyList(obj.workspaces, 'workspaces', existing?.workspaces),
    tags: obj.tags === undefined
      ? fallback.tags.map((t) => ({ ...t }))
      : normalizeTaxonomyList(obj.tags, 'tags', existing?.tags),
    nb_labels: obj.nb_labels === undefined
      ? fallback.nb_labels.map((l) => ({ ...l }))
      : normalizeTaxonomyList(obj.nb_labels, 'nb_labels', existing?.nb_labels),
  };
}

function toRecordFields(config: TaxonomyConfig): Record<string, Json> {
  return {
    workspaces: config.workspaces.map((item) => ({
      id: item.id,
      name: item.name,
      color: item.color,
      archived: item.archived,
    })),
    tags: config.tags.map((item) => ({
      id: item.id,
      name: item.name,
      color: item.color,
      archived: item.archived,
    })),
    nb_labels: config.nb_labels.map((item) => ({
      id: item.id,
      name: item.name,
      color: item.color,
      archived: item.archived,
    })),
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
    try {
      const raw = await this.secrets.get(this.tenantId, TAXONOMY_CONFIG_SECRET_KEY);
      if (!raw) return null;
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
      const nextWorkspaces = base.workspaces.map((w) => ({ ...w }));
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
        tags: base.tags.map((t) => ({ ...t })),
        nb_labels: base.nb_labels.map((l) => ({ ...l })),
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
   * preserving immutable item IDs when existing items are renamed (D2).
   */
  async saveTaxonomyConfig(raw: unknown): Promise<TaxonomyConfig> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
    }

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await this.lockTaxonomy(tx);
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
      return next;
    });
  }

  /**
   * Idempotently adds a single item to `workspaces`, `nb_labels`, or `tags`.
   * If a non-archived item with a case-insensitive matching name already exists, returns it
   * with `created: false` without writing a duplicate version.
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
      const existingRow = await this.readCurrentRow(tx);
      const current = existingRow ? this.parseRow(existingRow) : cloneDefaultTaxonomy();
      const list = current[group];

      const existingIdx = list.findIndex(
        (entry) => entry.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (existingIdx !== -1) {
        const existingItem = list[existingIdx]!;
        if (!existingItem.archived) {
          return { item: { ...existingItem }, taxonomy: current, created: false };
        }
        const unarchived: TaxonomyItem = {
          ...existingItem,
          name: trimmed,
          color: color && HEX_COLOR_RE.test(color.trim())
            ? color.trim().toUpperCase()
            : existingItem.color,
          archived: false,
        };
        const updatedList = list.map((entry, idx) => (idx === existingIdx ? unarchived : entry));
        const next: TaxonomyConfig = {
          workspaces: group === 'workspaces' ? updatedList : [...current.workspaces],
          tags: group === 'tags' ? updatedList : [...current.tags],
          nb_labels: group === 'nb_labels' ? updatedList : [...current.nb_labels],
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
        workspaces: group === 'workspaces' ? [...current.workspaces, newItem] : [...current.workspaces],
        tags: group === 'tags' ? [...current.tags, newItem] : [...current.tags],
        nb_labels: group === 'nb_labels' ? [...current.nb_labels, newItem] : [...current.nb_labels],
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

      return { item: newItem, taxonomy: next, created: true };
    });
  }
}
