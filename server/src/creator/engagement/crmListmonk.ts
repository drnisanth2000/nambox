// NamBox Creator Pack (Block 5) — NamBox Canonical CRM Store (V2-25) & Listmonk REST API Drip Client.
// - Zero new Postgres tables: contacts map cleanly to canonical `records` (`record_kind: 'creator_crm_contact'`).
// - Enforces India DPDP Act 2023 explicit consent (`dpdp_consent_recorded: true`) before adding any email to Listmonk,
//   and resets consent when a contact's email address changes unless re-recorded.
// - Fails closed in live mode if Listmonk baseUrl, allowedHosts, or credentials are missing.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { z } from 'zod';
import { createRecord } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import {
  assertSafeHttpsUrl,
  CreatorEngagementError,
  CrmContactRecordSchema,
  sanitizeSingleLine,
  type CrmContactRecord,
  type CrmStage,
  type EngagementPlatform,
} from './types.js';

export interface UpsertCrmContactInput {
  name: string;
  handle: string;
  platform: EngagementPlatform;
  email?: string | null;
  dpdp_consent_recorded?: boolean;
  stage?: CrmStage;
  lead_magnet_keyword?: string | null;
  listmonk_subscriber_id?: number | null;
  cal_booking_url?: string | null;
}

export interface CreatorCrmStore {
  upsertContact(input: UpsertCrmContactInput, now?: Date): Promise<CrmContactRecord>;
  findContactByHandle(platform: EngagementPlatform, handle: string): Promise<CrmContactRecord | null>;
  listContacts(stage?: CrmStage): Promise<CrmContactRecord[]>;
}

const MAX_IN_MEMORY_CONTACTS = 1000;
const EmailSchema = z.string().email().max(254);

function normalizeEmail(email: string | null | undefined): string | null | undefined {
  if (email === undefined) return undefined;
  if (email === null) return null;
  return email.trim().toLowerCase();
}

function buildMergedContact(
  input: UpsertCrmContactInput,
  existing: CrmContactRecord | null,
  now: Date,
): CrmContactRecord {
  const cleanName = sanitizeSingleLine(input.name);
  const cleanHandle = sanitizeSingleLine(input.handle);
  const key = `${input.platform}:${cleanHandle.toLowerCase()}`;
  const ts = now.toISOString();
  const contactId =
    existing?.contact_id
    ?? `crm_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;

  const normalizedEmail = normalizeEmail(input.email);
  const nextEmail = normalizedEmail !== undefined ? normalizedEmail : (existing?.email ?? null);
  const emailChanged = normalizedEmail !== undefined && normalizedEmail !== (existing?.email ?? null);

  // DPDP Act 2023: never carry consent or old Listmonk subscriber ID forward to a new or cleared email address
  const nextConsent = emailChanged
    ? (nextEmail === null ? false : input.dpdp_consent_recorded === true)
    : (input.dpdp_consent_recorded ?? existing?.dpdp_consent_recorded ?? false);
  const nextSubscriberId = emailChanged
    ? (input.listmonk_subscriber_id ?? null)
    : (input.listmonk_subscriber_id !== undefined
      ? input.listmonk_subscriber_id
      : (existing?.listmonk_subscriber_id ?? null));

  return CrmContactRecordSchema.parse({
    contact_id: contactId,
    record_kind: 'creator_crm_contact',
    name: cleanName,
    handle: cleanHandle,
    platform: input.platform,
    email: nextEmail,
    dpdp_consent_recorded: nextConsent,
    stage: input.stage ?? existing?.stage ?? 'lead',
    lead_magnet_keyword:
      input.lead_magnet_keyword !== undefined
        ? input.lead_magnet_keyword
        : (existing?.lead_magnet_keyword ?? null),
    listmonk_subscriber_id: nextSubscriberId,
    cal_booking_url:
      input.cal_booking_url !== undefined
        ? input.cal_booking_url
        : (existing?.cal_booking_url ?? null),
    created_at: existing?.created_at ?? ts,
    updated_at: ts,
  });
}

export function createInMemoryCreatorCrmStore(): CreatorCrmStore {
  const byKey = new Map<string, CrmContactRecord>();

  const makeKey = (platform: EngagementPlatform, handle: string) =>
    `${platform}:${sanitizeSingleLine(handle).toLowerCase()}`;

  return {
    async upsertContact(input, now = new Date()) {
      const key = makeKey(input.platform, input.handle);
      const record = buildMergedContact(input, byKey.get(key) ?? null, now);
      if (byKey.has(key)) byKey.delete(key);
      byKey.set(key, record);
      while (byKey.size > MAX_IN_MEMORY_CONTACTS) {
        const oldest = byKey.keys().next().value;
        if (oldest !== undefined) byKey.delete(oldest);
      }
      return record;
    },

    async findContactByHandle(platform, handle) {
      return byKey.get(makeKey(platform, handle)) ?? null;
    },

    async listContacts(stage) {
      const all = [...byKey.values()];
      return stage ? all.filter((c) => c.stage === stage) : all;
    },
  };
}

/**
 * Durable Postgres CRM store persisting contacts into canonical `records` / `record_versions`
 * (`record_kind: 'creator_crm_contact'`, zero new tables per V2-25).
 */
export function createDbCreatorCrmStore(sql: Sql, tenantId: string): CreatorCrmStore {
  const hydrate = (fields: Record<string, unknown>): CrmContactRecord | null => {
    const parsed = CrmContactRecordSchema.safeParse(fields.crm_contact);
    return parsed.success ? parsed.data : null;
  };

  return {
    async findContactByHandle(platform, handle) {
      const normalizedHandle = sanitizeSingleLine(handle).toLowerCase();
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<{ fields: Record<string, unknown> }[]>`
          SELECT rv.fields
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id AND rv.tenant_id = r.tenant_id
          WHERE r.kind = 'note'
            AND rv.trashed = false
            AND rv.fields->>'record_kind' = 'creator_crm_contact'
            AND rv.fields->>'platform' = ${platform}
            AND lower(rv.fields->>'handle') = ${normalizedHandle}
          ORDER BY rv.created_at DESC
          LIMIT 1
        `;
        return rows[0] ? hydrate(rows[0].fields) : null;
      });
    },

    async upsertContact(input, now = new Date()) {
      const existing = await this.findContactByHandle(input.platform, input.handle);
      const record = buildMergedContact(input, existing, now);
      await withTenant(sql, tenantId, async (tx) => {
        await createRecord(tx, tenantId, {
          kind: 'note',
          content: {
            fields: {
              title: `${record.name} (${record.handle})`,
              record_kind: 'creator_crm_contact',
              contact_id: record.contact_id,
              platform: record.platform,
              handle: record.handle,
              stage: record.stage,
              crm_contact: record as unknown as import('../../db/canonical.js').Json,
            },
            body: `Creator CRM contact ${record.name} (${record.platform} ${record.handle}) — stage: ${record.stage}`,
            trashed: false,
            attachments: [],
          },
          actor: { kind: 'system', id: null },
          source: 'import',
          action: 'record.create',
        });
      });
      return record;
    },

    async listContacts(stage) {
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<{ fields: Record<string, unknown> }[]>`
          SELECT DISTINCT ON (rv.fields->>'contact_id') rv.fields
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id AND rv.tenant_id = r.tenant_id
          WHERE r.kind = 'note'
            AND rv.trashed = false
            AND rv.fields->>'record_kind' = 'creator_crm_contact'
          ORDER BY rv.fields->>'contact_id', rv.created_at DESC
        `;
        const contacts = rows
          .map((r) => hydrate(r.fields))
          .filter((c): c is CrmContactRecord => c !== null);
        return stage ? contacts.filter((c) => c.stage === stage) : contacts;
      });
    },
  };
}

export interface ListmonkClientOptions {
  dryRun?: boolean;
  baseUrl?: string;
  allowedHosts?: readonly string[];
  apiUser?: string;
  apiToken?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface ListmonkSubscribeRequest {
  email: string;
  name: string;
  list_ids: number[];
  dpdp_consent_recorded: boolean;
  attribs?: Record<string, string | number | boolean>;
}

export interface ListmonkSubscribeReceipt {
  provider: 'listmonk' | 'dry_run';
  subscriber_id: number;
  status: 'enabled';
  list_ids: number[];
}

export function createListmonkClient(opts: ListmonkClientOptions = {}) {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const rawTimeout = opts.timeoutMs ?? 30_000;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(1_000, Math.min(Math.trunc(rawTimeout), 120_000))
      : 30_000;

  return {
    async subscribeWithConsent(req: ListmonkSubscribeRequest): Promise<ListmonkSubscribeReceipt> {
      if (!req.dpdp_consent_recorded) {
        throw new CreatorEngagementError(
          403,
          'dpdp_consent_required',
          'Cannot add contact to Listmonk drip sequence without recorded DPDP Act 2023 opt-in consent',
        );
      }
      if (/[\x00-\x1f\x7f]/.test(req.email)) {
        throw new CreatorEngagementError(422, 'invalid_email', 'Email address contains forbidden control characters');
      }
      const cleanEmail = req.email.trim().toLowerCase();
      if (cleanEmail.length > 254 || !EmailSchema.safeParse(cleanEmail).success) {
        throw new CreatorEngagementError(422, 'invalid_email', 'Invalid subscriber email address');
      }
      const listIds = [...new Set(req.list_ids.filter((id) => Number.isInteger(id) && id > 0))];
      if (listIds.length === 0) {
        throw new CreatorEngagementError(422, 'invalid_list_ids', 'At least one positive Listmonk list ID is required');
      }

      const cleanName = sanitizeSingleLine(req.name).slice(0, 120);

      if (dryRun) {
        const hashNum = Number.parseInt(
          createHash('sha256').update(cleanEmail).digest('hex').slice(0, 7),
          16,
        );
        return {
          provider: 'dry_run',
          subscriber_id: Math.max(1, hashNum),
          status: 'enabled',
          list_ids: listIds,
        };
      }

      const apiUser = opts.apiUser?.trim() ?? '';
      const apiToken = opts.apiToken?.trim() ?? '';
      if (
        !opts.baseUrl?.trim()
        || !apiUser
        || !apiToken
        || !opts.allowedHosts
        || opts.allowedHosts.length === 0
      ) {
        throw new CreatorEngagementError(
          412,
          'listmonk_not_configured',
          'Live Listmonk client requires `baseUrl`, non-empty `allowedHosts`, `apiUser`, and `apiToken`',
        );
      }
      if (/[:\r\n\x00-\x1f\x7f]/.test(apiUser) || /[\r\n\x00-\x1f\x7f]/.test(apiToken)) {
        throw new CreatorEngagementError(
          422,
          'invalid_credentials',
          'Listmonk API credentials contain forbidden characters',
        );
      }

      const baseParsed = assertSafeHttpsUrl(opts.baseUrl.trim(), opts.allowedHosts);
      if (baseParsed.search || baseParsed.hash) {
        throw new CreatorEngagementError(422, 'unsafe_url', 'Listmonk baseUrl must not contain query or fragment');
      }
      const endpoint = new URL('/api/subscribers', baseParsed.origin);
      const basicAuth = Buffer.from(`${apiUser}:${apiToken}`, 'utf8').toString('base64');

      const res = await fetchFn(endpoint.toString(), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Basic ${basicAuth}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email: cleanEmail,
          name: cleanName,
          status: 'enabled',
          lists: listIds,
          preconfirm_subscriptions: false,
          attribs: {
            ...(req.attribs ?? {}),
            dpdp_consent: true,
          },
        }),
      });

      if (!res.ok) {
        throw new CreatorEngagementError(
          412,
          'listmonk_api_failed',
          `Listmonk subscriber API failed (HTTP ${res.status})`,
        );
      }

      const body = (await res.json()) as { data?: { id?: number } };
      const subscriberId = body.data?.id;
      if (typeof subscriberId !== 'number' || !Number.isInteger(subscriberId) || subscriberId <= 0) {
        throw new CreatorEngagementError(
          412,
          'listmonk_api_failed',
          'Listmonk API response missing valid subscriber id',
        );
      }

      return {
        provider: 'listmonk',
        subscriber_id: subscriberId,
        status: 'enabled',
        list_ids: listIds,
      };
    },
  };
}
