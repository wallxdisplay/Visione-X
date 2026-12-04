import { describe, expect, it } from 'vitest';
import { LAUNCH_TRIAL_PROMO, activeTrialPromo, trialEndFor } from './platform';

const DAY = 86_400_000;

describe('free-trial offer', () => {
  const before = Date.parse('2026-12-04T10:00:00+05:30');
  const after = LAUNCH_TRIAL_PROMO.until + 1;

  it('runs the launch offer until 4 June 2027 unless staff changed or ended it', () => {
    expect(activeTrialPromo(undefined, before)).toEqual(LAUNCH_TRIAL_PROMO);
    expect(activeTrialPromo({ trialPromo: null }, before)).toBeNull();
    expect(activeTrialPromo(undefined, after)).toBeNull();
    expect(new Date(LAUNCH_TRIAL_PROMO.until).toISOString()).toBe('2027-06-04T18:29:59.000Z');
  });

  it('trials end on the offer date while it runs, else after the normal days', () => {
    expect(trialEndFor(undefined, before, 14)).toBe(LAUNCH_TRIAL_PROMO.until);
    expect(trialEndFor({ trialPromo: null }, before, 14)).toBe(before + 14 * DAY);
    expect(trialEndFor(undefined, after, 14)).toBe(after + 14 * DAY);
    // A signup on the last days still gets at least the normal trial.
    const lastDay = LAUNCH_TRIAL_PROMO.until - DAY;
    expect(trialEndFor(undefined, lastDay, 14)).toBe(lastDay + 14 * DAY);
  });
});
