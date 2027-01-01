// V2-37 (Decision 86/96, V2-25): Privacy-First Hybrid Lexical (BM25/TF-IDF) + Semantic Search.
// - ZERO new external dependencies, ZERO new SQL tables/migrations, ZERO Docker image changes.
// - Hard privacy filter BEFORE corpus statistics (IDF) and BEFORE ranking:
//   strictly excludes `phi`, `vault`, `fields_enc IS NOT NULL`, `body_enc IS NOT NULL`,
//   `held`, `trashed`, `erased`, and internal system records in BOTH SQL WHERE and in-memory guard.
// - Clean `VectorBackend` interface ready for future `pgvector` drop-in once enabled.
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { withTenant } from '../db/tenant.js';
import { INTERNAL_RECORD_KINDS_PG, isInternalRecordKind } from '../records/internalKinds.js';

export const MAX_SEMANTIC_QUERY_CHARS = 500;
export const DEFAULT_SEMANTIC_LIMIT = 15;
export const MAX_SEMANTIC_LIMIT = 50;
export const MAX_CANDIDATE_RECORDS = 1_500;

export interface SearchableDocument {
  record_id: string;
  kind: string;
  title: string;
  body: string;
  workspaces: string[];
  tags: string[];
  occurred_at: string | null;
  sensitivity: string;
  has_encrypted_fields: boolean;
  has_encrypted_body: boolean;
  is_held: boolean;
  is_patient_classified?: boolean;
  trashed: boolean;
}

export interface VectorBackend {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Float32Array;
  cosineSimilarity(a: Float32Array, b: Float32Array): number;
}

export interface SemanticSearchSource {
  /**
   * Fetches privacy-eligible candidate documents for the tenant.
   * Implementations MUST exclude phi, vault, encrypted, held, trashed, and internal records
   * in the underlying query (Decision 86/96).
   */
  loadCandidates(opts: {
    workspace?: string;
    maxCandidates: number;
    queryTokens?: readonly string[];
    rawQuery?: string;
  }): Promise<SearchableDocument[]>;
}

export interface SemanticSearchQuery {
  query: string;
  workspace?: string;
  limit?: number;
}

export interface SemanticSearchHit {
  record_id: string;
  kind: string;
  title: string;
  workspaces: string[];
  tags: string[];
  occurred_at: string | null;
  score: number;
  lexical_score: number;
  semantic_score: number;
  match_reasons: string[];
  snippet: string;
}

export interface SemanticSearchResponse {
  query: string;
  workspace: string | null;
  backend: string;
  total_candidates: number;
  results: SemanticSearchHit[];
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'were',
  'will', 'with', 'your', 'our', 'you', 'we', 'my',
]);

/**
 * Hard privacy eligibility gate (Decision 86/96).
 * Executed BEFORE any tokenization, IDF calculation, vector embedding, or scoring.
 */
export function isSearchEligible(doc: SearchableDocument): boolean {
  if (doc.trashed) return false;
  if (doc.has_encrypted_fields || doc.has_encrypted_body) return false;
  if (doc.is_held) return false;
  if (doc.is_patient_classified) return false;
  if (isInternalRecordKind(doc.kind)) return false;
  const kindLower = doc.kind.trim().toLowerCase();
  if (kindLower === 'patient' || kindLower === 'vault' || kindLower === 'phi') return false;
  const sens = doc.sensitivity.trim().toLowerCase();
  if (sens === 'phi' || sens === 'vault') return false;
  return true;
}

function normalizeText(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .trim();
}

export function tokenizeForSearch(raw: string): string[] {
  const norm = normalizeText(raw);
  if (!norm) return [];
  const rawTokens = norm.split(/\s+/);
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (STOP_WORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Pure-TS deterministic hashed character n-gram + normalized token vector backend.
 * Zero external dependencies; implements `VectorBackend` so `pgvector` can be swapped in later.
 */
export class LocalHashedNgramVectorBackend implements VectorBackend {
  readonly name = 'local-hybrid-ngram-v1';
  readonly dimensions: number;

  constructor(dimensions = 256) {
    this.dimensions = Math.max(64, Math.min(1024, Math.floor(dimensions)));
  }

  embed(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    const tokens = tokenizeForSearch(text);
    if (tokens.length === 0) return vec;

    const addFeature = (feature: string, weight: number) => {
      const h1 = fnv1a32(feature, 0x811c9dc5);
      const h2 = fnv1a32(feature, 0x9e3779b1);
      const idx = h1 % this.dimensions;
      const sign = (h2 & 1) === 0 ? 1 : -1;
      vec[idx] = (vec[idx] ?? 0) + sign * weight;
    };

    for (const tok of tokens) {
      // Whole-token feature (highest weight)
      addFeature(`w:${tok}`, 2.0);
      // Prefix stem approximation for morphological variants (e.g. invoice / invoicing)
      if (tok.length >= 5) {
        addFeature(`p:${tok.slice(0, 5)}`, 1.0);
      }
      // Character 3-grams and 4-grams for fuzzy/semantic lexical overlap
      const padded = `^${tok}$`;
      for (let i = 0; i <= padded.length - 3; i += 1) {
        addFeature(`3:${padded.slice(i, i + 3)}`, 0.65);
      }
      for (let i = 0; i <= padded.length - 4; i += 1) {
        addFeature(`4:${padded.slice(i, i + 4)}`, 0.85);
      }
    }

    // L2-normalize so cosine similarity is a fast dot product
    let normSq = 0;
    for (let i = 0; i < vec.length; i += 1) {
      const v = vec[i]!;
      normSq += v * v;
    }
    if (normSq > 0) {
      const inv = 1 / Math.sqrt(normSq);
      for (let i = 0; i < vec.length; i += 1) {
        vec[i] = vec[i]! * inv;
      }
    }
    return vec;
  }

  cosineSimilarity(a: Float32Array, b: Float32Array): number {
    const len = Math.min(a.length, b.length);
    let dot = 0;
    for (let i = 0; i < len; i += 1) {
      dot += a[i]! * b[i]!;
    }
    // Clamp into [0, 1] for hybrid ranking
    return Math.max(0, Math.min(1, dot));
  }
}

function buildSnippet(doc: SearchableDocument, queryTokens: readonly string[]): string {
  const source = (doc.body || doc.title || '').replace(/\s+/g, ' ').trim();
  if (!source) return '';
  const maxLen = 180;
  if (source.length <= maxLen) return source;

  const lower = source.toLowerCase();
  let bestPos = -1;
  for (const tok of queryTokens) {
    const idx = lower.indexOf(tok);
    if (idx >= 0 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos <= 40) {
    return `${source.slice(0, maxLen - 3).trimEnd()}...`;
  }
  const start = Math.max(0, bestPos - 40);
  const end = Math.min(source.length, start + maxLen - 6);
  return `...${source.slice(start, end).trim()}...`;
}

export interface HybridSemanticSearchOptions {
  source: SemanticSearchSource;
  backend?: VectorBackend;
  maxCandidates?: number;
}

export class HybridSemanticSearchService {
  private readonly source: SemanticSearchSource;
  private readonly backend: VectorBackend;
  private readonly maxCandidates: number;

  constructor(opts: HybridSemanticSearchOptions) {
    this.source = opts.source;
    this.backend = opts.backend ?? new LocalHashedNgramVectorBackend();
    this.maxCandidates = Math.max(1, Math.min(MAX_CANDIDATE_RECORDS, opts.maxCandidates ?? MAX_CANDIDATE_RECORDS));
  }

  async search(input: SemanticSearchQuery): Promise<SemanticSearchResponse> {
    const query = input.query.trim();
    if (!query) {
      throw new ApiError(422, 'invalid_params', 'query must not be empty');
    }
    if (query.length > MAX_SEMANTIC_QUERY_CHARS) {
      throw new ApiError(422, 'invalid_params', `query must be ${MAX_SEMANTIC_QUERY_CHARS} characters or fewer`);
    }
    const limit = Math.max(1, Math.min(MAX_SEMANTIC_LIMIT, Math.floor(input.limit ?? DEFAULT_SEMANTIC_LIMIT)));
    const workspace = input.workspace?.trim() || undefined;

    const queryTokens = tokenizeForSearch(query);
    const queryNorm = normalizeText(query);
    const queryVec = this.backend.embed(query);

    const rawCandidates = await this.source.loadCandidates({
      ...(workspace ? { workspace } : {}),
      maxCandidates: this.maxCandidates,
      queryTokens,
      rawQuery: query,
    });

    // Defense-in-depth hard privacy filter BEFORE any tokenization, IDF, or scoring (Decision 86/96).
    const candidates = rawCandidates.filter((doc) => {
      if (!isSearchEligible(doc)) return false;
      if (workspace) {
        const wsLower = workspace.toLowerCase();
        if (!doc.workspaces.some((w) => w.toLowerCase() === wsLower)) return false;
      }
      return true;
    });

    if (candidates.length === 0) {
      return {
        query,
        workspace: workspace ?? null,
        backend: this.backend.name,
        total_candidates: 0,
        results: [],
      };
    }

    // Prepare per-document token frequency maps & corpus IDF over privacy-filtered candidates ONLY.
    const docData = candidates.map((doc) => {
      const titleTokens = tokenizeForSearch(doc.title);
      const tagTokens = tokenizeForSearch(`${doc.tags.join(' ')} ${doc.workspaces.join(' ')}`);
      const bodyTokens = tokenizeForSearch(doc.body);
      const tf = new Map<string, number>();
      // Weighted term frequencies: title 2.0, tags/workspaces 1.5, body 1.0
      for (const t of titleTokens) tf.set(t, (tf.get(t) ?? 0) + 2.0);
      for (const t of tagTokens) tf.set(t, (tf.get(t) ?? 0) + 1.5);
      for (const t of bodyTokens) tf.set(t, (tf.get(t) ?? 0) + 1.0);
      const docLen = titleTokens.length * 2 + tagTokens.length * 1.5 + bodyTokens.length;
      return {
        doc,
        tf,
        docLen,
        titleLower: normalizeText(doc.title),
        tagsLower: doc.tags.map((t) => t.toLowerCase()),
        wsLower: doc.workspaces.map((w) => w.toLowerCase()),
      };
    });

    const N = docData.length;
    const avgDocLen = Math.max(1, docData.reduce((sum, d) => sum + d.docLen, 0) / N);
    const df = new Map<string, number>();
    for (const d of docData) {
      for (const term of d.tf.keys()) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }

    const k1 = 1.2;
    const b = 0.75;
    const uniqueQueryTokens = [...new Set(queryTokens)];
    const hits: SemanticSearchHit[] = [];

    for (const item of docData) {
      let bm25 = 0;
      const matchedTerms: string[] = [];
      for (const qTok of uniqueQueryTokens) {
        const freq = item.tf.get(qTok) ?? 0;
        if (freq <= 0) continue;
        matchedTerms.push(qTok);
        const docFreq = df.get(qTok) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + k1 * (1 - b + b * (item.docLen / avgDocLen));
        bm25 += idf * ((freq * (k1 + 1)) / Math.max(0.0001, denom));
      }

      const lexicalScore = bm25 > 0 ? bm25 / (bm25 + 1.5) : 0;
      const docTextForVec = `${item.doc.title} ${item.doc.tags.join(' ')} ${item.doc.workspaces.join(' ')} ${item.doc.body.slice(0, 4000)}`;
      const docVec = this.backend.embed(docTextForVec);
      const semanticScore = this.backend.cosineSimilarity(queryVec, docVec);

      const matchReasons: string[] = [];
      let exactBoost = 0;
      if (queryNorm.length >= 2 && item.titleLower.includes(queryNorm)) {
        matchReasons.push('title_match');
        exactBoost += 0.15;
      }
      if (uniqueQueryTokens.some((t) => item.tagsLower.includes(t) || item.wsLower.includes(t))) {
        matchReasons.push('tag_or_workspace_match');
        exactBoost += 0.08;
      }
      if (matchedTerms.length > 0) {
        matchReasons.push(`lexical:${matchedTerms.slice(0, 3).join(',')}`);
      }
      if (semanticScore >= 0.18) {
        matchReasons.push('semantic_similarity');
      }

      const combined = Math.min(1, 0.55 * lexicalScore + 0.45 * semanticScore + exactBoost);
      // Require meaningful relevance so unrelated noise is excluded
      if (combined < 0.08 && matchedTerms.length === 0) continue;

      hits.push({
        record_id: item.doc.record_id,
        kind: item.doc.kind,
        title: item.doc.title,
        workspaces: item.doc.workspaces,
        tags: item.doc.tags,
        occurred_at: item.doc.occurred_at,
        score: Number(combined.toFixed(4)),
        lexical_score: Number(lexicalScore.toFixed(4)),
        semantic_score: Number(semanticScore.toFixed(4)),
        match_reasons: matchReasons.length > 0 ? matchReasons : ['semantic_similarity'],
        snippet: buildSnippet(item.doc, uniqueQueryTokens),
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.occurred_at ?? '').localeCompare(a.occurred_at ?? '');
    });

    return {
      query,
      workspace: workspace ?? null,
      backend: this.backend.name,
      total_candidates: candidates.length,
      results: hits.slice(0, limit),
    };
  }
}

function escapeLikePattern(token: string): string {
  return `%${token.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
}

/**
 * Production Postgres source for hybrid semantic search.
 * Enforces Decision 86/96 hard privacy filters in the SQL WHERE clause BEFORE any rows leave Postgres,
 * and unions query-matching older rows with newest eligible rows so older exact matches beyond
 * `maxCandidates` are never missed.
 */
export function createPgSemanticSearchSource(sql: Sql, tenantId: string): SemanticSearchSource {
  return {
    async loadCandidates({ workspace, maxCandidates, queryTokens, rawQuery }) {
      const cap = Math.max(1, Math.min(MAX_CANDIDATE_RECORDS, maxCandidates));
      const trimmedRawQuery = (rawQuery ?? '').trim();
      const fullQueryPattern = trimmedRawQuery.length >= 2 ? escapeLikePattern(trimmedRawQuery) : null;
      const patterns = [...new Set((queryTokens ?? []).filter((t) => t.length >= 2))]
        .sort((a, b) => b.length - a.length)
        .slice(0, 6)
        .map(escapeLikePattern);

      return withTenant(sql, tenantId, async (tx) => {
        type PgCandidateRow = {
          id: string;
          kind: string;
          fields: Record<string, unknown>;
          body: string;
          workspaces: string[] | null;
          tags: string[] | null;
          occurred_at: Date | null;
          created_at: Date;
          sensitivity: string;
        };

        const wsClause = workspace
          ? tx`AND (
                EXISTS (
                  SELECT 1 FROM unnest(v.workspaces) ws
                   WHERE lower(btrim(ws)) = lower(btrim(${workspace}))
                )
                OR (
                  jsonb_typeof(v.fields->'workspaces') = 'array'
                  AND EXISTS (
                    SELECT 1 FROM jsonb_array_elements_text(v.fields->'workspaces') ws
                     WHERE lower(btrim(ws)) = lower(btrim(${workspace}))
                  )
                )
              )`
          : tx``;

        const rows = patterns.length > 0
          ? await tx<PgCandidateRow[]>`
              WITH eligible AS (
                SELECT r.id,
                       r.kind,
                       v.fields,
                       v.body,
                       v.workspaces,
                       v.tags,
                       v.occurred_at,
                       r.created_at,
                       v.sensitivity
                  FROM records r
                  JOIN record_versions v ON v.id = r.current_version_id
                 WHERE r.tenant_id = ${tenantId}
                   AND r.deleted_at IS NULL
                   AND v.trashed = false
                   AND v.erased_at IS NULL
                   AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
                   AND lower(coalesce(r.kind, '')) NOT IN ('patient', 'vault', 'phi')
                   AND lower(coalesce(v.record_kind, '')) NOT IN ('patient', 'vault', 'phi')
                   AND v.sensitivity NOT IN ('phi', 'vault')
                   AND v.fields_enc IS NULL
                   AND v.body_enc IS NULL
                   AND v.fields->'held' IS DISTINCT FROM 'true'::jsonb
                   AND NOT coalesce(jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '', false)
                   AND lower(btrim(coalesce(v.fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault')
                   AND lower(btrim(coalesce(v.fields->>'patient_classified', 'false'))) <> 'true'
                   AND lower(btrim(coalesce(v.fields->>'is_phi', 'false'))) <> 'true'
                   AND lower(btrim(coalesce(v.fields->>'telemetry_excluded', 'false'))) <> 'true'
                   AND lower(btrim(coalesce(v.fields->>'classified', 'false'))) <> 'true'
                   AND lower(btrim(coalesce(v.fields->>'patient_mode', 'false'))) <> 'true'
                   AND lower(btrim(coalesce(v.fields->>'is_patient', 'false'))) <> 'true'
                   ${wsClause}
              ),
              matched AS (
                SELECT *,
                       CASE
                         WHEN ${trimmedRawQuery} <> ''
                           AND lower(btrim(coalesce(
                             nullif(btrim(coalesce(fields->>'title', '')), ''),
                             nullif(btrim(coalesce(fields->>'subject', '')), ''),
                             nullif(btrim(coalesce(fields->>'drop_filename', '')), ''),
                             ''
                           ))) = lower(btrim(${trimmedRawQuery}))
                         THEN 0
                         WHEN ${fullQueryPattern}::text IS NOT NULL AND (
                           coalesce(fields->>'title', '') ILIKE ${fullQueryPattern}
                           OR coalesce(fields->>'subject', '') ILIKE ${fullQueryPattern}
                           OR coalesce(fields->>'drop_filename', '') ILIKE ${fullQueryPattern}
                           OR coalesce(body, '') ILIKE ${fullQueryPattern}
                         )
                         THEN 1
                         ELSE 2
                       END AS priority
                  FROM eligible
                 WHERE (
                   coalesce(fields->>'title', '')
                   || ' ' || coalesce(fields->>'subject', '')
                   || ' ' || coalesce(fields->>'drop_filename', '')
                   || ' ' || coalesce(fields->>'kept_summary', '')
                   || ' ' || coalesce(fields->>'summary', '')
                   || ' ' || coalesce(fields->>'ocr_text', '')
                   || ' ' || coalesce(fields->>'sender', '')
                   || ' ' || coalesce(fields->>'sender_name', '')
                   || ' ' || coalesce(array_to_string(tags, ' '), '')
                   || ' ' || coalesce(array_to_string(workspaces, ' '), '')
                   || ' ' || coalesce((fields->'tags')::text, '')
                   || ' ' || coalesce((fields->'workspaces')::text, '')
                   || ' ' || coalesce(body, '')
                 ) ILIKE ANY(${patterns}::text[])
                 ORDER BY priority ASC, coalesce(occurred_at, created_at) DESC
                 LIMIT ${cap}
              ),
              recent AS (
                SELECT *, 3 AS priority
                  FROM eligible
                 ORDER BY coalesce(occurred_at, created_at) DESC
                 LIMIT ${cap}
              ),
              combined AS (
                SELECT DISTINCT ON (id)
                       id, kind, fields, body, workspaces, tags, occurred_at, created_at, sensitivity, priority
                  FROM (
                    SELECT * FROM matched
                    UNION ALL
                    SELECT * FROM recent
                  ) u
                 ORDER BY id, priority ASC
              )
              SELECT id, kind, fields, body, workspaces, tags, occurred_at, created_at, sensitivity
                FROM combined
               ORDER BY priority ASC, coalesce(occurred_at, created_at) DESC
               LIMIT ${cap}`
          : await tx<PgCandidateRow[]>`
              SELECT r.id,
                     r.kind,
                     v.fields,
                     v.body,
                     v.workspaces,
                     v.tags,
                     v.occurred_at,
                     r.created_at,
                     v.sensitivity
                FROM records r
                JOIN record_versions v ON v.id = r.current_version_id
               WHERE r.tenant_id = ${tenantId}
                 AND r.deleted_at IS NULL
                 AND v.trashed = false
                 AND v.erased_at IS NULL
                 AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
                 AND lower(coalesce(r.kind, '')) NOT IN ('patient', 'vault', 'phi')
                 AND lower(coalesce(v.record_kind, '')) NOT IN ('patient', 'vault', 'phi')
                 AND v.sensitivity NOT IN ('phi', 'vault')
                 AND v.fields_enc IS NULL
                 AND v.body_enc IS NULL
                 AND v.fields->'held' IS DISTINCT FROM 'true'::jsonb
                 AND NOT coalesce(jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '', false)
                 AND lower(btrim(coalesce(v.fields->>'sensitivity', 'normal'))) NOT IN ('phi', 'vault')
                 AND lower(btrim(coalesce(v.fields->>'patient_classified', 'false'))) <> 'true'
                 AND lower(btrim(coalesce(v.fields->>'is_phi', 'false'))) <> 'true'
                 AND lower(btrim(coalesce(v.fields->>'telemetry_excluded', 'false'))) <> 'true'
                 AND lower(btrim(coalesce(v.fields->>'classified', 'false'))) <> 'true'
                 AND lower(btrim(coalesce(v.fields->>'patient_mode', 'false'))) <> 'true'
                 AND lower(btrim(coalesce(v.fields->>'is_patient', 'false'))) <> 'true'
                 ${wsClause}
               ORDER BY coalesce(v.occurred_at, r.created_at) DESC
               LIMIT ${cap}`;

        const flagIsTrue = (val: unknown): boolean =>
          val === true || (typeof val === 'string' && val.trim().toLowerCase() === 'true');

        return rows.map((row) => {
          const fields = row.fields ?? {};
          const title =
            (typeof fields.title === 'string' && fields.title.trim())
            || (typeof fields.subject === 'string' && fields.subject.trim())
            || (typeof fields.drop_filename === 'string' && fields.drop_filename.trim())
            || `Untitled ${row.kind}`;
          const wsList = Array.isArray(row.workspaces) && row.workspaces.length > 0
            ? row.workspaces
            : Array.isArray(fields.workspaces)
              ? fields.workspaces.filter((w): w is string => typeof w === 'string')
              : [];
          const tagList = Array.isArray(row.tags) && row.tags.length > 0
            ? row.tags
            : Array.isArray(fields.tags)
              ? fields.tags.filter((t): t is string => typeof t === 'string')
              : [];
          const bodyParts = [
            row.body ?? '',
            typeof fields.kept_summary === 'string' ? fields.kept_summary : '',
            typeof fields.ocr_text === 'string' ? fields.ocr_text : '',
            typeof fields.sender_name === 'string' ? fields.sender_name : '',
          ].filter(Boolean);
          const isHeld =
            fields.held === true
            || (typeof fields.held === 'string' && fields.held.trim().length > 0);
          const isPatientClassified =
            flagIsTrue(fields.patient_classified)
            || flagIsTrue(fields.is_phi)
            || flagIsTrue(fields.telemetry_excluded)
            || flagIsTrue(fields.classified)
            || flagIsTrue(fields.patient_mode)
            || flagIsTrue(fields.is_patient);
          return {
            record_id: row.id,
            kind: row.kind,
            title,
            body: bodyParts.join('\n'),
            workspaces: wsList,
            tags: tagList,
            occurred_at: (row.occurred_at ?? row.created_at).toISOString(),
            sensitivity: row.sensitivity,
            has_encrypted_fields: false,
            has_encrypted_body: false,
            is_held: isHeld,
            is_patient_classified: isPatientClassified,
            trashed: false,
          };
        });
      });
    },
  };
}

/** In-memory source for unit and HTTP tests. */
export function createMemorySemanticSearchSource(
  docs: readonly SearchableDocument[],
): SemanticSearchSource {
  return {
    async loadCandidates({ maxCandidates }) {
      return docs.slice(0, maxCandidates);
    },
  };
}
