// GB6 HTTP routes mounted under /api/v1:
//   GET  /api/v1/router/status
//   GET  /api/v1/study/scorecard
//   GET  /api/v1/study/:mailId/three-way
//   POST /api/v1/study/:mailId/three-way/decide
//   GET  /api/v1/context-cards
//   POST /api/v1/context-cards
import type { Context, Hono } from 'hono';
import type { MailChoice } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  ContextCardPiiBlockedError,
  ContextCardValidationError,
  type ContextCardsService,
} from '../context/cards.js';
import type { OptionLabel, ThreeWayStudyService } from '../study/threeWay.js';
import type { RouterStatusSnapshot } from './smartRouter.js';

export interface RouterV2RouteDeps {
  router?: { getStatus(): RouterStatusSnapshot };
  threeWayStudy?: Pick<ThreeWayStudyService, 'getThreeWayCard' | 'decideThreeWayMail' | 'getStudyScorecard'>;
  contextCards?: Pick<ContextCardsService, 'listCards' | 'saveCard'>;
  tenantId?: string;
}

const VALID_OPTION_LABELS = new Set<string>(['Option A', 'Option B', 'Option C', 'edited', 'custom']);

async function parseBodyObject(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(422, 'invalid_params', 'The request body must be valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'This part of NamBox is not configured yet' }, 501);
}

/**
 * Mounts GB6 V2 router, 3-way study, and Workspace Context Cards endpoints.
 * Must be called BEFORE `/study/:mailId` so `/study/scorecard` is never captured as `:mailId`.
 */
export function mountRouterV2Routes(api: Hono, deps: RouterV2RouteDeps = {}): void {
  api.get('/router/status', (c) => {
    if (!deps.router) return notBuilt(c);
    return c.json(deps.router.getStatus());
  });

  api.get('/study/scorecard', async (c) => {
    if (!deps.threeWayStudy) return notBuilt(c);
    return c.json(await deps.threeWayStudy.getStudyScorecard());
  });

  api.get('/study/:mailId/three-way', async (c) => {
    if (!deps.threeWayStudy) return notBuilt(c);
    return c.json(await deps.threeWayStudy.getThreeWayCard(c.req.param('mailId')));
  });

  api.post('/study/:mailId/three-way/decide', async (c) => {
    if (!deps.threeWayStudy) return notBuilt(c);
    const body = await parseBodyObject(c);
    const choiceRaw = body.choice ?? body;
    if (choiceRaw === null || typeof choiceRaw !== 'object' || Array.isArray(choiceRaw)) {
      throw new ApiError(422, 'invalid_params', 'choice must be an object with tags and action');
    }
    const chosenOptionRaw = body.chosen_option;
    let chosenOption: OptionLabel | 'edited' | 'custom' | undefined;
    if (chosenOptionRaw !== undefined) {
      if (typeof chosenOptionRaw !== 'string' || !VALID_OPTION_LABELS.has(chosenOptionRaw)) {
        throw new ApiError(422, 'invalid_params', 'chosen_option must be Option A, Option B, Option C, edited, or custom');
      }
      chosenOption = chosenOptionRaw as OptionLabel | 'edited' | 'custom';
    }
    const key = c.req.header('idempotency-key') ?? '';
    const card = await deps.threeWayStudy.decideThreeWayMail(
      c.req.param('mailId'),
      choiceRaw as MailChoice,
      key,
      chosenOption,
    );
    return c.json(card);
  });

  api.get('/context-cards', async (c) => {
    if (!deps.contextCards) return notBuilt(c);
    return c.json(await deps.contextCards.listCards());
  });

  api.post('/context-cards', async (c) => {
    if (!deps.contextCards) return notBuilt(c);
    const body = await parseBodyObject(c);
    const workspaceKey = typeof body.workspace_key === 'string' ? body.workspace_key : '';
    const title = typeof body.title === 'string' ? body.title : '';
    const summary = typeof body.summary === 'string' ? body.summary : '';
    const pinnedFacts = body.pinned_facts;
    if (!Array.isArray(pinnedFacts) || !pinnedFacts.every((x): x is string => typeof x === 'string')) {
      return c.json({ code: 'invalid_params', message: 'pinned_facts must be an array of strings' }, 422);
    }
    try {
      const saved = await deps.contextCards.saveCard({
        workspace_key: workspaceKey,
        title,
        summary,
        pinned_facts: pinnedFacts,
        actor: deps.tenantId ? { id: deps.tenantId, kind: 'owner' } : { id: null, kind: 'system' },
      });
      return c.json(saved);
    } catch (err) {
      if (err instanceof ContextCardPiiBlockedError) {
        return c.json({
          code: err.code,
          message: err.message,
          hits: err.hits,
        }, 422);
      }
      if (err instanceof ContextCardValidationError) {
        return c.json({
          code: err.code,
          message: err.message,
        }, 422);
      }
      throw err;
    }
  });
}
