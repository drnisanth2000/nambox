// NamBox Creator Pack (Block 5) — NamBox Canonical CRM Store (V2-25) & Listmonk REST API Drip Client.
// - Zero new Postgres tables: contacts map cleanly to canonical `records` (`record_kind: 'creator_crm_contact'`).
// - Enforces India DPDP Act 2023 explicit consent (`dpdp_consent_recorded: true`) before adding any email to Listmonk.
// - Fails closed in live mode if Listmonk base URL or credentials are missing; enforces HTTPS & no IP literals.
import { createHash } from 'node:crypto';
import {
  assertSafeHttpsUrl,
  CreatorEngagementError,
  CrmContactRecordSchema,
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

export function createInMemoryCreatorCrmStore(): CreatorCrmStore {
  const byKey = new Map<string, CrmContactRecord>();

  const makeKey = (platform: EngagementPlatform, handle: string) =>
    `${platform}:${handle.trim().toLowerCase()}`;

  return {
    async upsertContact(input, now = new Date()) {
      const key = makeKey(input.platform, input.handle);
      const existing = byKey.get(key);
      const ts = now.toISOString();
      const contactId =
        existing?.contact_id
        ?? `crm_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;

      const record = CrmContactRecordSchema.parse({
        contact_id: contactId,
        record_kind: 'creator_crm_contact',
        name: input.name,
        handle: input.handle,
        platform: input.platform,
        email: input.email !== undefined ? input.email : (existing?.email ?? null),
        dpdp_consent_recorded: input.dpdp_consent_recorded ?? existing?.dpdp_consent_recorded ?? false,
        stage: input.stage ?? existing?.stage ?? 'lead',
        lead_magnet_keyword:
          input.lead_magnet_keyword !== undefined
            ? input.lead_magnet_keyword
            : (existing?.lead_magnet_keyword ?? null),
        listmonk_subscriber_id:
          input.listmonk_subscriber_id !== undefined
            ? input.listmonk_subscriber_id
            : (existing?.listmonk_subscriber_id ?? null),
        cal_booking_url:
          input.cal_booking_url !== undefined
            ? input.cal_booking_url
            : (existing?.cal_booking_url ?? null),
        created_at: existing?.created_at ?? ts,
        updated_at: ts,
      });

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
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return {
    async subscribeWithConsent(req: ListmonkSubscribeRequest): Promise<ListmonkSubscribeReceipt> {
      if (!req.dpdp_consent_recorded) {
        throw new CreatorEngagementError(
          403,
          'dpdp_consent_required',
          'Cannot add contact to Listmonk drip sequence without recorded DPDP Act 2023 opt-in consent',
        );
      }
      const cleanEmail = req.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        throw new CreatorEngagementError(422, 'invalid_email', 'Invalid subscriber email address');
      }
      const listIds = [...new Set(req.list_ids.filter((id) => Number.isInteger(id) && id > 0))];
      if (listIds.length === 0) {
        throw new CreatorEngagementError(422, 'invalid_list_ids', 'At least one positive Listmonk list ID is required');
      }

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

      if (!opts.baseUrl?.trim() || !opts.apiUser?.trim() || !opts.apiToken?.trim()) {
        throw new CreatorEngagementError(
          412,
          'listmonk_not_configured',
          'Live Listmonk client requires `baseUrl`, `apiUser`, and `apiToken`',
        );
      }

      const baseParsed = assertSafeHttpsUrl(opts.baseUrl.trim(), opts.allowedHosts);
      if (baseParsed.search || baseParsed.hash) {
        throw new CreatorEngagementError(422, 'unsafe_url', 'Listmonk baseUrl must not contain query or fragment');
      }
      const endpoint = new URL('/api/subscribers', baseParsed.origin);
      const basicAuth = Buffer.from(`${opts.apiUser.trim()}:${opts.apiToken.trim()}`, 'utf8').toString('base64');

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
          name: req.name.trim().slice(0, 120),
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
