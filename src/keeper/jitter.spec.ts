import { describe, expect, it } from 'vitest';
import { computeScheduleJitterMs } from './jobs.js';

describe('computeScheduleJitterMs (#274)', () => {
  it('computes deterministic bounded jitter when given a seeded rng', () => {
    expect(computeScheduleJitterMs(10_000, 20, () => 0)).toBe(0);
    expect(computeScheduleJitterMs(10_000, 20, () => 0.5)).toBe(1000);
    expect(computeScheduleJitterMs(10_000, 20, () => 0.9999)).toBe(2000);
  });
});
