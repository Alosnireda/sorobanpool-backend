import { describe, expect, it } from 'vitest';
import { computeArtifactsHash, getCachedArtifactsHash } from './artifacts-hash.js';

describe('artifactsHash (#272)', () => {
  it('computes and caches a deterministic sha256 hash of contract artifacts', () => {
    const first = getCachedArtifactsHash();
    const second = getCachedArtifactsHash();
    expect(first).toBe(second);
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.contractsRef).toBeTruthy();
  });

  it('emits a warning when contracts.ref mismatches expected ref', () => {
    const info = computeArtifactsHash(undefined, '0000000000000000000000000000000000000000');
    expect(info.warning).toContain('contracts.ref mismatch');
  });
});
