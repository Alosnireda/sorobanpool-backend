import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET_PUBLIC: 'public',
  S3_BUCKET_EVIDENCE: 'evidence',
  S3_ACCESS_KEY_REF: 'env:S3_ACCESS_KEY',
  S3_SECRET_KEY_REF: 'env:S3_SECRET_KEY',
  JWT_SECRET: 'x'.repeat(32),
  JWT_REFRESH_SECRET: 'y'.repeat(32),
  OTP_HMAC_SECRET: 'z'.repeat(32),
  ENCRYPTION_KEY_ID: 'env:ENCRYPTION_KEY',
  RPC_URL: 'https://rpc.example.com',
  HORIZON_URL: 'https://horizon.example.com',
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  SPONSOR_SECRET_REF: 'env:SPONSOR_SECRET',
  ATTESTOR_SECRET_REF: 'env:ATTESTOR_SECRET',
  WEBAUTHN_RP_ID: 'localhost',
  WEBAUTHN_ORIGIN: 'http://localhost:3000',
  PUBLIC_APP_URL: 'http://localhost:5173',
  S3_ACCESS_KEY: 'a',
  S3_SECRET_KEY: 'b',
  ENCRYPTION_KEY: 'c',
  SPONSOR_SECRET: 'd',
  ATTESTOR_SECRET: 'e',
});

describe('loadEnv (#314)', () => {
  it('reports every missing required variable at once', () => {
    let err: Error | undefined;
    try {
      loadEnv({ NODE_ENV: 'test' });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(Error);
    const msg = err!.message;
    for (const key of [
      'DATABASE_URL', 'REDIS_URL', 'S3_ENDPOINT', 'S3_BUCKET_PUBLIC', 'S3_BUCKET_EVIDENCE',
      'S3_ACCESS_KEY_REF', 'S3_SECRET_KEY_REF', 'JWT_SECRET', 'JWT_REFRESH_SECRET', 'OTP_HMAC_SECRET',
      'ENCRYPTION_KEY_ID', 'RPC_URL', 'HORIZON_URL', 'NETWORK_PASSPHRASE', 'SPONSOR_SECRET_REF',
      'ATTESTOR_SECRET_REF', 'WEBAUTHN_RP_ID', 'WEBAUTHN_ORIGIN', 'PUBLIC_APP_URL',
    ]) {
      expect(msg).toContain(key);
    }
    expect(msg).toContain('19 issues');
  });

  it('reports malformed values without echoing the secret value', () => {
    const env = base();
    env.JWT_SECRET = 'too-short';
    env.RPC_URL = 'not-a-url';
    env.PORT = 'nope';
    let msg = '';
    try {
      loadEnv(env);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('JWT_SECRET');
    expect(msg).toContain('RPC_URL');
    expect(msg).toContain('PORT');
    expect(msg).not.toContain('too-short');
    expect(msg).not.toContain('not-a-url');
    // also never echo a value that happens to be present but invalid
    expect(msg).not.toContain('postgres://');
  });

  it('returns parsed env when valid', () => {
    const env = loadEnv(base());
    expect(env.PORT).toBe(3000);
    expect(env.ROLE).toBe('api');
    expect(env.STELLAR_NETWORK).toBe('testnet');
  });

  it('accepts distinct comma-separated Soroban RPC endpoints', () => {
    const env = loadEnv({ ...base(), RPC_URL: 'https://primary.example.com, https://backup.example.com' });
    expect(env.RPC_URL).toBe('https://primary.example.com, https://backup.example.com');
  });

  it('rejects invalid or repeated Soroban RPC endpoints', () => {
    for (const RPC_URL of ['https://primary.example.com,not-a-url', 'https://primary.example.com, https://primary.example.com']) {
      expect(() => loadEnv({ ...base(), RPC_URL })).toThrow(/RPC_URL/);
    }
  });
});
