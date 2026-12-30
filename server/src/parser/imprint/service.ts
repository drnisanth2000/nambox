// W2-D5: Compile-Once Imprint PDF Layout Recipe Service.
// - Stores learned recipes in canonical `records` / `record_versions` (`kind = 'parser_template'`,
//   `fields.subtype = 'imprint_pdf_recipe'`) under tenant RLS — zero new SQL migrations (`V2-25`).
// - Hard-blocks `Patient / Classified` / `vault` PDFs (`403 PhiLocalOnlyError`).
// - Runs strict C3 `checkLeak(..., { strict: true })` BEFORE any Codebook-redacted LLM compiler call
//   AND BEFORE persisting any recipe.
// - Validates every compiled recipe with Zod + ReDoS checks + fail-closed Arithmetic Linker on that exact PDF.
// - Self-healing drift demotion at `DRIFT_CONSECUTIVE_TRIGGER = 2`.
// - Strictly owner-clicked (`compileFromPdf`) — zero auto-trigger loops, zero silent writes.
import type { Sql } from 'postgres';
import type { ParsedInvoice } from '../../accounting/types.js';
import { checkLeak, type HitKind } from '../../ai/leak/leak.js';
import { PhiLocalOnlyError } from '../../ai/live/liveIntelligence.js';
import { type Json, uuidv7 } from '../../db/canonical.js';
import {
  changeRecord,
  createRecord,
  RecordConflict,
  type Actor,
} from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import { ParsedInvoiceSchema } from '../../finance/parserSlot.js';
import { isStoredRecordPhiOrProtected } from '../../stories/storyService.js';
import {
  DRIFT_CONSECUTIVE_TRIGGER,
  PARSER_TEMPLATE_KIND,
} from '../templateParser.js';
import {
  verifyImprintArithmetic,
  verifyImprintArithmeticAndAgreement,
} from './linker.js';
import { runImprintRecipe } from './runner.js';
import {
  IMPRINT_RECIPE_SUBTYPE,
  ImprintPdfRecipeSchema,
  type ImprintPdfRecipe,
} from './schema.js';

export type ImprintRecipeStatus = 'active' | 'demoted';

export interface StoredImprintRecipe {
  id: string;
  version_id: string;
  subtype: typeof IMPRINT_RECIPE_SUBTYPE;
  recipe_name: string;
  vendor_name: string;
  status: ImprintRecipeStatus;
  recipe: ImprintPdfRecipe;
  consecutive_overrides: number;
  last_override_reason: string | null;
  created_at: string;
  updated_at: string;
  demoted_at: string | null;
}

export class ImprintNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;
  constructor(message = 'Imprint recipe not found') {
    super(message);
    this.name = 'ImprintNotFoundError';
  }
}

export class ImprintValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ImprintValidationError';
  }
}

export class ImprintLeakBlockedError extends Error {
  readonly status = 422 as const;
  readonly code = 'leak_blocked' as const;
  readonly hits: readonly HitKind[];
  constructor(
    hits: readonly HitKind[],
    message = 'Imprint payload failed strict C3 PII leak check and was blocked.',
  ) {
    super(message);
    this.name = 'ImprintLeakBlockedError';
    this.hits = hits;
  }
}

export class ImprintLinkerError extends Error {
  readonly status = 422 as const;
  readonly code = 'arithmetic_linker_failed' as const;
  readonly failures: readonly string[];
  constructor(
    failures: readonly string[],
    message = 'Imprint Arithmetic Linker failed closed; recipe was not saved.',
  ) {
    super(message);
    this.name = 'ImprintLinkerError';
    this.failures = failures;
  }
}

export interface ImprintLlmCompileResult {
  recipe: unknown;
  transcription: ParsedInvoice;
}

export interface ImprintLlmCompiler {
  /**
   * Receives strictly Codebook-redacted PDF page text (already verified via C3 `checkLeak(..., { strict: true })`)
   * and returns a candidate declarative JSON recipe + invoice transcription.
   */
  compile(input: {
    redactedPagesText: readonly string[];
    vendorHint?: string;
  }): Promise<ImprintLlmCompileResult>;
}

export interface ImprintCompileInput {
  /** Raw extracted PDF pages text (in-memory only; never persisted or logged). */
  pdf_pages_text: string[];
  /** Codebook-redacted PDF pages text for LLM compilation (required when invoking LLM compiler). */
  redacted_pages_text?: string[];
  /** Optional owner-provided or pre-compiled candidate recipe + transcription (skips LLM when supplied). */
  candidate_recipe?: unknown;
  llm_transcription?: ParsedInvoice;
  vendor_hint?: string;
  /** Security flags — if PHI/patient/vault, hard-blocked with 403 PhiLocalOnlyError. */
  is_patient_or_classified?: boolean;
  sensitivity?: string;
  record_fields?: Record<string, unknown>;
  known_names?: string[];
  known_addresses?: string[];
}

export interface ImprintCompileResult {
  recipe: StoredImprintRecipe;
  parsed_invoice: ParsedInvoice;
  linker_checks: string[];
}

export interface ImprintParseResult {
  matched: boolean;
  recipe_id?: string;
  recipe_name?: string;
  invoice?: ParsedInvoice;
  reconciliation?: { passed: boolean; checks: string[] };
  execution_ms: number;
}

export interface ImprintRecipeStore {
  listRecipes(): Promise<StoredImprintRecipe[]>;
  getRecipe(id: string): Promise<StoredImprintRecipe | null>;
  saveRecipe(recipe: ImprintPdfRecipe, now: Date): Promise<StoredImprintRecipe>;
  updateRecipe(
    id: string,
    expectedVersionId: string,
    patch: {
      status?: ImprintRecipeStatus;
      consecutive_overrides?: number;
      last_override_reason?: string | null;
      demoted_at?: string | null;
    },
    now: Date,
  ): Promise<StoredImprintRecipe>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rowToStoredRecipe(row: {
  id: string;
  version_id: string;
  created_at: Date;
  updated_at: Date;
  fields: Record<string, unknown>;
}): StoredImprintRecipe | null {
  if (row.fields.subtype !== IMPRINT_RECIPE_SUBTYPE) return null;
  const parsed = ImprintPdfRecipeSchema.safeParse(row.fields.recipe);
  if (!parsed.success) return null;
  const status: ImprintRecipeStatus = row.fields.status === 'demoted' ? 'demoted' : 'active';
  const consecutiveOverrides =
    typeof row.fields.consecutive_overrides === 'number'
    && Number.isSafeInteger(row.fields.consecutive_overrides)
    && row.fields.consecutive_overrides >= 0
      ? row.fields.consecutive_overrides
      : 0;
  return {
    id: row.id,
    version_id: row.version_id,
    subtype: IMPRINT_RECIPE_SUBTYPE,
    recipe_name: parsed.data.recipe_name,
    vendor_name: parsed.data.vendor_fingerprint.vendor_name,
    status,
    recipe: parsed.data,
    consecutive_overrides: consecutiveOverrides,
    last_override_reason:
      typeof row.fields.last_override_reason === 'string' ? row.fields.last_override_reason : null,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    demoted_at: typeof row.fields.demoted_at === 'string' ? row.fields.demoted_at : null,
  };
}

/**
 * Canonical Postgres-backed store using `records` / `record_versions` (`kind = 'parser_template'`,
 * `fields.subtype = 'imprint_pdf_recipe'`) under tenant RLS — zero new tables or migrations.
 */
export function createPgImprintRecipeStore(sql: Sql, tenantId: string): ImprintRecipeStore {
  const ownerActor: Actor = { kind: 'owner', id: tenantId };
  return {
    async listRecipes(): Promise<StoredImprintRecipe[]> {
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<
          Array<{
            id: string;
            version_id: string;
            created_at: Date;
            updated_at: Date;
            fields: Record<string, unknown>;
          }>
        >`
          SELECT r.id, r.current_version_id AS version_id, r.created_at, rv.created_at AS updated_at, rv.fields
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id
          WHERE r.kind = ${PARSER_TEMPLATE_KIND}
            AND rv.trashed = false
            AND rv.fields->>'subtype' = ${IMPRINT_RECIPE_SUBTYPE}
          ORDER BY rv.created_at DESC, r.id DESC
        `;
        return rows
          .map((row) => rowToStoredRecipe(row))
          .filter((r): r is StoredImprintRecipe => r !== null);
      });
    },

    async getRecipe(id: string): Promise<StoredImprintRecipe | null> {
      if (!UUID_RE.test(id)) return null;
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<
          Array<{
            id: string;
            version_id: string;
            created_at: Date;
            updated_at: Date;
            fields: Record<string, unknown>;
          }>
        >`
          SELECT r.id, r.current_version_id AS version_id, r.created_at, rv.created_at AS updated_at, rv.fields
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id
          WHERE r.id = ${id}::uuid
            AND r.kind = ${PARSER_TEMPLATE_KIND}
            AND rv.trashed = false
            AND rv.fields->>'subtype' = ${IMPRINT_RECIPE_SUBTYPE}
          LIMIT 1
        `;
        return rows[0] ? rowToStoredRecipe(rows[0]) : null;
      });
    },

    async saveRecipe(recipe: ImprintPdfRecipe, now: Date): Promise<StoredImprintRecipe> {
      const fields: Record<string, Json> = {
        subtype: IMPRINT_RECIPE_SUBTYPE,
        title: recipe.recipe_name,
        vendor_name: recipe.vendor_fingerprint.vendor_name,
        status: 'active',
        consecutive_overrides: 0,
        last_override_reason: null,
        demoted_at: null,
        recipe: recipe as unknown as Json,
      };
      const created = await withTenant(sql, tenantId, (tx) =>
        createRecord(tx, tenantId, {
          kind: PARSER_TEMPLATE_KIND,
          actor: ownerActor,
          source: 'owner_edit',
          action: 'record.create',
          content: {
            fields,
            body: `Imprint PDF layout recipe: ${recipe.recipe_name}`,
            attachments: [],
            trashed: false,
          },
        }),
      );
      return {
        id: created.recordId,
        version_id: created.versionId,
        subtype: IMPRINT_RECIPE_SUBTYPE,
        recipe_name: recipe.recipe_name,
        vendor_name: recipe.vendor_fingerprint.vendor_name,
        status: 'active',
        recipe,
        consecutive_overrides: 0,
        last_override_reason: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        demoted_at: null,
      };
    },

    async updateRecipe(id, expectedVersionId, patch, now): Promise<StoredImprintRecipe> {
      if (!UUID_RE.test(id)) throw new ImprintNotFoundError();
      const existing = await this.getRecipe(id);
      if (!existing) throw new ImprintNotFoundError();
      if (existing.version_id !== expectedVersionId) {
        throw new RecordConflict(existing.version_id);
      }

      const nextStatus = patch.status ?? existing.status;
      const nextOverrides = patch.consecutive_overrides ?? existing.consecutive_overrides;
      const nextReason =
        patch.last_override_reason !== undefined
          ? patch.last_override_reason
          : existing.last_override_reason;
      const nextDemotedAt =
        patch.demoted_at !== undefined ? patch.demoted_at : existing.demoted_at;

      const fields: Record<string, Json> = {
        subtype: IMPRINT_RECIPE_SUBTYPE,
        title: existing.recipe_name,
        vendor_name: existing.vendor_name,
        status: nextStatus,
        consecutive_overrides: nextOverrides,
        last_override_reason: nextReason,
        demoted_at: nextDemotedAt,
        recipe: existing.recipe as unknown as Json,
      };

      const changed = await withTenant(sql, tenantId, (tx) =>
        changeRecord(tx, tenantId, {
          recordId: existing.id,
          baseVersionId: expectedVersionId,
          actor: ownerActor,
          source: 'owner_edit',
          action: 'record.edit',
          content: {
            fields,
            body: `Imprint PDF layout recipe: ${existing.recipe_name}`,
            attachments: [],
            trashed: false,
          },
        }),
      );

      return {
        ...existing,
        version_id: changed.versionId,
        status: nextStatus,
        consecutive_overrides: nextOverrides,
        last_override_reason: nextReason,
        updated_at: now.toISOString(),
        demoted_at: nextDemotedAt,
      };
    },
  };
}

/**
 * In-memory ImprintRecipeStore for deterministic unit tests (matches canonical contract).
 */
export function createMemoryImprintRecipeStore(): ImprintRecipeStore {
  const items = new Map<string, StoredImprintRecipe>();
  return {
    async listRecipes(): Promise<StoredImprintRecipe[]> {
      return [...items.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    },
    async getRecipe(id: string): Promise<StoredImprintRecipe | null> {
      const found = items.get(id);
      return found ? { ...found, recipe: structuredClone(found.recipe) } : null;
    },
    async saveRecipe(recipe: ImprintPdfRecipe, now: Date): Promise<StoredImprintRecipe> {
      const id = uuidv7();
      const versionId = uuidv7();
      const stored: StoredImprintRecipe = {
        id,
        version_id: versionId,
        subtype: IMPRINT_RECIPE_SUBTYPE,
        recipe_name: recipe.recipe_name,
        vendor_name: recipe.vendor_fingerprint.vendor_name,
        status: 'active',
        recipe: structuredClone(recipe),
        consecutive_overrides: 0,
        last_override_reason: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        demoted_at: null,
      };
      items.set(id, stored);
      return { ...stored, recipe: structuredClone(stored.recipe) };
    },
    async updateRecipe(id, expectedVersionId, patch, now): Promise<StoredImprintRecipe> {
      const existing = items.get(id);
      if (!existing) throw new ImprintNotFoundError();
      if (existing.version_id !== expectedVersionId) {
        throw new RecordConflict(existing.version_id);
      }
      const updated: StoredImprintRecipe = {
        ...existing,
        version_id: uuidv7(),
        status: patch.status ?? existing.status,
        consecutive_overrides: patch.consecutive_overrides ?? existing.consecutive_overrides,
        last_override_reason:
          patch.last_override_reason !== undefined
            ? patch.last_override_reason
            : existing.last_override_reason,
        updated_at: now.toISOString(),
        demoted_at: patch.demoted_at !== undefined ? patch.demoted_at : existing.demoted_at,
      };
      items.set(id, updated);
      return { ...updated, recipe: structuredClone(updated.recipe) };
    },
  };
}

export interface ImprintRecipeServiceOptions {
  store?: ImprintRecipeStore;
  compiler?: ImprintLlmCompiler;
  now?: () => Date;
}

function assertNotPhiProtected(input: {
  is_patient_or_classified?: boolean;
  sensitivity?: string;
  record_fields?: Record<string, unknown>;
}): void {
  if (input.is_patient_or_classified === true) {
    throw new PhiLocalOnlyError(
      'Patient / Classified PDFs are hard-blocked from Imprint external LLM compilation.',
    );
  }
  const sens = (input.sensitivity ?? '').trim().toLowerCase();
  if (sens === 'vault' || sens === 'patient' || sens === 'classified' || sens === 'phi') {
    throw new PhiLocalOnlyError(
      'Vault / Patient / Classified / PHI PDFs are hard-blocked from Imprint external LLM compilation.',
    );
  }
  if (
    isStoredRecordPhiOrProtected({
      ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
      ...(input.record_fields !== undefined ? { fields: input.record_fields } : {}),
    })
  ) {
    throw new PhiLocalOnlyError(
      'PHI-protected records are hard-blocked from Imprint external LLM compilation.',
    );
  }
}

/**
 * Decodes common regex literal encodings (`\.`, `[.]`, `\x2e`, `\u002e`, `\u{2e}`, etc.)
 * across a JSON value so encoded email/PII literals like `billing@example\.test`,
 * `billing@example[.]test`, or `billing@example\x2etest` cannot bypass the strict C3 PII leak check.
 */
function unescapeRegexLiteralsForLeakCheck(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, hex: string) => {
        const cp = parseInt(hex, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/\\([.\-_@+])/g, '$1')
      .replace(/\[([.\-_@+])\]/g, '$1');
  }
  if (Array.isArray(value)) {
    return value.map(unescapeRegexLiteralsForLeakCheck);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unescapeRegexLiteralsForLeakCheck(v);
    }
    return out;
  }
  return value;
}

export class ImprintRecipeService {
  private readonly store: ImprintRecipeStore;
  private readonly compiler: ImprintLlmCompiler | undefined;
  private readonly now: () => Date;

  constructor(options: ImprintRecipeServiceOptions = {}) {
    this.store = options.store ?? createMemoryImprintRecipeStore();
    this.compiler = options.compiler;
    this.now = options.now ?? (() => new Date());
  }

  async listRecipes(): Promise<StoredImprintRecipe[]> {
    return this.store.listRecipes();
  }

  async getRecipe(id: string): Promise<StoredImprintRecipe | null> {
    return this.store.getRecipe(id);
  }

  /**
   * Owner-triggered compile-once pipeline (`POST /api/v1/finance/imprint/compile`):
   * 1. Hard-blocks Patient/Classified/Vault PDFs (`403`).
   * 2. If calling LLM compiler, runs strict C3 `checkLeak(..., { strict: true })` on the redacted
   *    text BEFORE the LLM call (fail-closed).
   * 3. Validates emitted declarative JSON recipe via Zod + ReDoS checks (zero eval/exec).
   * 4. Re-parses THAT EXACT PDF in pure TS using the candidate recipe.
   * 5. Runs fail-closed Arithmetic Linker verifying 0-paise tolerance + exact agreement on
   *    `invoice_number`, `invoice_date`, and `buyer_gstin`.
   * 6. Runs strict C3 `checkLeak(..., { strict: true })` on the recipe JSON BEFORE saving.
   * 7. Persists in canonical `records` (`kind = 'parser_template'`, `subtype = 'imprint_pdf_recipe'`).
   */
  async compileFromPdf(input: ImprintCompileInput): Promise<ImprintCompileResult> {
    assertNotPhiProtected(input);

    if (!Array.isArray(input.pdf_pages_text) || input.pdf_pages_text.length === 0) {
      throw new ImprintValidationError('pdf_pages_text must be a non-empty array of extracted page strings');
    }

    let rawRecipe: unknown = input.candidate_recipe;
    let llmTranscription: ParsedInvoice | undefined = input.llm_transcription;

    if (!rawRecipe || !llmTranscription) {
      if (!this.compiler) {
        throw new ImprintValidationError(
          'Either candidate_recipe + llm_transcription or a configured Imprint LLM compiler is required',
        );
      }
      if (!Array.isArray(input.redacted_pages_text) || input.redacted_pages_text.length === 0) {
        throw new ImprintValidationError(
          'Codebook-redacted redacted_pages_text is required before calling the Imprint LLM compiler',
        );
      }

      // Strict C3 check BEFORE any LLM compiler call (fail-closed).
      const preLlmLeak = checkLeak(
        { pages: input.redacted_pages_text, vendor_hint: input.vendor_hint ?? '' },
        {
          strict: true,
          names: input.known_names ?? [],
          addresses: input.known_addresses ?? [],
        },
      );
      if (!preLlmLeak.ok) {
        throw new ImprintLeakBlockedError(
          preLlmLeak.hits,
          'Redacted PDF text failed strict C3 PII leak check before LLM compilation.',
        );
      }

      const compiled = await this.compiler.compile({
        redactedPagesText: input.redacted_pages_text,
        ...(input.vendor_hint ? { vendorHint: input.vendor_hint } : {}),
      });
      rawRecipe = compiled.recipe;
      llmTranscription = compiled.transcription;
    }

    const parsedRecipe = ImprintPdfRecipeSchema.safeParse(rawRecipe);
    if (!parsedRecipe.success) {
      const firstIssue = parsedRecipe.error.issues[0];
      throw new ImprintValidationError(
        `Invalid Imprint PDF recipe: ${firstIssue?.message ?? 'schema validation failed'}`,
      );
    }
    const recipe = parsedRecipe.data;

    const parsedTranscription = ParsedInvoiceSchema.safeParse(llmTranscription);
    if (!parsedTranscription.success) {
      const firstIssue = parsedTranscription.error.issues[0];
      throw new ImprintValidationError(
        `Invalid llm_transcription invoice payload: ${firstIssue?.message ?? 'schema validation failed'}`,
      );
    }
    const validatedTranscription = parsedTranscription.data as ParsedInvoice;

    // Re-parse THAT exact PDF in pure TS using the candidate recipe.
    const pureTsResult = runImprintRecipe(recipe, input.pdf_pages_text);
    if (!pureTsResult.matched || !pureTsResult.invoice) {
      throw new ImprintLinkerError(
        pureTsResult.missing_fields.length > 0
          ? pureTsResult.missing_fields.map((f) => `recipe_missing:${f}`)
          : ['recipe_failed_to_parse_source_pdf'],
        'Candidate Imprint recipe could not re-parse the source PDF.',
      );
    }

    // Fail-closed Arithmetic Linker + exact field agreement check.
    const linker = verifyImprintArithmeticAndAgreement(validatedTranscription, pureTsResult.invoice);
    if (!linker.ok) {
      throw new ImprintLinkerError(linker.failures);
    }

    // Strict C3 PII leak check on BOTH raw recipe JSON and regex-unescaped literals BEFORE persistence
    // (blocks escaped domain-dot bypasses like `alice@example\.com`).
    const leakCtx = {
      strict: true,
      names: input.known_names ?? [],
      addresses: input.known_addresses ?? [],
    };
    const recipeLeak = checkLeak(recipe, leakCtx);
    if (!recipeLeak.ok) {
      throw new ImprintLeakBlockedError(
        recipeLeak.hits,
        'Compiled Imprint recipe failed strict C3 PII leak check and was not saved.',
      );
    }
    const unescapedLeak = checkLeak(unescapeRegexLiteralsForLeakCheck(recipe), leakCtx);
    if (!unescapedLeak.ok) {
      throw new ImprintLeakBlockedError(
        unescapedLeak.hits,
        'Compiled Imprint recipe failed strict C3 PII leak check (escaped regex literal) and was not saved.',
      );
    }

    const saved = await this.store.saveRecipe(recipe, this.now());
    return {
      recipe: saved,
      parsed_invoice: pureTsResult.invoice,
      linker_checks: linker.checks,
    };
  }

  /**
   * Pure-TS zero-cost runtime parser (`POST /api/v1/finance/imprint/parse`).
   * Iterates active recipes, runs pure-TS extraction, and verifies exact integer-paise arithmetic.
   */
  async parsePdf(pdfPagesText: readonly string[]): Promise<ImprintParseResult> {
    const started = performance.now();
    if (!Array.isArray(pdfPagesText) || pdfPagesText.length === 0) {
      throw new ImprintValidationError('pdf_pages_text must be a non-empty array of strings');
    }

    const recipes = await this.store.listRecipes();
    for (const stored of recipes) {
      if (stored.status !== 'active') continue;
      const run = runImprintRecipe(stored.recipe, pdfPagesText);
      if (!run.matched || !run.invoice) continue;
      const arith = verifyImprintArithmetic(run.invoice);
      if (!arith.ok) continue;
      return {
        matched: true,
        recipe_id: stored.id,
        recipe_name: stored.recipe_name,
        invoice: run.invoice,
        reconciliation: { passed: true, checks: arith.checks },
        execution_ms: performance.now() - started,
      };
    }

    return {
      matched: false,
      execution_ms: performance.now() - started,
    };
  }

  /**
   * Records an owner override on a recipe; automatically demotes to `status: 'demoted'`
   * once `consecutive_overrides >= DRIFT_CONSECUTIVE_TRIGGER` (2).
   */
  async recordOverride(
    id: string,
    opts: { reason?: string } = {},
  ): Promise<{ recipe: StoredImprintRecipe; demoted: boolean }> {
    const existing = await this.store.getRecipe(id);
    if (!existing) throw new ImprintNotFoundError();
    const nextOverrides = existing.consecutive_overrides + 1;
    const shouldDemote = nextOverrides >= DRIFT_CONSECUTIVE_TRIGGER;
    const now = this.now();
    const updated = await this.store.updateRecipe(
      id,
      existing.version_id,
      {
        consecutive_overrides: nextOverrides,
        last_override_reason: opts.reason?.trim().slice(0, 200) || 'owner_override',
        ...(shouldDemote
          ? { status: 'demoted', demoted_at: existing.demoted_at ?? now.toISOString() }
          : {}),
      },
      now,
    );
    return { recipe: updated, demoted: updated.status === 'demoted' };
  }

  /**
   * Explicit owner demotion (`POST /api/v1/finance/imprint/recipes/:id/demote`).
   */
  async demoteRecipe(id: string, reason = 'owner_demoted'): Promise<StoredImprintRecipe> {
    const existing = await this.store.getRecipe(id);
    if (!existing) throw new ImprintNotFoundError();
    const now = this.now();
    return this.store.updateRecipe(
      id,
      existing.version_id,
      {
        status: 'demoted',
        last_override_reason: reason.trim().slice(0, 200) || 'owner_demoted',
        demoted_at: existing.demoted_at ?? now.toISOString(),
      },
      now,
    );
  }
}
