// NamBox Creator Pack (Block 1) — Owner-authenticated HTTP routes:
//   GET  /api/v1/creator/brand-identity
//   GET  /api/v1/creator/episodes
//   POST /api/v1/creator/episodes/draft  (supports `Idempotency-Key` header)
//   GET  /api/v1/creator/episodes/:episodeId/storyboard.json
//   GET  /api/v1/creator/episodes/:episodeId/script.docx
import type { Hono } from 'hono';
import { CreatorPackError, type CreatorPackService } from './service.js';

export interface CreatorPackRouteDeps {
  service?: CreatorPackService;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

export function mountCreatorPackRoutes(api: Hono, deps: CreatorPackRouteDeps = {}): void {
  api.get('/creator/brand-identity', (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Creator Pack is not configured on this server' }, 501);
    }
    c.header('Cache-Control', 'no-store');
    return c.json(deps.service.getBrandIdentity());
  });

  api.get('/creator/episodes', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Creator Pack is not configured on this server' }, 501);
    }
    const drafts = await deps.service.listDrafts();
    c.header('Cache-Control', 'no-store');
    return c.json({
      episodes: drafts.map((d) => ({
        episode_id: d.episode_id,
        episode_code: d.storyboard.episode_code,
        slug: d.storyboard.slug,
        title: d.storyboard.title,
        pillar: d.storyboard.pillar,
        folder_path: d.storyboard.folder_path,
        proposal_id: d.proposal_id,
        citation_passed: d.storyboard.citation_report.passed,
        estimated_heygen_credits: d.storyboard.metrics.estimated_heygen_credits,
        created_at: d.created_at,
      })),
    });
  });

  api.post('/creator/episodes/draft', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Creator Pack is not configured on this server' }, 501);
    }
    const rawKey = c.req.header('Idempotency-Key');
    let idempotencyKey: string | undefined;
    if (rawKey !== undefined) {
      const trimmed = rawKey.trim();
      if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
        return c.json(
          { code: 'invalid_params', message: 'Idempotency-Key must be 1–128 printable ASCII characters' },
          422,
        );
      }
      idempotencyKey = trimmed;
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }

    try {
      const result = await deps.service.createEpisodeDraft(
        body,
        idempotencyKey ? { idempotencyKey } : {},
      );
      c.header('Cache-Control', 'no-store');
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof CreatorPackError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.get('/creator/episodes/:episodeId/storyboard.json', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Creator Pack is not configured on this server' }, 501);
    }
    const episodeId = (c.req.param('episodeId')?.trim() ?? '').toLowerCase();
    if (!UUID_RE.test(episodeId)) {
      return c.json({ code: 'invalid_params', message: 'episodeId must be a valid UUID' }, 422);
    }
    const draft = await deps.service.getDraft(episodeId);
    if (!draft) {
      return c.json({ code: 'not_found', message: 'Episode draft not found' }, 404);
    }
    c.header('Cache-Control', 'no-store');
    return c.json(draft.storyboard);
  });

  api.get('/creator/episodes/:episodeId/script.docx', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Creator Pack is not configured on this server' }, 501);
    }
    const episodeId = (c.req.param('episodeId')?.trim() ?? '').toLowerCase();
    if (!UUID_RE.test(episodeId)) {
      return c.json({ code: 'invalid_params', message: 'episodeId must be a valid UUID' }, 422);
    }
    const rendered = await deps.service.renderDraftDocx(episodeId);
    if (!rendered) {
      return c.json({ code: 'not_found', message: 'Episode draft not found' }, 404);
    }
    const { draft, buffer } = rendered;
    const fileName = `${draft.storyboard.episode_code}_${draft.storyboard.slug}_01_script_and_storyboard.docx`;
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Cache-Control': 'no-store',
        'X-Content-SHA256': draft.docx_sha256,
      },
    });
  });
}
