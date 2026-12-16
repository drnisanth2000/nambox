// A4: the §11.7 API over HTTP on Hono.
// Every method in API_METHODS has a route under /api/v1; core routes call ServerApi,
// setup routes call SetupService, and later tickets replace the 501 not_built routes.
import { Hono, type Context } from 'hono';
import type {
  ActionType, BudgetAnswer, BudgetName, DecodeResolution, IntentItem, ListOptions, MailChoice, NamBoxApi,
  ProposalIntent, RecordQuery, RefusalReason, RuleInput, RulePatch, SetupInput,
} from '../../../web/src/api/contract.js';
import { API_METHODS } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import type { DecodeMismatchService } from '../ai/decode/mismatches.js';
import type { ServerApi } from '../records/ServerApi.js';
import type { RulesService } from '../rules/RulesService.js';
import type { SetupService } from '../setup/SetupService.js';
import type { BudgetService } from '../study/budget.js';
import type { StudyService } from '../study/study.js';

export type ApiMethodName = (typeof API_METHODS)[number];

export interface RouteSpec {
  method: 'GET' | 'POST';
  path: string;
  owner: 'A4' | 'A3' | 'B6' | 'C5' | 'C6' | 'C7' | 'C8' | 'D2';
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
  listDevices: { method: 'GET', path: '/api/v1/devices', owner: 'D2', built: false },
  revokeDevice: { method: 'POST', path: '/api/v1/devices/:id/revoke', owner: 'D2', built: false },
  tagMail: { method: 'POST', path: '/api/v1/records/:id/tags', owner: 'B6', built: false },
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
  rules?: Pick<RulesService, 'listRules' | 'createRule' | 'editRule' | 'removeRule'>;
  study?: Pick<StudyService, 'getStudyCard' | 'decideStudyMail'>;
  budgets?: Pick<BudgetService, 'getBudgets' | 'changeBudgetLimit' | 'answerBudgetQuestion'>;
}

/**
 * Creates the /api/v1 Hono sub-app with §11.7 boundary enforcement and every API_METHODS route.
 */
export function createApiRouter(deps: ApiRouterDeps): Hono {
  const api = new Hono();

  api.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(errorEnvelope(err), err.status);
    }
    if (err instanceof HttpRequestError) {
      return c.json({ code: err.code, message: err.message }, err.status);
    }
    return c.json({ code: 'internal_error', message: 'Something went wrong on the server' }, 500);
  });

  // §11.7 HTTP boundary checks on every state-changing / JSON-body request under /api/v1:
  // 1. Sec-Fetch-Site must be `same-origin` (rejects cross-site, same-site, and absent).
  // 2. Content-Type must be `application/json`.
  api.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const secFetchSite = c.req.header('sec-fetch-site');
      if (secFetchSite !== 'same-origin') {
        return c.json({ code: 'forbidden', message: 'Cross-site requests are not allowed' }, 403);
      }
      const contentType = c.req.header('content-type') ?? '';
      const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
      if (mediaType !== 'application/json') {
        return c.json({ code: 'unsupported_media_type', message: 'Requests must send JSON' }, 415);
      }
    }
    await next();
  });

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
    if (!Array.isArray(body.kinds) || typeof body.kinds[0] !== 'string') {
      throw new ApiError(422, 'unsupported_query', 'This query is not supported');
    }
    return c.json(await requireRecords().queryRecords(body as unknown as RecordQuery));
  });

  api.get('/records/:id', async (c) => c.json(await requireRecords().getRecord(c.req.param('id'))));
  api.get('/records/:id/versions', async (c) => c.json(await requireRecords().getVersions(c.req.param('id'))));
  api.get('/records/:id/versions/:vid', async (c) =>
    c.json(await requireRecords().getVersion(c.req.param('id'), c.req.param('vid'))));

  api.get('/proposals', async (c) => c.json(await requireRecords().listProposals(listOptions(c))));

  api.post('/proposals', async (c) => {
    const body = await readJsonObject(c);
    return c.json(await requireRecords().createProposal(body as unknown as ProposalIntent, idempotencyKey(c)));
  });

  api.post('/proposals/:id/approve', async (c) => {
    const body = await readJsonObject(c);
    const hashes = body.shown_content_hashes;
    if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string')) {
      throw new ApiError(422, 'invalid_params', 'Shown content hashes must be a list of text hashes');
    }
    return c.json(await requireRecords().approveProposal(c.req.param('id'), hashes, idempotencyKey(c)));
  });

  api.post('/proposals/:id/refuse', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.reason !== 'string' || typeof body.note !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Refusing requires a reason and a note');
    }
    return c.json(await requireRecords().refuseProposal(
      c.req.param('id'),
      body.reason as RefusalReason,
      body.note,
      idempotencyKey(c),
    ));
  });

  api.post('/records/:id/edit', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.base_version_id !== 'string' || typeof body.base_content_hash !== 'string'
      || body.intent === null || typeof body.intent !== 'object' || Array.isArray(body.intent)) {
      throw new ApiError(422, 'invalid_params', 'Editing requires a base version, hash, and change');
    }
    return c.json(await requireRecords().editRecord(
      c.req.param('id'),
      body.base_version_id,
      body.base_content_hash,
      body.intent as Omit<IntentItem, 'record_id' | 'base_version_id'>,
      idempotencyKey(c),
    ));
  });

  api.get('/actions', async (c) => c.json(await requireRecords().listActionProposals(listOptions(c))));

  api.post('/actions', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.action_type !== 'string'
      || body.params === null || typeof body.params !== 'object' || Array.isArray(body.params)
      || typeof body.rationale !== 'string'
      || (body.about_record_id !== null && typeof body.about_record_id !== 'string')) {
      throw new ApiError(422, 'invalid_params', 'An action requires a type, parameters, and rationale');
    }
    return c.json(await (requireRecords().createActionProposal as (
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
    ));
  });

  api.post('/actions/:id/approve', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.shown_action_hash !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Approving an action requires the shown action hash');
    }
    return c.json(await requireRecords().approveAction(
      c.req.param('id'),
      body.shown_action_hash,
      idempotencyKey(c),
    ));
  });

  api.post('/actions/:id/refuse', async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.reason !== 'string' || typeof body.note !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Refusing requires a reason and a note');
    }
    return c.json(await requireRecords().refuseAction(
      c.req.param('id'),
      body.reason as RefusalReason,
      body.note,
      idempotencyKey(c),
    ));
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
    return c.json(await requireSetup().submitSetup(body as unknown as SetupInput, idempotencyKey(c)));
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
  api.get('/devices', notBuiltResponse);
  api.post('/devices/:id/revoke', notBuiltResponse);
  api.post('/records/:id/tags', notBuiltResponse);

  api.all('*', (c) => c.json({ code: 'not_found', message: 'No such endpoint' }, 404));

  return api;
}
