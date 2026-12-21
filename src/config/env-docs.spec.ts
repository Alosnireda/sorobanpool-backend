import { readFileSync, writeFileSync } from 'node:fs';
import { envSchema, loadEnv } from './env.js';
import { defaultCell, ENV_DOCS, renderConfigurationDoc } from './env-docs.js';

const file = new URL('../../docs/configuration.md', import.meta.url);
const schemaKeys = Object.keys(envSchema.shape).sort();

describe('docs/configuration.md', () => {
  it('is up to date (run `pnpm docs:config` after changing env.ts or env-docs.ts)', () => {
    const text = renderConfigurationDoc();
    if (process.env.UPDATE_CONFIG_DOCS) writeFileSync(file, text);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('documents every schema variable and nothing else', () => {
    expect(Object.keys(ENV_DOCS).sort()).toEqual(schemaKeys);
    const doc = readFileSync(file, 'utf8');
    for (const key of schemaKeys) expect(doc).toContain(`| \`${key}\` |`);
  });

  it('flags secrets and secret references', () => {
    for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'OTP_HMAC_SECRET', 'DATABASE_URL', 'METRICS_TOKEN'] as const) {
      expect(ENV_DOCS[key].sensitivity).toBe('secret');
    }
    for (const key of schemaKeys.filter((k) => k.endsWith('_REF'))) {
      expect(ENV_DOCS[key as keyof typeof ENV_DOCS].sensitivity).toBe('ref');
    }
    expect(ENV_DOCS.ENCRYPTION_KEY_ID.sensitivity).toBe('ref');
  });

  it('bounds the polling, backoff and retention settings (#87, #90)', () => {
    expect(envSchema.shape.INDEXER_EVENT_PAGE_SIZE.safeParse('201').success).toBe(false);
    expect(envSchema.shape.INDEXER_EVENT_PAGE_SIZE.parse('50')).toBe(50);
    expect(envSchema.shape.INDEXER_BATCH_MIN_LEDGERS.parse('50')).toBe(50);
    expect(envSchema.shape.INDEXER_BATCH_TARGET_MS.parse('2500')).toBe(2500);
    expect(envSchema.shape.INDEXER_RETRY_JITTER.safeParse('1.5').success).toBe(false);
    expect(envSchema.shape.INDEXER_RETRIES.parse('0')).toBe(0);
    expect(envSchema.shape.CHAIN_EVENT_RETENTION_DAYS.parse('90')).toBe(90);
  });

  it('requires the adaptive batch minimum not to exceed its maximum', () => {
    expect(() => loadEnv({
      DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x', S3_ENDPOINT: 'http://x', S3_BUCKET_PUBLIC: 'p',
      S3_BUCKET_EVIDENCE: 'e', S3_ACCESS_KEY_REF: 'a', S3_SECRET_KEY_REF: 'b',
      JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32), OTP_HMAC_SECRET: 'z'.repeat(32),
      ENCRYPTION_KEY_ID: 'k', RPC_URL: 'http://rpc', HORIZON_URL: 'http://h', NETWORK_PASSPHRASE: 'p',
      SPONSOR_SECRET_REF: 's', ATTESTOR_SECRET_REF: 't', WEBAUTHN_RP_ID: 'localhost',
      WEBAUTHN_ORIGIN: 'http://localhost:3001', PUBLIC_APP_URL: 'http://localhost:3001',
      INDEXER_BATCH_LEDGERS: '50', INDEXER_BATCH_MIN_LEDGERS: '100',
    })).toThrow(/INDEXER_BATCH_MIN_LEDGERS must not exceed/);
  });

  it('derives defaults from the schema', () => {
    expect(defaultCell('PORT')).toBe('`3000`');
    expect(defaultCell('DATABASE_URL')).toBe('**required**');
    expect(defaultCell('METRICS_TOKEN')).toBe('optional');
    expect(defaultCell('SENTRY_DSN')).toBe('`""`');
    expect(defaultCell('MAINNET_ENABLED')).toBe('`false`');
  });

  it('parses feature flags as booleans and validates pool/query limits', () => {
    expect(envSchema.shape.FEATURE_POOL_DISCOVERY_V2.parse('true')).toBe(true);
    expect(envSchema.shape.FEATURE_RISK_SCORING_V2.parse('false')).toBe(false);
    expect(envSchema.shape.DB_POOL_MAX.parse('12')).toBe(12);
    expect(envSchema.shape.SLOW_QUERY_THRESHOLD_MS.safeParse('0').success).toBe(false);
  });
});
