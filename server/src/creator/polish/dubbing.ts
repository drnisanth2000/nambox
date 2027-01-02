// NamBox Creator Pack (Block 7A) — Multi-Language Auto-Dubbing Orchestrator.
// Supports HeyGen Video Translate API (lip-synced Avatar 6 in owner's cloned voice) +
// YouTube Multi-Language Audio Tracks (consolidating all views onto one video) + optional ElevenLabs fallback.
// Enforces a fail-closed physician translation accuracy gate (`translation_approved: true`) and credit cap.
import { z } from 'zod';
import {
  CreatorPolishError,
  DUBBING_LANGUAGES,
  DUBBING_PROVIDERS,
  type DubbingLanguage,
  type DubbingProvider,
} from './types.js';

export const DubbingRequestSchema = z.object({
  episode_code: z.string().regex(/^EP\d{3,}$/),
  source_language: z.literal('en').default('en'),
  target_languages: z.array(z.enum(DUBBING_LANGUAGES)).min(1).max(7),
  provider: z.enum(DUBBING_PROVIDERS).default('heygen_video_translate'),
  episode_duration_minutes: z.number().min(0.5).max(30),
  credits_per_minute: z.number().min(0).max(50).default(15),
  max_dubbing_credits: z.number().min(0).max(500).default(120),
  youtube_multi_audio_track: z.boolean().default(true),
  translation_approved: z.boolean(),
  reviewer_note: z.string().trim().max(300).optional(),
});
export type DubbingRequest = z.infer<typeof DubbingRequestSchema>;

export interface PlannedDubTrack {
  language: DubbingLanguage;
  language_label: string;
  provider: DubbingProvider;
  estimated_credits: number;
  output_audio_file: string;
  output_video_file: string | null;
  youtube_audio_track_mode: 'multi_language_track' | 'separate_regional_upload';
}

export interface MultiLanguageDubbingPlan {
  episode_code: string;
  provider: DubbingProvider;
  total_estimated_credits: number;
  max_dubbing_credits: number;
  translation_approved: true;
  requires_owner_approval: true;
  tracks: PlannedDubTrack[];
}

const LANGUAGE_LABELS: Record<DubbingLanguage, string> = {
  hi: 'Hindi',
  ml: 'Malayalam',
  ta: 'Tamil',
  te: 'Telugu',
  kn: 'Kannada',
  mr: 'Marathi',
  es: 'Spanish',
};

export function planMultiLanguageDubs(rawInput: unknown): MultiLanguageDubbingPlan {
  const parsed = DubbingRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'dubbing'}: ${i.message}`).join('; ');
    throw new CreatorPolishError(422, 'invalid_dubbing_request', msg);
  }
  const input = parsed.data;

  // Physician safety guard: no translated medical/financial episode may dub/publish without 1-min human verification
  if (!input.translation_approved) {
    throw new CreatorPolishError(
      403,
      'translation_approval_required',
      'Multi-language dubbing blocked: physician translation accuracy review (`translation_approved: true`) is required before dubbing medical/financial content',
    );
  }

  if (input.provider !== 'youtube_multi_audio' && input.credits_per_minute <= 0) {
    throw new CreatorPolishError(
      422,
      'invalid_credit_rate',
      `credits_per_minute must be > 0 for paid dubbing provider "${input.provider}"`,
    );
  }

  const uniqueLangs = [...new Set(input.target_languages)];
  const perLangCredits =
    input.provider === 'youtube_multi_audio'
      ? 0
      : Number((input.episode_duration_minutes * input.credits_per_minute).toFixed(2));
  const totalCredits = Number((perLangCredits * uniqueLangs.length).toFixed(2));

  if (totalCredits > input.max_dubbing_credits) {
    throw new CreatorPolishError(
      403,
      'dubbing_credit_cap_exceeded',
      `Estimated dubbing credits (${totalCredits}) exceed cap (${input.max_dubbing_credits})`,
    );
  }

  const epLower = input.episode_code.toLowerCase();
  const tracks: PlannedDubTrack[] = uniqueLangs.map((lang) => ({
    language: lang,
    language_label: LANGUAGE_LABELS[lang],
    provider: input.provider,
    estimated_credits: perLangCredits,
    output_audio_file: `${epLower}_audio_${lang}.wav`,
    output_video_file: input.provider === 'heygen_video_translate' ? `${epLower}_lipsync_${lang}.mp4` : null,
    youtube_audio_track_mode: input.youtube_multi_audio_track ? 'multi_language_track' : 'separate_regional_upload',
  }));

  return {
    episode_code: input.episode_code,
    provider: input.provider,
    total_estimated_credits: totalCredits,
    max_dubbing_credits: input.max_dubbing_credits,
    translation_approved: true,
    requires_owner_approval: true,
    tracks,
  };
}
