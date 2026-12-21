import { Keypair } from '@stellar/stellar-sdk';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { Env } from '../config/env.js';
import { SecretCache } from '../config/secrets.js';
import type { Deployments } from '../chain/deployments.js';
import { contractNameMap } from '../chain/deployments.js';
import { ChainService } from '../chain/chain.service.js';
import { OtpService, type SmsSender } from '../auth/otp.service.js';
import { TokenService } from '../auth/token.service.js';
import { SponsorshipPolicy } from '../relayer/allowlist.js';
import type { FxSourceQuote } from '../fx/fx.js';
import { LiveFxProvider } from '../fx/sources.js';
import { MockAnchor, type AnchorProvider } from '../anchor/anchor.js';
import { createReporter, type ErrorReporter } from '../observability/errors.js';
import { PoolPreviewCache } from '../pools/preview-cache.js';
import { LocalObjectStore, S3ObjectStore, type ObjectStore } from '../evidence/store.js';
import { ClamAvScanner, DisabledScanner, type MalwareScanner } from '../evidence/malware-scan.js';
import { PrismaOtpStore, PrismaSessionStore, PrismaUsageStore, ReadReplicaClient } from '../persistence/prisma-stores.js';
import { PiiCipher } from '../common/pii.js';
import { createVerificationProvider, type VerificationProvider } from '../verification/provider.js';
import { ResilientSmsSender } from '../notifications/dispatcher.js';
import { Attestor } from '../verification/attestor.js';
import type { Tracer } from '../observability/tracing.js';
import type { Metrics } from '../observability/metrics.js';
import { createFailoverRpcServer } from '../chain/rpc-pool.js';

export const SERVICES = Symbol('SERVICES');

/** The subset of ChainService the API uses; tests substitute a fake. */
export type ChainPort = Pick<ChainService, 'sponsorAddress' | 'id' | 'view' | 'prepareUser' | 'submitUser' | 'invokeServer' | 'latestLedger' | 'keepAlive' | 'payUsdc' | 'sponsorBalance' | 'deployWallet'>;

export interface FxProvider {
  quotes(): Promise<FxSourceQuote[]>;
}

/** Dev/testnet FX: fixed rates from FX_STATIC. A live provider keeps divergence checks on every usable quote. */
export class StaticFxProvider implements FxProvider {
  constructor(private readonly rates: number[]) {}
  async quotes(): Promise<FxSourceQuote[]> {
    return this.rates.map((ngnPerUsd, i) => ({ source: `static-${i + 1}`, ngnPerUsd }));
  }
}

/** Last OTP per phone, kept in memory for OTP_DEV_ECHO only. Never populated in production. */
export const devInbox = new Map<string, string>();

export class ConsoleSmsSender implements SmsSender {
  constructor(private readonly echo = false) {}
  async send(phone: string, text: string): Promise<void> {
    if (this.echo) devInbox.set(phone, /\b(\d{6})\b/.exec(text)?.[1] ?? '');
    else console.log(`[sms:${phone}] ${text.replace(/\d{6}/, '******')}`);
  }
}

export interface Services {
  env: Env;
  prisma: PrismaClient;
  /**
   * Routes public read-only GETs to the read replica when one is configured and healthy. Falls back to the
   * primary transparently on connection failures. Use `replica.client(prisma)` in public GET handlers.
   */
  replica: ReadReplicaClient;
  deployments: Deployments;
  chain: ChainPort;
  otp: OtpService;
  sms: SmsSender;
  reporter: ErrorReporter;
  tokens: TokenService;
  policy: SponsorshipPolicy;
  fx: FxProvider;
  /** Server-held attestor key: may only call registry.attest. Use `attestations`, which enforces the daily cap. */
  attestor: Keypair;
  attestations: Attestor;
  /** KYC / KYB provider (sandbox outside production; brief 7.8). */
  kyc: VerificationProvider;
  /** AES-256-GCM for personal data at rest. */
  pii: PiiCipher;
  store: ObjectStore;
  /** Malware gate for every upload before it is stored (#41). */
  scanner: MalwareScanner;
  /** Shared by the public preview route and the indexer so applied events can evict stale pages. */
  previewCache: PoolPreviewCache;
  rpcMetrics?: Metrics;
  /** Undefined on mainnet/production: naira rails need a licensed anchor (brief section 17) and there is none yet. */
  anchor?: AnchorProvider & { confirmDeposit?(id: string): Promise<unknown> };
  anchorWebhookSecrets?: string[];
  now: () => Date;
}

export interface BuildOverrides {
  chain?: ChainPort;
  sms?: SmsSender;
  reporter?: ErrorReporter;
  fx?: FxProvider;
  now?: () => Date;
  attestor?: Keypair;
  otpRandom?: () => number;
  store?: ObjectStore;
  scanner?: MalwareScanner;
  kyc?: VerificationProvider;
  tracer?: Tracer;
  /** Fired for each attestation that trips the spike alert (#130); the API counts it in /metrics. */
  onAttestorSpike?: () => void;
  metrics?: Metrics;
  secrets?: SecretCache;
  /** Override the read replica; pass `null` to disable even when DATABASE_REPLICA_URL is set (tests). */
  replica?: ReadReplicaClient | null;
}

function createScanner(env: Env): MalwareScanner {
  if (env.MALWARE_SCANNER === 'clamav') return new ClamAvScanner(env.CLAMAV_HOST, env.CLAMAV_PORT);
  if (env.NODE_ENV === 'production') throw new Error('MALWARE_SCANNER must be clamav in production: uploads cannot be stored unscanned');
  return new DisabledScanner();
}

export function buildServices(env: Env, prisma: PrismaClient, deployments: Deployments, o: BuildOverrides = {}): Services {
  const now = o.now ?? (() => new Date());
  const secrets = o.secrets ?? new SecretCache(env.NODE_ENV);
  const sponsor = o.chain ? undefined : Keypair.fromSecret(secrets.get(env.SPONSOR_SECRET_REF));
  const chain =
    o.chain ?? new ChainService({ rpcUrl: env.RPC_URL, horizonUrl: env.HORIZON_URL, passphrase: env.NETWORK_PASSPHRASE, sponsor: sponsor!, deployments, tracer: o.tracer,
      simCache: { ttlMs: env.SIM_CACHE_TTL_MS, ledgerWindow: env.SIM_CACHE_LEDGER_WINDOW, maxEntries: env.SIM_CACHE_MAX_ENTRIES } });
  const attestor = o.attestor ?? Keypair.fromSecret(secrets.get(env.ATTESTOR_SECRET_REF));
  const offMainnet = env.NODE_ENV !== 'production' && env.STELLAR_NETWORK !== 'mainnet';
  const fxNames = env.FX_SOURCES.split(',').map((x) => x.trim()).filter(Boolean);
  if (!o.fx && !fxNames.length && env.NODE_ENV === 'production') throw new Error('FX_SOURCES is required in production: static rates would price real money');
  const fx = o.fx ?? (fxNames.length ? new LiveFxProvider(fxNames, {
    onFallback: (source) => o.metrics?.inc('fx_fallback_uses_total', { source }),
  }) : new StaticFxProvider(env.FX_STATIC.split(',').map(Number).filter((n) => n > 0)));
  const sms = o.sms ?? new ResilientSmsSender(new ConsoleSmsSender(env.OTP_DEV_ECHO));
  const services: Services = {
    sms,
    reporter: o.reporter ?? createReporter(env.SENTRY_DSN, env.NODE_ENV),
    env, prisma, deployments, chain, attestor, now,
    ...(o.metrics ? { rpcMetrics: o.metrics } : {}),
    replica: o.replica !== undefined ? o.replica ?? new ReadReplicaClient(null) : new ReadReplicaClient(null),
    scanner: o.scanner ?? createScanner(env),
    store: o.store ?? (env.OBJECT_STORE === 's3'
      ? new S3ObjectStore({
        endpoint: env.S3_ENDPOINT, region: env.S3_REGION, accessKeyId: secrets.get(env.S3_ACCESS_KEY_REF), secretAccessKey: secrets.get(env.S3_SECRET_KEY_REF),
        buckets: { public: env.S3_BUCKET_PUBLIC, evidence: env.S3_BUCKET_EVIDENCE },
      })
      : new LocalObjectStore(env.EVIDENCE_DIR)),
    otp: new OtpService(new PrismaOtpStore(prisma), sms, env.OTP_HMAC_SECRET, now, o.otpRandom, env.OTP_RESEND_COOLDOWN_SECONDS * 1000, env.OTP_HOURLY_LIMIT, env.OTP_MAX_ATTEMPTS),
    tokens: new TokenService(env.JWT_SECRET, env.JWT_SECRET_PREVIOUS.split(',').map((s) => s.trim()).filter(Boolean), new PrismaSessionStore(prisma), undefined, now),
    policy: new SponsorshipPolicy(contractNameMap(deployments), new PrismaUsageStore(prisma), undefined, now),
    previewCache: new PoolPreviewCache(env.POOL_PREVIEW_CACHE_TTL_SECONDS * 1000, env.POOL_PREVIEW_CACHE_MAX_ENTRIES),
    fx,
    attestations: new Attestor(prisma, chain, attestor, env.ATTESTOR_DAILY_CAP, now, undefined, { spikeMultiple: env.ATTESTOR_SPIKE_MULTIPLE, onSpike: o.onAttestorSpike }),
    kyc: o.kyc ?? createVerificationProvider(env.KYC_PROVIDER, env.NODE_ENV),
    pii: new PiiCipher(secrets.get(env.ENCRYPTION_KEY_ID)),
  };
  if (env.ANCHOR_WEBHOOK_SECRET_REF) {
    services.anchorWebhookSecrets = [
      secrets.get(env.ANCHOR_WEBHOOK_SECRET_REF),
      ...(env.ANCHOR_WEBHOOK_SECRET_PREVIOUS_REF ? [secrets.get(env.ANCHOR_WEBHOOK_SECRET_PREVIOUS_REF)] : []),
    ];
  }
  // The anchor reads services.fx at call time, so a replaced provider (tests, a future live source) is honoured.
  if (offMainnet) services.anchor = new MockAnchor(prisma, { quotes: () => services.fx.quotes() }, { pay: (w, s) => chain.payUsdc(w, s) }, now);
  return services;
}
