import { rpc } from '@stellar/stellar-sdk';
import type { Metrics } from '../observability/metrics.js';
import { instrumentRpcServer, type Tracer } from '../observability/tracing.js';

export interface RpcPoolEndpoint<T extends object> {
  label: string;
  server: T;
}

interface EndpointHealth {
  failures: number;
  retryAt: number;
  lastError?: unknown;
}

export interface RpcEndpointPoolOptions {
  metrics?: Metrics;
  now?: () => number;
  cooldownMs?: number;
  isTransient?: (error: unknown) => boolean;
}

const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT',
]);

export function isTransientRpcError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const detail = error as { code?: unknown; status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
    if (typeof detail.code === 'string' && NETWORK_ERROR_CODES.has(detail.code)) return true;
    const status = detail.status ?? detail.statusCode ?? detail.response?.status;
    if (typeof status === 'number' && (status === 408 || status === 429 || status >= 500)) return true;
    if ('name' in error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /(?:fetch failed|network error|socket hang up|connection reset|\btimeout\b|timed out|\b(?:408|429|5\d\d)\b)/i.test(message);
}

/** Retries transport failures on another healthy endpoint and briefly quarantines failed endpoints. */
export class RpcEndpointPool<T extends object> {
  readonly server: T;
  private readonly health: EndpointHealth[];
  private readonly now: () => number;

  constructor(private readonly endpoints: readonly RpcPoolEndpoint<T>[], private readonly options: RpcEndpointPoolOptions = {}) {
    if (!endpoints.length) throw new Error('RPC_URL must contain at least one endpoint');
    this.health = endpoints.map(() => ({ failures: 0, retryAt: 0 }));
    this.now = options.now ?? Date.now;
    this.server = new Proxy(endpoints[0]!.server, {
      get: (target, property) => {
        const method = Reflect.get(target, property, target) as unknown;
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) => this.invoke(String(property), args);
      },
    });
  }

  private candidates(now: number): number[] {
    const halfOpen = this.health
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => state.retryAt > 0 && state.retryAt <= now)
      .sort((a, b) => a.state.retryAt - b.state.retryAt)
      .map(({ index }) => index);
    const healthy = this.health
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => state.retryAt === 0)
      .map(({ index }) => index);
    return [...halfOpen, ...healthy];
  }

  private async invoke(methodName: string, args: unknown[]): Promise<unknown> {
    let lastError: unknown;
    let previousIndex: number | undefined;
    const candidates = this.candidates(this.now());
    if (!candidates.length) {
      const lastUnavailable = this.health
        .filter((state) => state.retryAt > 0)
        .sort((a, b) => a.retryAt - b.retryAt)[0]?.lastError;
      throw lastUnavailable ?? new Error('All RPC endpoints are cooling down');
    }
    for (const index of candidates) {
      const endpoint = this.endpoints[index]!;
      if (previousIndex !== undefined) {
        this.options.metrics?.inc('soroban_rpc_failovers_total', {
          from: String(previousIndex + 1),
          to: String(index + 1),
        });
      }
      const method = Reflect.get(endpoint.server, methodName, endpoint.server) as unknown;
      if (typeof method !== 'function') throw new Error(`RPC endpoint does not implement ${methodName}`);
      try {
        const result = await Reflect.apply(method, endpoint.server, args);
        this.health[index] = { failures: 0, retryAt: 0 };
        this.options.metrics?.inc('soroban_rpc_endpoint_requests_total', { endpoint: endpoint.label, result: 'success' });
        this.options.metrics?.setGauge('soroban_rpc_endpoint_healthy', { endpoint: endpoint.label }, 1);
        return result;
      } catch (error) {
        lastError = error;
        const transient = (this.options.isTransient ?? isTransientRpcError)(error);
        this.options.metrics?.inc('soroban_rpc_endpoint_requests_total', {
          endpoint: endpoint.label,
          result: transient ? 'unavailable' : 'error',
        });
        if (!transient) throw error;
        const failures = this.health[index]!.failures + 1;
        const cooldownMs = this.options.cooldownMs ?? 30_000;
        this.health[index] = {
          failures,
          retryAt: this.now() + Math.min(cooldownMs * 2 ** (failures - 1), 300_000),
          lastError: error,
        };
        this.options.metrics?.setGauge('soroban_rpc_endpoint_healthy', { endpoint: endpoint.label }, 0);
        previousIndex = index;
      }
    }
    throw lastError ?? new Error(`RPC method ${methodName} failed on every endpoint`);
  }
}

function rpcUrls(value: string): string[] {
  const urls = value.split(',').map((url) => url.trim());
  if (!urls.length || urls.some((url) => !url) || new Set(urls).size !== urls.length) {
    throw new Error('RPC_URL must be a comma-separated list of distinct endpoint URLs');
  }
  return urls;
}

export function createFailoverRpcServer(
  value: string,
  options: { tracer?: Tracer; metrics?: Metrics; now?: () => number; cooldownMs?: number } = {},
): rpc.Server {
  const endpoints = rpcUrls(value).map((url, index) => ({
    label: `endpoint_${index + 1}`,
    server: instrumentRpcServer(new rpc.Server(url, { allowHttp: url.startsWith('http://') }), options.tracer),
  }));
  return new RpcEndpointPool(endpoints, options).server;
}
