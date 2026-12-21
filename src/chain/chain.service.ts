import {
  Account, Address, Asset, authorizeEntry, BASE_FEE, Contract, Keypair, nativeToScVal, Operation, rpc, scValToNative, StrKey,
  Transaction, TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';
import { walletAddress, walletSalt } from '../wallets/smart-wallet.js';
import { assertNetworkPassphraseMatches, type ContractName, contractId, type Deployments } from './deployments.js';
import { credentialAddress, inspectUserTx, simulationResources, type SimulationResources } from './inspect.js';
import { SimulationCache } from './sim-cache.js';
import { extendTtl, instanceAndCodeKeys, needsExtension, ttlStatus } from './ttl.js';
import { requestHeaders } from '../observability/request-context.js';
import type { Tracer } from '../observability/tracing.js';
import type { Metrics } from '../observability/metrics.js';
import { createFailoverRpcServer } from './rpc-pool.js';

export const MAX_FEE_STROOPS = 50_000_000; // 5 XLM: a hard ceiling per sponsored transaction
const AUTH_VALID_LEDGERS = 60; // ~5 minutes

/** Bump simulated fees by this percentage to absorb minor ledger-state changes between simulation and submission. */
const SIM_FEE_MARGIN_PERCENT = 20;
/** How many times to re-simulate and retry after a resource-limit rejection before giving up. */
const RESOURCE_RETRY_ATTEMPTS = 2;

/** Stellar result codes that indicate a resource limit was exceeded (safe to re-simulate). */
const RESOURCE_LIMIT_CODES = new Set(['txSorobanInvalid', 'txInsufficientFee']);

export interface PreparedTx {
  txXdr: string;
  /** Unsigned authorization entries (base64 XDR) the user must sign with their wallet. */
  authEntries: string[];
  validUntilLedger: number;
  /** Resources the pre-flight simulation reported (#266). */
  resources?: SimulationResources;
  /** Whether the simulation came from the pre-flight cache (#264). */
  simulationCache?: 'hit' | 'miss' | 'bypass';
}

export interface PrepareOptions {
  /** Skip the pre-flight simulation cache and simulate against RPC (debugging, #264). */
  bypassCache?: boolean;
}

interface BuiltTx {
  tx: Transaction;
  resources: SimulationResources;
}

/** Cached result of simulating one prepare call: only immutable strings, so a hit cannot be mutated by a caller. */
interface CachedPrepare {
  txXdr: string;
  authEntries: string[];
  resources: SimulationResources;
}

export interface TxResult {
  hash: string;
  returnValue: unknown;
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export interface ChainOptions {
  rpcUrl: string;
  horizonUrl?: string;
  passphrase: string;
  sponsor: Keypair;
  deployments: Deployments;
  tracer?: Tracer;
  /** Pre-flight simulation cache for identical prepare calls (#264). Zero TTL disables it. */
  simCache?: { ttlMs: number; ledgerWindow: number; maxEntries: number };
}

/**
 * Builds, authorises and submits Soroban transactions. The sponsor account is the transaction source and
 * pays all fees, so users never hold XLM; users only sign Soroban authorisation entries.
 * Sequence numbers are serialised through one mutex; scale-out needs several sponsor channel accounts.
 */
export class ChainService {
  readonly server: rpc.Server;
  private readonly lock = new Mutex();
  private readonly simCache: SimulationCache<CachedPrepare>;

  constructor(private readonly o: ChainOptions) {
    assertNetworkPassphraseMatches(o.deployments, o.passphrase);
    const c = o.simCache ?? { ttlMs: 0, ledgerWindow: 1, maxEntries: 0 };
    this.simCache = new SimulationCache(c.ttlMs, c.ledgerWindow, c.maxEntries);
    this.server = instrumentRpcServer(new rpc.Server(o.rpcUrl, { allowHttp: o.rpcUrl.startsWith('http://') }), o.tracer);
  }

  /** Verify the live RPC network passphrase matches the deployments file at startup (#273). */
  async verifyNetworkPassphrase(): Promise<void> {
    const net = await this.server.getNetwork();
    assertNetworkPassphraseMatches(this.o.deployments, net.passphrase);
  }

  get sponsorAddress(): string {
    return this.o.sponsor.publicKey();
  }
  id(name: ContractName): string {
    return contractId(this.o.deployments, name);
  }
  /** Native (XLM) balance of the sponsor in stroops, read from Horizon; the sponsor pays every user's fee. */
  async sponsorBalance(): Promise<bigint> {
    if (!this.o.horizonUrl) throw new Error('horizonUrl not configured');
    const res = await fetch(`${this.o.horizonUrl.replace(/\/$/, '')}/accounts/${this.sponsorAddress}`, { headers: requestHeaders() });
    if (!res.ok) throw new Error(`horizon ${res.status}`);
    const body = (await res.json()) as { balances: { asset_type: string; balance: string }[] };
    const native = body.balances.find((b) => b.asset_type === 'native')?.balance ?? '0';
    const [whole, frac = ''] = native.split('.');
    return BigInt(whole!) * 10_000_000n + BigInt(frac.padEnd(7, '0').slice(0, 7));
  }
  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  private async build(contract: string, fn: string, args: xdr.ScVal[], auth?: xdr.SorobanAuthorizationEntry[]): Promise<Transaction> {
    return (await this.buildWithResources(contract, fn, args, auth)).tx;
  }

  private async buildWithResources(contract: string, fn: string, args: xdr.ScVal[], auth?: xdr.SorobanAuthorizationEntry[]): Promise<BuiltTx> {
    const acct = await this.server.getAccount(this.sponsorAddress);
    const tmp = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), {
      fee: BASE_FEE, networkPassphrase: this.o.passphrase,
    }).addOperation(new Contract(contract).call(fn, ...args)).setTimeout(120).build();
    let tx = tmp;
    if (auth) {
      const hostFn = (tmp.operations[0] as Operation.InvokeHostFunction).func;
      tx = TransactionBuilder.cloneFrom(tmp, { fee: BASE_FEE, networkPassphrase: this.o.passphrase })
        .clearOperations()
        .addOperation(Operation.invokeHostFunction({ func: hostFn, auth }))
        .build();
    }
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed for ${fn}: ${sim.error}`);
    const assembled = rpc.assembleTransaction(tx, sim).build();
    // Apply safety margin: bump the total fee to reduce the chance of txINSUFFICIENT_FEE on submission.
    const baseFee = parseInt(assembled.fee, 10);
    const margined = Math.min(Math.ceil(baseFee * (1 + SIM_FEE_MARGIN_PERCENT / 100)), MAX_FEE_STROOPS);
    const bumped = TransactionBuilder.cloneFrom(assembled, { fee: String(margined), networkPassphrase: this.o.passphrase }).build();
    return { tx: bumped, resources: simulationResources(sim) };
  }

  /** Read-only call (simulated, never submitted). */
  async view<T = unknown>(name: ContractName, fn: string, args: xdr.ScVal[] = []): Promise<T> {
    return this.viewAt<T>(this.id(name), fn, args);
  }

  /** Read-only call against any contract id (e.g. the USDC token). */
  async viewAt<T = unknown>(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<T> {
    const acct = await this.server.getAccount(this.sponsorAddress);
    const tx = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), {
      fee: BASE_FEE, networkPassphrase: this.o.passphrase,
    }).addOperation(new Contract(contract).call(fn, ...args)).setTimeout(60).build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`view ${fn} failed: ${sim.error}`);
    const ret = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    return (ret === undefined ? undefined : scValToNative(ret)) as T;
  }

  /**
   * Step 1 for a user action: returns the transaction and the authorisation entries to sign. Identical calls
   * within one ledger window reuse the pre-flight simulation (#264); submitUser always re-simulates, so a cached
   * transaction never reaches the network unchecked.
   */
  async prepareUser(name: ContractName, fn: string, args: xdr.ScVal[], opts: PrepareOptions = {}): Promise<PreparedTx> {
    const contract = this.id(name);
    const ledger = await this.latestLedger();
    const load = async (): Promise<CachedPrepare> => {
      const { tx, resources } = await this.buildWithResources(contract, fn, args);
      const op = tx.operations[0] as Operation.InvokeHostFunction;
      return { txXdr: tx.toXDR(), authEntries: (op.auth ?? []).map((e) => e.toXDR('base64')), resources };
    };
    let built: CachedPrepare;
    let simulationCache: PreparedTx['simulationCache'];
    if (opts.bypassCache || !this.simCache.enabled) {
      built = await load();
      simulationCache = opts.bypassCache ? 'bypass' : undefined;
    } else {
      const r = await this.simCache.getOrLoad(this.simCache.key(contract, fn, args, ledger), load);
      built = r.value;
      simulationCache = r.hit ? 'hit' : 'miss';
    }
    return {
      txXdr: built.txXdr,
      authEntries: [...built.authEntries],
      validUntilLedger: ledger + AUTH_VALID_LEDGERS,
      resources: { ...built.resources },
      ...(simulationCache ? { simulationCache } : {}),
    };
  }

  /** Step 2: validates the user's signed entries, re-simulates, signs as sponsor and submits. */
  async submitUser(txXdr: string, signedAuth: string[], userWallet: string): Promise<TxResult> {
    const base = inspectUserTx(txXdr, { sponsor: this.sponsorAddress, passphrase: this.o.passphrase, userWallet, maxFeeStroops: MAX_FEE_STROOPS });
    const entries = signedAuth.map((e) => xdr.SorobanAuthorizationEntry.fromXDR(e, 'base64'));
    const op = base.tx.operations[0] as Operation.InvokeHostFunction;
    if (op.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unexpected host function');
    const scArgs = op.func.invokeContract.args;
    // The sponsor's sequence number is read when a transaction is built, so build+send must be one critical
    // section: otherwise two concurrent submissions read the same sequence and one fails with txBAD_SEQ.
    return this.lock.run(async () => {
      const rebuilt = await this.build(base.contractId, base.fn, scArgs, entries);
      inspectUserTx(rebuilt.toXDR(), { sponsor: this.sponsorAddress, passphrase: this.o.passphrase, userWallet, maxFeeStroops: MAX_FEE_STROOPS });
      return this.sendNow(rebuilt);
    });
  }

  /** Server-initiated call (keeper, attestor). `signers` authorise any `require_auth` addresses. */
  async invokeServer(name: ContractName, fn: string, args: xdr.ScVal[], signers: Keypair[] = []): Promise<TxResult> {
    return this.lock.run(async () => {
      let tx = await this.build(this.id(name), fn, args);
      if (signers.length) {
        const op = tx.operations[0] as Operation.InvokeHostFunction;
        const validUntil = (await this.latestLedger()) + AUTH_VALID_LEDGERS;
        const signed: xdr.SorobanAuthorizationEntry[] = [];
        for (const e of op.auth ?? []) {
          const who = credentialAddress(e.credentials);
          if (who !== null) {
            const kp = signers.find((k) => k.publicKey() === who);
            if (!kp) throw new Error(`no signer available for ${who}`);
            signed.push(await authorizeEntry(e, kp, validUntil, this.o.passphrase));
          } else signed.push(e);
        }
        tx = await this.build(this.id(name), fn, args, signed);
      }
      return this.sendNow(tx);
    });
  }

  /**
   * Deploys a user's passkey wallet (contracts ADR 0006) from the sponsor, so the user never needs XLM. The address
   * is fixed by (sponsor, salt = hash of the credential id), so a retry after a timeout finds the wallet already
   * deployed instead of creating a second one. Only the sponsor can deploy at its own derived addresses.
   */
  async deployWallet(credentialId: Buffer, publicKey: Buffer): Promise<{ address: string; created: boolean }> {
    const wasmHash = this.o.deployments.smartWallet?.wasmHash;
    if (!wasmHash) throw new Error('deployments file has no smartWallet.wasmHash; redeploy the contracts');
    if (publicKey.length !== 65 || publicKey[0] !== 0x04) throw new Error('wallet key must be an uncompressed P-256 point');
    const salt = walletSalt(credentialId);
    const address = walletAddress(this.sponsorAddress, salt, this.o.passphrase);
    return this.lock.run(async () => {
      if (await this.contractExists(address)) return { address, created: false };
      const acct = await this.server.getAccount(this.sponsorAddress);
      const tx = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), { fee: BASE_FEE, networkPassphrase: this.o.passphrase })
        .addOperation(Operation.createCustomContract({
          address: Address.fromString(this.sponsorAddress),
          wasmHash: Buffer.from(wasmHash, 'hex'),
          salt,
          constructorArgs: [nativeToScVal(credentialId, { type: 'bytes' }), nativeToScVal(publicKey, { type: 'bytes' })],
        }))
        .setTimeout(120).build();
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) throw new Error(`wallet deploy simulation failed: ${sim.error}`);
      const res = await this.sendNow(rpc.assembleTransaction(tx, sim).build());
      if (res.returnValue !== address) throw new Error(`wallet deployed at ${String(res.returnValue)}, expected ${address}`);
      return { address, created: true };
    });
  }

  private async contractExists(address: string): Promise<boolean> {
    const res = await this.server.getLedgerEntries(new Contract(address).getFootprint());
    return res.entries.length > 0;
  }

  /**
   * Testnet/dev only: pays test USDC (issued by the admin account). Classic accounts must already trust the asset;
   * contract wallets hold it through the asset contract with no trustline. It spends the same account as the fee
   * sponsor, so it runs inside the same lock: two transactions must never share a sequence number.
   */
  async payUsdc(destination: string, stroops: bigint): Promise<void> {
    if (stroops <= 0n) throw new Error('payout must be positive');
    if (StrKey.isValidContract(destination)) {
      await this.lock.run(async () => {
        const acct = await this.server.getAccount(this.sponsorAddress);
        const tx = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), { fee: BASE_FEE, networkPassphrase: this.o.passphrase })
          .addOperation(new Contract(this.o.deployments.usdc).call('transfer',
            nativeToScVal(this.sponsorAddress, { type: 'address' }), nativeToScVal(destination, { type: 'address' }), nativeToScVal(stroops, { type: 'i128' })))
          .setTimeout(120).build();
        const sim = await this.server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim)) throw new Error(`payout simulation failed: ${sim.error}`);
        await this.sendNow(rpc.assembleTransaction(tx, sim).build());
      });
      return;
    }
    const asset = new Asset('USDC', this.o.deployments.admin);
    const amount = `${stroops / 10_000_000n}.${(stroops % 10_000_000n).toString().padStart(7, '0')}`;
    await this.lock.run(async () => {
      const acct = await this.server.getAccount(this.sponsorAddress);
      const tx = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), { fee: '10000', networkPassphrase: this.o.passphrase })
        .addOperation(Operation.payment({ destination, asset, amount })).setTimeout(120).build();
      tx.sign(this.o.sponsor);
      const sent = await this.server.sendTransaction(tx);
      if (sent.status === 'ERROR') throw new Error('payout submit failed');
      const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
      if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`payout ${sent.hash} ${done.status}`);
    });
  }

  /**
   * Keeps every contract's instance and code alive (ADR 0005). Extends only entries with under ~20 days left,
   * and reports entries the RPC cannot find: those are archived or misconfigured and need a human.
   */
  async keepAlive(wallets: string[] = []): Promise<{ extended: string[]; missing: string[]; txHash?: string }> {
    const keys = instanceAndCodeKeys(this.o.deployments, wallets);
    const { extend, missing } = needsExtension(await ttlStatus(this.server, keys));
    const label = (s: { contract: string; kind: string }) => `${s.contract}.${s.kind}`;
    if (!extend.length) return { extended: [], missing: missing.map(label) };
    const wanted = new Set(extend.map(label));
    const txHash = await this.lock.run(() =>
      extendTtl(this.server, this.o.sponsor, this.o.passphrase, keys.filter((k) => wanted.has(label(k))).map((k) => k.key)),
    );
    return { extended: [...wanted], missing: missing.map(label), txHash };
  }

  /** Signs, submits and waits. Callers hold the lock (see submitUser). */
  private async sendNow(tx: Transaction): Promise<TxResult> {
    return this.sendWithResourceRetry(tx, RESOURCE_RETRY_ATTEMPTS);
  }

  private async sendWithResourceRetry(tx: Transaction, retriesLeft: number): Promise<TxResult> {
    const signed = TransactionBuilder.cloneFrom(tx, { fee: tx.fee, networkPassphrase: this.o.passphrase }).build();
    signed.sign(this.o.sponsor);
    const sent = await this.server.sendTransaction(signed);
    if (sent.status === 'ERROR') {
      const code = sent.errorResult?.result.type ?? '';
      if (retriesLeft > 0 && RESOURCE_LIMIT_CODES.has(code)) {
        // Re-simulate with fresh ledger state to get updated resource requirements.
        const op = tx.operations[0] as Operation.InvokeHostFunction;
        const rebuilt = await this.reSimulate(tx, op);
        return this.sendWithResourceRetry(rebuilt, retriesLeft - 1);
      }
      throw new Error(`submit failed (${code}): ${sent.errorResult?.toXDR('base64') ?? 'unknown'}`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`transaction ${sent.hash} ${done.status}`);
    return { hash: sent.hash, returnValue: done.returnValue ? scValToNative(done.returnValue) : undefined };
  }

  /** Re-simulates a transaction with a fresh sequence number and applies the fee margin. */
  private async reSimulate(original: Transaction, op: Operation.InvokeHostFunction): Promise<Transaction> {
    const acct = await this.server.getAccount(this.sponsorAddress);
    const rebuilt = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), {
      fee: BASE_FEE, networkPassphrase: this.o.passphrase,
    }).addOperation(Operation.invokeHostFunction({ func: op.func, auth: op.auth })).setTimeout(120).build();
    const sim = await this.server.simulateTransaction(rebuilt);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`re-simulation failed: ${sim.error}`);
    const assembled = rpc.assembleTransaction(rebuilt, sim).build();
    const baseFee = parseInt(assembled.fee, 10);
    const margined = Math.min(Math.ceil(baseFee * (1 + SIM_FEE_MARGIN_PERCENT / 100)), MAX_FEE_STROOPS);
    return TransactionBuilder.cloneFrom(assembled, { fee: String(margined), networkPassphrase: this.o.passphrase }).build();
  }
}

/** Client-side helper (used by tests and the reference E2E script): signs the user's auth entries. */
export async function signAuthEntries(
  entries: string[], signer: Keypair, validUntilLedger: number, passphrase: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const e of entries) {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(e, 'base64');
    if (credentialAddress(entry.credentials) === signer.publicKey()) {
      out.push((await authorizeEntry(entry, signer, validUntilLedger, passphrase)).toXDR('base64'));
    } else out.push(e);
  }
  return out;
}
