import type { Attachment } from '../../db/records.js';
import { checkLeak, sendIfClean, type BlockLog, type HitKind } from '../leak/index.js';
import {
  addDetectedName,
  extractAndStripMetadata,
  extractDemographicsAndScrubAges,
  hasResidualIdentifiers,
  isolateClinicalSentences,
  normalizePresidioPlaceholders,
  normalizeText,
  relativizeDates,
  stripGreetings,
  stripQuotedThreads,
  stripSignOffAndSignature,
} from './scrub.js';
import {
  CASE_QUESTION_PROMPT,
  CLINICAL_DISCLAIMER,
  NO_AI_HELP_REASON,
  type BuildPatientQuestionOptions,
  type GenericCaseQuestion,
  type PatientFailCause,
  type PatientMailInput,
  type PatientMailRecordContent,
  type PatientQuestionResult,
} from './types.js';

function resolveReferenceDate(mail: PatientMailInput, now: () => Date): Date | null {
  const raw = mail.referenceDate ?? mail.receivedAt;
  if (raw === undefined) return now();
  const d = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function collectSeedIdentity(mail: PatientMailInput): { names: Set<string>; addresses: Set<string> } {
  const names = new Set<string>();
  const addresses = new Set<string>();

  const pushName = (n?: string) => {
    const trimmed = n?.trim();
    if (trimmed) names.add(trimmed);
  };
  const pushAddress = (a?: string) => {
    const trimmed = a?.trim();
    if (trimmed) addresses.add(trimmed);
  };

  pushName(mail.from?.name);
  pushAddress(mail.from?.address);
  for (const r of mail.to ?? []) {
    pushName(r.name);
    pushAddress(r.address);
  }
  for (const n of mail.knownNames ?? []) pushName(n);
  for (const a of mail.knownAddresses ?? []) pushAddress(a);

  return { names, addresses };
}

function fail(causes: PatientFailCause[], leakHits?: HitKind[]): PatientQuestionResult {
  return leakHits !== undefined
    ? { ok: false, reason: NO_AI_HELP_REASON, causes, leakHits }
    : { ok: false, reason: NO_AI_HELP_REASON, causes };
}

/**
 * Plain code builds a generic case question from a patient mail and verifies it with C3's strict
 * patient leak check. Fails closed whenever clinical sentences cannot be isolated cleanly or any
 * identifier/leakage remains.
 */
export async function buildPatientCaseQuestion(
  mail: PatientMailInput,
  options: BuildPatientQuestionOptions = {},
): Promise<PatientQuestionResult> {
  const now = options.now ?? (() => new Date());
  const referenceDate = resolveReferenceDate(mail, now);
  if (!referenceDate) return fail(['invalid_reference_date']);

  const normalizedBody = normalizeText(mail.body ?? '');
  if (normalizedBody.trim() === '') return fail(['empty_body']);

  const { names: detectedNames, addresses: detectedAddresses } = collectSeedIdentity(mail);

  // Step 1: Strip structural non-clinical envelopes (threads, sign-offs/signatures, greetings, metadata).
  const withoutThreads = stripQuotedThreads(normalizedBody);
  const withoutSignatures = stripSignOffAndSignature(withoutThreads, detectedNames);
  const withoutGreetings = stripGreetings(withoutSignatures, detectedNames);
  const meta = extractAndStripMetadata(withoutGreetings, detectedNames, detectedAddresses);

  if (meta.cleanedText.trim() === '') return fail(['no_clinical_sentences']);

  // Step 2: Run Presidio/de-identifier when configured; fail closed if it errors.
  let scrubbedBody = meta.cleanedText;
  if (options.deidentifier) {
    try {
      const deidentified = await options.deidentifier.deidentify(scrubbedBody);
      scrubbedBody = normalizeText(deidentified.text);
      for (const n of deidentified.detectedNames ?? []) {
        const trimmed = n.trim();
        if (trimmed) {
          detectedNames.add(trimmed);
          addDetectedName(detectedNames, trimmed);
        }
      }
    } catch {
      return fail(['presidio_error']);
    }
  }

  scrubbedBody = normalizePresidioPlaceholders(scrubbedBody);

  // Step 3: Scrub ages/DOBs and relativize dates, then isolate clinical sentences.
  const scrubbedDemo = extractDemographicsAndScrubAges(scrubbedBody, meta, referenceDate);
  const relativeText = relativizeDates(scrubbedDemo.text, referenceDate);

  // Step 4: Isolate clinical sentences; fail closed if none remain.
  const clinicalSentences = isolateClinicalSentences(relativeText);
  if (clinicalSentences.length === 0) return fail(['no_clinical_sentences']);

  // Derive demographics from retained clinical sentences first so excluded boilerplate
  // (e.g. an appointment request for a different person) cannot overwrite the subject's demographics.
  const clinicalDemo = extractDemographicsAndScrubAges(
    clinicalSentences.join(' '),
    { cleanedText: '', sexConflict: false, detectedIds: new Set() },
    referenceDate,
  );
  const ageBand = clinicalDemo.ageBand !== 'unspecified' ? clinicalDemo.ageBand : scrubbedDemo.ageBand;
  const sex = clinicalDemo.sex !== 'unspecified' ? clinicalDemo.sex : scrubbedDemo.sex;

  const question: GenericCaseQuestion = {
    kind: 'generic_case_question',
    ageBand,
    sex,
    clinicalSentences,
    question: CASE_QUESTION_PROMPT,
    label: CLINICAL_DISCLAIMER,
  };

  // Step 5: Strict C3 leak check first (preserves structured leakHits), then residual-identifier backstop.
  const leakContext = {
    names: [...detectedNames],
    addresses: [...detectedAddresses],
    strict: true as const,
  };
  const leakResult = checkLeak(question, leakContext);
  const hasResidual = hasResidualIdentifiers(clinicalSentences, meta.detectedIds);
  if (!leakResult.ok || hasResidual) {
    const causes: PatientFailCause[] = [];
    if (!leakResult.ok) causes.push('leak_detected');
    if (hasResidual) causes.push('residual_identifier');
    return fail(causes, leakResult.ok ? undefined : leakResult.hits);
  }

  return {
    ok: true,
    question,
    sensitivity: 'phi',
    leakContext,
  };
}

export type SendPatientQuestionResult<T> =
  | { sent: true; question: GenericCaseQuestion; answer: T }
  | { sent: false; reason: typeof NO_AI_HELP_REASON; causes: PatientFailCause[]; leakHits?: HitKind[] | undefined };

/**
 * Builds the generic case question and sends it ONLY if Presidio/de-identification ran and it
 * passes both clinical isolation and C3's `sendIfClean` strict patient check. Fails closed if
 * `options.deidentifier` is omitted. Any leak block is recorded in `blockLog`.
 */
export async function sendPatientQuestionIfClean<T>(
  mail: PatientMailInput,
  send: (question: GenericCaseQuestion) => Promise<T>,
  blockLog: BlockLog,
  options: BuildPatientQuestionOptions = {},
): Promise<SendPatientQuestionResult<T>> {
  if (!options.deidentifier) {
    return {
      sent: false,
      reason: NO_AI_HELP_REASON,
      causes: ['presidio_error'],
    };
  }
  const now = options.now ?? (() => new Date());
  const built = await buildPatientCaseQuestion(mail, options);
  if (!built.ok) {
    const recordHits: HitKind[] | null = built.leakHits && built.leakHits.length > 0
      ? built.leakHits
      : built.causes.includes('residual_identifier')
        ? ['name']
        : null;
    if (recordHits) {
      try {
        await blockLog.record({
          at: now().toISOString(),
          strict: true,
          hits: recordHits,
        });
      } catch (err) {
        options.onBlockLogError?.(err);
      }
    }
    return {
      sent: false,
      reason: NO_AI_HELP_REASON,
      causes: built.causes,
      ...(built.leakHits !== undefined ? { leakHits: built.leakHits } : {}),
    };
  }

  const gated = await sendIfClean(
    built.question,
    built.leakContext,
    () => send(built.question),
    blockLog,
    now,
  );
  if (!gated.sent) {
    return {
      sent: false,
      reason: NO_AI_HELP_REASON,
      causes: ['leak_detected'],
      leakHits: gated.hits,
    };
  }

  return {
    sent: true,
    question: built.question,
    answer: gated.answer,
  };
}

/**
 * Builds the `VersionContent`-compatible `phi` storage shape for a patient mail record
 * (design §5, §11.6, decision 220). Plaintext `body` stays empty, `fields` holds only non-PHI
 * status flags, `telemetry_excluded` is `true`, and raw mail content lives only inside `phi`.
 */
export function toPhiRecordContent(
  mail: PatientMailInput,
  result: PatientQuestionResult,
  attachments: Attachment[] = [],
  trashed = false,
): PatientMailRecordContent {
  return {
    fields: {
      sensitivity: 'phi',
      ai_help_status: result.ok ? 'case_question_ready' : 'no_ai_help',
      ai_help_notice: result.ok ? null : NO_AI_HELP_REASON,
      telemetry_excluded: true,
      case_question_built: result.ok,
    },
    body: '',
    attachments,
    trashed,
    phi: {
      sensitivity: 'phi',
      subject: mail.subject ?? '',
      body: mail.body,
      sender_name: mail.from?.name ?? null,
      sender_address: mail.from?.address ?? null,
      recipient_addresses: (mail.to ?? [])
        .map((r) => r.address)
        .filter((a): a is string => typeof a === 'string' && a.length > 0),
      received_at: mail.receivedAt ?? null,
      case_question: result.ok
        ? {
            ageBand: result.question.ageBand,
            sex: result.question.sex,
            clinicalSentences: result.question.clinicalSentences,
            question: result.question.question,
            label: result.question.label,
          }
        : null,
    },
  };
}
