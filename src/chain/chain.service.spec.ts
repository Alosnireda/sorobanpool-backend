import { Account, Contract, Keypair, nativeToScVal, Networks, rpc, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';
import { ChainService, type ChainOptions } from './chain.service.js';
import { CONTRACT_NAMES, type ContractName, type Deployments } from './deployments.js';

const sponsor = Keypair.random();
const deployments: Deployments = {
  network: 'testnet', usdc: StrKey.encodeContract(Buffer.alloc(32, 99)), admin: Keypair.random().publicKey(),
  contracts: Object.fromEntries(CONTRACT_NAMES.map((n, i) => [n, { id: StrKey.encodeContract(Buffer.alloc(32, i + 1)), wasmHash: '00' }])) as Deployments['contracts'],
};
const groupBuy = deployments.contracts.group_buy.id;

/** RPC double: every simulation reports fixed resources, so the prepare response must carry exactly these numbers. */
function fakeServer(ledger = { sequence: 1000 }) {
  const calls = { simulate: 0 };
  const server = {
    getAccount: async () => new Account(sponsor.publicKey(), '1'),
    getLatestLedger: async () => ({ ...ledger }),
    simulateTransaction: async (): Promise<rpc.Api.SimulateTransactionSuccessResponse> => {
      calls.simulate++;
      const contract = new Contract(groupBuy).getFootprint();
      return {
        id: '1', latestLedger: ledger.sequence, events: [], _parsed: true,
        minResourceFee: '45678',
        transactionData: new SorobanDataBuilder().setResources(1_234_567, 2048, 512).setReadOnly([contract, contract, contract]).setReadWrite([contract, contract]),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      };
    },
  };
  return { server, calls, ledger };
}

function chainWith(opts: Partial<ChainOptions> = {}) {
  const fake = fakeServer();
  const chain = new ChainService({ rpcUrl: 'http://rpc', passphrase: Networks.TESTNET, sponsor, deployments, ...opts });
  Object.defineProperty(chain, 'server', { value: fake.server });
  return { chain, ...fake };
}

const args = (units: number) => [nativeToScVal(Keypair.random().publicKey(), { type: 'address' }), nativeToScVal(7n, { type: 'u64' }), nativeToScVal(units, { type: 'u32' })];
const commit: ContractName = 'group_buy';

describe('ChainService.prepareUser resources (#266)', () => {
  it('returns the resource usage reported by the simulation', async () => {
    const { chain } = chainWith();
    const p = await chain.prepareUser(commit, 'commit', args(3));
    expect(p.resources).toEqual({ instructions: 1_234_567, readBytes: 2048, writeBytes: 512, readOnlyEntries: 3, readWriteEntries: 2, minResourceFee: '45678' });
    expect(p.validUntilLedger).toBe(1060);
    expect(p.simulationCache).toBeUndefined(); // cache disabled by default
  });
});

describe('ChainService.prepareUser simulation cache (#264)', () => {
  const simCache = { ttlMs: 60_000, ledgerWindow: 10, maxEntries: 100 };

  it('reuses the simulation for an identical call in the same ledger window', async () => {
    const { chain, calls } = chainWith({ simCache });
    const a = args(3);
    const first = await chain.prepareUser(commit, 'commit', a);
    const second = await chain.prepareUser(commit, 'commit', a);
    expect(calls.simulate).toBe(1);
    expect(first.simulationCache).toBe('miss');
    expect(second.simulationCache).toBe('hit');
    expect(second.txXdr).toBe(first.txXdr);
    expect(second.resources).toEqual(first.resources);
  });

  it('misses for different arguments, a different function, or a new ledger window', async () => {
    const { chain, calls, ledger } = chainWith({ simCache });
    const a = args(3);
    await chain.prepareUser(commit, 'commit', a);
    expect((await chain.prepareUser(commit, 'commit', args(4))).simulationCache).toBe('miss');
    expect((await chain.prepareUser(commit, 'increase', a)).simulationCache).toBe('miss');
    ledger.sequence = 1009; // same window (1000..1009)
    expect((await chain.prepareUser(commit, 'commit', a)).simulationCache).toBe('hit');
    ledger.sequence = 1010; // next window
    const fresh = await chain.prepareUser(commit, 'commit', a);
    expect(fresh.simulationCache).toBe('miss');
    expect(fresh.validUntilLedger).toBe(1070);
    expect(calls.simulate).toBe(4);
  });

  it('simulates against RPC when the caller asks to bypass the cache', async () => {
    const { chain, calls } = chainWith({ simCache });
    const a = args(3);
    await chain.prepareUser(commit, 'commit', a);
    const bypassed = await chain.prepareUser(commit, 'commit', a, { bypassCache: true });
    expect(bypassed.simulationCache).toBe('bypass');
    expect(calls.simulate).toBe(2);
  });

  it('never caches when the TTL is zero', async () => {
    const { chain, calls } = chainWith({ simCache: { ...simCache, ttlMs: 0 } });
    const a = args(3);
    await chain.prepareUser(commit, 'commit', a);
    await chain.prepareUser(commit, 'commit', a);
    expect(calls.simulate).toBe(2);
  });
});
