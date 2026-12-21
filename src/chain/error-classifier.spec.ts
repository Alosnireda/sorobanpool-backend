import { describe, expect, it } from 'vitest';
import errorsCatalogue from './artifacts/errors.json' with { type: 'json' };
import { classifyContractError, type ContractErrorEntry } from './error-classifier.js';

describe('classifyContractError (#271)', () => {
  it.each(errorsCatalogue as ContractErrorEntry[])(
    'maps error code $code ($contract.$name) to a user-facing code',
    (entry) => {
      const classified = classifyContractError(entry.code);
      expect(classified.code).toBe(entry.code);
      expect(classified.contract).toBe(entry.contract);
      expect(classified.name).toBe(entry.name);
      expect(classified.userCode).not.toBe('CONTRACT_UNKNOWN_ERROR');
    },
  );

  it('falls back to CONTRACT_UNKNOWN_ERROR for unmapped or missing codes', () => {
    expect(classifyContractError(999_999)).toEqual({
      code: 999_999,
      userCode: 'CONTRACT_UNKNOWN_ERROR',
    });
    expect(classifyContractError(undefined)).toEqual({
      code: null,
      userCode: 'CONTRACT_UNKNOWN_ERROR',
    });
  });
});
