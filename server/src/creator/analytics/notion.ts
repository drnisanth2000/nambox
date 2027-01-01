// NamBox Creator Pack (Block 4) — Thin Notion Kanban Adapter.
// Syncs `Backlog -> Ready to Script -> Awaiting Approval -> Rendering -> Scheduled -> Published & Archived`
// via official Notion REST API (Decisions 42–44, zero browser bots, zero bloat in NamBox core).
// In live mode (`dryRun: false`), queries Notion DB directly with cursor pagination so deduplication
// survives server restarts, persists Notes & PlaylistID, and performs stage-only PATCH on transitions.
import { createHash } from 'node:crypto';
import { CREATOR_PILLARS, type CreatorPillar } from '../types.js';
import {
  CreatorAnalyticsError,
  NOTION_KANBAN_STAGES,
  NotionTopicCardSchema,
  TOPIC_PRIORITIES,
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
const EPISODE_CODE_RE = /^EP\d{3,}$/;
const MAX_IN_MEMORY_CARDS = 500;
const MAX_LIST_PAGES = 10;

function assertValidNotionId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!NOTION_UUID_RE.test(trimmed)) {
    throw new CreatorAnalyticsError(422, 'invalid_notion_id', `Invalid Notion ${label} format`);
  }
  return trimmed;
}

interface RichTextItem {
  plain_text?: string;
  text?: { content?: string };
}

interface RawNotionPage {
  id?: string;
  last_edited_time?: string;
  properties?: {
    Title?: { title?: RichTextItem[] };
    Pillar?: { select?: { name?: string } | null };
    Stage?: { select?: { name?: string } | null };
    Priority?: { select?: { name?: string } | null };
    OutlierScore?: { number?: number | null };
    SourceURL?: { url?: string | null };
    EpisodeCode?: { rich_text?: RichTextItem[] };
    PlaylistID?: { rich_text?: RichTextItem[] };
    Notes?: { rich_text?: RichTextItem[] };
  };
}

function joinRichText(items: RichTextItem[] | undefined): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items.map((i) => i.plain_text ?? i.text?.content ?? '').join('');
}

function hydrateNotionPage(page: RawNotionPage, fallbackNowIso: string): NotionTopicCard | null {
  if (!page.id || !NOTION_UUID_RE.test(page.id)) return null;
  const props = page.properties ?? {};
  const rawTitle = joinRichText(props.Title?.title).trim();
  const title = rawTitle.length >= 3 ? rawTitle.slice(0, 160) : 'Untitled Topic';
  const rawPillar = props.Pillar?.select?.name;
  const pillar: CreatorPillar = (CREATOR_PILLARS as readonly string[]).includes(rawPillar ?? '')
    ? (rawPillar as CreatorPillar)
    : 'wellness_healthcare';
  const rawStage = props.Stage?.select?.name;
  const stage: NotionKanbanStage = (NOTION_KANBAN_STAGES as readonly string[]).includes(rawStage ?? '')
    ? (rawStage as NotionKanbanStage)
    : 'Backlog';
  const rawPriority = props.Priority?.select?.name;
  const priority: TopicPriority = (TOPIC_PRIORITIES as readonly string[]).includes(rawPriority ?? '')
    ? (rawPriority as TopicPriority)
    : 'medium';
  const epCode = joinRichText(props.EpisodeCode?.rich_text).trim() || null;
  const playlistId = joinRichText(props.PlaylistID?.rich_text).trim().slice(0, 80) || null;
  const notes = joinRichText(props.Notes?.rich_text).slice(0, 2000);

  const parsed = NotionTopicCardSchema.safeParse({
    id: page.id,
    title,
    pillar,
    stage,
    priority,
    outlier_score: typeof props.OutlierScore?.number === 'number' ? props.OutlierScore.number : null,
    source_video_url: props.SourceURL?.url ?? null,
    episode_code: epCode && EPISODE_CODE_RE.test(epCode) ? epCode : null,
    playlist_id: playlistId,
    notes,
    updated_at: page.last_edited_time ?? fallbackNowIso,
  });
  return parsed.success ? parsed.data : null;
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
      if (!dryRun) {
        const { token, databaseId } = requireLiveConfig();
        const ts = now().toISOString();
        const allHydrated: NotionTopicCard[] = [];
        let cursor: string | undefined;

        for (let pageNum = 0; pageNum < MAX_LIST_PAGES; pageNum += 1) {
          const res = await fetchFn(`https://api.notion.com/v1/databases/${encodeURIComponent(databaseId)}/query`, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
            headers: notionHeaders(token),
            body: JSON.stringify({
              page_size: 100,
              ...(cursor ? { start_cursor: cursor } : {}),
              ...(stage ? { filter: { property: 'Stage', select: { equals: stage } } } : {}),
            }),
          });
          if (!res.ok) {
            throw new CreatorAnalyticsError(412, 'notion_api_failed', `Notion database query failed (HTTP ${res.status})`);
          }
          const json = (await res.json()) as {
            results?: RawNotionPage[];
            has_more?: boolean;
            next_cursor?: string | null;
          };
          for (const p of json.results ?? []) {
            const c = hydrateNotionPage(p, ts);
            if (c) {
              storeCard(c);
              allHydrated.push(c);
            }
          }
          if (!json.has_more || !json.next_cursor) break;
          cursor = json.next_cursor;
        }
        return allHydrated;
      }

      const all = [...cards.values()];
      return stage ? all.filter((c) => c.stage === stage) : all;
    },

    async findBySourceUrl(sourceVideoUrl) {
      const normalized = sourceVideoUrl.trim();
      for (const c of cards.values()) {
        if (c.source_video_url === normalized) return c;
      }
      if (!dryRun) {
        const { token, databaseId } = requireLiveConfig();
        const res = await fetchFn(`https://api.notion.com/v1/databases/${encodeURIComponent(databaseId)}/query`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: notionHeaders(token),
          body: JSON.stringify({
            page_size: 1,
            filter: { property: 'SourceURL', url: { equals: normalized } },
          }),
        });
        if (!res.ok) {
          throw new CreatorAnalyticsError(412, 'notion_api_failed', `Notion lookup query failed (HTTP ${res.status})`);
        }
        const json = (await res.json()) as { results?: RawNotionPage[] };
        const first = json.results?.[0];
        if (!first) return null;
        const hydrated = hydrateNotionPage(first, now().toISOString());
        if (hydrated) storeCard(hydrated);
        return hydrated;
      }
      return null;
    },

    async upsertTopic(input) {
      const ts = now().toISOString();
      const existingByUrl = input.source_video_url
        ? await this.findBySourceUrl(input.source_video_url)
        : null;
      const existing = (input.id ? cards.get(input.id) : null) ?? existingByUrl;

      // Include source_video_url in dry-run identity so two distinct URLs with the same title never collide
      const identitySeed = `${input.pillar}:${input.title.toLowerCase()}:${input.source_video_url?.trim() ?? ''}`;
      const deterministicId =
        existing?.id
        ?? input.id
        ?? `notion_${createHash('sha256').update(identitySeed).digest('hex').slice(0, 16)}`;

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
        const targetUpdateId =
          (existing && NOTION_UUID_RE.test(existing.id) ? existing.id : null)
          ?? (input.id && NOTION_UUID_RE.test(input.id) ? input.id : null);
        const isUpdate = targetUpdateId !== null;
        const url = isUpdate
          ? `https://api.notion.com/v1/pages/${encodeURIComponent(targetUpdateId)}`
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
              ...(card.playlist_id ? { PlaylistID: { rich_text: [{ text: { content: card.playlist_id } }] } } : {}),
              ...(card.notes ? { Notes: { rich_text: [{ text: { content: card.notes.slice(0, 2000) } }] } } : {}),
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
        if (typeof body.id !== 'string' || !NOTION_UUID_RE.test(body.id)) {
          throw new CreatorAnalyticsError(
            412,
            'notion_api_failed',
            'Notion API response missing valid page UUID',
          );
        }
        const liveCard = NotionTopicCardSchema.parse({ ...card, id: body.id });
        storeCard(liveCard);
        return liveCard;
      }

      storeCard(card);
      return card;
    },

    async transitionStage(cardId, event, episodeCode) {
      if (episodeCode !== undefined && !EPISODE_CODE_RE.test(episodeCode)) {
        throw new CreatorAnalyticsError(
          422,
          'invalid_episode_code',
          `Invalid episodeCode "${episodeCode}" (expected EP### format)`,
        );
      }

      const nextStage = mapLifecycleEventToStage(event);

      // In live mode, ALWAYS perform a stage-only PATCH (even for cached cards) so user edits in Notion are preserved
      if (!dryRun) {
        const { token } = requireLiveConfig();
        const safePageId = assertValidNotionId(cardId, 'pageId');
        const res = await fetchFn(`https://api.notion.com/v1/pages/${encodeURIComponent(safePageId)}`, {
          method: 'PATCH',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: notionHeaders(token),
          body: JSON.stringify({
            properties: {
              Stage: { select: { name: nextStage } },
              ...(episodeCode ? { EpisodeCode: { rich_text: [{ text: { content: episodeCode } }] } } : {}),
            },
          }),
        });
        if (!res.ok) {
          throw new CreatorAnalyticsError(
            412,
            'notion_api_failed',
            `Notion stage transition failed (HTTP ${res.status})`,
          );
        }
        const page = (await res.json()) as RawNotionPage;
        const hydrated = hydrateNotionPage(page, now().toISOString());
        if (!hydrated) {
          throw new CreatorAnalyticsError(
            412,
            'notion_api_failed',
            'Notion stage transition response missing valid page data',
          );
        }
        const updated = NotionTopicCardSchema.parse({
          ...hydrated,
          stage: nextStage,
          ...(episodeCode ? { episode_code: episodeCode } : {}),
        });
        storeCard(updated);
        return updated;
      }

      const existing = cards.get(cardId);
      if (!existing) {
        throw new CreatorAnalyticsError(404, 'notion_card_not_found', `Notion topic card not found: ${cardId}`);
      }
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
