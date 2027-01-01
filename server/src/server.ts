// Production HTTP entrypoint for the NamBox container (ticket F2 #71 + pre-F4 wiring).
import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres, { type Sql } from 'postgres';
import { systemClock } from '../../web/src/api/clock.js';
import { ApiError } from '../../web/src/api/errors.js';
import { AiAsker, HttpOpenRouterTransport } from './ai/ask/index.js';
import { assertPinnedModelVersion } from './ai/decision/index.js';
import { DecodeMismatchService } from './ai/decode/mismatches.js';
import { HttpPresidio } from './ai/encode/index.js';
import { createPresidioDeidentifier } from './ai/patient/index.js';
import {
  AuditBlockLog,
  SerializedPresidioClient,
  suggestForImportedMail,
} from './ai/suggestions.js';
import { CustomCodebookStore } from './ai/live/liveIntelligence.js';
import { createApp, type AppOptions } from './app.js';
import { AuthService } from './auth/index.js';
import { ensureRegistryFacets } from './db/bootstrap.js';
import { withTenant } from './db/tenant.js';
import { DevicePairingService } from './devices/index.js';
import {
  mergeExtractedCanonicalFields,
  proposeExtractedFields,
  runZeroAiExtractors,
} from './extractors/index.js';
import {
  approveUnspamProposalInDb,
  createUnspamProposalInDb,
  loadRecentMailCandidatesFromDb,
  recordDedupDecisionInDb,
  scanSpamFolderReadOnly,
  SPAM_FOLDER_PATH,
  SPAM_SCAN_MAX_INTERVAL_MS,
  SPAM_SCAN_MIN_INTERVAL_MS,
  SpamRescueScanCache,
} from './guards/index.js';
import { connectGmail, fetchGmailAttachment } from './mail/in/index.js';
import { MailSyncWorker, triageImportedMail } from './mail/live/index.js';
import { gmailLogin } from './mail/login/index.js';
import { connectGmailWriter, createGmailSender, MailWorker, StagedAttachmentStore } from './mail/out/index.js';
import { createCachedLabelLoader } from './mail/routes.js';
import { createGmailAttachmentFetcher } from './pdf/index.js';
import { buildRuleMailInput } from './rules/matcher.js';
import {
  ContextCardsService,
  DepartmentContextService,
  RollingContextService,
} from './context/index.js';
import { StructuralClassifier } from './ml/index.js';
import { ServerApi } from './records/ServerApi.js';
import { SmartRouter } from './router/index.js';
import { RulesService } from './rules/RulesService.js';
import { keyringFromEnv, SecretStore } from './secrets/index.js';
import { SetupService } from './setup/SetupService.js';
import { SettingsConfigService } from './setup/SettingsConfigService.js';
import { TaxonomyService } from './setup/TaxonomyService.js';
import { BudgetService, StudyService, ThreeWayStudyService } from './study/index.js';
import {
  createPgImprintRecipeStore,
  ImprintRecipeService,
  TemplateParserService,
} from './parser/index.js';
import {
  createDbFilingStore,
  createHttpServerPdfUnlocker,
  DrivePkceStore,
  executeApprovedFiling,
  GDriveApiError,
  GDriveScopeError,
  hasDriveReadonlyScope,
  HttpGDriveClient,
  loadGDriveToken,
  saveGDriveToken,
  type GDriveSecretStore,
} from './filing/index.js';
import { SnippetService } from './snippets/index.js';
import { StoryService } from './stories/index.js';
import { VaultService } from './vault/index.js';
import { ViewsService } from './views/index.js';
import {
  CaptureTokenService,
  createDbCapturePersistence,
  createDbGDriveDropStore,
  GDriveInboxDropService,
  SecretStoreCaptureTokenStore,
  SlidingWindowRateLimiter,
} from './capture/index.js';
import {
  createPgSemanticSearchSource,
  HybridSemanticSearchService,
} from './search/index.js';
import { CommittedAuditFeed, EventBus } from './web/events.js';
import { listen } from './web/listen.js';
import { createDbZohoDealStore, zohoParserConfigFromEnv } from './zoho/index.js';
import {
  createPgMcpDataBackend,
  McpOAuthService,
  SecretStoreMcpOAuthStore,
} from './mcp/index.js';
import { buildDefaultAvatarConfig, createDbCreatorPackStore, CreatorPackService } from './creator/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const hosts: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
      if (parsed.hostname) hosts.push(parsed.hostname.toLowerCase());
    } catch {
      hosts.push(trimmed.toLowerCase());
    }
  }
  return hosts.length > 0 ? [...new Set(hosts)] : undefined;
}

export interface GDriveAccessTokenGetterOptions {
  secrets: GDriveSecretStore;
  tenantId: string;
  allowGDriveReadonly: () => Promise<boolean>;
  gdriveClientId?: string;
  gdriveClientSecret?: string;
  fetchFn?: typeof globalThis.fetch;
  now?: () => number;
}

/**
 * Resolves a valid Google Drive access token, refreshing when within 60s of expiry.
 * Preserves an already-stored token's `drive.readonly` scope during refresh even if the
 * owner toggled opt-in off before reconnecting, while never allowing refresh to elevate a
 * `drive.file`-only token when opt-in is `false` (fails closed with 401 GDriveApiError).
 */
export function createGDriveAccessTokenGetter(
  opts: GDriveAccessTokenGetterOptions,
): () => Promise<string> {
  const fetchFn = opts.fetchFn ?? ((...args) => globalThis.fetch(...args));
  const now = opts.now ?? (() => Date.now());

  return async () => {
    const token = await loadGDriveToken(opts.secrets, opts.tenantId);
    if (!token?.access_token) {
      throw new GDriveApiError('Google Drive is not connected for this tenant.', 401);
    }
    const expMs = token.expires_at ? Date.parse(token.expires_at) : Number.NaN;
    const needsRefresh = !Number.isNaN(expMs) && expMs <= now() + 60_000;
    if (!needsRefresh) {
      return token.access_token;
    }
    if (!token.refresh_token || !opts.gdriveClientId || !opts.gdriveClientSecret) {
      throw new GDriveApiError(
        'Google Drive access token expired; please reconnect Google Drive in Settings.',
        401,
      );
    }
    const refreshRes = await fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: opts.gdriveClientId,
        client_secret: opts.gdriveClientSecret,
        refresh_token: token.refresh_token,
        grant_type: 'refresh_token',
      }).toString(),
    });
    if (!refreshRes.ok) {
      throw new GDriveApiError(
        'Google Drive token refresh failed; please reconnect Google Drive in Settings.',
        401,
      );
    }
    const refreshed = (await refreshRes.json()) as {
      access_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!refreshed.access_token) {
      throw new GDriveApiError(
        'Google Drive token refresh returned no access token; please reconnect Google Drive.',
        401,
      );
    }
    const nextExpiresAt = typeof refreshed.expires_in === 'number' && refreshed.expires_in > 0
      ? new Date(now() + refreshed.expires_in * 1000).toISOString()
      : token.expires_at;
    const latest = await loadGDriveToken(opts.secrets, opts.tenantId);
    if (!latest) {
      throw new GDriveApiError('Google Drive was disconnected during token refresh.', 401);
    }
    if (latest.access_token !== token.access_token || latest.scope !== token.scope) {
      return latest.access_token;
    }
    const allowReadonly = (await opts.allowGDriveReadonly()) || hasDriveReadonlyScope(token.scope);
    try {
      await saveGDriveToken(
        opts.secrets,
        opts.tenantId,
        {
          ...token,
          access_token: refreshed.access_token,
          ...(nextExpiresAt ? { expires_at: nextExpiresAt } : {}),
          ...(refreshed.scope ? { scope: refreshed.scope } : {}),
        },
        { kind: 'system', id: null },
        { allowReadonly },
      );
    } catch (err) {
      if (err instanceof GDriveScopeError) {
        throw new GDriveApiError(
          'Google Drive token scope changed; please reconnect Google Drive in Settings.',
          401,
        );
      }
      throw err;
    }
    return refreshed.access_token;
  };
}

function constantTimeEquals(a: string | null, b: string): boolean {
  if (!a) return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PORT || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid PORT: ${env.PORT}`);
  }
  const host = env.HOST || '0.0.0.0';
  const staticDir = env.NAMBOX_STATIC_DIR || undefined;
  const configuredHosts = parseAllowedHosts(env.NAMBOX_ALLOWED_HOSTS);

  if (env.NODE_ENV === 'production' && !configuredHosts) {
    throw new Error('NAMBOX_ALLOWED_HOSTS must be set in production');
  }

  // Always include loopback alongside configured hosts so local Docker HEALTHCHECK
  // (`http://127.0.0.1:<port>/health`) succeeds without weakening external Host validation.
  const allowedHosts = configuredHosts
    ? [...new Set([...configuredHosts, '127.0.0.1', 'localhost'])]
    : undefined;

  let sql: Sql | null = null;
  let mailWorker: MailWorker | null = null;
  let mailSyncWorker: MailSyncWorker | null = null;
  let auditFeed: CommittedAuditFeed | null = null;
  let shuttingDown = false;
  let drainAiOnShutdown: () => Promise<void> = () => Promise.resolve();
  let invalidateLabelsOnShutdown: () => void = () => {};
  let clearSpamCacheOnShutdown: () => void = () => {};
  let clearCaptureLimiterOnShutdown: () => void = () => {};
  let clearStagedSweepOnShutdown: () => void = () => {};
  let stopInboxDropPollerOnShutdown: () => void = () => {};
  let stopSpamWatchdogOnShutdown: () => Promise<void> = () => Promise.resolve();
  let running;
  const eventBus = new EventBus();
  const appOpts: AppOptions = {
    eventBus,
    ...(staticDir ? { staticDir } : {}),
  };

  try {
    if (env.DATABASE_URL) {
      const tenantId = env.NAMBOX_TENANT_ID?.trim();
      if (!tenantId || !UUID.test(tenantId)) {
        throw new Error('NAMBOX_TENANT_ID must be a lowercase UUID when DATABASE_URL is set');
      }
      const rpID = env.NAMBOX_RP_ID?.trim() || configuredHosts?.[0];
      if (!rpID) {
        throw new Error('NAMBOX_RP_ID (or NAMBOX_ALLOWED_HOSTS) must be set when DATABASE_URL is set');
      }
      const expectedOrigin = env.NAMBOX_EXPECTED_ORIGIN?.trim() || `https://${rpID}`;
      const keyring = keyringFromEnv(env);

      sql = postgres(env.DATABASE_URL, { onnotice: () => {} });
      appOpts.tenantId = tenantId;
      try {
        await ensureRegistryFacets(sql, tenantId);
      } catch (err) {
        const kind = err instanceof Error ? err.name : 'Error';
        console.warn(`NamBox startup registry facet sync skipped (${kind})`);
      }
      auditFeed = new CommittedAuditFeed({
        sql,
        tenantId,
        eventBus,
        onError: (err) => {
          const kind = err instanceof Error ? err.name : 'Error';
          console.error(`NamBox audit event feed error (${kind})`);
        },
      });
      await auditFeed.init();
      auditFeed.start();
      const studyStart = env.NAMBOX_STUDY_START ? new Date(env.NAMBOX_STUDY_START) : new Date();
      if (Number.isNaN(studyStart.getTime())) {
        throw new Error('Invalid NAMBOX_STUDY_START date');
      }
      const bootstrapToken = env.NAMBOX_BOOTSTRAP_TOKEN?.trim() || undefined;

      const envVerifiedSendAs = new Set(
        (env.NAMBOX_VERIFIED_SEND_AS ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      const verifiedSendAs = new Set<string>(envVerifiedSendAs);
      const syncVerifiedSendAs = (saved: readonly { address: string }[]) => {
        verifiedSendAs.clear();
        for (const addr of envVerifiedSendAs) verifiedSendAs.add(addr);
        for (const item of saved) verifiedSendAs.add(item.address.trim().toLowerCase());
      };
      appOpts.records = new ServerApi({
        sql,
        tenantId,
        clock: systemClock,
        sendAs: (address) => verifiedSendAs.has(address.trim().toLowerCase()),
      });
      appOpts.setup = new SetupService({ sql, tenantId, clock: systemClock });
      appOpts.rules = new RulesService({ sql, tenantId, clock: systemClock });
      appOpts.decode = new DecodeMismatchService({ sql, tenantId, keyring });
      const studyService = new StudyService({ sql, tenantId, studyStart });
      appOpts.study = studyService;
      appOpts.budgets = new BudgetService({ sql, tenantId, studyEnd: studyService.endDate });
      const threeWayStudy = new ThreeWayStudyService({ sql, tenantId, studyStart });
      const contextCards = new ContextCardsService({ sql, tenantId });
      const departmentContext = new DepartmentContextService({ sql, tenantId });
      const rollingContext = new RollingContextService({
        sql,
        tenantId,
        resolveDepartmentOverlay: async (workspaceKey, departmentKey) => {
          if (!departmentKey) return null;
          try {
            const effective = await departmentContext.resolveEffectiveContext(workspaceKey, departmentKey);
            return effective.department_overlay;
          } catch {
            return null;
          }
        },
      });
      const stagedAttachments = new StagedAttachmentStore({
        keyring,
        ...(env.NAMBOX_STAGED_ATTACHMENTS_DIR?.trim()
          ? { dir: env.NAMBOX_STAGED_ATTACHMENTS_DIR.trim() }
          : {}),
      });
      const stagedSweepTimer = setInterval(() => {
        void stagedAttachments.sweepExpired().catch(() => {});
      }, 15 * 60 * 1000);
      stagedSweepTimer.unref();
      clearStagedSweepOnShutdown = () => clearInterval(stagedSweepTimer);
      appOpts.rollingContext = rollingContext;
      appOpts.departmentContext = departmentContext;
      appOpts.calendar = { sql, tenantId };
      appOpts.stories = new StoryService({ sql, tenantId });
      appOpts.snippets = new SnippetService({ sql, tenantId });
      appOpts.vault = new VaultService({ sql, tenantId });
      appOpts.templateParser = new TemplateParserService({ sql, tenantId });
      appOpts.imprintAndAccounting = {
        imprint: new ImprintRecipeService({
          store: createPgImprintRecipeStore(sql, tenantId),
        }),
      };
      appOpts.stagedAttachments = stagedAttachments;
      const decisionModelEnv = env.NAMBOX_DECISION_MODEL?.trim();
      let validatedDecisionModel: string | undefined;
      if (decisionModelEnv) {
        try {
          validatedDecisionModel = assertPinnedModelVersion(decisionModelEnv);
        } catch {
          console.warn('NamBox Decision Model disabled: NAMBOX_DECISION_MODEL must be an explicitly pinned safe model version');
        }
      }
      const sharedClassifier = new StructuralClassifier();
      const smartRouter = new SmartRouter({
        rules: appOpts.rules as RulesService,
        classifier: sharedClassifier,
        ...(env.NAMBOX_OPENROUTER_MODEL?.trim() ? { generativeModelId: env.NAMBOX_OPENROUTER_MODEL.trim() } : {}),
        ...(validatedDecisionModel ? { pinnedDecisionModelId: validatedDecisionModel } : {}),
        shadowMode: true,
      });
      appOpts.routerV2 = {
        router: smartRouter,
        threeWayStudy,
        contextCards,
        tenantId,
      };
      const secrets = new SecretStore(sql, keyring);
      const settingsConfig = new SettingsConfigService({
        secrets,
        tenantId,
        ...(env.NAMBOX_OPENROUTER_MODEL?.trim() ? { defaultModel: env.NAMBOX_OPENROUTER_MODEL.trim() } : {}),
        onSendAsUpdated: syncVerifiedSendAs,
      });
      try {
        syncVerifiedSendAs(await settingsConfig.getSendAsIdentities());
      } catch {
        // Leave env-configured verifiedSendAs active if initial SecretStore load fails.
      }
      appOpts.settingsConfig = settingsConfig;
      appOpts.taxonomy = new TaxonomyService({ sql, tenantId, secrets });
      appOpts.liveAi = {
        secrets,
        classifier: sharedClassifier,
        rules: appOpts.rules as RulesService,
        shadowMode: true,
      };
      appOpts.auth = new AuthService({
        sql,
        tenantId,
        rpID,
        expectedOrigin,
        secrets,
        ...(bootstrapToken ? { bootstrapToken } : {}),
      });
      appOpts.devices = new DevicePairingService({ sql, tenantId });
      const devicesForFiling = appOpts.devices;
      const gdriveClientId = env.NAMBOX_GDRIVE_CLIENT_ID?.trim() || undefined;
      const gdriveClientSecret = env.NAMBOX_GDRIVE_CLIENT_SECRET?.trim() || undefined;
      const gdriveRedirectUri = env.NAMBOX_GDRIVE_REDIRECT_URI?.trim() || undefined;
      const pdfUnlockUrl = env.PDF_UNLOCK_URL?.trim() || undefined;
      const serverPdfUnlocker = pdfUnlockUrl
        ? createHttpServerPdfUnlocker({ baseUrl: pdfUnlockUrl })
        : undefined;
      const allowServerPdfUnlock = async () =>
        (await settingsConfig.getPdfUnlockSettings()).allow_server_pdf_unlock;
      const allowGDriveReadonly = async () =>
        (await settingsConfig.getGDriveReadonlySettings()).allow_gdrive_readonly;
      const resolvePdfPassword = async (proposal: { params: Record<string, unknown> }) => {
        const hash = typeof proposal.params.attachment_hash === 'string'
          ? proposal.params.attachment_hash.trim().toLowerCase()
          : '';
        if (/^[0-9a-f]{16,}$/.test(hash)) {
          const perDoc = await settingsConfig.getSealedPdfPassword(`att_${hash.slice(0, 16)}`);
          if (perDoc) return perDoc;
        }
        return settingsConfig.getSealedPdfPassword('default');
      };
      const filingStore = createDbFilingStore(sql, tenantId, appOpts.records as ServerApi);
      const gdriveClient = new HttpGDriveClient({
        getAccessToken: createGDriveAccessTokenGetter({
          secrets,
          tenantId,
          allowGDriveReadonly,
          ...(gdriveClientId ? { gdriveClientId } : {}),
          ...(gdriveClientSecret ? { gdriveClientSecret } : {}),
        }),
      });
      const gdriveOAuthReady = Boolean(gdriveClientId && gdriveClientSecret && gdriveRedirectUri);
      const gdrivePkceStore = gdriveOAuthReady ? new DrivePkceStore() : undefined;
      appOpts.filing = {
        secretStore: secrets,
        tenantId,
        gdrive: gdriveClient,
        macAvailable: async () => (await devicesForFiling.listDevices()).some((d) => d.revoked_at === null),
        allowGDriveReadonly,
        ...(gdriveClientId ? { oauthClientId: gdriveClientId } : {}),
        ...(gdriveClientSecret ? { oauthClientSecret: gdriveClientSecret } : {}),
        ...(gdriveRedirectUri ? { oauthRedirectUri: gdriveRedirectUri } : {}),
        ...(gdrivePkceStore ? { pkceStore: gdrivePkceStore } : {}),
        ...(serverPdfUnlocker
          ? {
              serverPdfUnlocker,
              allowServerPdfUnlock,
              resolvePdfPassword,
            }
          : {}),
        executeProposal: async (proposalId: string, opts?: { unlockedPdfBytes?: Buffer }) =>
          executeApprovedFiling(
            {
              store: filingStore,
              gdrive: gdriveClient,
              ...(serverPdfUnlocker
                ? {
                    allowServerPdfUnlock,
                    serverPdfUnlocker,
                    resolvePdfPassword,
                  }
                : {}),
              fetchUnlockedPdfBytes: async () => {
                if (!opts?.unlockedPdfBytes || opts.unlockedPdfBytes.length === 0) {
                  throw new ApiError(
                    422,
                    'invalid_params',
                    'Password-protected target="both" Drive completion requires unlocked_pdf_base64 from your Mac helper.',
                  );
                }
                return Buffer.from(opts.unlockedPdfBytes);
              },
              fetchPdfBytes: async (proposal) => {
                const mailId = typeof proposal.params.mail_id === 'string' ? proposal.params.mail_id : '';
                const attachmentHash = typeof proposal.params.attachment_hash === 'string'
                  ? proposal.params.attachment_hash
                  : '';
                if (!appOpts.fetchJobAttachment) {
                  throw new Error('Gmail attachment fetcher is not configured for server filing.');
                }
                const bytes = await appOpts.fetchJobAttachment({
                  job: {
                    id: proposal.id,
                    action_type: 'pdf.file',
                    params: proposal.params,
                    about_record_id: proposal.about_record_id,
                    action_hash: proposal.action_hash,
                    expires_at: proposal.expires_at,
                  } as never,
                  mailId,
                  attachmentHash,
                });
                if (!bytes) {
                  throw new Error('Attachment bytes could not be retrieved from Gmail.');
                }
                return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
              },
            },
            proposalId,
          ),
      };
      const setupForWorkflows = appOpts.setup as SetupService;
      appOpts.workflows = {
        sendAsIdentities: async () => {
          const saved = await settingsConfig.getSendAsIdentities();
          const identities: Array<{ workspace: string; address: string; display_name: string; verified: true }> = [];
          const seenPairs = new Set<string>();
          for (const item of saved) {
            const pairKey = `${item.workspace.toLowerCase()}::${item.address.toLowerCase()}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);
            identities.push(item);
          }
          if (envVerifiedSendAs.size > 0) {
            const setupState = await setupForWorkflows.getSetup();
            for (const ws of setupState.workspaces) {
              const wsName = ws.name.trim();
              if (!wsName) continue;
              for (const rawAddr of ws.addresses) {
                const address = rawAddr.trim().toLowerCase();
                if (!address || !envVerifiedSendAs.has(address)) continue;
                const pairKey = `${wsName.toLowerCase()}::${address}`;
                if (seenPairs.has(pairKey)) continue;
                seenPairs.add(pairKey);
                identities.push({
                  workspace: wsName,
                  address,
                  display_name: `${wsName} Mailbox`,
                  verified: true,
                });
              }
            }
          }
          return identities;
        },
      };
      const spamRescueCache = new SpamRescueScanCache();
      clearSpamCacheOnShutdown = () => spamRescueCache.clear();
      const trustedSendersEnv = (env.NAMBOX_TRUSTED_SENDERS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      appOpts.guards = {
        loadDedupCandidates: () => loadRecentMailCandidatesFromDb(sql!, tenantId),
        recordDedupDecision: (input) => recordDedupDecisionInDb(sql!, tenantId, input),
        ...(trustedSendersEnv.length > 0 ? { trustedSenders: trustedSendersEnv } : {}),
        getSpamRescueState: async () =>
          spamRescueCache.getLatest() ?? {
            scanned_at: new Date(0).toISOString(),
            folder: SPAM_FOLDER_PATH,
            read_only_examine: true,
            remote_images_blocked: 0,
            total_inspected: 0,
            rescue_count: 0,
            spoofed_count: 0,
            candidates: [],
          },
        lookupSpamCandidate: async (candidateId) => spamRescueCache.findCandidate(candidateId),
        proposeUnspam: async (candidate) => {
          const proposal = await createUnspamProposalInDb(sql!, tenantId, candidate);
          spamRescueCache.markProposed(candidate.id, proposal.id, proposal.action_hash);
          return proposal;
        },
        approveUnspam: (proposalId, shownActionHash) =>
          approveUnspamProposalInDb(sql!, tenantId, proposalId, shownActionHash),
        dismissSpamCandidate: async (candidateId) => {
          spamRescueCache.dismiss(candidateId);
          return { dismissed: true, candidate_id: candidateId };
        },
        clearSpamCache: () => spamRescueCache.clear(),
      };
      const patientPresidioUrl = env.PRESIDIO_URL?.trim();
      appOpts.patient = {
        sql,
        tenantId,
        keyring,
        ...(patientPresidioUrl
          ? { deidentifier: createPresidioDeidentifier(new SerializedPresidioClient(new HttpPresidio(patientPresidioUrl))) }
          : {}),
      };
      appOpts.views = {
        service: new ViewsService({ sql, tenantId, clock: systemClock }),
      };
      const captureLimiter = new SlidingWindowRateLimiter();
      const mcpLimiter = new SlidingWindowRateLimiter();
      const mcpOAuth = new McpOAuthService({
        store: new SecretStoreMcpOAuthStore(secrets, tenantId, sql),
        baseUrl: expectedOrigin,
        sql,
        tenantId,
      });
      clearCaptureLimiterOnShutdown = () => {
        captureLimiter.clear();
        mcpLimiter.clear();
        mcpOAuth.clearCache();
      };
      appOpts.capture = {
        tokens: new CaptureTokenService({
          store: new SecretStoreCaptureTokenStore(secrets, tenantId, sql),
          baseUrl: expectedOrigin,
        }),
        persistence: createDbCapturePersistence(sql, tenantId),
        rateLimiter: captureLimiter,
      };
      const mcpCodebookStore = new CustomCodebookStore(secrets, tenantId);
      appOpts.mcp = {
        oauth: mcpOAuth,
        backend: createPgMcpDataBackend(sql, tenantId, {
          loadCustomTerms: () => mcpCodebookStore.list(),
        }),
        rateLimiter: mcpLimiter,
      };
      appOpts.zoho = {
        store: createDbZohoDealStore(sql, tenantId),
        parserConfig: zohoParserConfigFromEnv(env),
      };
      appOpts.finance = {
        sql,
        tenantId,
        clock: systemClock,
      };
      const inboxDropService = new GDriveInboxDropService({
        gdrive: gdriveClient,
        store: createDbGDriveDropStore(sql, tenantId, appOpts.records as ServerApi),
        isConnected: async () => Boolean(await loadGDriveToken(secrets, tenantId)),
        allowGDriveReadonly,
        getConnectedScope: async () => (await loadGDriveToken(secrets, tenantId))?.scope ?? null,
        ...(serverPdfUnlocker
          ? {
              serverPdfUnlocker,
              allowServerPdfUnlock,
            }
          : {}),
        onRecordChanged: (recordId) => eventBus.publish('records.changed', recordId, tenantId),
        onActionProposalCreated: () => eventBus.publish('actions.changed', undefined, tenantId),
      });
      inboxDropService.startPolling();
      stopInboxDropPollerOnShutdown = () => inboxDropService.stopPolling();
      appOpts.inboxDrop = {
        service: inboxDropService,
      };
      appOpts.semanticSearch = {
        service: new HybridSemanticSearchService({
          source: createPgSemanticSearchSource(sql, tenantId),
        }),
      };
      const heygenAvatarId = env.NAMBOX_HEYGEN_AVATAR_ID?.trim() || '';
      const heygenVoiceId = env.NAMBOX_HEYGEN_VOICE_ID?.trim() || '';
      const creatorAvatarConfig = heygenAvatarId && heygenVoiceId
        ? {
            ...buildDefaultAvatarConfig(),
            avatar_id: heygenAvatarId,
            voice_id: heygenVoiceId,
          }
        : null;
      appOpts.creator = {
        service: new CreatorPackService({
          store: createDbCreatorPackStore(sql, tenantId, appOpts.records as ServerApi),
          avatarConfig: creatorAvatarConfig,
          requireConfiguredAvatar: true,
          onActionProposalCreated: () => eventBus.publish('actions.changed', undefined, tenantId),
        }),
      };
      appOpts.secureCookies = env.NAMBOX_INSECURE_COOKIES !== 'true';

      const cfClientId = env.NAMBOX_CF_ACCESS_CLIENT_ID?.trim();
      const cfClientSecret = env.NAMBOX_CF_ACCESS_CLIENT_SECRET?.trim();
      if (Boolean(cfClientId) !== Boolean(cfClientSecret)) {
        throw new Error('Both NAMBOX_CF_ACCESS_CLIENT_ID and NAMBOX_CF_ACCESS_CLIENT_SECRET must be set together');
      }
      if (cfClientId && cfClientSecret) {
        appOpts.verifyCloudflareAccess = ({ clientId, clientSecret }) =>
          constantTimeEquals(clientId, cfClientId) && constantTimeEquals(clientSecret, cfClientSecret);
      }

      const gmailAddress = env.NAMBOX_GMAIL_ADDRESS?.trim();
      if (gmailAddress) {
        const login = gmailLogin(secrets, tenantId, gmailAddress);
        const sender = createGmailSender({ login, verifiedSendAs: () => verifiedSendAs });
        let activeSpamScan: Promise<import('./guards/index.js').SpamRescueScanResult> | null = null;
        const runSpamRescueScan = async (): Promise<import('./guards/index.js').SpamRescueScanResult> => {
          if (activeSpamScan) return activeSpamScan;
          const gen = spamRescueCache.captureGeneration();
          const task = (async () => {
            const client = await connectGmail(login);
            try {
              const scan = await scanSpamFolderReadOnly(client, {
                ...(trustedSendersEnv.length > 0 ? { trustedSenders: trustedSendersEnv } : {}),
              });
              if (!shuttingDown) {
                spamRescueCache.storeIfGeneration(scan, gen);
              }
              return scan;
            } finally {
              await client.logout().catch(() => {});
            }
          })();
          activeSpamScan = task;
          try {
            return await task;
          } finally {
            if (activeSpamScan === task) activeSpamScan = null;
          }
        };

        stopSpamWatchdogOnShutdown = async () => {
          if (activeSpamScan) {
            await activeSpamScan.catch(() => {});
          }
        };

        appOpts.guards = {
          ...appOpts.guards,
          scanSpamRescue: runSpamRescueScan,
        };
        appOpts.fetchJobAttachment = async ({ mailId, attachmentHash }) => {
          const gmailId = await withTenant(sql!, tenantId, async (tx) => {
            const [row] = await tx<{ gmail_id: string | null }[]>`
              SELECT v.fields -> 'gmail' ->> 'gmail_id' AS gmail_id
                FROM records r
                JOIN record_versions v ON v.id = r.current_version_id
               WHERE r.id = ${mailId}::uuid
                 AND r.kind = 'mail'
                 AND coalesce((v.fields ->> 'deleted_for_good')::boolean, false) = false
            `;
            return row?.gmail_id ?? null;
          });
          if (!gmailId) return null;
          return fetchGmailAttachment({ login, gmailId, attachmentHash });
        };
        appOpts.fetchMailAttachment = async ({ gmailId, attachmentHash, attachmentName, attachmentIndex }) => {
          if (!gmailId) return null;
          return fetchGmailAttachment({
            login,
            gmailId,
            ...(attachmentHash ? { attachmentHash } : {}),
            ...(attachmentName ? { attachmentName } : {}),
            ...(attachmentIndex !== undefined ? { attachmentIndex } : {}),
          });
        };
        let lastMailWorkerErr = '';
        mailWorker = new MailWorker({
          sql,
          tenantId,
          connectWriter: () => connectGmailWriter(login),
          sender,
          stagedAttachments,
          onError: (err) => {
            // Never log mail contents or secrets; log only the non-sensitive error class name on transitions.
            const kind = err instanceof Error ? err.name : 'Error';
            if (kind !== lastMailWorkerErr) {
              lastMailWorkerErr = kind;
              console.error(`NamBox mail worker error (${kind}); approved mail actions will retry on the next tick`);
            }
          },
        });
        if (env.NAMBOX_INBOUND_MAIL_SYNC === 'true') {
          const rawIntervalMin = Number(env.NAMBOX_SPAM_WATCHDOG_INTERVAL_MINUTES ?? '20');
          const spamIntervalMs = Number.isFinite(rawIntervalMin)
            ? Math.max(SPAM_SCAN_MIN_INTERVAL_MS, Math.min(SPAM_SCAN_MAX_INTERVAL_MS, Math.round(rawIntervalMin * 60_000)))
            : 20 * 60_000;
          const spamTimer = setInterval(() => {
            if (shuttingDown) return;
            void runSpamRescueScan().catch((err) => {
              const kind = err instanceof Error ? err.name : 'Error';
              console.error(`NamBox Spam Rescue background scan error (${kind})`);
            });
          }, spamIntervalMs);
          spamTimer.unref();
          stopSpamWatchdogOnShutdown = async () => {
            clearInterval(spamTimer);
            if (activeSpamScan) {
              await activeSpamScan.catch(() => {});
            }
          };
          const presidioUrl = env.PRESIDIO_URL?.trim();
          const openrouterModel = env.NAMBOX_OPENROUTER_MODEL?.trim();
          const budgets = appOpts.budgets as BudgetService;
          const study = appOpts.study as StudyService;
          const aiAsker = presidioUrl && openrouterModel
            ? new AiAsker({
              sql,
              tenantId,
              presidio: new SerializedPresidioClient(new HttpPresidio(presidioUrl)),
              transport: new HttpOpenRouterTransport({
                getApiKey: () => secrets.get(tenantId, 'openrouter_api_key'),
              }),
              blockLog: new AuditBlockLog({ sql, tenantId }),
              keyring,
              // suggestForImportedMail() and BudgetService.drainPausedCalls() atomically enforce
              // and reserve the governing budget ('study' or 'ordinary') under the DB lock before
              // calling AiAsker.ask(), so a second post-reservation pause check must not reject
              // the final allowed call that reaches spent_usd === limit_usd.
              budgetGate: { check: async () => ({ ok: true }) },
            })
            : null;
          if (!aiAsker) {
            console.info('NamBox AI background suggestions disabled (set PRESIDIO_URL and NAMBOX_OPENROUTER_MODEL to enable)');
          }
          const completedAiVersions = new Set<string>();
          const hasOpenRouterKey = async () => Boolean((await secrets.get(tenantId, 'openrouter_api_key'))?.trim());
          let activeDrainPromise: Promise<void> | null = null;
          const drainQueuedAiCalls = (): Promise<void> => {
            if (shuttingDown) return Promise.resolve();
            if (activeDrainPromise) return activeDrainPromise;
            if (!aiAsker || !openrouterModel || !appOpts.records || !appOpts.rules) return Promise.resolve();
            const run = (async () => {
              // Check API key BEFORE drainPausedCalls claims/charges any queued call.
              if (shuttingDown || !(await hasOpenRouterKey())) return;
              const recordsApi = appOpts.records as ServerApi;
              const rulesSvc = appOpts.rules as RulesService;
              await budgets.drainPausedCalls(async (call) => {
                if (shuttingDown || !(await hasOpenRouterKey())) {
                  throw new Error('OpenRouter API key not configured');
                }
                let mail;
                try {
                  mail = await recordsApi.getRecord(call.mail_id);
                } catch (err) {
                  // A deleted mail must not head-of-line block all remaining queued calls forever.
                  if (err instanceof ApiError && err.code === 'not_found') return;
                  throw err;
                }
                const rulesResult = await rulesSvc.evaluateMail(buildRuleMailInput(mail));
                const res = await suggestForImportedMail({
                  api: recordsApi,
                  asker: aiAsker,
                  mail,
                  rulesResult,
                  model: call.model || openrouterModel,
                  study,
                  budgets,
                  hasApiKey: hasOpenRouterKey,
                  skipBudgetReservation: true,
                  reservedBudget: call.budget,
                  completedMailVersions: completedAiVersions,
                  estimatedCostUsd: call.cost_usd,
                });
                // If key disappeared mid-drain, throw so drainPausedCalls refunds & re-queues.
                // Do NOT throw on post-OpenRouter outcomes (malformed_answer, unmatched_code)
                // or leak_blocked so paid requests are never refunded and retried in a loop.
                if (res.askResult === null && !(await hasOpenRouterKey())) {
                  throw new Error('OpenRouter API key removed before dispatch');
                }
                if (res.askResult && !res.askResult.ok && res.askResult.reason === 'budget_refused') {
                  throw new Error(`Deferred AI suggestion refused (${res.askResult.reason})`);
                }
              }, { supportedEngines: new Set(['generative']) });
            })()
              .catch((err) => {
                const kind = err instanceof Error ? err.name : 'Error';
                console.error(`NamBox deferred AI queue drain error (${kind})`);
              })
              .finally(() => {
                if (activeDrainPromise === run) activeDrainPromise = null;
              });
            activeDrainPromise = run;
            return run;
          };
          drainAiOnShutdown = () => activeDrainPromise ?? Promise.resolve();
          let lastMailSyncErr = '';
          mailSyncWorker = new MailSyncWorker({
            sql,
            tenantId,
            connectClient: () => connectGmail(login),
            onImported: async (_report, client, mailIds) => {
              if (!appOpts.records || !appOpts.rules || mailIds.length === 0) return;
              let defaultPdfFolder: string | undefined;
              if (appOpts.setup) {
                try {
                  const setupState = await appOpts.setup.getSetup();
                  defaultPdfFolder = setupState.pdf_folders[0]?.path;
                } catch {
                  // Fall back to default destination if setup cannot be read.
                }
              }
              const recordsApi = appOpts.records as ServerApi;
              const report = await triageImportedMail({
                api: recordsApi,
                rules: appOpts.rules as RulesService,
                mailIds,
                attachmentFetcher: createGmailAttachmentFetcher(client),
                ...(defaultPdfFolder ? { defaultPdfFolder } : {}),
                ...(aiAsker && openrouterModel
                  ? {
                    suggestAi: (mail, rulesResult) => suggestForImportedMail({
                      api: recordsApi,
                      asker: aiAsker,
                      mail,
                      rulesResult,
                      model: openrouterModel,
                      study,
                      budgets,
                      hasApiKey: hasOpenRouterKey,
                      completedMailVersions: completedAiVersions,
                    }),
                  }
                  : {}),
                onError: (err) => {
                  const kind = err instanceof Error ? err.name : 'Error';
                  console.error(`NamBox post-import triage error (${kind})`);
                },
              });
              // GB8 (V2-21/V2-22): Run <2ms zero-AI extractors on imported non-held mail and create approval-gated §11 proposals.
              const failedIds = new Set(report.failedIds);
              for (const mailId of mailIds) {
                try {
                  const rec = await recordsApi.getRecord(mailId);
                  if (typeof rec.current.fields.held === 'string') continue;
                  const sender = typeof rec.current.fields.sender === 'string' ? rec.current.fields.sender : '';
                  const subject = typeof rec.current.fields.title === 'string' ? rec.current.fields.title : '';
                  const body = rec.current.body ?? '';
                  if (!sender || (!subject && !body)) continue;
                  const wsTags = Array.isArray(rec.current.fields.workspace_tags)
                    ? rec.current.fields.workspace_tags.filter((t): t is string => typeof t === 'string')
                    : [];
                  const rawAttachments = Array.isArray(rec.current.fields.attachments)
                    ? rec.current.fields.attachments
                    : [];
                  const attachments = rawAttachments
                    .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
                    .map((a) => ({
                      name: typeof a.name === 'string' ? a.name : (typeof a.filename === 'string' ? a.filename : ''),
                      ...(typeof a.mime_type === 'string'
                        ? { mime_type: a.mime_type }
                        : typeof a.content_type === 'string'
                          ? { mime_type: a.content_type }
                          : {}),
                      ...(typeof a.size_bytes === 'number'
                        ? { size_bytes: a.size_bytes }
                        : typeof a.size === 'number'
                          ? { size_bytes: a.size }
                          : {}),
                    }))
                    .filter((a) => a.name.length > 0);
                  const bundle = runZeroAiExtractors({
                    record_id: mailId,
                    sender,
                    subject,
                    body,
                    ...(wsTags.length === 1 ? { workspace: wsTags[0]! } : {}),
                    ...(attachments.length > 0 ? { attachments } : {}),
                  });
                  const { matched_kinds, fields } = mergeExtractedCanonicalFields(bundle);
                  if (matched_kinds.length > 0) {
                    const patchHash = createHash('sha256')
                      .update(JSON.stringify(fields))
                      .digest('hex')
                      .slice(0, 16);
                    await proposeExtractedFields(recordsApi, {
                      recordId: mailId,
                      baseVersionId: rec.current.id,
                      bundle,
                      idempotencyKey: `extract-${mailId}-${rec.current.id}-${patchHash}`,
                    });
                  }
                } catch {
                  failedIds.add(mailId);
                }
              }
              if (mailIds.length > 0) {
                eventBus.publish('proposals.changed', undefined, tenantId);
                eventBus.publish('actions.changed', undefined, tenantId);
              }
              return { failed: failedIds.size, failedIds: [...failedIds] };
            },
            onRound: (round) => {
              if (!round.failed && (round.imported?.failed ?? 0) === 0) {
                lastMailSyncErr = '';
              }
              if (!round.failed && ((round.imported?.imported ?? 0) > 0 || (round.synced?.changed ?? 0) > 0)) {
                eventBus.publish('records.changed', undefined, tenantId);
              }
              if (!shuttingDown) {
                void drainQueuedAiCalls();
              }
            },
            onError: (err) => {
              const kind = err instanceof Error ? err.name : 'Error';
              if (kind !== lastMailSyncErr) {
                lastMailSyncErr = kind;
                console.error(`NamBox inbound mail sync error (${kind}); will retry automatically`);
              }
            },
          });
          const activeSyncWorker = mailSyncWorker;
          const labelLoader = createCachedLabelLoader(async () => {
            const client = await connectGmail(login);
            try {
              return client.listLabels ? await client.listLabels() : [];
            } finally {
              await client.logout().catch(() => {});
            }
          }, { ttlMs: 60_000 });
          invalidateLabelsOnShutdown = () => labelLoader.invalidate();
          appOpts.syncMail = async () => {
            const res = await activeSyncWorker.syncNow();
            labelLoader.invalidate();
            return res;
          };
          appOpts.mailV2 = {
            getSyncStatus: () => activeSyncWorker.getSyncStatus(),
            listLabels: () => labelLoader.load(),
            onError: (err, path) => {
              const kind = err instanceof Error ? err.name : 'Error';
              console.error(`NamBox mail v2 error (${kind}) on ${path}`);
            },
          };
        } else {
          console.info('NamBox inbound mail sync disabled (set NAMBOX_INBOUND_MAIL_SYNC=true to enable)');
        }
      } else {
        console.info('NamBox mail worker disabled (NAMBOX_GMAIL_ADDRESS not set)');
      }
    }

    const app = createApp(appOpts);
    running = await listen(app, {
      host,
      port,
      ...(allowedHosts ? { allowedHosts } : {}),
    });
    mailWorker?.start();
    mailSyncWorker?.start();
  } catch (err) {
    shuttingDown = true;
    invalidateLabelsOnShutdown();
    clearSpamCacheOnShutdown();
    clearCaptureLimiterOnShutdown();
    clearStagedSweepOnShutdown();
    stopInboxDropPollerOnShutdown();
    await stopSpamWatchdogOnShutdown().catch(() => {});
    if (mailSyncWorker) await mailSyncWorker.stop().catch(() => {});
    if (mailWorker) await mailWorker.stop().catch(() => {});
    await drainAiOnShutdown().catch(() => {});
    if (auditFeed) await auditFeed.stop().catch(() => {});
    if (sql) await sql.end({ timeout: 5 }).catch(() => {});
    throw err;
  }

  const closeAll = async () => {
    shuttingDown = true;
    invalidateLabelsOnShutdown();
    clearSpamCacheOnShutdown();
    clearCaptureLimiterOnShutdown();
    clearStagedSweepOnShutdown();
    stopInboxDropPollerOnShutdown();
    try {
      await Promise.allSettled([
        stopSpamWatchdogOnShutdown(),
        mailSyncWorker ? mailSyncWorker.stop() : Promise.resolve(),
        mailWorker ? mailWorker.stop() : Promise.resolve(),
        auditFeed ? auditFeed.stop() : Promise.resolve(),
      ]);
      // Await any in-flight AI queue drain AFTER workers have stopped so no new drain
      // can start from onRound() while sql.end() is closing the pool.
      await drainAiOnShutdown().catch(() => {});
    } finally {
      try {
        await running.close();
      } finally {
        if (auditFeed) await auditFeed.stop().catch(() => {});
        if (sql) await sql.end({ timeout: 5 });
      }
    }
  };

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    closeAll().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return {
    ...running,
    close: async () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      await closeAll();
    },
  };
}

const isMain = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]!);
if (isMain) {
  startServer().catch((err) => {
    console.error('[nambox] failed to start:', err instanceof Error ? err.message : 'unknown error');
    process.exit(1);
  });
}
