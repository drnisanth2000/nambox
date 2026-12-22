// V2-12, V2-38: Pure-TypeScript online Multinomial Naive Bayes classifier
// with bounded vocabulary and deterministic pruning. Zero external ML dependencies.
import type { MailChoice } from '../../../web/src/api/contract.js';
import {
  isValidStructuralToken,
  toFeatureTokens,
  type StructuralFeatures,
} from './features.js';

export const DEFAULT_MAX_VOCAB_SIZE = 512;
export const DEFAULT_MAX_CLASSES = 64;
const LAPLACE_ALPHA = 1.0;
const ALLOWED_ACTIONS = new Set(['keep', 'archive', 'reply', 'trash']);

export interface ClassifierPrediction {
  choice: MailChoice;
  confidence: number;
  margin: number;
  matchedFeatures: number;
}

export interface TokenEntry {
  counts: Record<string, number>;
  total: number;
  lastSeq: number;
}

export interface ModelWeightsSnapshot {
  schema_version: 1;
  max_vocab_size: number;
  max_classes: number;
  total_examples: number;
  step_seq: number;
  class_counts: Record<string, number>;
  class_token_totals: Record<string, number>;
  vocab: Record<string, TokenEntry>;
  updated_at: string;
}

export interface StructuralClassifierOptions {
  maxVocabSize?: number;
  maxClasses?: number;
}

/** Canonicalizes a MailChoice into a collision-free JSON class key. */
export function choiceToLabelKey(choice: MailChoice): string {
  const action = choice.action ?? null;
  const tags = [...new Set(choice.tags.map((t) => t.trim()).filter(Boolean))].sort();
  return JSON.stringify([action, tags]);
}

/** Parses a canonical JSON class key back into a MailChoice (with legacy fallback). */
export function labelKeyToChoice(key: string): MailChoice {
  if (key.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && parsed.length === 2 && Array.isArray(parsed[1])) {
        const rawAction = typeof parsed[0] === 'string' ? parsed[0] : 'null';
        const action = ALLOWED_ACTIONS.has(rawAction)
          ? (rawAction as MailChoice['action'])
          : null;
        const tags = [...new Set(parsed[1].filter((t): t is string => typeof t === 'string' && t.length > 0))].sort();
        return { tags, action };
      }
    } catch {
      return { tags: [], action: null };
    }
  }
  const sep = key.indexOf('::');
  if (sep < 0) return { tags: [], action: null };
  const rawAction = key.slice(0, sep);
  const rawTags = key.slice(sep + 2);
  const action = ALLOWED_ACTIONS.has(rawAction)
    ? (rawAction as MailChoice['action'])
    : null;
  const tags = rawTags ? rawTags.split(',').filter(Boolean).sort() : [];
  return { tags, action };
}

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** Validates that a snapshot contains strictly structural tokens, valid class keys, and finite non-negative counts. */
export function auditModelWeightsSnapshot(snapshot: ModelWeightsSnapshot): { ok: true } | { ok: false; invalidTokens: string[] } {
  const invalidTokens: string[] = [];
  if (!isNonNegativeFinite(snapshot.total_examples) || !isNonNegativeFinite(snapshot.step_seq)) {
    invalidTokens.push('metadata:counters');
  }
  for (const [cls, cnt] of Object.entries(snapshot.class_counts)) {
    if (!cls || cls.length > 512 || !isNonNegativeFinite(cnt)) {
      invalidTokens.push(`class_count:${cls}`);
    }
  }
  for (const [cls, cnt] of Object.entries(snapshot.class_token_totals)) {
    if (!cls || cls.length > 512 || !isNonNegativeFinite(cnt)) {
      invalidTokens.push(`class_total:${cls}`);
    }
  }
  for (const [token, entry] of Object.entries(snapshot.vocab)) {
    if (!isValidStructuralToken(token)) {
      invalidTokens.push(token);
      continue;
    }
    if (!entry || typeof entry !== 'object' || !isNonNegativeFinite(entry.total) || !isNonNegativeFinite(entry.lastSeq)) {
      invalidTokens.push(`entry:${token}`);
      continue;
    }
    for (const [lbl, cnt] of Object.entries(entry.counts ?? {})) {
      if (!lbl || lbl.length > 512 || !isNonNegativeFinite(cnt)) {
        invalidTokens.push(`count:${token}`);
      }
    }
  }
  return invalidTokens.length === 0 ? { ok: true } : { ok: false, invalidTokens };
}

export class StructuralClassifier {
  private readonly maxVocabSize: number;
  private readonly maxClasses: number;
  private totalExamples = 0;
  private stepSeq = 0;
  private classCounts = new Map<string, number>();
  private classTokenTotals = new Map<string, number>();
  private vocab = new Map<string, { counts: Map<string, number>; total: number; lastSeq: number }>();
  private updatedAt = new Date(0).toISOString();

  constructor(opts: StructuralClassifierOptions = {}) {
    const maxVocab = opts.maxVocabSize ?? DEFAULT_MAX_VOCAB_SIZE;
    const maxClasses = opts.maxClasses ?? DEFAULT_MAX_CLASSES;
    if (!Number.isInteger(maxVocab) || maxVocab < 9) {
      throw new RangeError('maxVocabSize must be an integer >= 9');
    }
    if (!Number.isInteger(maxClasses) || maxClasses < 2) {
      throw new RangeError('maxClasses must be an integer >= 2');
    }
    this.maxVocabSize = maxVocab;
    this.maxClasses = maxClasses;
  }

  get vocabSize(): number {
    return this.vocab.size;
  }

  get exampleCount(): number {
    return this.totalExamples;
  }

  get classCount(): number {
    return this.classCounts.size;
  }

  /** Updates online weights using strictly allowlisted structural features only. */
  train(features: StructuralFeatures, choice: MailChoice, nowIso = new Date().toISOString()): void {
    const tokens = toFeatureTokens(features);
    for (const token of tokens) {
      if (!isValidStructuralToken(token)) {
        throw new TypeError(`Refusing non-structural token in Local ML weights: ${token}`);
      }
    }

    const label = choiceToLabelKey(choice);
    if (!this.classCounts.has(label) && this.classCounts.size >= this.maxClasses) {
      this.evictOneClass();
    }

    this.stepSeq += 1;
    this.totalExamples += 1;
    this.updatedAt = nowIso;

    this.classCounts.set(label, (this.classCounts.get(label) ?? 0) + 1);
    this.classTokenTotals.set(label, (this.classTokenTotals.get(label) ?? 0) + tokens.length);

    for (const token of tokens) {
      let entry = this.vocab.get(token);
      if (!entry) {
        entry = { counts: new Map<string, number>(), total: 0, lastSeq: this.stepSeq };
        this.vocab.set(token, entry);
      }
      entry.counts.set(label, (entry.counts.get(label) ?? 0) + 1);
      entry.total += 1;
      entry.lastSeq = this.stepSeq;
    }

    this.pruneVocab();
  }

  /** Predicts the top MailChoice and calibrated softmax confidence in [0, 1]. */
  predict(features: StructuralFeatures): ClassifierPrediction | null {
    if (this.totalExamples === 0 || this.classCounts.size === 0) return null;
    const tokens = toFeatureTokens(features);
    const vocabSize = Math.max(1, this.vocab.size);
    let matchedFeatures = 0;
    for (const token of tokens) {
      if (this.vocab.has(token)) matchedFeatures += 1;
    }
    if (matchedFeatures === 0) return null;

    const scores: Array<{ label: string; logProb: number }> = [];
    for (const [label, classCount] of this.classCounts.entries()) {
      const prior = Math.log((classCount + LAPLACE_ALPHA) / (this.totalExamples + LAPLACE_ALPHA * this.classCounts.size));
      const denom = (this.classTokenTotals.get(label) ?? 0) + LAPLACE_ALPHA * vocabSize;
      let logProb = prior;
      for (const token of tokens) {
        const count = this.vocab.get(token)?.counts.get(label) ?? 0;
        logProb += Math.log((count + LAPLACE_ALPHA) / denom);
      }
      scores.push({ label, logProb });
    }

    scores.sort((a, b) => (b.logProb - a.logProb) || a.label.localeCompare(b.label));
    const maxLog = scores[0]!.logProb;
    const exps = scores.map((s) => Math.exp(s.logProb - maxLog));
    const sumExp = exps.reduce((acc, v) => acc + v, 0);
    const topProb = sumExp > 0 ? exps[0]! / sumExp : 0;
    const secondProb = scores.length > 1 && sumExp > 0 ? exps[1]! / sumExp : 0;

    return {
      choice: labelKeyToChoice(scores[0]!.label),
      confidence: Math.min(1, Math.max(0, topProb)),
      margin: Math.min(1, Math.max(0, topProb - secondProb)),
      matchedFeatures,
    };
  }

  /** Serializes weights to a strictly structural JSON-safe snapshot. */
  toSnapshot(): ModelWeightsSnapshot {
    const class_counts: Record<string, number> = {};
    for (const k of [...this.classCounts.keys()].sort()) {
      class_counts[k] = this.classCounts.get(k)!;
    }
    const class_token_totals: Record<string, number> = {};
    for (const k of [...this.classTokenTotals.keys()].sort()) {
      class_token_totals[k] = this.classTokenTotals.get(k)!;
    }
    const vocab: Record<string, TokenEntry> = {};
    for (const token of [...this.vocab.keys()].sort()) {
      const entry = this.vocab.get(token)!;
      const counts: Record<string, number> = {};
      for (const c of [...entry.counts.keys()].sort()) {
        counts[c] = entry.counts.get(c)!;
      }
      vocab[token] = { counts, total: entry.total, lastSeq: entry.lastSeq };
    }
    const snap: ModelWeightsSnapshot = {
      schema_version: 1,
      max_vocab_size: this.maxVocabSize,
      max_classes: this.maxClasses,
      total_examples: this.totalExamples,
      step_seq: this.stepSeq,
      class_counts,
      class_token_totals,
      vocab,
      updated_at: this.updatedAt,
    };
    const audit = auditModelWeightsSnapshot(snap);
    if (!audit.ok) {
      throw new Error(`Invalid tokens found in Local ML snapshot: ${audit.invalidTokens.join(', ')}`);
    }
    return snap;
  }

  /** Restores a classifier from a validated structural-only snapshot. */
  static fromSnapshot(snapshot: ModelWeightsSnapshot): StructuralClassifier {
    const audit = auditModelWeightsSnapshot(snapshot);
    if (!audit.ok) {
      throw new Error(`Refusing to load non-structural tokens: ${audit.invalidTokens.join(', ')}`);
    }
    const clf = new StructuralClassifier({
      maxVocabSize: snapshot.max_vocab_size,
      maxClasses: snapshot.max_classes,
    });
    clf.totalExamples = Math.max(0, snapshot.total_examples);
    clf.stepSeq = Math.max(0, snapshot.step_seq);
    clf.updatedAt = snapshot.updated_at;
    for (const [k, v] of Object.entries(snapshot.class_counts)) {
      clf.classCounts.set(k, v);
    }
    for (const [k, v] of Object.entries(snapshot.class_token_totals)) {
      clf.classTokenTotals.set(k, v);
    }
    for (const [token, entry] of Object.entries(snapshot.vocab)) {
      const counts = new Map<string, number>();
      for (const [lbl, cnt] of Object.entries(entry.counts)) {
        counts.set(lbl, cnt);
      }
      clf.vocab.set(token, { counts, total: entry.total, lastSeq: entry.lastSeq });
    }
    while (clf.classCounts.size > clf.maxClasses) {
      clf.evictOneClass();
    }
    clf.pruneVocab();
    return clf;
  }

  /** Deterministic eviction: lowest total count, then oldest lastSeq, then lexical token key. */
  private pruneVocab(): void {
    while (this.vocab.size > this.maxVocabSize) {
      let victimKey: string | null = null;
      let victimTotal = Number.POSITIVE_INFINITY;
      let victimSeq = Number.POSITIVE_INFINITY;
      for (const [token, entry] of this.vocab.entries()) {
        if (
          entry.total < victimTotal
          || (entry.total === victimTotal && entry.lastSeq < victimSeq)
          || (entry.total === victimTotal && entry.lastSeq === victimSeq && (victimKey === null || token < victimKey))
        ) {
          victimKey = token;
          victimTotal = entry.total;
          victimSeq = entry.lastSeq;
        }
      }
      if (victimKey === null) break;
      const victim = this.vocab.get(victimKey)!;
      for (const [label, cnt] of victim.counts.entries()) {
        const cur = this.classTokenTotals.get(label) ?? 0;
        this.classTokenTotals.set(label, Math.max(0, cur - cnt));
      }
      this.vocab.delete(victimKey);
    }
  }

  /** Deterministic class eviction: lowest example count, tie-broken lexicographically. */
  private evictOneClass(): void {
    let victim: string | null = null;
    let victimCount = Number.POSITIVE_INFINITY;
    for (const [label, count] of this.classCounts.entries()) {
      if (count < victimCount || (count === victimCount && (victim === null || label < victim))) {
        victim = label;
        victimCount = count;
      }
    }
    if (victim === null) return;
    this.classCounts.delete(victim);
    this.classTokenTotals.delete(victim);
    this.totalExamples = Math.max(0, this.totalExamples - victimCount);
    for (const [token, entry] of this.vocab.entries()) {
      const removed = entry.counts.get(victim) ?? 0;
      if (removed > 0) {
        entry.counts.delete(victim);
        entry.total = Math.max(0, entry.total - removed);
        if (entry.total === 0) this.vocab.delete(token);
      }
    }
  }
}
