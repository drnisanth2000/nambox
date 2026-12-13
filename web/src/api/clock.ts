export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock stuck at `iso` until advanced. Each `now()` returns a fresh Date. */
export function fixedClock(iso: string): Clock & { advance(ms: number): void } {
  let ms = new Date(iso).getTime();
  return {
    now: () => new Date(ms),
    advance(by: number) {
      ms += by;
    },
  };
}
