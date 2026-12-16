// C4 (#58): Patient mail as a generic case question (design §5, decisions 200 & 220).
// Plain code builds a generic case question from a patient mail and fails closed if clinical
// sentences cannot be isolated cleanly or if the strict leak check flags any remaining identifier.

import type { Json } from '../../db/canonical.js';
import type { Attachment, VersionContent } from '../../db/records.js';
import type { HitKind } from '../leak/index.js';

export const NO_AI_HELP_REASON = 'no AI help: could not be made anonymous' as const;
export const CASE_QUESTION_PROMPT = 'probable diagnoses, standard treatment, draft a reply advising next steps' as const;
export const CLINICAL_DISCLAIMER = 'AI suggestion, not a medical opinion' as const;

export type AgeBand =
  | 'infant'
  | 'child'
  | 'adolescent'
  | '20s'
  | '30s'
  | '40s'
  | '50s'
  | '60s'
  | '70s'
  | '80s'
  | '90+'
  | 'unspecified';

export type BiologicalSex = 'male' | 'female' | 'unspecified';

export interface PatientMailAddress {
  name?: string | undefined;
  address?: string | undefined;
}

export interface PatientMailInput {
  subject?: string | undefined;
  body: string;
  from?: PatientMailAddress | undefined;
  to?: readonly PatientMailAddress[] | undefined;
  /** Additional known real names from the mail/codebook to check against leakage. */
  knownNames?: readonly string[] | undefined;
  /** Additional known real addresses from the mail/codebook to check against leakage. */
  knownAddresses?: readonly string[] | undefined;
  /** Reference timestamp used to convert absolute dates to relative dates. */
  referenceDate?: Date | string | undefined;
  receivedAt?: string | undefined;
}

/**
 * Pluggable Presidio/de-identification adapter (C2). When provided, runs on the isolated body
 * before final clinical isolation and strict leak checking. Any error fails closed.
 */
export interface Deidentifier {
  deidentify(text: string): Promise<{
    text: string;
    detectedNames?: readonly string[] | undefined;
  }>;
}

export interface BuildPatientQuestionOptions {
  deidentifier?: Deidentifier | undefined;
  now?: (() => Date) | undefined;
  /** Optional hook to surface blockLog write failures without masking a blocked patient-mail result. */
  onBlockLogError?: ((error: unknown) => void) | undefined;
}

/**
 * The outgoing generic case question payload (plain object, suitable for checkLeak & OpenRouter).
 * Never contains patient names, addresses, exact ages, DOBs, greetings, signatures, or threads.
 */
export interface GenericCaseQuestion {
  [key: string]: unknown;
  kind: 'generic_case_question';
  ageBand: AgeBand;
  sex: BiologicalSex;
  clinicalSentences: string[];
  question: typeof CASE_QUESTION_PROMPT;
  label: typeof CLINICAL_DISCLAIMER;
}

export type PatientFailCause =
  | 'empty_body'
  | 'invalid_reference_date'
  | 'presidio_error'
  | 'no_clinical_sentences'
  | 'ambiguous_content'
  | 'residual_identifier'
  | 'leak_detected';

export type PatientQuestionResult =
  | {
      ok: true;
      question: GenericCaseQuestion;
      sensitivity: 'phi';
      /** Combined names/addresses collected from headers, metadata, and Presidio for strict leak checks. */
      leakContext: {
        names: string[];
        addresses: string[];
        strict: true;
      };
    }
  | {
      ok: false;
      reason: typeof NO_AI_HELP_REASON;
      causes: PatientFailCause[];
      leakHits?: HitKind[] | undefined;
    };

export type PatientAiHelpStatus = 'case_question_ready' | 'no_ai_help';

export interface PatientRecordFields {
  [key: string]: Json;
  sensitivity: 'phi';
  ai_help_status: PatientAiHelpStatus;
  ai_help_notice: typeof NO_AI_HELP_REASON | null;
  telemetry_excluded: true;
  case_question_built: boolean;
}

/**
 * Patient mail stored as `phi` (§11.6, decision 220): non-identifying status fields live in
 * `fields`, plaintext `body` stays empty, `telemetry_excluded` is `true`, and raw mail content
 * lives only inside `phi` for encrypted storage.
 */
export interface PatientMailRecordContent extends VersionContent {
  fields: PatientRecordFields;
  body: '';
  attachments: Attachment[];
  trashed: boolean;
  phi: {
    [key: string]: Json;
    sensitivity: 'phi';
    subject: string;
    body: string;
    sender_name: string | null;
    sender_address: string | null;
    recipient_addresses: string[];
    received_at: string | null;
    case_question: {
      ageBand: AgeBand;
      sex: BiologicalSex;
      clinicalSentences: string[];
      question: typeof CASE_QUESTION_PROMPT;
      label: typeof CLINICAL_DISCLAIMER;
    } | null;
  };
}
