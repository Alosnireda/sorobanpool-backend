import { Metrics } from '../observability/metrics.js';
import { isTransientRpcError, RpcEndpointPool } from './rpc-pool.js';

describe('RpcEndpointPool', () => {
  it('fails over on transport errors, records endpoint metrics, and probes a recovered endpoint', async () => {
    let now = 0;
    let primaryAvailable = false;
    const primary = { request: async () => {
      if (!primaryAvailable) throw new TypeError('fetch failed');
      return 'primary';
    } };
    const secondary = { request: async () => 'secondary' };
    const metrics = new Metrics();
    const pool = new RpcEndpointPool([
      { label: 'endpoint_1', server: primary },
      { label: 'endpoint_2', server: secondary },
    ], { metrics, now: () => now, cooldownMs: 1_000 });

    expect(await pool.server.request()).toBe('secondary');
    expect(metrics.render()).toContain('soroban_rpc_failovers_total{from="1",to="2"} 1');
    expect(metrics.render()).toContain('soroban_rpc_endpoint_healthy{endpoint="endpoint_1"} 0');

    now = 1_001;
    primaryAvailable = true;
    expect(await pool.server.request()).toBe('primary');
    expect(metrics.render()).toContain('soroban_rpc_endpoint_healthy{endpoint="endpoint_1"} 1');
  });

  it('does not retry application errors against another endpoint', async () => {
    let backupCalls = 0;
    const pool = new RpcEndpointPool([
      { label: 'endpoint_1', server: { request: async () => { throw new Error('contract rejected'); } } },
      { label: 'endpoint_2', server: { request: async () => { backupCalls++; return 'backup'; } } },
    ]);

    await expect(pool.server.request()).rejects.toThrow('contract rejected');
    expect(backupCalls).toBe(0);
  });

  it('does not probe quarantined endpoints until their cooldown expires', async () => {
    let now = 0;
    let calls = 0;
    const unreachable = { request: async () => {
      calls++;
      throw new TypeError('fetch failed');
    } };
    const pool = new RpcEndpointPool([
      { label: 'endpoint_1', server: unreachable },
      { label: 'endpoint_2', server: unreachable },
    ], { now: () => now, cooldownMs: 100 });

    await expect(pool.server.request()).rejects.toThrow('fetch failed');
    await expect(pool.server.request()).rejects.toThrow('fetch failed');
    expect(calls).toBe(2);

    now = 100;
    await expect(pool.server.request()).rejects.toThrow('fetch failed');
    expect(calls).toBe(4);
  });

  it('classifies retryable network failures and HTTP service errors', () => {
    expect(isTransientRpcError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientRpcError({ status: 503 })).toBe(true);
    expect(isTransientRpcError(new TypeError('invalid response body'))).toBe(false);
    expect(isTransientRpcError(new Error('contract rejected'))).toBe(false);
  });
});
