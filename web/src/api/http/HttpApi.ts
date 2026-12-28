// A4: browser and test HTTP client implementing NamBoxApi over §11.7 endpoints (/api/v1).
import type {
  Account, ActionParamsByType, ActionProposal, ActionType, AuditEvent, BudgetAnswer, BudgetName,
  Budgets, DecodeMismatch, DecodeResolution, Device, FirstReleaseActionType, IntentItem,
  KillSwitchState, LegacyActionType, ListOptions, MailChoice, NamBoxApi, Proposal, ProposalIntent,
  QueryPage, RecordQuery, RecordView, RefusalReason, Registry, Rule, RuleInput, RulePatch,
  SetupInput, SetupState, StudyCard, TagClickResult, Version,
} from '../contract.js';
import {
  ApiError, type ApiErrorCode, type ApiErrorExtra, NetworkError,
} from '../errors.js';
import { CfReauthError, namboxFetch } from './transport.js';

export interface HttpApiOptions {
  /** Base origin without trailing slash. Defaults to '' (same origin). */
  baseUrl?: string;
  /** Custom fetch implementation, e.g. in tests. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** Extra headers added to every request (e.g. Sec-Fetch-Site in Node test clients). */
  headers?: Record<string, string>;
  /** Called whenever a request returns HTTP 401 so the UI can return to Login. */
  onUnauthorized?: () => void;
}

/** Non-domain HTTP failures (e.g. 501 not_built, 403 forbidden, 500 internal_error). */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

interface ErrorEnvelope {
  code?: unknown;
  message?: unknown;
  facet?: unknown;
  record_id?: unknown;
  kind?: unknown;
  current?: unknown;
}

function isApiStatus(status: number): status is ApiError['status'] {
  return status === 404 || status === 409 || status === 422 || status === 423;
}

function parseErrorExtra(body: ErrorEnvelope): ApiErrorExtra {
  const extra: ApiErrorExtra = {};
  if (typeof body.facet === 'string') extra.facet = body.facet;
  if (typeof body.record_id === 'string') extra.record_id = body.record_id;
  if (typeof body.kind === 'string') extra.kind = body.kind;
  if (
    body.current !== null
    && typeof body.current === 'object'
    && !Array.isArray(body.current)
    && typeof (body.current as Record<string, unknown>).current_version_id === 'string'
    && typeof (body.current as Record<string, unknown>).current_content_hash === 'string'
  ) {
    extra.current = body.current as { current_version_id: string; current_content_hash: string };
  }
  return extra;
}

/** Client for the NamBox §11.7 HTTP API. */
export class HttpApi implements NamBoxApi {
  private readonly _baseUrl: string;
  private readonly _fetch: typeof globalThis.fetch;
  private readonly _headers: Record<string, string>;
  private readonly _onUnauthorized: (() => void) | undefined;

  constructor(opts: HttpApiOptions = {}) {
    this._baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
    this._fetch = opts.fetch ?? ((...args) => globalThis.fetch(...args));
    this._headers = { ...(opts.headers ?? {}) };
    this._onUnauthorized = opts.onUnauthorized;
  }

  private async _request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(this._headers)) {
      const lower = k.toLowerCase();
      if (method === 'POST' && lower === 'content-type') continue;
      if (idempotencyKey !== undefined && lower === 'idempotency-key') continue;
      headers[k] = v;
    }
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey !== undefined) {
      if (/[^\x20-\x7e]/.test(idempotencyKey) || idempotencyKey !== idempotencyKey.trim()) {
        throw new ApiError(422, 'invalid_key', 'The request key must be 1 to 200 characters without leading or trailing spaces');
      }
      headers['Idempotency-Key'] = idempotencyKey;
    }

    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    };

    let res: Response;
    let text: string;
    try {
      res = await namboxFetch(`${this._baseUrl}/api/v1${path}`, init, {
        fetchImpl: this._fetch,
        readOnly: method === 'GET' || path === '/records/query',
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof CfReauthError) throw err;
      throw new NetworkError('Could not reach the NamBox server');
    }

    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new NetworkError('The server sent an unreadable response');
      }
    }

    if (!res.ok) {
      if (res.status === 401) {
        const g = globalThis as { dispatchEvent?: (ev: unknown) => boolean; CustomEvent?: new (type: string) => unknown };
        if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
          g.dispatchEvent(new g.CustomEvent('nambox:unauthorized'));
        }
        this._onUnauthorized?.();
      }
      const env = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as ErrorEnvelope;
      const code = typeof env.code === 'string' ? env.code : 'http_error';
      const message = typeof env.message === 'string' ? env.message : `Request failed (${res.status})`;
      if (isApiStatus(res.status) && typeof env.code === 'string') {
        throw new ApiError(res.status, env.code as ApiErrorCode, message, parseErrorExtra(env));
      }
      throw new HttpError(res.status, code, message);
    }

    return parsed as T;
  }

  private _queryString(opts?: ListOptions): string {
    if (!opts || opts.include === undefined) return '';
    return `?include=${encodeURIComponent(opts.include)}`;
  }

  getAccount(): Promise<Account> {
    return this._request('GET', '/account');
  }

  getRegistry(): Promise<Registry> {
    return this._request('GET', '/registry');
  }

  queryRecords(q: RecordQuery): Promise<QueryPage> {
    return this._request('POST', '/records/query', q);
  }

  getRecord(id: string): Promise<RecordView> {
    return this._request('GET', `/records/${encodeURIComponent(id)}`);
  }

  getVersions(id: string): Promise<Version[]> {
    return this._request('GET', `/records/${encodeURIComponent(id)}/versions`);
  }

  getVersion(id: string, vid: string): Promise<Version> {
    return this._request('GET', `/records/${encodeURIComponent(id)}/versions/${encodeURIComponent(vid)}`);
  }

  listProposals(opts?: ListOptions): Promise<Proposal[]> {
    return this._request('GET', `/proposals${this._queryString(opts)}`);
  }

  createProposal(intent: ProposalIntent, idempotencyKey: string): Promise<Proposal> {
    return this._request('POST', '/proposals', intent, idempotencyKey);
  }

  approveProposal(id: string, shownContentHashes: string[], idempotencyKey: string): Promise<Version[]> {
    return this._request(
      'POST',
      `/proposals/${encodeURIComponent(id)}/approve`,
      { shown_content_hashes: shownContentHashes },
      idempotencyKey,
    );
  }

  refuseProposal(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<Proposal> {
    return this._request(
      'POST',
      `/proposals/${encodeURIComponent(id)}/refuse`,
      { reason, note },
      idempotencyKey,
    );
  }

  editRecord(
    id: string,
    baseVersionId: string,
    baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>,
    idempotencyKey: string,
  ): Promise<Version> {
    return this._request(
      'POST',
      `/records/${encodeURIComponent(id)}/edit`,
      { base_version_id: baseVersionId, base_content_hash: baseContentHash, intent },
      idempotencyKey,
    );
  }

  listActionProposals(opts?: ListOptions): Promise<ActionProposal[]> {
    return this._request('GET', `/actions${this._queryString(opts)}`);
  }

  createActionProposal<T extends FirstReleaseActionType>(
    actionType: T,
    params: ActionParamsByType[T],
    rationale: string,
    aboutRecordId: string | null,
    idempotencyKey: string,
  ): Promise<ActionProposal>;
  createActionProposal(
    actionType: LegacyActionType,
    params: Record<string, unknown>,
    rationale: string,
    aboutRecordId: string | null,
    idempotencyKey: string,
  ): Promise<ActionProposal>;
  createActionProposal(
    actionType: ActionType,
    params: Record<string, unknown>,
    rationale: string,
    aboutRecordId: string | null,
    idempotencyKey: string,
  ): Promise<ActionProposal> {
    return this._request(
      'POST',
      '/actions',
      { action_type: actionType, params, rationale, about_record_id: aboutRecordId },
      idempotencyKey,
    );
  }

  approveAction(id: string, shownActionHash: string, idempotencyKey: string): Promise<ActionProposal> {
    return this._request(
      'POST',
      `/actions/${encodeURIComponent(id)}/approve`,
      { shown_action_hash: shownActionHash },
      idempotencyKey,
    );
  }

  refuseAction(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<ActionProposal> {
    return this._request(
      'POST',
      `/actions/${encodeURIComponent(id)}/refuse`,
      { reason, note },
      idempotencyKey,
    );
  }

  getAudit(): Promise<AuditEvent[]> {
    return this._request('GET', '/audit');
  }

  getKillSwitch(): Promise<KillSwitchState> {
    return this._request('GET', '/kill-switch');
  }

  setKillSwitch(on: boolean, idempotencyKey: string): Promise<KillSwitchState> {
    return this._request('POST', '/kill-switch', { on }, idempotencyKey);
  }

  listRules(): Promise<Rule[]> {
    return this._request('GET', '/rules');
  }

  createRule(input: RuleInput, idempotencyKey: string): Promise<Rule> {
    return this._request('POST', '/rules', input, idempotencyKey);
  }

  editRule(id: string, patch: RulePatch, idempotencyKey: string): Promise<Rule> {
    return this._request('POST', `/rules/${encodeURIComponent(id)}`, patch, idempotencyKey);
  }

  async removeRule(id: string, idempotencyKey: string): Promise<void> {
    await this._request<null | undefined>('POST', `/rules/${encodeURIComponent(id)}/remove`, {}, idempotencyKey);
  }

  getStudyCard(mailId: string): Promise<StudyCard> {
    return this._request('GET', `/study/${encodeURIComponent(mailId)}`);
  }

  decideStudyMail(mailId: string, choice: MailChoice, idempotencyKey: string): Promise<StudyCard> {
    return this._request('POST', `/study/${encodeURIComponent(mailId)}/decide`, choice, idempotencyKey);
  }

  listDecodeMismatches(): Promise<DecodeMismatch[]> {
    return this._request('GET', '/decode-mismatches');
  }

  resolveDecodeMismatch(id: string, resolution: DecodeResolution, idempotencyKey: string): Promise<DecodeMismatch> {
    return this._request('POST', `/decode-mismatches/${encodeURIComponent(id)}/resolve`, resolution, idempotencyKey);
  }

  getBudgets(): Promise<Budgets> {
    return this._request('GET', '/budgets');
  }

  changeBudgetLimit(budget: BudgetName, limitUsd: number, idempotencyKey: string): Promise<Budgets> {
    return this._request('POST', `/budgets/${encodeURIComponent(budget)}/limit`, { limit_usd: limitUsd }, idempotencyKey);
  }

  answerBudgetQuestion(budget: BudgetName, answer: BudgetAnswer, idempotencyKey: string): Promise<Budgets> {
    return this._request('POST', `/budgets/${encodeURIComponent(budget)}/answer`, answer, idempotencyKey);
  }

  getSetup(): Promise<SetupState> {
    return this._request('GET', '/setup');
  }

  submitSetup(input: SetupInput, idempotencyKey: string): Promise<SetupState> {
    return this._request('POST', '/setup', input, idempotencyKey);
  }

  finishSetup(idempotencyKey: string): Promise<SetupState> {
    return this._request('POST', '/setup/finish', {}, idempotencyKey);
  }

  listDevices(): Promise<Device[]> {
    return this._request('GET', '/devices');
  }

  createPairingCode(deviceName?: string): Promise<import('../contract').PairingCodeResult> {
    const trimmed = deviceName?.trim();
    return this._request('POST', '/devices/pair-code', trimmed ? { device_name: trimmed } : {});
  }

  revokeDevice(id: string, idempotencyKey: string): Promise<Device> {
    return this._request('POST', `/devices/${encodeURIComponent(id)}/revoke`, {}, idempotencyKey);
  }

  tagMail(
    recordId: string,
    baseVersionId: string,
    baseContentHash: string,
    tags: string[],
    idempotencyKey: string,
  ): Promise<TagClickResult> {
    return this._request(
      'POST',
      `/records/${encodeURIComponent(recordId)}/tags`,
      { base_version_id: baseVersionId, base_content_hash: baseContentHash, tags },
      idempotencyKey,
    );
  }

  syncMail(): Promise<import('../contract').MailSyncResult> {
    return this._request('POST', '/mail/sync', {});
  }
}
