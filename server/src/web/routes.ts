// A4: the §11.7 API over HTTP on Hono.
// Every method in API_METHODS has a route under /api/v1; core routes call ServerApi,
// setup routes call SetupService, and later tickets replace the 501 not_built routes.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type {
  ActionType, BudgetAnswer, BudgetName, DecodeResolution, IntentItem, ListOptions, MailChoice, NamBoxApi, ProposalIntent, RecordQuery, RefusalReason,
  RuleInput, RulePatch, SetupInput,
} from '../../../web/src/api/contract.js';
import { API_METHODS } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import type { DecodeMismatchService } from '../ai/decode/mismatches.js';
import {
  AuthError, buildSessionCookie, clearSessionCookie, mountPasswordAuthRoutes,
  PUBLIC_PASSWORD_AUTH_SUFFIXES, readSessionCookie, type AuthService, type AuthSession,
} from '../auth/index.js';
import type { RelationType } from '../db/records.js';
import {
  DeviceAuthError, readBearerToken, type DevicePairingService, type HelperActionType, type HelperJob,
} from '../devices/index.js';
import { mountFilingRoutes, type FilingRouteDeps } from '../filing/routes.js';
import { mountGuardRoutes, type GuardsRouteDeps } from '../guards/routes.js';
import { AttachmentTooLargeError, MAX_ATTACHMENT_BYTES } from '../mail/in/index.js';
import { mountMailV2Routes, type MailV2RouteDeps } from '../mail/routes.js';
import { maybeProposePasswordPdfMismatch } from '../pdf/filing.js';
import type { ServerApi } from '../records/ServerApi.js';
import type { RulesService } from '../rules/RulesService.js';
import type { SetupService } from '../setup/SetupService.js';
import type { SettingsConfigService } from '../setup/SettingsConfigService.js';
import type { TaxonomyService } from '../setup/TaxonomyService.js';
import type { BudgetService } from '../study/budget.js';
import type { StudyService } from '../study/study.js';
import { mountCaptureRoutes, type CaptureRouteDeps } from '../capture/routes.js';
import { mountWorkflowRoutes, type WorkflowRouteDeps } from '../extractors/routes.js';
import {
  mountPatientRoutes,
  readOwnerPatientViewInDb,
  validateSingleItemDeleteForever,
  type PatientRouteDeps,
} from '../ai/patient/index.js';
import { mountRouterV2Routes, type RouterV2RouteDeps } from '../router/routes.js';
import { mountViewsRoutes, type ViewsRouteDeps } from '../views/routes.js';
import { mountZohoRoutes, type ZohoRouteDeps } from '../zoho/routes.js';
import { mountLiveAiRoutes, type LiveAiRouteDeps } from '../ai/live/routes.js';
import {
  DEFAULT_AI_PROMPTS,
  LOCKED_TRIAGE_GUARDRAILS,
  MAX_AI_PROMPT_LENGTH,
} from '../ai/live/prompts.js';
import { isPhiOrProtectedRecord, PhiLocalOnlyError } from '../ai/live/liveIntelligence.js';
import { mountCalendarRoutes, type CalendarRouteDeps } from '../calendar/routes.js';
import {
  mountDepartmentContextRoutes,
  mountRollingContextRoutes,
  type DepartmentContextService,
  type RollingContextService,
} from '../context/index.js';
import { mountParserTemplateRoutes, type TemplateParserService } from '../parser/index.js';
import {
  mountImprintAndAccountingRoutes,
  type ImprintAndAccountingRouteDeps,
} from '../parser/imprint/index.js';
import { mountSnippetsRoutes, type SnippetService } from '../snippets/index.js';
import { mountStoriesRoutes, type StoryService } from '../stories/index.js';
import { mountVaultRoutes, type VaultService } from '../vault/index.js';
import { mountCaFinanceRoutes, type CaFinanceRouteDeps } from '../finance/caRoutes.js';
import { mountGDriveDropRoutes, type GDriveDropRouteDeps } from '../capture/gdriveDropRoutes.js';
import { mountCreatorPackRoutes, type CreatorPackRouteDeps } from '../creator/routes.js';
import { mountSemanticSearchRoutes, type SemanticSearchRouteDeps } from '../search/routes.js';
import { mountMcpAdminRoutes, type McpRouteDeps } from '../mcp/routes.js';
import {
  StagedAttachmentError,
  type StagedAttachmentStore,
} from '../mail/out/stagedAttachments.js';
import { EventBus } from './events.js';
import { SessionCache } from './sessionCache.js';

export type ApiMethodName = (typeof API_METHODS)[number];

export interface RouteSpec {
  method: 'GET' | 'POST';
  path: string;
  owner: 'A4' | 'A3' | 'B2' | 'B6' | 'C5' | 'C6' | 'C7' | 'C8' | 'D2';
  built: boolean;
}

/** Complete route table covering every method in API_METHODS (§11.7 + A7). */
export const API_ROUTES: Record<ApiMethodName, RouteSpec> = {
  getAccount: { method: 'GET', path: '/api/v1/account', owner: 'A3', built: true },
  getRegistry: { method: 'GET', path: '/api/v1/registry', owner: 'A3', built: true },
  queryRecords: { method: 'POST', path: '/api/v1/records/query', owner: 'A3', built: true },
  getRecord: { method: 'GET', path: '/api/v1/records/:id', owner: 'A3', built: true },
  getVersions: { method: 'GET', path: '/api/v1/records/:id/versions', owner: 'A3', built: true },
  getVersion: { method: 'GET', path: '/api/v1/records/:id/versions/:vid', owner: 'A3', built: true },
  listProposals: { method: 'GET', path: '/api/v1/proposals', owner: 'A3', built: true },
  createProposal: { method: 'POST', path: '/api/v1/proposals', owner: 'A3', built: true },
  approveProposal: { method: 'POST', path: '/api/v1/proposals/:id/approve', owner: 'A3', built: true },
  refuseProposal: { method: 'POST', path: '/api/v1/proposals/:id/refuse', owner: 'A3', built: true },
  editRecord: { method: 'POST', path: '/api/v1/records/:id/edit', owner: 'A3', built: true },
  listActionProposals: { method: 'GET', path: '/api/v1/actions', owner: 'A3', built: true },
  createActionProposal: { method: 'POST', path: '/api/v1/actions', owner: 'A3', built: true },
  approveAction: { method: 'POST', path: '/api/v1/actions/:id/approve', owner: 'A3', built: true },
  refuseAction: { method: 'POST', path: '/api/v1/actions/:id/refuse', owner: 'A3', built: true },
  getAudit: { method: 'GET', path: '/api/v1/audit', owner: 'A3', built: true },
  getKillSwitch: { method: 'GET', path: '/api/v1/kill-switch', owner: 'A3', built: true },
  setKillSwitch: { method: 'POST', path: '/api/v1/kill-switch', owner: 'A3', built: true },
  listRules: { method: 'GET', path: '/api/v1/rules', owner: 'C6', built: true },
  createRule: { method: 'POST', path: '/api/v1/rules', owner: 'C6', built: true },
  editRule: { method: 'POST', path: '/api/v1/rules/:id', owner: 'C6', built: true },
  removeRule: { method: 'POST', path: '/api/v1/rules/:id/remove', owner: 'C6', built: true },
  getStudyCard: { method: 'GET', path: '/api/v1/study/:mailId', owner: 'C7', built: false },
  decideStudyMail: { method: 'POST', path: '/api/v1/study/:mailId/decide', owner: 'C7', built: false },
  listDecodeMismatches: { method: 'GET', path: '/api/v1/decode-mismatches', owner: 'C5', built: false },
  resolveDecodeMismatch: { method: 'POST', path: '/api/v1/decode-mismatches/:id/resolve', owner: 'C5', built: false },
  getBudgets: { method: 'GET', path: '/api/v1/budgets', owner: 'C8', built: false },
  changeBudgetLimit: { method: 'POST', path: '/api/v1/budgets/:budget/limit', owner: 'C8', built: false },
  answerBudgetQuestion: { method: 'POST', path: '/api/v1/budgets/:budget/answer', owner: 'C8', built: false },
  getSetup: { method: 'GET', path: '/api/v1/setup', owner: 'A4', built: true },
  submitSetup: { method: 'POST', path: '/api/v1/setup', owner: 'A4', built: true },
  finishSetup: { method: 'POST', path: '/api/v1/setup/finish', owner: 'A4', built: true },
  listDevices: { method: 'GET', path: '/api/v1/devices', owner: 'D2', built: true },
  createPairingCode: { method: 'POST', path: '/api/v1/devices/pair-code', owner: 'D2', built: true },
  revokeDevice: { method: 'POST', path: '/api/v1/devices/:id/revoke', owner: 'D2', built: true },
  tagMail: { method: 'POST', path: '/api/v1/records/:id/tags', owner: 'B6', built: true },
  syncMail: { method: 'POST', path: '/api/v1/mail/sync', owner: 'B2', built: true },
};

class HttpRequestError extends Error {
  readonly status: 400 | 403 | 415 | 501;
  readonly code: string;

  constructor(status: 400 | 403 | 415 | 501, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function errorEnvelope(err: ApiError): Record<string, unknown> {
  return {
    code: err.code,
    message: err.message,
    ...(err.facet !== undefined ? { facet: err.facet } : {}),
    ...(err.record_id !== undefined ? { record_id: err.record_id } : {}),
    ...(err.kind !== undefined ? { kind: err.kind } : {}),
    ...(err.current !== undefined ? { current: err.current } : {}),
  };
}

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpRequestError(400, 'invalid_json', 'The request body must be valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function listOptions(c: Context): ListOptions {
  const include = c.req.query('include');
  return include === undefined ? {} : { include: include as NonNullable<ListOptions['include']> };
}

function idempotencyKey(c: Context): string {
  return c.req.header('idempotency-key') ?? '';
}

function notBuiltResponse(c: Context) {
  return c.json({ code: 'not_built', message: 'This part of NamBox is not built yet' }, 501);
}

export interface ApiRouterDeps {
  records?: Pick<
    NamBoxApi,
    | 'getAccount' | 'getRegistry' | 'queryRecords' | 'getRecord' | 'getVersions' | 'getVersion'
    | 'listProposals' | 'createProposal' | 'approveProposal' | 'refuseProposal' | 'editRecord'
    | 'listActionProposals' | 'createActionProposal' | 'approveAction' | 'refuseAction'
    | 'getAudit' | 'getKillSwitch' | 'setKillSwitch'
  > | ServerApi;
  setup?: Pick<SetupService, 'getSetup' | 'submitSetup' | 'finishSetup'>;
  decode?: Pick<DecodeMismatchService, 'listDecodeMismatches' | 'resolveDecodeMismatch'>;
  /** Optional hook called on unexpected 500 errors (defaults to logging error name and route path only). */
  onError?: (err: unknown, path: string) => void;
  rules?: Pick<RulesService, 'listRules' | 'createRule' | 'editRule' | 'removeRule'>;
  study?: Pick<StudyService, 'getStudyCard' | 'decideStudyMail'>;
  budgets?: Pick<BudgetService, 'getBudgets' | 'changeBudgetLimit' | 'answerBudgetQuestion'>;
  auth?: AuthService;
  devices?: DevicePairingService;
  /**
   * On-demand attachment fetcher for claimed `pdf.file` helper jobs.
   * Streams raw bytes from Gmail IMAP without storing attachments on the server.
   */
  fetchJobAttachment?: (req: {
    job: HelperJob;
    mailId: string;
    attachmentHash: string;
  }) => Promise<Buffer | Uint8Array | null>;
  /**
   * Optional Cloudflare Access service-token verifier for /api/v1/helper/* requests.
   * In production, Cloudflare Access enforces service tokens at the tunnel edge; this hook
   * allows defense-in-depth checks and tests for service-token revocation.
   */
  verifyCloudflareAccess?: (headers: {
    clientId: string | null;
    clientSecret: string | null;
  }) => boolean | Promise<boolean>;
  /** On-demand inbound Gmail sync handler for POST /api/v1/mail/sync (Inbox Refresh button). */
  syncMail?: () => Promise<{
    imported: number;
    already_had: number;
    held: number;
    failed: number;
    changed: number;
    conflicts?: number;
    triage_failed?: number;
  }>;
  /** Optional read-only Mail V2 route dependencies (sync-status + Gmail labels). */
  mailV2?: MailV2RouteDeps;
  /** Set false only for local HTTP tests; defaults to true (Secure cookie flag). */
  secureCookies?: boolean;
  /** Optional bounded session verification cache (V2-25). Defaults to a per-router instance. */
  sessionCache?: SessionCache;
  /** Optional content-free SSE event bus for live invalidation. Defaults to a per-router instance. */
  eventBus?: EventBus;
  /** Optional tenant UUID for fail-closed EventBus scoping. */
  tenantId?: string;
  /** Optional GB5 unified Google Drive + Mac filing route dependencies. */
  filing?: FilingRouteDeps;
  /** Optional GB6 V2 router, 3-way study, and Workspace Context Cards dependencies. */
  routerV2?: RouterV2RouteDeps;
  /** Optional GB8 daily workflows (extractors, ephemeral digest, open loops, compose) dependencies. */
  workflows?: WorkflowRouteDeps;
  /** Optional GB7 History Dedup, Mixed-Sender, and Spam Rescue Watchdog dependencies. */
  guards?: GuardsRouteDeps;
  /** Optional GB4 Patient / Classified toggle and Codebook case question dependencies. */
  patient?: PatientRouteDeps;
  /** Optional GB9 read-only canonical SQL VIEW projection routes (LifeMap, History, Outbox). */
  views?: ViewsRouteDeps;
  /** Optional GB10 Quick Capture + scoped iPhone Shortcut bearer token dependencies. */
  capture?: CaptureRouteDeps;
  /** Optional GB10 Zoho 4-stage reseller deal tracker & isolated Python worker slot dependencies. */
  zoho?: ZohoRouteDeps;
  /** Optional tenant-scoped Settings config (per-workspace Send-As + OpenAI-compatible AI provider). */
  settingsConfig?: Pick<
    SettingsConfigService,
    | 'getSendAsIdentities'
    | 'saveSendAsIdentities'
    | 'getAiProviderConfig'
    | 'saveAiProviderConfig'
    | 'testAiProviderConnection'
  > & Partial<Pick<
    SettingsConfigService,
    | 'getTaxonomyConfig'
    | 'saveTaxonomyConfig'
    | 'listAiProviders'
    | 'saveAiProvider'
    | 'activateAiProvider'
    | 'deleteAiProvider'
    | 'testSavedAiProvider'
    | 'resolveActiveProviderCredentials'
    | 'getPdfUnlockSettings'
    | 'savePdfUnlockSettings'
    | 'getGDriveReadonlySettings'
    | 'saveGDriveReadonlySettings'
    | 'saveSealedPdfPassword'
    | 'removeSealedPdfPassword'
    | 'getAiPromptsConfig'
    | 'setAiPromptsConfig'
    | 'resetAiPromptsConfig'
  >>;
  /** Optional canonical Postgres-backed tenant TaxonomyService (R3-04, D1, D2). */
  taxonomy?: Pick<TaxonomyService, 'getTaxonomyConfig' | 'saveTaxonomyConfig' | 'addTaxonomyItem'>
    & Partial<Pick<TaxonomyService, 'syncSetupWorkspaces'>>;
  /** Optional R22-R26 live contextual AI, multi-provider, custom Codebook & 3-engine runner deps. */
  liveAi?: LiveAiRouteDeps;
  /** Optional R3-16 4-Layer Rolling Context service (Person & Topic Context Cards + assembly). */
  rollingContext?: RollingContextService;
  /** Optional V2-38 Lazy Department Context Overlays & proposal-gated Update Context? diffs. */
  departmentContext?: DepartmentContextService;
  /** Optional R3-17 Calendar persistence & RFC 5545 .ics export dependencies. */
  calendar?: CalendarRouteDeps;
  /** Optional R3-19/R3-20 Canonical Stories & Multi-Sender Matcher service. */
  stories?: StoryService;
  /** Optional V2-28a Multi-Line Snippets service. */
  snippets?: SnippetService;
  /** Optional V2-28b Zero-Knowledge Encrypted Vault service. */
  vault?: VaultService;
  /** Optional R3-22 Self-Improving Pure-TS Template Parser service. */
  templateParser?: TemplateParserService;
  /** Optional W2-D2/W2-D5 Imprint PDF recipe engine & Accounting Connector routes. */
  imprintAndAccounting?: ImprintAndAccountingRouteDeps;
  /** Optional R3-18 Encrypted staged attachment store for outgoing replies/sends/drafts. */
  stagedAttachments?: StagedAttachmentStore;
  /** Optional on-demand attachment fetcher for POST /api/v1/mail/attachments/stage-from-mail. */
  fetchMailAttachment?: (req: {
    mailId: string;
    gmailId: string;
    attachmentHash?: string;
    attachmentName?: string;
    attachmentIndex?: number;
  }) => Promise<Buffer | Uint8Array | null>;
  /** Optional W2-3 CA FY Zip/CSV Export & Bank Reconciliation route dependencies. */
  finance?: CaFinanceRouteDeps;
  /** Optional W2-D7 Google Drive Inbox-Drop (24/7) & OCR->Doc route dependencies. */
  inboxDrop?: GDriveDropRouteDeps;
  /** Optional V2-37 Privacy-First Hybrid Semantic Search route dependencies. */
  semanticSearch?: SemanticSearchRouteDeps;
  /** Optional V2-35 Restricted MCP Server & OAuth 2.1 + PKCE route dependencies. */
  mcp?: McpRouteDeps;
  /** Optional Creator Pack (Block 1) route dependencies. */
  creator?: CreatorPackRouteDeps;
}

const PUBLIC_AUTH_SUFFIXES = new Set([
  '/auth/status',
  '/auth/register/options',
  '/auth/register/verify',
  '/auth/login/options',
  '/auth/login/verify',
  ...PUBLIC_PASSWORD_AUTH_SUFFIXES,
]);

function normalizeApiPath(path: string): string {
  return path.startsWith('/api/v1/') ? path.slice('/api/v1'.length) : path;
}

function isPublicAuthPath(path: string): boolean {
  return PUBLIC_AUTH_SUFFIXES.has(normalizeApiPath(path));
}

function isHelperPath(path: string): boolean {
  const normalized = normalizeApiPath(path);
  return normalized === '/helper' || normalized.startsWith('/helper/');
}

function isBearerCapturePost(method: string, path: string, authHeader: string | undefined): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const normalized = normalizeApiPath(path).replace(/\/+$/, '');
  if (normalized !== '/capture') return false;
  return typeof authHeader === 'string' && authHeader.trim().length > 0;
}

/**
 * Creates the /api/v1 Hono sub-app with §11.7 boundary enforcement and every API_METHODS route.
 */
export function createApiRouter(deps: ApiRouterDeps): Hono {
  const api = new Hono();
  const secureCookies = deps.secureCookies ?? true;
  const sessionCache = deps.sessionCache ?? new SessionCache();
  const eventBus = deps.eventBus ?? new EventBus();
  const authSessions = new WeakMap<Request, AuthSession>();

  api.use('*', async (c, next) => {
    if (normalizeApiPath(c.req.path).replace(/\/+$/, '') === '/events') {
      await next();
      return;
    }
    const startMs = performance.now();
    await next();
    const dur = (performance.now() - startMs).toFixed(2);
    c.header('Server-Timing', `app;dur=${dur}`);
  });

  api.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(errorEnvelope(err), err.status);
    }
    if (err instanceof AuthError || err instanceof DeviceAuthError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    if (err instanceof HttpRequestError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    if (err instanceof PhiLocalOnlyError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    if (deps.onError) {
      deps.onError(err, c.req.path);
    } else {
      const name = err instanceof Error ? err.name : 'UnknownError';
      console.error(`[nambox] unexpected API error (${name}) on ${c.req.path}`);
    }
    return c.json({ code: 'internal_error', message: 'Something went wrong on the server' }, 500);
  });

  // §11.7 HTTP boundary checks on every state-changing / JSON-body request under /api/v1:
  // 1. Sec-Fetch-Site must be `same-origin` for browser routes (rejects cross-site, same-site, and absent).
  //    Helper routes (/helper/*) and bearer-authenticated POST /capture authenticate with a Bearer token
  //    (never cookies), so CSRF headers do not apply to them.
  // 2. Content-Type must be `application/json`.
  api.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const bearerCapture = isBearerCapturePost(method, c.req.path, c.req.header('authorization'));
      if (!isHelperPath(c.req.path) && !bearerCapture) {
        const secFetchSite = c.req.header('sec-fetch-site');
        if (secFetchSite !== 'same-origin') {
          return c.json({ code: 'forbidden', message: 'Cross-site requests are not allowed' }, 403);
        }
      }
      const contentType = c.req.header('content-type') ?? '';
      const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
      const normPath = normalizeApiPath(c.req.path);
      const allowsMultipart = c.req.method === 'POST' && normPath === '/mail/attachments/stage';
      if (mediaType !== 'application/json' && !(allowsMultipart && mediaType === 'multipart/form-data')) {
        return c.json({ code: 'unsupported_media_type', message: 'Requests must send JSON' }, 415);
      }
    }
    await next();
  });

  const collectProtectedAttachmentIds = async (): Promise<Set<string> | null> => {
    const keep = new Set<string>();
    if (!deps.records?.listActionProposals) return keep;
    try {
      const actions = await deps.records.listActionProposals({ include: 'all' });
      for (const act of actions) {
        // Protect both approved (queued/in-progress) AND pending proposals so an approval racing
        // with logout/401 or a queued Outbox send never loses its staged attachment.
        if ((act.state !== 'approved' && act.state !== 'pending') || act.outcome !== null) continue;
        const atts = act.params?.attachments;
        if (!Array.isArray(atts)) continue;
        for (const item of atts) {
          if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
            keep.add((item as { id: string }).id.trim().toLowerCase());
          }
        }
      }
      return keep;
    } catch {
      // Fail safe: on DB read error, abort destructive staged-attachment cleanup rather than
      // falling back to an empty set and wiping approved Outbox attachments.
      return null;
    }
  };

  const wipeStagedForTenant = () => {
    if (!deps.stagedAttachments) return;
    const store = deps.stagedAttachments;
    const tid = deps.tenantId ?? 'default-tenant';
    void collectProtectedAttachmentIds()
      .then((preserveIds) => {
        if (preserveIds === null) return;
        return store.wipeAllForTenant(tid, preserveIds);
      })
      .catch(() => {});
  };

  const wipeStagedForRecord = (recordId: string) => {
    if (!deps.stagedAttachments) return;
    const store = deps.stagedAttachments;
    const tid = deps.tenantId ?? 'default-tenant';
    void collectProtectedAttachmentIds()
      .then((preserveIds) => {
        if (preserveIds === null) return;
        return store.wipeBySourceRecord(tid, recordId, preserveIds);
      })
      .catch(() => {});
  };

  // A5: every browser API route except public passkey login/bootstrap endpoints requires an active session.
  // Helper routes (/helper/*) and bearer POST /capture use their own scoped Bearer token authentication.
  if (deps.auth) {
    const auth = deps.auth;
    api.use('*', async (c, next) => {
      if (
        isPublicAuthPath(c.req.path)
        || isHelperPath(c.req.path)
        || isBearerCapturePost(c.req.method, c.req.path, c.req.header('authorization'))
      ) {
        await next();
        return;
      }
      const token = readSessionCookie(c.req.header('cookie'));
      if (!token) {
        if (
          c.req.method.toUpperCase() === 'GET'
          && normalizeApiPath(c.req.path).replace(/\/+$/, '') === '/filing/drive/callback'
        ) {
          const code = c.req.query('code')?.trim() ?? '';
          const state = c.req.query('state')?.trim() ?? '';
          const continueHref = code && state
            ? `/api/v1/filing/drive/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
            : '/settings';
          const safeHref = continueHref
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#39;');
          c.header(
            'Content-Security-Policy',
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          );
          c.header('Cache-Control', 'no-store');
          c.header('Referrer-Policy', 'no-referrer');
          return c.html(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Complete Google Drive connection</title></head>'
            + '<body style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 16px;">'
            + '<h1>Complete Google Drive connection</h1>'
            + '<p>Click below to finish connecting Google Drive inside your NamBox session.</p>'
            + `<p><a href="${safeHref}">Complete Google Drive connection</a></p>`
            + '</body></html>',
            200,
          );
        }
        return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
      }
      const cached = sessionCache.getWithStatus(token);
      let session = cached.session;
      const hadExpiredCachedSession = cached.expired;
      if (!session) {
        const gen = sessionCache.captureGeneration();
        session = await auth.verifySession(token);
        if (session) {
          const put = sessionCache.setIfGeneration(token, session, gen);
          if (put === 'expired') {
            workflowsDigestCache.flushAll();
            deps.guards?.clearSpamCache?.();
            wipeStagedForTenant();
            return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
          }
          if (put === 'stale_generation') {
            // An invalidation occurred while verifySession was in flight: re-verify once so a revoked
            // session is rejected immediately without letting bogus cookies cascade-evict valid sessions.
            const gen2 = sessionCache.captureGeneration();
            session = await auth.verifySession(token);
            if (!session) {
              const evicted = sessionCache.deleteByToken(token, { onlyIfPresent: true });
              workflowsDigestCache.flushAll();
              deps.guards?.clearSpamCache?.();
              const dbExpired = evicted || hadExpiredCachedSession
                ? true
                : Boolean(await auth.hasExpiredSession?.(token).catch(() => false));
              if (dbExpired) wipeStagedForTenant();
              return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
            }
            const put2 = sessionCache.setIfGeneration(token, session, gen2);
            if (put2 !== 'stored') {
              workflowsDigestCache.flushAll();
              deps.guards?.clearSpamCache?.();
              if (put2 === 'expired') wipeStagedForTenant();
              return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
            }
          }
        }
      }
      if (!session) {
        const evicted = sessionCache.deleteByToken(token, { onlyIfPresent: true });
        workflowsDigestCache.flushAll();
        const dbExpired = evicted || hadExpiredCachedSession
          ? true
          : Boolean(await auth.hasExpiredSession?.(token).catch(() => false));
        if (dbExpired) wipeStagedForTenant();
        return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
      }
      authSessions.set(c.req.raw, session);
      await next();
    });
  }

  const requireRecords = () => {
    if (!deps.records) throw new HttpRequestError(501, 'not_built', 'This part of NamBox is not built yet');
    return deps.records;
  };
  const requireSetup = () => {
    if (!deps.setup) throw new HttpRequestError(501, 'not_built', 'This part of NamBox is not built yet');
    return deps.setup;
  };
  const requireRules = () => {
    if (!deps.rules) throw new HttpRequestError(501, 'not_built', 'This part of NamBox is not built yet');
    return deps.rules;
  };

  // --- Core §11.7 reads & writes (ServerApi) ---

  api.get('/account', async (c) => c.json(await requireRecords().getAccount()));
  api.get('/registry', async (c) => c.json(await requireRecords().getRegistry()));

  api.post('/records/query', async (c) => {
    const body = await readJsonObject(c);
    validateRecordQuery(body);
    return c.json(await requireRecords().queryRecords(body as unknown as RecordQuery));
  });

  api.get('/records/:id', async (c) => c.json(await requireRecords().getRecord(c.req.param('id'))));
  api.get('/records/:id/versions', async (c) => c.json(await requireRecords().getVersions(c.req.param('id'))));
  api.get('/records/:id/versions/:vid', async (c) =>
    c.json(await requireRecords().getVersion(c.req.param('id'), c.req.param('vid'))));

  // --- GB2 canonical views, graph, bootstrap & content-free SSE ---

  api.post('/records/slim-query', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.queryRecordsSlim !== 'function') return notBuiltResponse(c);
    const body = await readJsonObject(c);
    if (body.email_label !== undefined && typeof body.email_label !== 'string') {
      throw new ApiError(422, 'invalid_params', 'email_label must be a string');
    }
    if (body.gmail_label !== undefined && typeof body.gmail_label !== 'string') {
      throw new ApiError(422, 'invalid_params', 'gmail_label must be a string');
    }
    if (body.nb_label !== undefined && typeof body.nb_label !== 'string') {
      throw new ApiError(422, 'invalid_params', 'nb_label must be a string');
    }
    return c.json(await rec.queryRecordsSlim({
      ...(Array.isArray(body.kinds) && body.kinds.every((x): x is string => typeof x === 'string') ? { kinds: body.kinds } : {}),
      ...(typeof body.workspace === 'string' ? { workspace: body.workspace } : {}),
      ...(typeof body.tag === 'string' ? { tag: body.tag } : {}),
      ...(typeof body.department === 'string' ? { department: body.department } : {}),
      ...(typeof body.email_label === 'string' ? { email_label: body.email_label } : {}),
      ...(typeof body.gmail_label === 'string' ? { gmail_label: body.gmail_label } : {}),
      ...(typeof body.nb_label === 'string' ? { nb_label: body.nb_label } : {}),
      ...(typeof body.include_trashed === 'boolean' ? { include_trashed: body.include_trashed } : {}),
      ...(typeof body.inbox_only === 'boolean' ? { inbox_only: body.inbox_only } : {}),
      ...(typeof body.q === 'string' ? { q: body.q } : {}),
      ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      ...(typeof body.cursor === 'string' || body.cursor === null ? { cursor: body.cursor } : {}),
    }));
  });

  api.get('/records/:id/body', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.getRecordBody !== 'function') return notBuiltResponse(c);
    return c.json(await rec.getRecordBody(c.req.param('id')));
  });

  api.get('/records/:id/as-of', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.getRecordAsOf !== 'function') return notBuiltResponse(c);
    const at = c.req.query('at') ?? '';
    return c.json(await rec.getRecordAsOf(c.req.param('id'), at));
  });

  api.get('/records/:id/relations', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.listRecordRelations !== 'function') return notBuiltResponse(c);
    return c.json(await rec.listRecordRelations(c.req.param('id')));
  });

  api.post('/records/:id/relations', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.createRecordRelation !== 'function') return notBuiltResponse(c);
    const body = await readJsonObject(c);
    if (typeof body.to_record_id !== 'string' || typeof body.relation_type !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Target record ID and relation type are required');
    }
    const created = await rec.createRecordRelation({
      from_record_id: c.req.param('id'),
      to_record_id: body.to_record_id,
      relation_type: body.relation_type as RelationType,
    });
    eventBus.publish('records.changed', c.req.param('id'), deps.tenantId);
    eventBus.publish('records.changed', body.to_record_id, deps.tenantId);
    return c.json(created);
  });

  api.get('/bootstrap', async (c) => {
    const rec = requireRecords() as ServerApi;
    const token = readSessionCookie(c.req.header('cookie'));
    const cachedSession = authSessions.get(c.req.raw);
    if (deps.auth && cachedSession) {
      const liveStatus = await deps.auth.getStatus(token);
      if (!liveStatus.authenticated) {
        sessionCache.deleteByToken(token);
        deps.guards?.clearSpamCache?.();
        eventBus.disconnectBySession(cachedSession.id, deps.tenantId);
        return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
      }
      const [setup, counts, initialRecords] = await Promise.all([
        deps.setup ? deps.setup.getSetup() : Promise.resolve(null),
        typeof rec.getBootstrapCounts === 'function' ? rec.getBootstrapCounts() : Promise.resolve({ inbox: 0, pending_proposals: 0, pending_actions: 0 }),
        typeof rec.queryRecordsSlim === 'function'
          ? rec.queryRecordsSlim({ kinds: ['mail'], limit: 50, inbox_only: true })
          : Promise.resolve({ items: [], next_cursor: null, total_count: 0 }),
      ]);
      return c.json({
        auth_status: liveStatus,
        setup,
        counts,
        initial_records: initialRecords,
      });
    }
    const [authStatus, setup, counts, initialRecords] = await Promise.all([
      deps.auth ? deps.auth.getStatus(token) : Promise.resolve(null),
      deps.setup ? deps.setup.getSetup() : Promise.resolve(null),
      typeof rec.getBootstrapCounts === 'function' ? rec.getBootstrapCounts() : Promise.resolve({ inbox: 0, pending_proposals: 0, pending_actions: 0 }),
      typeof rec.queryRecordsSlim === 'function'
        ? rec.queryRecordsSlim({ kinds: ['mail'], limit: 50, inbox_only: true })
        : Promise.resolve({ items: [], next_cursor: null, total_count: 0 }),
    ]);
    return c.json({
      auth_status: authStatus,
      setup,
      counts,
      initial_records: initialRecords,
    });
  });

  api.get('/events', (c) => {
    const authSession = authSessions.get(c.req.raw);
    const expiresAtMs = authSession ? Date.parse(authSession.expiresAt) : Number.NaN;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      return c.json({ code: 'unauthenticated', message: 'Sign in with your passkey to continue' }, 401);
    }
    c.header('Cache-Control', 'no-cache');
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let open = true;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingWrites = 0;
      const MAX_PENDING_SSE_WRITES = 32;
      let done!: () => void;
      const closed = new Promise<void>((resolve) => {
        done = () => {
          open = false;
          resolve();
        };
      });
      const isExpired = () => Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs;
      const scheduleExpiry = () => {
        if (!Number.isFinite(expiresAtMs) || !open) return;
        const remainingMs = expiresAtMs - Date.now();
        if (remainingMs <= 0) {
          done();
          return;
        }
        const delayMs = Math.min(remainingMs, 2_147_483_647);
        expiryTimer = setTimeout(() => {
          expiryTimer = null;
          scheduleExpiry();
        }, delayMs);
      };
      const enqueueWrite = (run: () => Promise<unknown>) => {
        if (!open) return;
        if (isExpired()) {
          done();
          return;
        }
        if (pendingWrites >= MAX_PENDING_SSE_WRITES) {
          done();
          return;
        }
        pendingWrites += 1;
        void run()
          .catch(() => {
            done();
          })
          .finally(() => {
            pendingWrites = Math.max(0, pendingWrites - 1);
          });
      };
      const send = (type: string, data: Record<string, unknown>) => {
        enqueueWrite(() => stream.writeSSE({ event: type, data: JSON.stringify(data) }));
      };
      const unsubscribe = eventBus.subscribe(
        (ev) => {
          send(ev.type, ev as unknown as Record<string, unknown>);
        },
        {
          ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
          ...(authSession ? { sessionId: authSession.id, passkeyId: authSession.passkeyId } : {}),
          onClose: done,
        },
      );
      const heartbeat = setInterval(() => {
        enqueueWrite(() => stream.write(': keepalive\n\n'));
      }, 25_000);
      try {
        stream.onAbort(done);
        scheduleExpiry();
        if (!open) return;
        await stream.writeSSE({ event: 'ready', data: JSON.stringify({ at: new Date().toISOString() }) });
        await closed;
      } finally {
        if (expiryTimer !== null) clearTimeout(expiryTimer);
        clearInterval(heartbeat);
        unsubscribe();
      }
    });
  });

  api.get('/proposals', async (c) => c.json(await requireRecords().listProposals(listOptions(c))));

  api.post('/proposals', async (c) => {
    const body = await readJsonObject(c);
    validateProposalIntent(body);
    const out = await requireRecords().createProposal(body as unknown as ProposalIntent, idempotencyKey(c));
    eventBus.publish('proposals.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  api.post('/proposals/:id/approve', async (c) => {
    const body = await readJsonObject(c);
    const hashes = body.shown_content_hashes;
    if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string')) {
      throw new ApiError(422, 'invalid_params', 'Shown content hashes must be a list of text hashes');
    }
    const out = await requireRecords().approveProposal(c.req.param('id'), hashes, idempotencyKey(c));
    eventBus.publish('proposals.changed', undefined, deps.tenantId);
    eventBus.publish('records.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  api.post('/proposals/:id/refuse', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.reason !== 'string' || !REFUSAL_REASONS.has(body.reason as RefusalReason)
      || typeof body.note !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Refusing requires a valid reason and a note');
    }
    const out = await requireRecords().refuseProposal(
      c.req.param('id'),
      body.reason as RefusalReason,
      body.note,
      idempotencyKey(c),
    );
    eventBus.publish('proposals.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  api.post('/records/:id/edit', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.base_version_id !== 'string' || typeof body.base_content_hash !== 'string'
      || !isPlainObject(body.intent)) {
      throw new ApiError(422, 'invalid_params', 'Editing requires a base version, hash, and change');
    }
    validateIntentChangeFields(body.intent);
    const out = await requireRecords().editRecord(
      c.req.param('id'),
      body.base_version_id,
      body.base_content_hash,
      body.intent as Omit<IntentItem, 'record_id' | 'base_version_id'>,
      idempotencyKey(c),
    );
    eventBus.publish('records.changed', c.req.param('id'), deps.tenantId);
    return c.json(out);
  });

  api.get('/actions', async (c) => c.json(await requireRecords().listActionProposals(listOptions(c))));

  api.post('/actions', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.action_type !== 'string' || !KNOWN_ACTION_TYPES.has(body.action_type as ActionType)
      || !isPlainObject(body.params)
      || typeof body.rationale !== 'string'
      || (body.about_record_id !== null && typeof body.about_record_id !== 'string')) {
      throw new ApiError(422, 'invalid_params', 'An action requires a valid type, parameters, and rationale');
    }
    if (body.action_type === 'mail.delete_forever') {
      const p = body.params as Record<string, unknown>;
      if (Array.isArray(p.mail_ids)) {
        throw new ApiError(422, 'invalid_params', 'Delete forever is strictly single-item and can never be batched');
      }
      if ('explicit_confirm' in p) {
        validateSingleItemDeleteForever({
          mail_id: p.mail_id,
          mail_ids: p.mail_ids,
          explicit_confirm: p.explicit_confirm,
        });
        const { explicit_confirm: _consumed, ...cleanParams } = p;
        body.params = cleanParams;
      }
    }
    const out = await (requireRecords().createActionProposal as (
      type: ActionType,
      params: Record<string, unknown>,
      rationale: string,
      about: string | null,
      key: string,
    ) => Promise<unknown>)(
      body.action_type as ActionType,
      body.params as Record<string, unknown>,
      body.rationale,
      body.about_record_id,
      idempotencyKey(c),
    );
    eventBus.publish('actions.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  api.post('/actions/:id/approve', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.shown_action_hash !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Approving an action requires the shown action hash');
    }
    const out = await requireRecords().approveAction(
      c.req.param('id'),
      body.shown_action_hash,
      idempotencyKey(c),
    );
    eventBus.publish('actions.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  const wipeAttachmentsOfProposal = (params: Record<string, unknown> | undefined) => {
    if (!deps.stagedAttachments || !params || !Array.isArray(params.attachments)) return;
    const ids = params.attachments
      .map((item) => (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? (item as { id: string }).id
        : ''))
      .filter(Boolean);
    if (ids.length > 0) {
      void deps.stagedAttachments.wipe(deps.tenantId ?? 'default-tenant', ids).catch(() => {});
    }
  };

  api.post('/actions/:id/refuse', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.reason !== 'string' || !REFUSAL_REASONS.has(body.reason as RefusalReason)
      || typeof body.note !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Refusing requires a valid reason and a note');
    }
    const out = await requireRecords().refuseAction(
      c.req.param('id'),
      body.reason as RefusalReason,
      body.note,
      idempotencyKey(c),
    );
    wipeAttachmentsOfProposal(out.params);
    eventBus.publish('actions.changed', undefined, deps.tenantId);
    return c.json(out);
  });

  api.post('/actions/:id/cancel', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.cancelAction !== 'function') return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const note = typeof body.note === 'string' ? body.note : '';
    const out = await rec.cancelAction(
      c.req.param('id'),
      note,
      idempotencyKey(c),
    );
    wipeAttachmentsOfProposal(out.params);
    eventBus.publish('actions.changed', undefined, deps.tenantId);
    eventBus.publish('records.changed', out.about_record_id ?? undefined, deps.tenantId);
    return c.json(out);
  });

  api.get('/audit', async (c) => c.json(await requireRecords().getAudit()));
  api.get('/kill-switch', async (c) => c.json(await requireRecords().getKillSwitch()));

  api.post('/kill-switch', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.on !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'Kill switch state must be true or false');
    }
    return c.json(await requireRecords().setKillSwitch(body.on, idempotencyKey(c)));
  });

  // --- First-run setup (A4) ---

  api.get('/setup', async (c) => c.json(await requireSetup().getSetup()));

  api.post('/setup', async (c) => {
    const body = await readJsonObject(c);
    const state = await requireSetup().submitSetup(body as unknown as SetupInput, idempotencyKey(c));
    if (deps.taxonomy?.syncSetupWorkspaces && state.workspaces.length > 0) {
      await deps.taxonomy.syncSetupWorkspaces(state.workspaces.map((w) => w.name));
      eventBus.publish('taxonomy.updated', undefined, deps.tenantId);
    }
    return c.json(state);
  });

  api.post('/setup/finish', async (c) => {
    await readJsonObject(c);
    return c.json(await requireSetup().finishSetup(idempotencyKey(c)));
  });

  // --- Rules (C6) ---

  api.get('/rules', async (c) => c.json(await requireRules().listRules()));

  api.post('/rules', async (c) => {
    const body = await readJsonObject(c);
    return c.json(await requireRules().createRule(body as unknown as RuleInput, idempotencyKey(c)));
  });

  api.post('/rules/:id', async (c) => {
    const body = await readJsonObject(c);
    return c.json(await requireRules().editRule(c.req.param('id'), body as unknown as RulePatch, idempotencyKey(c)));
  });

  api.post('/rules/:id/remove', async (c) => {
    await readJsonObject(c);
    await requireRules().removeRule(c.req.param('id'), idempotencyKey(c));
    return c.json(null);
  });

  // --- GB6 V2 Smart Router, 3-way study, and Workspace Context Cards ---
  // Mounted BEFORE /study/:mailId so /study/scorecard is never matched as :mailId.
  mountRouterV2Routes(api, {
    ...deps.routerV2,
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
  });

  // --- Unbuilt first-release routes (replaced by C5, C7, C8, D2, B6) ---

  api.get('/study/:mailId', async (c) => {
    if (!deps.study) return notBuiltResponse(c);
    return c.json(await deps.study.getStudyCard(c.req.param('mailId')));
  });
  api.post('/study/:mailId/decide', async (c) => {
    if (!deps.study) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.study.decideStudyMail(c.req.param('mailId'), body as unknown as MailChoice, idempotencyKey(c)));
  });
  api.get('/decode-mismatches', async (c) => {
    if (!deps.decode) return notBuiltResponse(c);
    return c.json(await deps.decode.listDecodeMismatches());
  });
  api.post('/decode-mismatches/:id/resolve', async (c) => {
    if (!deps.decode) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.decode.resolveDecodeMismatch(c.req.param('id'), body as unknown as DecodeResolution, idempotencyKey(c)));
  });
  api.get('/budgets', async (c) => {
    if (!deps.budgets) return notBuiltResponse(c);
    return c.json(await deps.budgets.getBudgets());
  });
  api.post('/budgets/:budget/limit', async (c) => {
    if (!deps.budgets) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const limitUsd = typeof body.limit_usd === 'number' ? body.limit_usd : Number.NaN;
    return c.json(await deps.budgets.changeBudgetLimit(c.req.param('budget') as BudgetName, limitUsd, idempotencyKey(c)));
  });
  api.post('/budgets/:budget/answer', async (c) => {
    if (!deps.budgets) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.budgets.answerBudgetQuestion(c.req.param('budget') as BudgetName, body as unknown as BudgetAnswer, idempotencyKey(c)));
  });
  // --- A5: Passkey login & device revocation ---

  api.get('/auth/status', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    const token = readSessionCookie(c.req.header('cookie'));
    return c.json(await deps.auth.getStatus(token));
  });

  api.post('/auth/register/options', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const token = readSessionCookie(c.req.header('cookie'));
    const bootstrapToken = typeof body.bootstrapToken === 'string'
      ? body.bootstrapToken
      : (c.req.header('x-nambox-bootstrap-token') ?? null);
    return c.json(await deps.auth.beginRegistration({ rawSessionToken: token, bootstrapToken }));
  });

  api.post('/auth/register/verify', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    if (typeof body.challengeId !== 'string' || !isPlainObject(body.response)) {
      throw new AuthError(400, 'invalid_params', 'challengeId and WebAuthn response are required');
    }
    const token = readSessionCookie(c.req.header('cookie'));
    const bootstrapToken = typeof body.bootstrapToken === 'string'
      ? body.bootstrapToken
      : (c.req.header('x-nambox-bootstrap-token') ?? null);
    const result = await deps.auth.finishRegistration({
      challengeId: body.challengeId,
      response: body.response as unknown as Parameters<AuthService['finishRegistration']>[0]['response'],
      ...(typeof body.deviceName === 'string' ? { deviceName: body.deviceName } : {}),
      rawSessionToken: token,
      bootstrapToken,
    });
    c.header('Set-Cookie', buildSessionCookie(result.sessionToken, {
      maxAgeSeconds: deps.auth.sessionMaxAgeSeconds,
      secure: secureCookies,
    }));
    return c.json({ device: result.device, session: result.session });
  });

  api.post('/auth/login/options', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    await readJsonObject(c);
    return c.json(await deps.auth.beginAuthentication());
  });

  api.post('/auth/login/verify', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    if (typeof body.challengeId !== 'string' || !isPlainObject(body.response)) {
      throw new AuthError(400, 'invalid_params', 'challengeId and WebAuthn response are required');
    }
    const result = await deps.auth.finishAuthentication({
      challengeId: body.challengeId,
      response: body.response as unknown as Parameters<AuthService['finishAuthentication']>[0]['response'],
    });
    c.header('Set-Cookie', buildSessionCookie(result.sessionToken, {
      maxAgeSeconds: deps.auth.sessionMaxAgeSeconds,
      secure: secureCookies,
    }));
    return c.json({ session: result.session });
  });

  api.post('/auth/logout', async (c) => {
    if (!deps.auth) return notBuiltResponse(c);
    await readJsonObject(c);
    const token = readSessionCookie(c.req.header('cookie'));
    const cachedSession = authSessions.get(c.req.raw);
    try {
      await deps.auth.logout(token);
    } finally {
      sessionCache.deleteByToken(token);
      workflowsDigestCache.flushAll();
      deps.guards?.clearSpamCache?.();
      wipeStagedForTenant();
      if (cachedSession) eventBus.disconnectBySession(cachedSession.id, deps.tenantId);
    }
    c.header('Set-Cookie', clearSessionCookie({ secure: secureCookies }));
    return c.json({ ok: true });
  });

  mountPasswordAuthRoutes(api, deps.auth, {
    secureCookies,
    readJsonObject,
    notBuiltResponse,
  });

  api.get('/devices', async (c) => {
    if (!deps.auth && !deps.devices) return notBuiltResponse(c);
    if (!deps.auth) {
      throw new AuthError(401, 'unauthenticated', 'Owner sign-in is required to manage devices');
    }
    const [passkeys, helpers] = await Promise.all([
      deps.auth.listDevices(),
      deps.devices ? deps.devices.listDevices() : Promise.resolve([]),
    ]);
    return c.json([
      ...passkeys.map((d) => ({ ...d, device_kind: 'passkey' as const })),
      ...helpers.map((d) => ({ ...d, device_kind: 'helper' as const })),
    ]);
  });

  api.post('/devices/pair-code', async (c) => {
    if (!deps.devices) return notBuiltResponse(c);
    if (!deps.auth) {
      throw new AuthError(401, 'unauthenticated', 'Owner sign-in is required to create a pairing code');
    }
    const body = await readJsonObject(c);
    const deviceName = typeof body.device_name === 'string' ? body.device_name : undefined;
    return c.json(await deps.devices.createPairingCode(
      deviceName !== undefined ? { deviceName } : {},
    ));
  });

  api.post('/devices/:id/revoke', async (c) => {
    if (!deps.auth && !deps.devices) return notBuiltResponse(c);
    if (!deps.auth) {
      throw new AuthError(401, 'unauthenticated', 'Owner sign-in is required to revoke a device');
    }
    await readJsonObject(c);
    const id = c.req.param('id');
    const key = idempotencyKey(c);
    if (deps.devices && await deps.devices.hasDevice(id)) {
      const revokedDevice = await deps.devices.revokeDevice(id, key);
      workflowsDigestCache.flushAll();
      deps.guards?.clearSpamCache?.();
      wipeStagedForTenant();
      return c.json(revokedDevice);
    }
    const revoked = await deps.auth.revokeDevice(id, key);
    sessionCache.invalidateByPasskey(revoked.id);
    workflowsDigestCache.flushAll();
    deps.guards?.clearSpamCache?.();
    wipeStagedForTenant();
    eventBus.disconnectByPasskey(revoked.id, deps.tenantId);
    return c.json(revoked);
  });

  // --- D2: Mac helper outbound channel (pairing + single-claim job polling) ---

  const requireHelperAccess = async (c: Context): Promise<void> => {
    if (!deps.verifyCloudflareAccess) return;
    const allowed = await deps.verifyCloudflareAccess({
      clientId: c.req.header('cf-access-client-id') ?? null,
      clientSecret: c.req.header('cf-access-client-secret') ?? null,
    });
    if (!allowed) {
      throw new DeviceAuthError(401, 'unauthenticated', 'Cloudflare Access service token is invalid or revoked');
    }
  };

  api.post('/helper/pair', async (c) => {
    if (!deps.devices) return notBuiltResponse(c);
    await requireHelperAccess(c);
    const body = await readJsonObject(c);
    if (typeof body.code !== 'string') {
      throw new DeviceAuthError(400, 'invalid_params', 'Pairing code is required');
    }
    const deviceName = typeof body.device_name === 'string' ? body.device_name : undefined;
    return c.json(await deps.devices.exchangePairingCode({
      code: body.code,
      ...(deviceName !== undefined ? { deviceName } : {}),
    }));
  });

  api.post('/helper/jobs/claim', async (c) => {
    if (!deps.devices) return notBuiltResponse(c);
    await requireHelperAccess(c);
    const device = await deps.devices.authenticateHelper(readBearerToken(c.req.header('authorization')));
    if (!device) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired or has been revoked');
    }
    const body = await readJsonObject(c);
    let actionTypes: HelperActionType[] | undefined;
    if (body.action_types !== undefined) {
      if (!Array.isArray(body.action_types) || !body.action_types.every((x): x is string => typeof x === 'string')) {
        throw new DeviceAuthError(400, 'invalid_params', 'action_types must be an array of strings');
      }
      actionTypes = body.action_types as HelperActionType[];
    }
    if (body.supports_password_pdf !== undefined && typeof body.supports_password_pdf !== 'boolean') {
      throw new DeviceAuthError(400, 'invalid_params', 'supports_password_pdf must be a boolean');
    }
    // Never hand out pdf.file jobs to a capability-advertising helper if this server has no attachment download provider.
    if (!deps.fetchJobAttachment && actionTypes !== undefined) {
      actionTypes = actionTypes.filter((t) => t !== 'pdf.file');
    }
    const job = await deps.devices.claimNextJob(device.id, actionTypes, {
      ...(typeof body.supports_password_pdf === 'boolean'
        ? { supportsPasswordPdf: body.supports_password_pdf }
        : {}),
    });
    return c.json({ job });
  });

  api.get('/helper/jobs/:id/attachment', async (c) => {
    if (!deps.devices || !deps.fetchJobAttachment) return notBuiltResponse(c);
    await requireHelperAccess(c);
    const device = await deps.devices.authenticateHelper(readBearerToken(c.req.header('authorization')));
    if (!device) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired or has been revoked');
    }
    const claimId = c.req.header('x-nambox-claim-id')?.trim() ?? '';
    if (!claimId) {
      throw new DeviceAuthError(400, 'invalid_params', 'X-NamBox-Claim-Id header is required');
    }
    const job = await deps.devices.getClaimedJobForAttachment(device.id, c.req.param('id'), claimId);
    const mailId = typeof job.params.mail_id === 'string' ? job.params.mail_id.trim().toLowerCase() : '';
    const attachmentHash = typeof job.params.attachment_hash === 'string'
      ? job.params.attachment_hash.trim().toLowerCase()
      : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(mailId) || !/^[0-9a-f]{64}$/.test(attachmentHash)) {
      throw new DeviceAuthError(400, 'invalid_params', 'Claimed pdf.file job is missing a valid mail_id or attachment_hash');
    }
    let fetched: Buffer | Uint8Array | null;
    try {
      fetched = await deps.fetchJobAttachment({ job, mailId, attachmentHash });
    } catch (err) {
      if (err instanceof AttachmentTooLargeError) {
        return c.json({ code: 'payload_too_large', message: 'Attachment exceeds the 25 MiB limit' }, 413);
      }
      throw err;
    }
    if (!fetched) {
      return c.json({ code: 'not_found', message: 'Attachment not found for this job' }, 404);
    }
    const bytes = Buffer.isBuffer(fetched) ? fetched : Buffer.from(fetched);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return c.json({ code: 'payload_too_large', message: 'Attachment exceeds the 25 MiB limit' }, 413);
    }
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== attachmentHash) {
      return c.json({ code: 'hash_mismatch', message: 'Attachment hash did not match the approved filing hash' }, 502);
    }
    // Revalidate device pairing, lease, and kill switch after the external fetch so a device
    // revoked or kill-switched mid-download never receives PDF bytes.
    await deps.devices.getClaimedJobForAttachment(device.id, c.req.param('id'), claimId);
    const bodyView = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return new Response(bodyView, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  api.post('/helper/jobs/:id/result', async (c) => {
    if (!deps.devices) return notBuiltResponse(c);
    await requireHelperAccess(c);
    const device = await deps.devices.authenticateHelper(readBearerToken(c.req.header('authorization')));
    if (!device) {
      throw new DeviceAuthError(401, 'unauthenticated', 'This helper device is not paired or has been revoked');
    }
    const body = await readJsonObject(c);
    if (typeof body.ok !== 'boolean') {
      throw new DeviceAuthError(400, 'invalid_params', 'Job result must include ok: true or false');
    }
    if (body.claim_id !== undefined && typeof body.claim_id !== 'string') {
      throw new DeviceAuthError(400, 'invalid_params', 'claim_id must be a valid UUID');
    }
    if (body.receipt !== undefined && !isPlainObject(body.receipt)) {
      throw new DeviceAuthError(400, 'invalid_params', 'Job receipt must be a JSON object');
    }
    const job = await deps.devices.reportJobResult(device.id, c.req.param('id'), {
      ok: body.ok,
      ...(typeof body.claim_id === 'string' ? { claim_id: body.claim_id } : {}),
      ...(body.receipt !== undefined ? { receipt: body.receipt } : {}),
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
    });
    const followUpProposal = deps.records
      ? await maybeProposePasswordPdfMismatch(deps.records, job)
      : null;
    return c.json({
      job,
      ...(followUpProposal ? { follow_up_proposal: followUpProposal } : {}),
    });
  });
  api.post('/records/:id/tags', async (c) => {
    const records = requireRecords();
    if (!('tagMail' in records) || typeof records.tagMail !== 'function') return notBuiltResponse(c);
    const body = await readJsonObject(c);
    if (
      typeof body.base_version_id !== 'string'
      || typeof body.base_content_hash !== 'string'
      || !Array.isArray(body.tags)
      || !body.tags.every((x): x is string => typeof x === 'string')
    ) {
      throw new ApiError(422, 'invalid_params', 'base_version_id, base_content_hash, and string[] tags are required');
    }
    const tagResult = await records.tagMail(
      c.req.param('id'),
      body.base_version_id,
      body.base_content_hash,
      body.tags,
      idempotencyKey(c),
    );
    eventBus.publish('records.changed', c.req.param('id'), deps.tenantId);
    if (Array.isArray(tagResult.label_actions) && tagResult.label_actions.length > 0) {
      eventBus.publish('actions.changed', undefined, deps.tenantId);
    }
    return c.json(tagResult);
  });

  api.post('/mail/sync', async (c) => {
    if (!deps.syncMail) {
      return c.json(
        {
          ok: false,
          configured: false,
          imported: 0,
          changed: 0,
          message: 'Gmail is not connected yet',
        },
        200,
      );
    }
    try {
      const result = await deps.syncMail();
      if (result.changed > 0 || result.imported > 0) {
        eventBus.publish('records.changed', undefined, deps.tenantId);
      }
      return c.json({ ok: true, configured: true, ...result }, 200);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      deps.onError?.(err, '/mail/sync');
      return c.json(
        { code: 'mail_sync_failed', message: 'Could not sync with Gmail right now. Please try again.' },
        502,
      );
    }
  });

  const recWithEmailLabels = deps.records as (ServerApi | undefined);
  const fallbackListLabels =
    recWithEmailLabels && typeof recWithEmailLabels.listEmailLabels === 'function'
      ? () => recWithEmailLabels.listEmailLabels()
      : undefined;
  const primaryListLabels = deps.mailV2?.listLabels;
  const resolvedListLabels = primaryListLabels || fallbackListLabels
    ? async (): Promise<string[]> => {
        if (primaryListLabels) {
          const live = await primaryListLabels();
          if (live.length > 0) return live;
        }
        return fallbackListLabels ? fallbackListLabels() : [];
      }
    : undefined;

  mountMailV2Routes(api, {
    ...(deps.mailV2 ?? {}),
    ...(resolvedListLabels ? { listLabels: resolvedListLabels } : {}),
    onError: deps.mailV2?.onError ?? deps.onError ?? (() => {}),
  });

  api.post('/mail/:id/snooze', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.snoozeMail !== 'function') return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const id = c.req.param('id');
    const updated = await rec.snoozeMail(id, {
      snoozed_until: typeof body.snoozed_until === 'string' ? body.snoozed_until : '',
      ...(body.snooze_note !== undefined ? { snooze_note: body.snooze_note as string } : {}),
    });
    eventBus.publish('records.changed', id, deps.tenantId);
    return c.json(updated);
  });

  api.post('/mail/:id/unsnooze', async (c) => {
    const rec = requireRecords() as ServerApi;
    if (typeof rec.unsnoozeMail !== 'function') return notBuiltResponse(c);
    const id = c.req.param('id');
    const updated = await rec.unsnoozeMail(id);
    eventBus.publish('records.changed', id, deps.tenantId);
    return c.json(updated);
  });

  mountFilingRoutes(api, {
    ...(deps.records ? { records: deps.records } : {}),
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    ...(deps.devices
      ? { macAvailable: async () => (await deps.devices!.listDevices()).some((d) => d.revoked_at === null) }
      : {}),
    ...(deps.settingsConfig?.getGDriveReadonlySettings
      ? {
          allowGDriveReadonly: async () =>
            (await deps.settingsConfig!.getGDriveReadonlySettings!()).allow_gdrive_readonly,
        }
      : {}),
    onProposalCreated: () => eventBus.publish('actions.changed', undefined, deps.tenantId),
    ...deps.filing,
  });

  const workflowsDigestCache = mountWorkflowRoutes(api, {
    ...(deps.records ? { records: deps.records } : {}),
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    ...(deps.settingsConfig && !deps.workflows?.sendAsIdentities
      ? { sendAsIdentities: () => deps.settingsConfig!.getSendAsIdentities() }
      : {}),
    onRecordProposalCreated: () => eventBus.publish('proposals.changed', undefined, deps.tenantId),
    onActionProposalCreated: () => eventBus.publish('actions.changed', undefined, deps.tenantId),
    ...deps.workflows,
  });

  // --- Settings: Per-workspace Send-As, AI provider & Taxonomy (Workspaces, Labels & Tags) ---

  api.get('/settings/send-as', async (c) => {
    if (!deps.settingsConfig) return notBuiltResponse(c);
    const identities = await deps.settingsConfig.getSendAsIdentities();
    return c.json({ identities });
  });

  api.post('/settings/send-as', async (c) => {
    if (!deps.settingsConfig) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const identities = await deps.settingsConfig.saveSendAsIdentities(body.identities);
    return c.json({ identities });
  });

  api.get('/settings/pdf-unlock', async (c) => {
    if (!deps.settingsConfig?.getPdfUnlockSettings) return notBuiltResponse(c);
    return c.json(await deps.settingsConfig.getPdfUnlockSettings());
  });

  api.post('/settings/pdf-unlock', async (c) => {
    if (!deps.settingsConfig?.savePdfUnlockSettings) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.settingsConfig.savePdfUnlockSettings(body));
  });

  api.post('/settings/pdf-unlock/passwords', async (c) => {
    if (!deps.settingsConfig?.saveSealedPdfPassword) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const keyId = typeof body.key_id === 'string' ? body.key_id : '';
    const password = typeof body.password === 'string' ? body.password : '';
    await deps.settingsConfig.saveSealedPdfPassword(keyId, password);
    return c.json({ ok: true, key_id: keyId.trim().toLowerCase() }, 200);
  });

  api.delete('/settings/pdf-unlock/passwords/:keyId', async (c) => {
    if (!deps.settingsConfig?.removeSealedPdfPassword) return notBuiltResponse(c);
    const keyId = c.req.param('keyId');
    const removed = await deps.settingsConfig.removeSealedPdfPassword(keyId);
    return c.json({ ok: true, key_id: keyId.trim().toLowerCase(), removed });
  });

  api.get('/settings/ai-provider', async (c) => {
    if (!deps.settingsConfig) return notBuiltResponse(c);
    return c.json(await deps.settingsConfig.getAiProviderConfig());
  });

  api.post('/settings/ai-provider', async (c) => {
    if (!deps.settingsConfig) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.settingsConfig.saveAiProviderConfig(body));
  });

  api.post('/settings/ai-provider/test', async (c) => {
    if (!deps.settingsConfig) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    return c.json(await deps.settingsConfig.testAiProviderConnection(body));
  });

  api.get('/settings/ai-prompts', async (c) => {
    if (!deps.settingsConfig?.getAiPromptsConfig) return notBuiltResponse(c);
    const tid = deps.tenantId ?? 'default-tenant';
    const prompts = await deps.settingsConfig.getAiPromptsConfig(tid);
    c.header('Cache-Control', 'no-store');
    return c.json({
      prompts,
      defaults: DEFAULT_AI_PROMPTS,
      locked_guardrails: LOCKED_TRIAGE_GUARDRAILS,
      max_length: MAX_AI_PROMPT_LENGTH,
    });
  });

  api.put('/settings/ai-prompts', async (c) => {
    if (!deps.settingsConfig?.setAiPromptsConfig) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const tid = deps.tenantId ?? 'default-tenant';
    const prompts = await deps.settingsConfig.setAiPromptsConfig(tid, body, { id: tid, kind: 'owner' });
    c.header('Cache-Control', 'no-store');
    return c.json({
      prompts,
      defaults: DEFAULT_AI_PROMPTS,
      locked_guardrails: LOCKED_TRIAGE_GUARDRAILS,
      max_length: MAX_AI_PROMPT_LENGTH,
    });
  });

  api.post('/settings/ai-prompts/reset', async (c) => {
    if (!deps.settingsConfig?.resetAiPromptsConfig) return notBuiltResponse(c);
    const tid = deps.tenantId ?? 'default-tenant';
    const prompts = await deps.settingsConfig.resetAiPromptsConfig(tid, { id: tid, kind: 'owner' });
    c.header('Cache-Control', 'no-store');
    return c.json({
      prompts,
      defaults: DEFAULT_AI_PROMPTS,
      locked_guardrails: LOCKED_TRIAGE_GUARDRAILS,
      max_length: MAX_AI_PROMPT_LENGTH,
    });
  });

  api.get('/settings/taxonomy', async (c) => {
    if (deps.taxonomy) {
      return c.json(await deps.taxonomy.getTaxonomyConfig());
    }
    if (!deps.settingsConfig?.getTaxonomyConfig) return notBuiltResponse(c);
    return c.json(await deps.settingsConfig.getTaxonomyConfig());
  });

  api.post('/settings/taxonomy', async (c) => {
    if (deps.taxonomy) {
      const body = await readJsonObject(c);
      const saved = await deps.taxonomy.saveTaxonomyConfig(body);
      eventBus.publish('taxonomy.updated', undefined, deps.tenantId);
      eventBus.publish('records.changed', undefined, deps.tenantId);
      return c.json(saved);
    }
    if (!deps.settingsConfig?.saveTaxonomyConfig) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const saved = await deps.settingsConfig.saveTaxonomyConfig(body);
    eventBus.publish('taxonomy.updated', undefined, deps.tenantId);
    eventBus.publish('records.changed', undefined, deps.tenantId);
    return c.json(saved);
  });

  api.post('/settings/taxonomy/item', async (c) => {
    if (!deps.taxonomy) return notBuiltResponse(c);
    const body = await readJsonObject(c);
    const group = body.group;
    const label = body.label ?? body.name;
    if (body.color !== undefined && typeof body.color !== 'string') {
      throw new ApiError(422, 'invalid_params', 'color must be a hex string');
    }
    const color = body.color;
    if (
      (group !== 'workspaces' && group !== 'nb_labels' && group !== 'tags')
      || typeof label !== 'string'
    ) {
      throw new ApiError(422, 'invalid_params', 'group (workspaces | nb_labels | tags) and label are required');
    }
    const result = await deps.taxonomy.addTaxonomyItem(group, label, color);
    eventBus.publish('taxonomy.updated', undefined, deps.tenantId);
    eventBus.publish('records.changed', undefined, deps.tenantId);
    return c.json(result);
  });

  const liveSettingsConfig =
    deps.settingsConfig?.listAiProviders
    && deps.settingsConfig.saveAiProvider
    && deps.settingsConfig.activateAiProvider
    && deps.settingsConfig.deleteAiProvider
    && deps.settingsConfig.testSavedAiProvider
    && deps.settingsConfig.resolveActiveProviderCredentials
      ? (deps.settingsConfig as NonNullable<LiveAiRouteDeps['settingsConfig']>)
      : undefined;

  const liveBudgets =
    deps.budgets && 'trySpend' in deps.budgets && typeof (deps.budgets as Partial<BudgetService>).trySpend === 'function'
      ? (deps.budgets as Pick<BudgetService, 'trySpend'>)
      : undefined;

  const liveReadPatientView =
    deps.patient?.sql && deps.patient?.keyring
      ? (recordId: string) =>
          readOwnerPatientViewInDb(
            deps.patient!.sql!,
            deps.patient!.tenantId ?? deps.tenantId ?? 'default-tenant',
            deps.patient!.keyring!,
            recordId,
          )
      : undefined;

  mountLiveAiRoutes(api, {
    ...(liveSettingsConfig ? { settingsConfig: liveSettingsConfig } : {}),
    ...(deps.taxonomy ? { taxonomy: deps.taxonomy } : {}),
    ...(deps.records ? { records: deps.records } : {}),
    ...(liveBudgets ? { budgets: liveBudgets } : {}),
    ...(deps.patient?.deidentifier ? { deidentifier: deps.patient.deidentifier } : {}),
    ...(liveReadPatientView ? { readPatientView: liveReadPatientView } : {}),
    ...(deps.rollingContext ? { rollingContext: deps.rollingContext } : {}),
    ...(deps.stories ? { stories: deps.stories } : {}),
    ...(deps.templateParser ? { templateParser: deps.templateParser } : {}),
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
    onProposalsProgress: () => eventBus.publish('proposals.progress', undefined, deps.tenantId),
    ...deps.liveAi,
  });

  eventBus.onInternal(
    (ev) => {
      if (ev.type === 'record.erased' && ev.record_id) {
        const tid = deps.tenantId ?? 'default-tenant';
        workflowsDigestCache.flushRecord(tid, ev.record_id);
        wipeStagedForRecord(ev.record_id);
        void deps.templateParser?.purgeMailFromTemplates(tid, ev.record_id).catch(() => {
          // Best-effort async purge on record.erased
        });
      }
    },
    ...(deps.tenantId !== undefined ? [{ tenantId: deps.tenantId }] : []),
  );

  mountRollingContextRoutes(api, {
    ...(deps.rollingContext ? { rollingContext: deps.rollingContext } : {}),
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
  });

  mountDepartmentContextRoutes(api, {
    ...(deps.departmentContext ? { departmentContext: deps.departmentContext } : {}),
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    onChanged: (recordId) => {
      eventBus.publish('records.changed', recordId, deps.tenantId);
      eventBus.publish('actions.changed', recordId, deps.tenantId);
    },
  });

  mountCalendarRoutes(api, {
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
    ...deps.calendar,
  });

  mountStoriesRoutes(api, {
    ...(deps.stories ? { stories: deps.stories } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
  });

  mountSnippetsRoutes(api, {
    ...(deps.snippets ? { snippets: deps.snippets } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
  });

  mountVaultRoutes(api, {
    ...(deps.vault ? { vault: deps.vault } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
  });

  mountParserTemplateRoutes(api, {
    ...(deps.templateParser ? { templateParser: deps.templateParser } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
  });

  // --- R3-18: Encrypted Staged Reply Attachments ---

  api.post('/mail/attachments/stage', async (c) => {
    if (!deps.stagedAttachments) return notBuiltResponse(c);
    const tenantId = deps.tenantId ?? 'default-tenant';
    const contentType = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
    try {
      let filename = '';
      let bytes: Buffer;
      let expiresAt: string | undefined;
      let sourceRecordId: string | undefined;

      if (contentType === 'multipart/form-data') {
        let form: FormData;
        try {
          form = await c.req.formData();
        } catch {
          return c.json({ code: 'invalid_multipart', message: 'Malformed multipart/form-data payload' }, 400);
        }
        const fileEntry = form.get('file');
        if (!fileEntry || typeof fileEntry === 'string') {
          return c.json({ code: 'invalid_params', message: 'multipart field "file" is required' }, 422);
        }
        const customName = form.get('filename');
        filename = typeof customName === 'string' && customName.trim() ? customName.trim() : fileEntry.name;
        const exp = form.get('expires_at');
        if (typeof exp === 'string' && exp.trim()) expiresAt = exp.trim();
        const srcRec = form.get('source_record_id');
        if (typeof srcRec === 'string' && srcRec.trim()) sourceRecordId = srcRec.trim();
        bytes = Buffer.from(await fileEntry.arrayBuffer());
      } else {
        const body = await readJsonObject(c);
        filename = typeof body.filename === 'string' ? body.filename : '';
        const b64 = typeof body.content_base64 === 'string' ? body.content_base64.trim() : '';
        if (!filename || !b64) {
          return c.json({ code: 'invalid_params', message: 'filename and content_base64 are required' }, 422);
        }
        if (typeof body.expires_at === 'string' && body.expires_at.trim()) {
          expiresAt = body.expires_at.trim();
        }
        if (typeof body.source_record_id === 'string' && body.source_record_id.trim()) {
          sourceRecordId = body.source_record_id.trim();
        }
        bytes = Buffer.from(b64, 'base64');
      }

      const staged = await deps.stagedAttachments.stage(tenantId, {
        filename,
        bytes,
        ...(expiresAt ? { expiresAt } : {}),
        ...(sourceRecordId ? { sourceRecordId } : {}),
      });
      return c.json(staged, 201);
    } catch (err) {
      if (err instanceof StagedAttachmentError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/mail/attachments/stage-from-mail', async (c) => {
    if (!deps.stagedAttachments || !deps.records || !deps.fetchMailAttachment) {
      return notBuiltResponse(c);
    }
    const tenantId = deps.tenantId ?? 'default-tenant';
    const body = await readJsonObject(c);
    const mailId = typeof body.mail_id === 'string' ? body.mail_id.trim() : '';
    const attachmentRef = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
    if (!mailId || !attachmentRef) {
      return c.json({ code: 'invalid_params', message: 'mail_id and attachment_id are required' }, 422);
    }

    const record = await deps.records.getRecord(mailId);
    if (record.kind !== 'mail') {
      return c.json({ code: 'not_found', message: 'Mail record not found' }, 404);
    }
    if (isPhiOrProtectedRecord(record)) {
      return c.json(
        { code: 'phi_local_only', message: 'Attachments from Patient / Classified or protected mail cannot be staged for external reply' },
        403,
      );
    }
    const fields = record.current.fields;
    const gmailRef = fields.gmail as { gmail_id?: string | null } | undefined;
    const gmailId = typeof gmailRef?.gmail_id === 'string' ? gmailRef.gmail_id.trim() : '';
    const rawAttachments = Array.isArray(fields.attachments) ? fields.attachments : [];
    const matchedIndex = rawAttachments.findIndex((item, idx) => {
      if (!item || typeof item !== 'object') return false;
      const obj = item as Record<string, unknown>;
      return (
        obj.id === attachmentRef
        || obj.sha256 === attachmentRef
        || obj.hash === attachmentRef
        || obj.name === attachmentRef
        || obj.filename === attachmentRef
        || String(idx) === attachmentRef
      );
    });
    const matched = matchedIndex >= 0 ? (rawAttachments[matchedIndex] as Record<string, unknown>) : undefined;

    if (!matched) {
      return c.json({ code: 'attachment_not_found', message: 'Attachment not found on source mail' }, 404);
    }
    const sha256HexRe = /^[0-9a-f]{64}$/i;
    const candidateHash =
      (typeof matched.sha256 === 'string' && matched.sha256.trim())
      || (typeof matched.hash === 'string' && matched.hash.trim())
      || (sha256HexRe.test(attachmentRef) ? attachmentRef : '');
    const attachmentHash = sha256HexRe.test(candidateHash) ? candidateHash.toLowerCase() : undefined;
    const filename =
      (typeof matched.name === 'string' && matched.name.trim())
      || (typeof matched.filename === 'string' && matched.filename.trim())
      || 'attachment.pdf';

    try {
      const rawBytes = await deps.fetchMailAttachment({
        mailId: record.id,
        gmailId,
        attachmentIndex: matchedIndex,
        ...(attachmentHash ? { attachmentHash } : {}),
        attachmentName: filename,
      });
      if (!rawBytes) {
        return c.json({ code: 'attachment_not_found', message: 'Attachment bytes could not be retrieved from mail' }, 404);
      }
      const staged = await deps.stagedAttachments.stage(tenantId, {
        filename,
        bytes: rawBytes,
        sourceRecordId: record.id,
      });
      return c.json(staged, 201);
    } catch (err) {
      if (err instanceof StagedAttachmentError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      if (err instanceof AttachmentTooLargeError) {
        return c.json({ code: 'attachment_too_large', message: err.message }, 413);
      }
      throw err;
    }
  });

  api.delete('/mail/attachments/:id', async (c) => {
    if (!deps.stagedAttachments) return notBuiltResponse(c);
    const tenantId = deps.tenantId ?? 'default-tenant';
    const id = c.req.param('id');
    await deps.stagedAttachments.wipe(tenantId, [id]);
    return c.json({ ok: true, attachment_id: id });
  });

  mountGuardRoutes(api, {
    onActionChanged: () => eventBus.publish('actions.changed', undefined, deps.tenantId),
    ...deps.guards,
  });

  mountPatientRoutes(api, {
    ...(deps.tenantId !== undefined ? { tenantId: deps.tenantId } : {}),
    onRecordChanged: () => eventBus.publish('records.changed', undefined, deps.tenantId),
    ...deps.patient,
  });

  mountViewsRoutes(api, {
    ...deps.views,
  });

  mountCaptureRoutes(api, {
    hasSessionAuth: Boolean(deps.auth),
    isOwnerSession: (req) => authSessions.has(req),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
    ...deps.capture,
  });

  const recWithZohoSettle = deps.records as (ServerApi | undefined);
  mountZohoRoutes(api, {
    ...(deps.records ? { records: deps.records } : {}),
    ...(recWithZohoSettle && typeof recWithZohoSettle.settleZohoFilingAction === 'function'
      ? {
          settleApprovedAction: (proposalId, receipt) =>
            recWithZohoSettle.settleZohoFilingAction(proposalId, receipt),
        }
      : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
    onActionProposalCreated: () => eventBus.publish('actions.changed', undefined, deps.tenantId),
    ...deps.zoho,
  });

  mountImprintAndAccountingRoutes(api, {
    ...(deps.records ? { records: deps.records } : {}),
    onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, deps.tenantId),
    ...deps.imprintAndAccounting,
  });

  mountCaFinanceRoutes(api, {
    ...deps.finance,
  });

  mountGDriveDropRoutes(api, {
    ...(deps.settingsConfig?.saveGDriveReadonlySettings
      ? {
          saveReadonlySetting: (allow: boolean) =>
            deps.settingsConfig!.saveGDriveReadonlySettings!({ allow_gdrive_readonly: allow }),
        }
      : {}),
    ...deps.inboxDrop,
  });

  mountSemanticSearchRoutes(api, {
    ...deps.semanticSearch,
  });

  mountCreatorPackRoutes(api, {
    ...deps.creator,
  });

  if (deps.mcp) {
    mountMcpAdminRoutes(api, {
      hasSessionAuth: Boolean(deps.auth),
      isOwnerSession: (req) => authSessions.has(req),
      onProposalCreated: () => eventBus.publish('actions.changed', undefined, deps.tenantId),
      ...deps.mcp,
    });
  }

  api.all('*', (c) => c.json({ code: 'not_found', message: 'No such endpoint' }, 404));

  return api;
}

const REFUSAL_REASONS = new Set<RefusalReason>(['not_wanted', 'wrong', 'not_now']);

const KNOWN_ACTION_TYPES = new Set<ActionType>([
  'browser.open', 'email.send', 'archive.copy', 'trash.move',
  'mail.reply', 'mail.new', 'mail.forward', 'mail.archive',
  'mail.label_add', 'mail.label_remove', 'mail.mark_read', 'mail.mark_unread',
  'mail.save_draft', 'mail.trash', 'mail.delete_forever', 'mail.unsubscribe',
  'mail.trash_batch', 'mail.untrash_batch',
  'pdf.file', 'file.cleanup', 'agent.handoff',
]);

const PROPOSAL_ORIGINS = new Set(['rule', 'agent', 'owner_edit', 'revert', 'import']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateRecordQuery(body: Record<string, unknown>): void {
  if (!Array.isArray(body.kinds) || body.kinds.length !== 1 || typeof body.kinds[0] !== 'string') {
    throw new ApiError(422, 'unsupported_query', 'This query is not supported');
  }
  if (body.where !== undefined) {
    if (!isPlainObject(body.where)) {
      throw new ApiError(422, 'unsupported_query', 'This query filter is not supported');
    }
    if (body.where.all !== undefined) {
      if (!Array.isArray(body.where.all) || !body.where.all.every((c) =>
        isPlainObject(c) && typeof c.facet === 'string' && typeof c.op === 'string')) {
        throw new ApiError(422, 'unsupported_query', 'This query filter is not supported');
      }
    }
  }
  if (body.sort !== undefined) {
    if (!Array.isArray(body.sort) || !body.sort.every((s) =>
      isPlainObject(s) && typeof s.facet === 'string' && (s.dir === 'asc' || s.dir === 'desc'))) {
      throw new ApiError(422, 'unsupported_query', 'This query sort is not supported');
    }
  }
  if (body.limit !== undefined && (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1)) {
    throw new ApiError(422, 'unsupported_query', 'This query limit is not supported');
  }
  if (body.cursor !== undefined && body.cursor !== null && typeof body.cursor !== 'string') {
    throw new ApiError(422, 'unsupported_query', 'This query cursor is not supported');
  }
}

function validateIntentChangeFields(item: Record<string, unknown>): void {
  if (item.set !== undefined && !isPlainObject(item.set)) {
    throw new ApiError(422, 'invalid_params', 'Field changes must be an object');
  }
  if (item.unset !== undefined && (!Array.isArray(item.unset) || !item.unset.every((u) => typeof u === 'string'))) {
    throw new ApiError(422, 'invalid_params', 'Removed fields must be a list of names');
  }
  if (item.body !== undefined) {
    if (!isPlainObject(item.body) || item.body.op !== 'replace' || typeof item.body.text !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Body change must specify replace and text');
    }
  }
  if (item.trashed !== undefined && typeof item.trashed !== 'boolean') {
    throw new ApiError(422, 'invalid_params', 'Trashed must be true or false');
  }
}

function validateProposalIntent(body: Record<string, unknown>): void {
  if (typeof body.origin !== 'string' || !PROPOSAL_ORIGINS.has(body.origin)
    || typeof body.rationale !== 'string'
    || (body.on_behalf_of !== undefined && body.on_behalf_of !== null && typeof body.on_behalf_of !== 'string')
    || !Array.isArray(body.items)) {
    throw new ApiError(422, 'invalid_params', 'A proposal requires a valid origin, rationale, and items list');
  }
  for (const item of body.items) {
    if (!isPlainObject(item)) {
      throw new ApiError(422, 'invalid_params', 'Each proposal item must be an object');
    }
    if (!('record_id' in item) || (item.record_id !== null && typeof item.record_id !== 'string')) {
      throw new ApiError(422, 'invalid_params', 'Invalid record reference in proposal item');
    }
    if (!('base_version_id' in item) || (item.base_version_id !== null && typeof item.base_version_id !== 'string')) {
      throw new ApiError(422, 'invalid_params', 'Invalid base version in proposal item');
    }
    if (item.kind !== undefined && typeof item.kind !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Invalid record kind in proposal item');
    }
    validateIntentChangeFields(item);
  }
}
