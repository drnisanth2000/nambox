import { fixedClock } from '../clock';
import { FIXTURE_TIME, type MakeHarness } from '../contract-suite/harness';
import { StandInApi } from './StandInApi';

/** The stand-in's harness: fixture names are its ids, unchanged. */
export const standInHarness: MakeHarness = async (opts = {}) => {
  const clock = fixedClock(FIXTURE_TIME);
  const api = await StandInApi.create({ clock, ...opts });
  return { api, clock, id: (name) => name, provider: 'stand-in' };
};
