// R3-19 & R3-20 (D14): HTTP routes for canonical Stories & Multi-Sender Matcher.
// Routes:
//   GET  /api/v1/stories
//   GET  /api/v1/stories/suggest?mail_id=<uuid>
//   POST /api/v1/stories
//   POST /api/v1/stories/:id/link
//   POST /api/v1/stories/:id/merge
import type { Context, Hono } from 'hono';
import { PhiLocalOnlyError } from '../ai/live/liveIntelligence.js';
import { RecordConflict } from '../db/records.js';
import {
  StoryNotFoundError,
  StoryService,
  StoryValidationError,
} from './storyService.js';

export interface StoriesRouteDeps {
  stories?: StoryService;
  onRecordChanged?: (recordId?: string) => void;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'Stories service is not configured' }, 501);
}

async function readJsonObj(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await c.req.json();
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function handleStoryError(c: Context, err: unknown) {
  if (err instanceof PhiLocalOnlyError) {
    return c.json({ code: err.code, message: err.message }, 403);
  }
  if (err instanceof StoryNotFoundError) {
    return c.json({ code: err.code, message: err.message }, 404);
  }
  if (err instanceof RecordConflict) {
    return c.json({ code: 'conflict', message: err.message }, 409);
  }
  if (err instanceof StoryValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountStoriesRoutes(api: Hono, deps: StoriesRouteDeps): void {
  api.get('/stories', async (c) => {
    if (!deps.stories) return notBuilt(c);
    try {
      const q = c.req.query('q');
      const rawLimit = c.req.query('limit');
      const parsedLimit = rawLimit !== undefined && rawLimit.trim() !== '' ? Number(rawLimit) : undefined;
      const stories = await deps.stories.listStories({
        ...(q !== undefined ? { q } : {}),
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      });
      return c.json({ stories });
    } catch (err) {
      return handleStoryError(c, err);
    }
  });

  api.get('/stories/suggest', async (c) => {
    if (!deps.stories) return notBuilt(c);
    const mailId = c.req.query('mail_id')?.trim() ?? '';
    if (!mailId) {
      return c.json({ code: 'invalid_params', message: 'mail_id query parameter is required' }, 422);
    }
    try {
      const suggestion = await deps.stories.suggestStoryForMail(mailId);
      return c.json(suggestion);
    } catch (err) {
      return handleStoryError(c, err);
    }
  });

  api.post('/stories', async (c) => {
    if (!deps.stories) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || null;
    try {
      const story = await deps.stories.createStory({
        title: typeof body.title === 'string' ? body.title : '',
        workspace: typeof body.workspace === 'string' ? body.workspace : null,
        vendor: typeof body.vendor === 'string' ? body.vendor : null,
        reference_no: typeof body.reference_no === 'string' ? body.reference_no : null,
        story_summary: typeof body.story_summary === 'string' ? body.story_summary : null,
        filing_folder: typeof body.filing_folder === 'string' ? body.filing_folder : null,
        amount_inr: typeof body.amount_inr === 'number' ? body.amount_inr : null,
        initial_mail_id: typeof body.initial_mail_id === 'string' ? body.initial_mail_id : null,
        idempotency_key: idempotencyKey,
      });
      deps.onRecordChanged?.(story.id);
      return c.json({ story }, 201);
    } catch (err) {
      return handleStoryError(c, err);
    }
  });

  api.post('/stories/:id/link', async (c) => {
    if (!deps.stories) return notBuilt(c);
    const storyId = c.req.param('id');
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const result = await deps.stories.linkMailToStory(storyId, {
        mail_id: typeof body.mail_id === 'string' ? body.mail_id : '',
        filing_folder: typeof body.filing_folder === 'string' ? body.filing_folder : null,
        summary_update: typeof body.summary_update === 'string' ? body.summary_update : null,
      });
      deps.onRecordChanged?.(storyId);
      return c.json(result);
    } catch (err) {
      return handleStoryError(c, err);
    }
  });

  api.post('/stories/:id/merge', async (c) => {
    if (!deps.stories) return notBuilt(c);
    const targetStoryId = c.req.param('id');
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const sourceStoryId = typeof body.source_story_id === 'string' ? body.source_story_id : '';
      const result = await deps.stories.mergeStories(targetStoryId, sourceStoryId);
      deps.onRecordChanged?.(targetStoryId);
      return c.json(result);
    } catch (err) {
      return handleStoryError(c, err);
    }
  });
}
