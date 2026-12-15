// The shared contract suite (A3): the same tests run against the stand-in and the server.
import type { Clock } from '../clock.js';
import type { NamBoxApi } from '../contract.js';

/** The time the synthetic fixtures are built around. */
export const FIXTURE_TIME = '2026-12-14T09:00:00Z';

export interface Harness {
  api: NamBoxApi;
  /** Fixed at FIXTURE_TIME until advanced. */
  clock: Clock & { advance(ms: number): void };
  /** The backend's id for a fixture's readable name, such as `proposal-1`. */
  id(name: string): string;
  /** The provider name this backend writes in an action's receipt. */
  provider: string;
}

export interface HarnessOptions {
  /** A write that succeeded loses its response, so the caller sees a NetworkError and retries. */
  loseResponseAfterWrite?: (method: string) => boolean;
}

/** Each call builds a fresh backend, seeded with the same synthetic fixtures. */
export type MakeHarness = (opts?: HarnessOptions) => Promise<Harness>;
