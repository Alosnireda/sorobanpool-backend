import { describe, expect, it } from 'vitest';
import { roundNaira } from './money.js';

describe('roundNaira', () => {
  it('applies half-up rounding to 2 decimal places consistently', () => {
    expect(roundNaira(100.125)).toBe(100.13);
    expect(roundNaira(100.124)).toBe(100.12);
    expect(roundNaira(0)).toBe(0);
    expect(roundNaira(-10.005)).toBe(-10.01);
  });

  it('is idempotent across arbitrary amounts', () => {
    for (const sample of [0.1, 1.234, 99.995, 12345.6789]) {
      const once = roundNaira(sample);
      expect(roundNaira(once)).toBe(once);
    }
  });
});
