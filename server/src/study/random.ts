// C7, deterministic seeded PRNG for side-by-side study assignment (10% blind, 50% left/right).

export type Rng = () => number;

/** Mulberry32 deterministic PRNG returning uniform floats in [0, 1). */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StudySlot {
  /** Random 1 in 10: both proposals stay hidden until the owner decides. */
  blind: boolean;
  /** Random 50/50: true puts rules on the left (Suggestion 1), false puts AI on the left. */
  rulesOnLeft: boolean;
}

export function assignStudySlot(rng: Rng): StudySlot {
  const blind = rng() < 0.1;
  const rulesOnLeft = rng() < 0.5;
  return { blind, rulesOnLeft };
}
