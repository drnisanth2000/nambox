// NamBox Creator Pack (Block 4) — Thin Notion Kanban Adapter.
// Syncs `Backlog -> Ready to Script -> Awaiting Approval -> Rendering -> Scheduled -> Published & Archived`
// via official Notion REST API (Decisions 42–44, zero browser bots, zero bloat in NamBox core).
import { createHash } from 'node:crypto';
import type { CreatorPillar } from '../types.js';
import {
  CreatorAnalyticsError,
  NotionTopicCardSchema,
  type NotionKanbanStage,
  type NotionTopicCard,
  type TopicPriority,
} from './types.js';

export type EpisodeLifecycleEvent =
  | 'idea_captured'
  | 'ready_to_script'
  | 'draft_created'
  | 'production_approved'
  | 'publish_scheduled'
  | 'archived';

const LIFECYCLE_TO_STAGE: Record<EpisodeLifecycleEvent, NotionKanbanStage> = {
  idea_captured: 'Backlog',
  ready_to_script: 'Ready to Script',
  draft_created: 'Awaiting Approval',
  production_approved: 'Rendering',
  publish_scheduled: 'Scheduled',
  archived: 'Published & Archived',
};

export function mapLifecycleEventToStage(event: EpisodeLifecycleEvent): NotionKanbanStage {
  return LIFECYCLE_TO_STAGE[event];
}

export interface UpsertNotionTopicInput {
  id?: string;
  title: string;
  pillar: CreatorPillar;
  stage: NotionKanbanStage;
  priority: TopicPriority;
  outlier_score?: number | null;
  source_video_url?: string | null;
  episode_code?: string | null;
  playlist_id?: string | null;
  notes?: string;
}

export interface NotionKanbanAdapter {
  listTopics(stage?: NotionKanbanStage): Promise<NotionTopicCard[]>;
  findBySourceUrl(sourceVideoUrl: string): Promise<NotionTopicCard | null>;
  upsertTopic(input: UpsertNotionTopicInput): Promise<NotionTopicCard>;
  transitionStage(cardId: string, event: EpisodeLifecycleEvent, episodeCode?: string): Promise<NotionTopicCard>;
}

export interface NotionAdapterOptions {
  dryRun?: boolean;
  notionToken?: string;
  databaseId?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const NOTION_UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const MAX_IN_MEMORY_CARDS = 500;

function assertValidNotionId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!NOTION_UUID_RE.test(trimmed)) {
    throw new CreatorAnalyticsError(422, 'invalid_notion_id', `Invalid Notion ${label} format`);
  }
  return trimmed;
}

export function createNotionKanbanAdapter(opts: NotionAdapterOptions = {}): NotionKanbanAdapter {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const now = opts.now ?? (() => new Date());

  const cards = new Map<string, NotionTopicCard>();

  const requireLiveConfig = () => {
    if (!opts.notionToken?.trim() || !opts.databaseId?.trim()) {
      throw new CreatorAnalyticsError(
        412,
        'notion_not_configured',
        'Live Notion Kanban adapter requires `notionToken` and `databaseId`',
      );
    }
    return {
      token: opts.notionToken.trim(),
      databaseId: assertValidNotionId(opts.databaseId, 'databaseId'),
    };
  };

  const notionHeaders = (token: string) => ({
    authorization: `Bearer ${token}`,
    'notion-version': '2022-06-28',
    'content-type': 'application/json',
  });

  const storeCard = (card: NotionTopicCard) => {
    if (cards.has(card.id)) cards.delete(card.id);
    cards.set(card.id, card);
    while (cards.size > MAX_IN_MEMORY_CARDS) {
      const oldest = cards.keys().next().value;
      if (oldest !== undefined) cards.delete(oldest);
    }
  };

  return {
    async listTopics(stage) {
      const all = [...cards.values()];
      return stage ? all.filter((c) => c.stage === stage) : all;
    },

    async findBySourceUrl(sourceVideoUrl) {
      const normalized = sourceVideoUrl.trim();
      for (const c of cards.values()) {
        if (c.source_video_url === normalized) return c;
      }
      return null;
    },

    async upsertTopic(input) {
      const ts = now().toISOString();
      const existingByUrl = input.source_video_url
        ? await this.findBySourceUrl(input.source_video_url)
        : null;
      const existing = (input.id ? cards.get(input.id) : null) ?? existingByUrl;

      const deterministicId =
        existing?.id
        ?? input.id
        ?? `notion_${createHash('sha256').update(`${input.pillar}:${input.title.toLowerCase()}`).digest('hex').slice(0, 16)}`;

      const card = NotionTopicCardSchema.parse({
        id: deterministicId,
        title: input.title,
        pillar: input.pillar,
        stage: input.stage,
        priority: input.priority,
        outlier_score: input.outlier_score ?? existing?.outlier_score ?? null,
        source_video_url: input.source_video_url ?? existing?.source_video_url ?? null,
        episode_code: input.episode_code ?? existing?.episode_code ?? null,
        playlist_id: input.playlist_id ?? existing?.playlist_id ?? null,
        notes: input.notes ?? existing?.notes ?? '',
        updated_at: ts,
      });

      if (!dryRun) {
        const { token, databaseId } = requireLiveConfig();
        const isUpdate = Boolean(existing && NOTION_UUID_RE.test(existing.id));
        const url = isUpdate
          ? `https://api.notion.com/v1/pages/${encodeURIComponent(existing!.id)}`
          : 'https://api.notion.com/v1/pages';
        const res = await fetchFn(url, {
          method: isUpdate ? 'PATCH' : 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: notionHeaders(token),
          body: JSON.stringify({
            ...(isUpdate ? {} : { parent: { database_id: databaseId } }),
            properties: {
              Title: { title: [{ text: { content: card.title } }] },
              Pillar: { select: { name: card.pillar } },
              Stage: { select: { name: card.stage } },
              Priority: { select: { name: card.priority } },
              ...(card.outlier_score !== null ? { OutlierScore: { number: card.outlier_score } } : {}),
              ...(card.source_video_url ? { SourceURL: { url: card.source_video_url } } : {}),
              ...(card.episode_code ? { EpisodeCode: { rich_text: [{ text: { content: card.episode_code } }] } } : {}),
            },
          }),
        });
        if (!res.ok) {
          throw new CreatorAnalyticsError(
            412,
            'notion_api_failed',
            `Notion API upsert failed (HTTP ${res.status})`,
          );
        }
        const body = (await res.json()) as { id?: string };
        if (body.id) {
          const liveCard = { ...card, id: body.id };
          storeCard(liveCard);
          return liveCard;
        }
      }

      storeCard(card);
      return card;
    },

    async transitionStage(cardId, event, episodeCode) {
      const existing = cards.get(cardId);
      if (!existing) {
        throw new CreatorAnalyticsError(404, 'notion_card_not_found', `Notion topic card not found: ${cardId}`);
      }
      const nextStage = mapLifecycleEventToStage(event);
      return this.upsertTopic({
        id: existing.id,
        title: existing.title,
        pillar: existing.pillar,
        stage: nextStage,
        priority: existing.priority,
        outlier_score: existing.outlier_score,
        source_video_url: existing.source_video_url,
        episode_code: episodeCode ?? existing.episode_code,
        playlist_id: existing.playlist_id,
        notes: existing.notes,
      });
    },
  };
}
