// W2-D5: Declarative Zod-validated JSON recipe schema for the compile-once Imprint PDF engine.
// ZERO eval / exec / new Function; strict ReDoS bounds on all regex rules.
import { z } from 'zod';

export const IMPRINT_RECIPE_SUBTYPE = 'imprint_pdf_recipe' as const;
export const MAX_RECIPE_REGEX_LENGTH = 240;
export const MAX_RECIPE_ANCHOR_LENGTH = 120;
export const MAX_RECIPE_MUST_CONTAIN = 10;

// Rejects classic catastrophic-backtracking constructs:
// - nested quantifiers like `(a+)+`, `(a*)*`, `(a+)*`, `(a{1,5})+`, `(.+?)+`
// - backreferences `\1`..`\9`
// - lookbehind `(?<=` / `(?<!`
const NESTED_QUANTIFIER_RE = /\([^()]*[+*?\}][^()]*\)[+*{]/;
const REPEATED_QUANTIFIER_RE = /[+*]{2,}|\{\d+,\d*\}[+*]/;
const BACKREFERENCE_RE = /\\[1-9]/;
const LOOKBEHIND_RE = /\(\?<[=!]/;

export class ImprintRegexUnsafeError extends Error {
  readonly code = 'unsafe_regex' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ImprintRegexUnsafeError';
  }
}

/**
 * Validates that a declarative regex pattern is bounded, syntactically valid,
 * and free of common ReDoS / catastrophic backtracking patterns.
 */
export function assertSafeImprintRegex(pattern: string, fieldName = 'pattern'): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new ImprintRegexUnsafeError(`${fieldName} must be a non-empty regex string`);
  }
  if (pattern.length > MAX_RECIPE_REGEX_LENGTH) {
    throw new ImprintRegexUnsafeError(
      `${fieldName} exceeds maximum regex length (${MAX_RECIPE_REGEX_LENGTH} chars)`,
    );
  }
  if (/[\u0000]/.test(pattern)) {
    throw new ImprintRegexUnsafeError(`${fieldName} contains NUL byte`);
  }
  if (NESTED_QUANTIFIER_RE.test(pattern) || REPEATED_QUANTIFIER_RE.test(pattern)) {
    throw new ImprintRegexUnsafeError(
      `${fieldName} contains nested or stacked quantifiers (ReDoS risk)`,
    );
  }
  if (BACKREFERENCE_RE.test(pattern)) {
    throw new ImprintRegexUnsafeError(`${fieldName} must not use regex backreferences`);
  }
  if (LOOKBEHIND_RE.test(pattern)) {
    throw new ImprintRegexUnsafeError(`${fieldName} must not use lookbehind assertions`);
  }
  // Limit alternations to prevent exponential branching
  const pipeCount = (pattern.match(/\|/g) ?? []).length;
  if (pipeCount > 8) {
    throw new ImprintRegexUnsafeError(`${fieldName} has too many alternations (max 8)`);
  }
  try {
    return new RegExp(pattern, 'im');
  } catch {
    throw new ImprintRegexUnsafeError(`${fieldName} is not a valid regular expression`);
  }
}

const SafeRegexStringSchema = z
  .string()
  .min(1)
  .max(MAX_RECIPE_REGEX_LENGTH)
  .superRefine((val, ctx) => {
    try {
      assertSafeImprintRegex(val);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Unsafe regex pattern',
      });
    }
  });

export const ImprintFieldRuleSchema = z
  .object({
    mode: z.enum(['regex', 'prefix']),
    pattern: z.string().min(1).max(MAX_RECIPE_REGEX_LENGTH),
    /** Capture group index when mode === 'regex' (defaults to 1). */
    group: z.number().int().min(1).max(10).optional(),
    /** Optional 0-based page index hint. */
    page_hint: z.number().int().min(0).max(199).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.mode === 'regex') {
      try {
        assertSafeImprintRegex(rule.pattern, 'field_rule.pattern');
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pattern'],
          message: err instanceof Error ? err.message : 'Unsafe regex pattern',
        });
      }
    }
  });

export type ImprintFieldRule = z.infer<typeof ImprintFieldRuleSchema>;

export const ImprintLineItemsRuleSchema = z.object({
  start_anchor: z.string().min(1).max(MAX_RECIPE_ANCHOR_LENGTH),
  end_anchor: z.string().min(1).max(MAX_RECIPE_ANCHOR_LENGTH).optional(),
  row_regex: SafeRegexStringSchema,
  columns: z.object({
    description: z.number().int().min(1).max(12),
    hsn_sac: z.number().int().min(1).max(12).optional(),
    quantity: z.number().int().min(1).max(12),
    unit_price: z.number().int().min(1).max(12),
    discount: z.number().int().min(1).max(12).optional(),
    line_net: z.number().int().min(1).max(12),
    tax_rate: z.number().int().min(1).max(12).optional(),
  }),
});

export type ImprintLineItemsRule = z.infer<typeof ImprintLineItemsRuleSchema>;

export const ImprintPdfRecipeSchema = z.object({
  schema_version: z.literal(1),
  /** Human-readable layout label (e.g. "Northwind Supplies Tax Invoice"). */
  recipe_name: z.string().min(2).max(80),
  currency: z.literal('INR').default('INR'),
  vendor_fingerprint: z.object({
    vendor_name: z.string().min(2).max(120),
    vendor_gstin_pattern: SafeRegexStringSchema.optional(),
    must_contain: z
      .array(z.string().min(2).max(MAX_RECIPE_ANCHOR_LENGTH))
      .min(1)
      .max(MAX_RECIPE_MUST_CONTAIN),
    must_not_contain: z
      .array(z.string().min(2).max(MAX_RECIPE_ANCHOR_LENGTH))
      .max(MAX_RECIPE_MUST_CONTAIN)
      .optional(),
  }),
  field_extractors: z.object({
    invoice_number: ImprintFieldRuleSchema,
    invoice_date: ImprintFieldRuleSchema,
    buyer_gstin: ImprintFieldRuleSchema.optional(),
    vendor_gstin: ImprintFieldRuleSchema.optional(),
    po_number: ImprintFieldRuleSchema.optional(),
    subtotal: ImprintFieldRuleSchema,
    cgst: ImprintFieldRuleSchema.optional(),
    sgst: ImprintFieldRuleSchema.optional(),
    igst: ImprintFieldRuleSchema.optional(),
    total_tax: ImprintFieldRuleSchema,
    grand_total: ImprintFieldRuleSchema,
  }),
  line_items_rule: ImprintLineItemsRuleSchema,
});

export type ImprintPdfRecipe = z.infer<typeof ImprintPdfRecipeSchema>;

export function parseImprintPdfRecipe(raw: unknown): ImprintPdfRecipe {
  return ImprintPdfRecipeSchema.parse(raw);
}
