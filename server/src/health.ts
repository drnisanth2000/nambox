import { z } from 'zod';

// What GET /health answers. Says only that the program is up: no version,
// no names, nothing about the mailbox.
export const HealthResponse = z.object({ ok: z.literal(true) }).strict();
export type HealthResponse = z.infer<typeof HealthResponse>;

export function health(): HealthResponse {
  return { ok: true };
}
