import { callWithPolicy, CircuitBreaker, DEFAULT_BREAKER, PROVIDER_POLICIES, type BreakerOptions, type CallPolicy } from '../common/resilience.js';
import type { FxSourceQuote } from './fx.js';
import { requestHeaders } from '../observability/request-context.js';

/**
 * Live NGN-per-USD sources (brief 7.7 `fx-refresh`, 7.10). Two independent kinds of price on purpose: a fiat FX feed
 * and the market price of USDC itself in naira. If they disagree by more than 2% (`combineQuotes`), offer
 * publishing is blocked until they agree again. Both are keyless public endpoints; production should add a paid
 * feed with an SLA (FX_SOURCES takes any combination of the names below).
 */
export interface FxSource {
  readonly name: string;
  fetch(fetchImpl: typeof fetch, signal: AbortSignal): Promise<number>;
}

const json = async (r: Response): Promise<unknown> => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

export const FX_SOURCE_REGISTRY: Record<string, FxSource> = {
  /** Fiat USD/NGN reference rate, updated daily (open.er-api.com, free tier, no key). */
  'er-api': {
    name: 'er-api',
    async fetch(f, signal) {
      const d = (await json(await f('https://open.er-api.com/v6/latest/USD', { signal, headers: requestHeaders() }))) as { result?: string; rates?: Record<string, number> };
      if (d.result !== 'success') throw new Error('er-api returned no result');
      return Number(d.rates?.NGN);
    },
  },
  /** Market price of USDC in naira (CoinGecko simple price, no key). */
  coingecko: {
    name: 'coingecko',
    async fetch(f, signal) {
      const d = (await json(await f('https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=ngn', { signal, headers: requestHeaders() }))) as { 'usd-coin'?: { ngn?: number } };
      return Number(d['usd-coin']?.ngn);
    },
  },
};

/** A naira rate outside this band is a broken feed, not a market move; it is dropped rather than averaged in. */
export const SANE_NGN_PER_USD = { min: 100, max: 100_000 } as const;

export interface LiveFxOptions {
  timeoutMs?: number;
  /** Retries per source per refresh (default PROVIDER_POLICIES.fx). */
  retries?: number;
  retryDelayMs?: number;
  /** Per-source circuit breaker; a source that keeps failing is skipped until it half-opens. */
  breaker?: Omit<BreakerOptions, 'now'>;
  cacheMs?: number;
  /** Maximum age of a last-known quote used to validate a live fallback source. */
  fallbackMaxStaleMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  onError?: (source: string, e: Error) => void;
  onFallback?: (source: string) => void;
}

/**
 * Queries every configured source in parallel. When the primary fails, a live secondary may be checked against the
 * primary's last-known quote for up to five minutes; without two agreeing rates, the caller still blocks publishing.
 * Answers are cached for `cacheMs` (default 30 s, half the 60 s quote lifetime).
 */
export class LiveFxProvider {
  private cached: { until: number; quotes: FxSourceQuote[] } | null = null;
  private readonly lastKnown = new Map<string, { quote: FxSourceQuote; at: number }>();
  private readonly sources: FxSource[];
  private readonly policy: CallPolicy;
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(names: string[], private readonly o: LiveFxOptions = {}) {
    this.sources = names.map((n) => {
      const s = FX_SOURCE_REGISTRY[n];
      if (!s) throw new Error(`unknown FX source "${n}" (known: ${Object.keys(FX_SOURCE_REGISTRY).join(', ')})`);
      return s;
    });
    if (this.sources.length < 2) throw new Error('FX_SOURCES needs at least two independent sources (brief 7.7)');
    const d = PROVIDER_POLICIES.fx;
    this.policy = { timeoutMs: o.timeoutMs ?? d.timeoutMs, retries: o.retries ?? d.retries, retryDelayMs: o.retryDelayMs ?? d.retryDelayMs };
    for (const s of this.sources) this.breakers.set(s.name, new CircuitBreaker({ ...(o.breaker ?? DEFAULT_BREAKER), now: o.now }));
  }

  /** The breaker guarding one source, for health reporting and tests. */
  breakerFor(name: string): CircuitBreaker | undefined {
    return this.breakers.get(name);
  }

  async quotes(): Promise<FxSourceQuote[]> {
    const now = (this.o.now ?? Date.now)();
    if (this.cached && now < this.cached.until) return this.cached.quotes;
    const f = this.o.fetchImpl ?? fetch;
    const results = await Promise.all(this.sources.map(async (s) => {
      try {
        const v = await callWithPolicy(`fx:${s.name}`, async (signal) => {
          const rate = await s.fetch(f, signal);
          if (!Number.isFinite(rate) || rate < SANE_NGN_PER_USD.min || rate > SANE_NGN_PER_USD.max) throw new Error(`implausible rate ${rate}`);
          return rate;
        }, this.policy, this.breakers.get(s.name));
        return { source: s.name, ngnPerUsd: v };
      } catch (e) {
        (this.o.onError ?? ((n, err) => console.error(`[fx] ${n}: ${err.message}`)))(s.name, e as Error);
        return null;
      }
    }));
    const quotes = results.filter((q): q is FxSourceQuote => q !== null);
    for (const quote of quotes) this.lastKnown.set(quote.source, { quote, at: now });

    const primary = this.sources[0]!.name;
    const primaryFailed = !quotes.some((quote) => quote.source === primary);

    let staleExpiresAt = Number.POSITIVE_INFINITY;
    if (quotes.length === 1) {
      const maxStaleMs = this.o.fallbackMaxStaleMs ?? 5 * 60_000;
      const stale = this.sources
        .map((source) => this.lastKnown.get(source.name))
        .filter((entry): entry is { quote: FxSourceQuote; at: number } =>
          entry !== undefined && entry.quote.source !== quotes[0]!.source && now - entry.at <= maxStaleMs,
        )
        .sort((a, b) => b.at - a.at)[0];
      if (stale) {
        quotes.push({ source: `${stale.quote.source}:stale`, ngnPerUsd: stale.quote.ngnPerUsd });
        staleExpiresAt = stale.at + maxStaleMs;
      }
    }
    if (primaryFailed && quotes.length >= 2) this.o.onFallback?.(quotes.find((quote) => quote.source !== primary)?.source ?? quotes[0]!.source);

    this.cached = {
      until: Math.min(now + (this.o.cacheMs ?? 30_000), staleExpiresAt),
      quotes,
    };
    return quotes;
  }
}
