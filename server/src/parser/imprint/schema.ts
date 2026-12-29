// W2-D5: Declarative Zod-validated JSON recipe schema for the compile-once Imprint PDF engine.
// ZERO eval / exec / new Function; strict ReDoS bounds on all regex rules.
import { z } from 'zod';

export const IMPRINT_RECIPE_SUBTYPE = 'imprint_pdf_recipe' as const;
export const MAX_RECIPE_REGEX_LENGTH = 240;
export const MAX_RECIPE_ANCHOR_LENGTH = 120;
export const MAX_RECIPE_MUST_CONTAIN = 10;

// Rejects classic catastrophic-backtracking constructs:
// - stacked quantifiers like `a++`, `a**`, `a{1,5}+`
// - backreferences `\1`..`\9`
// - lookbehind `(?<=` / `(?<!`
// - any group containing a quantifier or alternation (`|`) when that group or an enclosing group is quantified
const REPEATED_QUANTIFIER_RE = /[+*]{2,}|\{\d+(?:,\d*)?\}[+*]/;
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
 * Linear O(n) paren-stack scanner rejecting:
 * 1. Any group containing a quantifier (`+`, `*`, `?`, `{...}`) or alternation (`|`)
 *    when that group (or any enclosing group) is itself quantified (`+`, `*`, `{...}`).
 * 2. Adjacent quantified atoms in the same sequence (e.g. `a*a*a*b`, `\s*\s*x`, `\d+\d+`)
 *    which can cause polynomial/exponential backtracking on long inputs.
 * Respects `\` escapes and `[...]` char classes.
 */
function hasNestedQuantifierOrQuantifiedAlternation(pattern: string): boolean {
  const stack: Array<{
    hasQuantifier: boolean;
    hasAlternation: boolean;
    prevAtomQuantified: boolean;
  }> = [
    { hasQuantifier: false, hasAlternation: false, prevAtomQuantified: false },
  ];
  let inCharClass = false;
  let i = 0;

  const quantifierInfoAt = (idx: number): { len: number; variable: boolean; repeating: boolean } => {
    if (idx >= pattern.length) return { len: 0, variable: false, repeating: false };
    const ch = pattern[idx];
    if (ch === '+' || ch === '*') {
      const len = pattern[idx + 1] === '?' ? 2 : 1;
      return { len, variable: true, repeating: true };
    }
    if (ch === '?') {
      const len = pattern[idx + 1] === '?' ? 2 : 1;
      return { len, variable: true, repeating: false };
    }
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(idx));
      if (!m) return { len: 0, variable: false, repeating: false };
      const min = Number(m[1]);
      const hasComma = m[0].includes(',');
      const max = m[2] !== undefined && m[2] !== '' ? Number(m[2]) : undefined;
      const isFixed = !hasComma || (max !== undefined && max === min);
      return { len: m[0].length, variable: !isFixed, repeating: true };
    }
    return { len: 0, variable: false, repeating: false };
  };

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const nextIdx = i + 2;
      const q = quantifierInfoAt(nextIdx);
      const top = stack[stack.length - 1]!;
      if (q.len > 0) {
        if (q.variable) {
          if (top.prevAtomQuantified) return true;
          top.hasQuantifier = true;
          top.prevAtomQuantified = true;
        } else {
          top.prevAtomQuantified = false;
        }
        i = nextIdx + q.len;
      } else {
        top.prevAtomQuantified = false;
        i = nextIdx;
      }
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        const q = quantifierInfoAt(i + 1);
        const top = stack[stack.length - 1]!;
        if (q.len > 0) {
          if (q.variable) {
            if (top.prevAtomQuantified) return true;
            top.hasQuantifier = true;
            top.prevAtomQuantified = true;
          } else {
            top.prevAtomQuantified = false;
          }
          i = i + 1 + q.len;
          continue;
        }
        top.prevAtomQuantified = false;
      }
      i += 1;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, prevAtomQuantified: false });
      // Skip non-capturing/lookahead prefix `(?...` so `?` is not misread as a quantifier
      if (pattern[i + 1] === '?') {
        i += 2;
        if (pattern[i] === ':' || pattern[i] === '=' || pattern[i] === '!') {
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) {
        i += 1;
        continue;
      }
      const popped = stack.pop()!;
      const q = quantifierInfoAt(i + 1);
      if (q.repeating && (popped.hasQuantifier || popped.hasAlternation)) {
        return true;
      }
      const parent = stack[stack.length - 1]!;
      if (q.len > 0 && q.variable) {
        if (parent.prevAtomQuantified) return true;
        parent.hasQuantifier = true;
        parent.prevAtomQuantified = true;
      } else {
        parent.prevAtomQuantified = false;
      }
      if (popped.hasQuantifier) {
        parent.hasQuantifier = true;
      }
      if (popped.hasAlternation) {
        parent.hasAlternation = true;
      }
      i = i + 1 + q.len;
      continue;
    }
    if (ch === '|') {
      const top = stack[stack.length - 1]!;
      top.hasAlternation = true;
      top.prevAtomQuantified = false;
      i += 1;
      continue;
    }
    // Anchors reset adjacent-atom tracking
    if (ch === '^' || ch === '$') {
      stack[stack.length - 1]!.prevAtomQuantified = false;
      i += 1;
      continue;
    }
    const q = quantifierInfoAt(i + 1);
    const top = stack[stack.length - 1]!;
    if (q.len > 0) {
      if (q.variable) {
        if (top.prevAtomQuantified) return true;
        top.hasQuantifier = true;
        top.prevAtomQuantified = true;
      } else {
        top.prevAtomQuantified = false;
      }
      i = i + 1 + q.len;
    } else {
      top.prevAtomQuantified = false;
      i += 1;
    }
  }
  return false;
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
  if (REPEATED_QUANTIFIER_RE.test(pattern) || hasNestedQuantifierOrQuantifiedAlternation(pattern)) {
    throw new ImprintRegexUnsafeError(
      `${fieldName} contains nested quantifiers or quantified alternation (ReDoS risk)`,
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
