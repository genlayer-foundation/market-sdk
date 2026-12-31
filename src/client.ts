// The thin layer over GenLayer: user wallets sign, the Intelligent Oracle v2 factory and its markets
// hold all state. There is no database: every read here comes from the chain.
import { createHash } from "node:crypto";
import { abi, createClient } from "genlayer-js";
import * as chains from "genlayer-js/chains";
import { transactionsStatusNumberToName } from "genlayer-js/types";
import { createPublicClient, createWalletClient, fromRlp, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { checkDefinition, toCreateParams, type MarketDefinition } from "./definition.ts";
import { RegistryCache, type RegistryEntry } from "./registry-cache.ts";
import { MAX_MARKET_ID } from "./lint/constants.ts";
import { DEFAULT_RETRY, parseDate, resolvePlan, type RetryPolicy, type Try } from "./retry.ts";
import { UserWallets } from "./wallets.ts";

const GEN = 10n ** 18n;
const DAY = 24 * 3600_000;
const VOID_CODE = (1n << 128n) - 1n;

export type NetworkName = "testnetClarke" | "studionet";
const NETWORKS = {
  testnetClarke: {
    rpc: "https://rpc.testnet-chain.genlayer.com",
    nodeRpc: "https://rpc.clarke.genlayer.com",
    factory: "0x2E85Bf37BC90a3c9d9E33eBeE33Cce9C8705ef9d",
  },
  studionet: {
    rpc: "https://studio.genlayer.com/api",
    nodeRpc: "https://studio.genlayer.com/api",
    factory: "0x71AF97a9F5a040E033E1578270C10e4BEaDb27be",
  },
} as const;

export interface MarketClientOptions {
  network?: NetworkName;
  walletMasterSecret: string;
  walletVersion?: number;
  /** Tops up user wallets. Not needed on studionet, which has a faucet. */
  treasuryKey?: `0x${string}`;
  rpc?: string;
  nodeRpc?: string;
  factory?: string;
  /** A user wallet below `min` is topped up to `target` before it creates a market. In wei. */
  funding?: { min: bigint; target: bigint };
  /** The most the treasury sends to user wallets in 24 hours, in wei. Counted by this process. Default 100 GEN. */
  treasuryDaily?: bigint;
  /** How often a market is tried again, and when it counts as undecided. */
  retry?: Partial<RetryPolicy>;
  /** Keeps the list of markets between restarts. Optional: without it, a restart reads the list again. */
  cacheFile?: string;
}

/**
 * creating: accepted, its contract is not deployed yet. waiting: its resolution date has not come.
 * open: can be resolved now. undecided: open, but tried `maxTries` times without an answer, so nothing
 * tries it again by itself. resolved / void: decided (void = refund); see `final`.
 */
export type MarketStatus = "creating" | "waiting" | "open" | "undecided" | "resolved" | "void";

export interface Market {
  address: string;
  marketId: string;
  owner: string;
  status: MarketStatus;
  /** The winning outcome, once resolved. */
  outcome: string | null;
  /** 0 pending, 1..N outcome index + 1, 2^128-1 void. As a string: it does not fit a JS number. */
  outcomeCode: string;
  /**
   * True once the outcome can no longer be appealed. Settle only on a final outcome: a "resolved"
   * market with final = false was accepted by validators but can still change.
   */
  final: boolean;
  title?: string;
  description?: string;
  potentialOutcomes?: string[];
  rules?: string[];
  kind?: "web" | "tweet_proxy";
  resolutionMode?: string;
  /** The answer page must be on one of these. Empty when the definition lists fixed pages. */
  dataSourceDomains?: string[];
  resolutionDate?: string;
  /** When an unsettled market can be closed as void. */
  expiresAt?: string;
  /** Why, from the last attempt. */
  reasoning?: string;
  sourceUrl?: string;
  /** The answers the validators recorded. A page they could not read leaves none: see `tries`. */
  attempts?: { outcome: string; sourceUrl: string; at: string }[];
  /** Who may resolve it, besides its owner: "owner" means nobody else. */
  resolvePolicy?: string;
  resolvers?: string[];
  /** The fixed pages, when the definition lists pages and not domains. */
  resolutionUrls?: string[];
  /** Markets on a post: the server that supplies the post's text. Whoever runs it decides what validators read. */
  evidenceProxyUrl?: string;
  /** True when the owner can void the market after an announced delay. */
  allowAdminVoid?: boolean;
  /** While the market is open: the owner's transactions that tried to settle it, failed ones included. */
  tries?: Try[];
  /** The earliest next automatic try. */
  nextTryAt?: string;
}

export class MarketError extends Error {
  readonly code: string;
  readonly details: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const plain = (v: any): any =>
  v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : v;
const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const text = (e: any) => `${e?.message ?? ""} ${e?.details ?? ""}`;

/** Some RPCs say it in words, others only with a JSON-RPC code. */
function rateLimited(e: any): boolean {
  for (let x = e, i = 0; x && i < 5; x = x.cause, i++) if (/rate limit/i.test(text(x)) || [-32017, -32005].includes(x.code)) return true;
  return false;
}

/** Public RPCs limit calls per IP. Retried with a growing pause. `internal` also retries an RPC's "Internal error": only for reads. */
export async function patient<T>(fn: () => Promise<T>, { tries = 6, pauseMs = 3000, internal = false } = {}): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !(rateLimited(e) || (internal && /internal error/i.test(text(e))))) throw e;
      await sleep(pauseMs * i);
    }
  }
}

/**
 * `ok` is null until the validators decided. A lost vote is a failure, also once it is final. A timeout is not decided
 * yet: other validators may still take the transaction and settle the market with it, minutes later. If none did by the
 * time it is final, it ended without a vote: a failure.
 */
export function readTransaction(t: any): { status: string; final: boolean; ok: boolean | null } {
  const status = String(t?.statusName ?? (transactionsStatusNumberToName as any)[String(t?.status)] ?? t?.status);
  const final = status === "FINALIZED";
  const passed = ["ACCEPTED", "READY_TO_FINALIZE", "FINALIZED"].includes(status);
  if (!passed) return { status, final, ok: ["UNDETERMINED", "CANCELED"].includes(status) ? false : null };
  const result = t?.resultName ?? t?.result_name; // Studio uses the second name
  const lost = ["MAJORITY_DISAGREE", "MAJORITY_TIMEOUT", "TIMEOUT", "DETERMINISTIC_VIOLATION", "NO_MAJORITY"].includes(result);
  const failed = ["FINISHED_WITH_ERROR", "TIMEOUT", "NONDET_DISAGREE", "DETERMINISTIC_VIOLATION"].includes(t?.txExecutionResultName);
  const noVote = result === "IDLE" || t?.txExecutionResultName === "NOT_VOTED";
  return { status, final, ok: !lost && !failed && !(final && noVote) };
}

/**
 * Whether what was decided at `decidedAt` can no longer change. `at` are the transactions created in that second, which
 * is how a market records its decision. All that took effect must be final: any of them may be the deciding one.
 */
export function decidedIsFinal(at: { final: boolean; ok: boolean | null }[]): boolean {
  const took = at.filter((t) => t.ok !== false);
  return took.length > 0 && took.every((t) => t.final && t.ok);
}

/**
 * Sends again only when the RPC refused the send for its rate limit and the wallet's nonce did not move:
 * then nothing reached the network. Any other failure may have landed, so it is thrown.
 */
export async function sendOnce<T>(send: () => Promise<T>, nonce: () => Promise<number>, { tries = 6, pauseMs = 3000 } = {}): Promise<T> {
  const before = await nonce();
  for (let i = 1; ; i++) {
    try {
      return await send();
    } catch (e) {
      if (i >= tries || !rateLimited(e)) throw e;
      await sleep(pauseMs * i);
      if ((await nonce()) !== before) throw e;
    }
  }
}

/** The same user and definition always give the same id, so a repeated create finds the first market. */
export function defaultMarketId(owner: string, d: MarketDefinition): string {
  const sorted = (v: any): any =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
  return "m-" + createHash("sha256").update(owner.toLowerCase() + JSON.stringify(sorted(d))).digest("hex").slice(0, 32);
}

export class MarketClient {
  readonly wallets: UserWallets;
  readonly network: NetworkName;
  readonly factory: string;
  readonly #chain: any;
  readonly #rpc: string;
  readonly #nodeRpc: string;
  readonly #treasuryKey: `0x${string}` | undefined;
  readonly #funding: { min: bigint; target: bigint };
  readonly #daily: bigint;
  #topUps: { at: number; amount: bigint }[] = [];
  /** One wallet sends one transaction at a time: they share a nonce, and the balance the next one needs. */
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #creating = new Map<string, Promise<CreateResult>>();
  /** Creates sent and not listed by the factory yet, so that asking again does not send again. */
  readonly #created = new Map<string, { txHash: string; at: number }>();
  readonly retry: RetryPolicy;
  /** Sent by this process: covers the minutes before the chain lists them, and votes that timed out. */
  readonly #sent = new Map<string, Try[]>();
  /** A final market never changes again. */
  readonly #settled = new Map<string, Market>();
  readonly #cache: RegistryCache;

  constructor(o: MarketClientOptions) {
    this.network = o.network ?? "testnetClarke";
    const net = NETWORKS[this.network];
    if (!net) throw new Error(`Unknown network ${this.network}`);
    this.wallets = new UserWallets(o.walletMasterSecret, o.walletVersion);
    this.factory = o.factory || net.factory;
    this.#chain = (chains as any)[this.network];
    this.#rpc = o.rpc || net.rpc;
    this.#nodeRpc = o.nodeRpc || net.nodeRpc;
    this.#treasuryKey = o.treasuryKey;
    this.retry = { ...DEFAULT_RETRY, ...o.retry };
    this.#cache = new RegistryCache(`${this.network}:${this.factory.toLowerCase()}`, o.cacheFile);
    this.#funding = o.funding ?? { min: (5n * GEN) / 2n, target: 3n * GEN };
    this.#daily = o.treasuryDaily ?? 100n * GEN;
  }

  walletAddress(userId: string): string {
    return this.wallets.addressFor(userId);
  }

  /**
   * Put a definition to work, from the user's own wallet. Returns when the transaction is sent.
   * Calling it again with the same user and definition returns the existing market.
   */
  async create(userId: string, definition: MarketDefinition, opts: { marketId?: string } = {}): Promise<CreateResult> {
    const check = checkDefinition(definition);
    if (!check.ok) throw new MarketError("invalid_definition", "The definition does not pass the checks", check.errors);
    if (opts.marketId !== undefined && !(typeof opts.marketId === "string" && /^[\x21-\x7e]+$/.test(opts.marketId) && opts.marketId.length <= MAX_MARKET_ID)) {
      throw new MarketError("bad_request", `marketId must be 1 to ${MAX_MARKET_ID} letters, digits or signs, without spaces`);
    }
    const owner = this.walletAddress(userId);
    const marketId = opts.marketId ?? defaultMarketId(owner, definition);
    const key = `${owner}|${marketId}`;
    let run = this.#creating.get(key);
    if (!run) {
      run = this.#create(userId, owner, marketId, definition).finally(() => this.#creating.delete(key));
      this.#creating.set(key, run);
    }
    return run;
  }

  async #create(userId: string, owner: string, marketId: string, d: MarketDefinition): Promise<CreateResult> {
    const existing = await this.#lookup((e) => same(e.owner, owner) && e.marketId === marketId);
    const key = `${owner}|${marketId}`;
    if (existing) {
      this.#created.delete(key);
      // A default id is made from the definition. One you chose may already belong to another definition.
      const wording = (x: Pick<Market, "title" | "description" | "rules">) => JSON.stringify([x.title, x.description, ...(x.rules ?? [])].map((t) => t?.trim()));
      const m = marketId === defaultMarketId(owner, d) ? undefined : await this.get(existing.address, existing);
      if (m?.title !== undefined && wording(m) !== wording(d)) {
        throw new MarketError("market_id_taken", "This user already has a market with this marketId and another definition");
      }
      return { marketId, owner, address: existing.address, txHash: null };
    }
    const sent = this.#created.get(key);
    if (sent && (await this.transaction(sent.txHash)).ok !== false) return { marketId, owner, address: null, txHash: sent.txHash };
    const { kind, params } = toCreateParams(d, marketId);
    const txHash = await this.#inTurn(owner, async () => {
      await this.#fund(owner);
      // The market's own deploy is a message this call emits, and it must be paid for up front.
      return this.#write(userId, this.factory, "create_oracle", [kind, params], await this.#deployFees());
    });
    for (const [k, v] of this.#created) if (Date.now() - v.at > DAY) this.#created.delete(k);
    this.#created.set(key, { txHash, at: Date.now() });
    return { marketId, owner, address: null, txHash };
  }

  /** The market of a create call, or null while the transaction is not accepted yet. */
  async find(userId: string, marketId: string): Promise<Market | null> {
    const owner = this.walletAddress(userId);
    const e = await this.#lookup((x) => same(x.owner, owner) && x.marketId === marketId);
    return e ? this.get(e.address, e) : null;
  }

  /** Every market this user's wallet created, newest first. */
  async list(userId: string): Promise<{ address: string; marketId: string }[]> {
    const owner = this.walletAddress(userId);
    return (await this.#registry()).filter((e) => same(e.owner, owner)).map(({ address, marketId }) => ({ address, marketId }));
  }

  async get(address: string, known?: RegistryEntry): Promise<Market> {
    const settled = this.#settled.get(address.toLowerCase());
    if (settled) return settled;
    // Asked first: any other contract could answer like a market and name its own winner.
    const entry = known ?? (await this.#lookup((x) => same(x.address, address)));
    if (!entry) throw new MarketError("not_found", "No market at this address in the factory");
    let d: any;
    try {
      d = plain(await this.#read(address, "get_dict"));
    } catch (e) {
      // Registered but not answering: its contract deploys once the create transaction is final.
      if (/not found|not deployed|no contract|does not exist|execution failed|reverted/i.test(text(e))) {
        return { address, marketId: entry.marketId, owner: entry.owner, status: "creating", outcome: null, outcomeCode: "0", final: false };
      }
      throw e;
    }
    const code = BigInt(d.outcome_code);
    const early = d.resolution_mode === "not_before_date" && Date.now() < parseDate(d.resolution_date);
    const last = d.attempts?.at(-1);
    const final = code > 0n && (await this.#isFinal(address, code, String(d.resolved_at ?? "")));
    const attempts = (d.attempts ?? []).map((a: any) => ({ outcome: a.outcome, sourceUrl: a.source_url, at: a.recorded_at }));
    const tries = code === 0n && !early ? await this.#tries(address, d.owner, attempts) : undefined;
    const plan = tries && resolvePlan(tries, d.resolution_date, this.retry);
    const market: Market = {
      address,
      marketId: d.prediction_market_id,
      owner: d.owner,
      status: code === VOID_CODE ? "void" : code > 0n ? "resolved" : early ? "waiting" : plan?.exhausted ? "undecided" : "open",
      outcome: code > 0n && code !== VOID_CODE ? d.outcome : null,
      outcomeCode: code.toString(),
      final,
      title: d.title,
      description: d.description,
      potentialOutcomes: d.potential_outcomes,
      rules: d.rules,
      kind: d.target_handle ? "tweet_proxy" : "web",
      resolutionMode: d.resolution_mode,
      dataSourceDomains: d.data_source_domains ?? [],
      resolutionDate: d.resolution_date,
      expiresAt: Number(d.refund_after_seconds) > 0
        ? new Date(parseDate(d.resolution_date) + Number(d.refund_after_seconds) * 1000).toISOString() : undefined,
      reasoning: reasoningOf(last?.analysis ?? d.analysis),
      sourceUrl: d.source_url || last?.source_url || undefined,
      attempts,
      resolvePolicy: d.resolve_policy,
      resolvers: (d.resolvers ?? []).map(String),
      resolutionUrls: d.resolution_urls ?? [],
      ...(d.evidence_proxy_url ? { evidenceProxyUrl: d.evidence_proxy_url } : {}),
      allowAdminVoid: Boolean(d.allow_admin_void),
      ...(tries ? { tries } : {}),
      ...(plan?.nextTryAt ? { nextTryAt: plan.nextTryAt } : {}),
    };
    if (final) {
      this.#settled.set(address.toLowerCase(), market);
      this.#sent.delete(address.toLowerCase());
    }
    return market;
  }

  /**
   * Ask the validators to resolve the market now. `sourceUrl` is the page with the answer; it is
   * required when the definition lists domains and unused when it lists fixed pages.
   */
  async resolve(userId: string, address: string, sourceUrl = ""): Promise<{ txHash: string }> {
    const m = await this.get(address);
    if (m.status === "creating") throw new MarketError("not_ready", "The market is still being created");
    if (m.status === "resolved" || m.status === "void") throw new MarketError("already_final", `The market is already ${m.status}`);
    if (m.status === "waiting") throw new MarketError("too_early", `The market resolves on or after ${m.resolutionDate}`);
    if (!sourceUrl && needsSource(m)) throw new MarketError("source_required", "Send the page with the answer");
    const owner = this.walletAddress(userId);
    // Before any GEN moves. A grace period is left to the contract, which knows when it ends.
    const listed = m.resolvers?.some((x) => same(x, owner));
    if (!same(owner, m.owner) && (m.resolvePolicy === "owner" || (m.resolvePolicy === "allowlist" && !listed))) {
      throw new MarketError("not_allowed", "This user may not resolve this market");
    }
    // Same page, same number of earlier attempts: same key, so a retry after a timeout is a no-op.
    const key = createHash("sha256").update(`${address.toLowerCase()}|${sourceUrl}|${m.attempts?.length ?? 0}`).digest("hex").slice(0, 32);
    return this.#inTurn(owner, async () => {
      await this.#fund(owner, GEN / 5n, GEN / 2n);
      const txHash = await this.#write(userId, address, "resolve_with_attempt", [sourceUrl, `sdk:${key}`]);
      this.#remember(address, "resolve", txHash, sourceUrl);
      return { txHash };
    });
  }

  /** Close a market that never settled, once its refund window has passed. The market becomes void. */
  async expire(userId: string, address: string): Promise<{ txHash: string }> {
    const m = await this.get(address);
    if (m.status === "creating") throw new MarketError("not_ready", "The market is still being created");
    if (m.status === "resolved" || m.status === "void") throw new MarketError("already_final", `The market is already ${m.status}`);
    if (!m.expiresAt || Date.now() < Date.parse(m.expiresAt)) {
      throw new MarketError("too_early", m.expiresAt ? `The market can be closed after ${m.expiresAt}` : "The market has no refund window");
    }
    const owner = this.walletAddress(userId);
    return this.#inTurn(owner, async () => {
      await this.#fund(owner, GEN / 5n, GEN / 2n);
      const txHash = await this.#write(userId, address, "expire", []);
      this.#remember(address, "expire", txHash);
      return { txHash };
    });
  }

  /** `ok` is null until the validators decided, then whether the call succeeded. */
  async transaction(txHash: string): Promise<{ txHash: string; status: string; final: boolean; ok: boolean | null }> {
    const t: any = await patient(() => this.#client(this.#rpc).getTransaction({ hash: txHash as any }));
    return { txHash, ...readTransaction(t) };
  }

  /** What the treasury sent to user wallets in the last 24 hours. */
  #sentToday(): bigint {
    this.#topUps = this.#topUps.filter((t) => Date.now() - t.at < DAY);
    return this.#topUps.reduce((sum, t) => sum + t.amount, 0n);
  }

  /** The wallet that tops up the user wallets, or null when none is set. */
  async treasury(): Promise<{ address: string; balance: bigint; sentToday: bigint; dailyLimit: bigint } | null> {
    if (!this.#treasuryKey) return null;
    const { address } = privateKeyToAccount(this.#treasuryKey);
    const pub = createPublicClient({ transport: http(this.#rpc) });
    return { address, balance: await patient(() => pub.getBalance({ address })), sentToday: this.#sentToday(), dailyLimit: this.#daily };
  }

  /** Reads the list of markets ahead of time, so the first lookup is quick. */
  async warm(): Promise<number> {
    return (await this.#registry()).length;
  }

  /** Poll until `done` says so. For scripts and workers; API callers poll the API instead. */
  async waitFor<T>(poll: () => Promise<T>, done: (v: T) => boolean, { intervalMs = 15_000, timeoutMs = 5_400_000 } = {}): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await poll();
      if (done(v)) return v;
      if (Date.now() > end) throw new MarketError("timeout", "Timed out waiting for GenLayer");
      await sleep(intervalMs);
    }
  }

  // ---- chain ----

  #client(endpoint: string, account?: any): any {
    return createClient({ chain: this.#chain, endpoint, ...(account ? { account } : {}) } as any);
  }

  #read(address: string, functionName: string, args: unknown[] = []): Promise<any> {
    return patient(() => this.#client(this.#nodeRpc).readContract({ address, functionName, args }));
  }

  /** One read of the consensus contract about a market. */
  #consensus(functionName: string, ...args: unknown[]): Promise<any> {
    const { address, abi: dataAbi } = this.#chain.consensusDataContract;
    const pub = createPublicClient({ transport: http(this.#rpc) });
    return patient(() => pub.readContract({ address, abi: dataAbi, functionName, args }));
  }

  /** A market's transactions, newest first, in pages, until `enough` says a page went back far enough. */
  async #transactions(address: string, list: string, enough: (oldest: number) => boolean): Promise<any[]> {
    const out: any[] = [];
    for (let from = 0n; from < 1000n; from += 100n) {
      const rows: any[] = await this.#consensus(list, address, from, 100n);
      out.push(...rows);
      if (rows.length < 100 || enough(Number(rows.at(-1).createdTimestamp) * 1000)) break;
    }
    return out;
  }

  /**
   * The transactions that tried to settle a market, oldest first. A page the validators cannot read leaves
   * nothing in the market itself, so they are read from the consensus contract. Only the owner's wallet counts, and
   * what this process sent: anyone can send a transaction to a market, and a stranger's must not use up its tries.
   */
  async #tries(address: string, owner: string, attempts: { sourceUrl: string; at: string }[]): Promise<Try[]> {
    const found = new Map<string, Try>();
    if (this.network === "studionet") {
      for (const a of attempts) found.set(a.at, { action: "resolve", txHash: "", sourceUrl: a.sourceUrl, at: a.at, recorded: true });
    } else {
      const lists = await Promise.all(["getLatestFinalizedTransactions", "getLatestAcceptedTransactions"].map((f) => this.#transactions(address, f, () => false)));
      for (const t of lists.flat()) {
        const c = same(t.sender, owner) ? readCall(t.txCalldata) : undefined;
        const at = Number(t.createdTimestamp) * 1000;
        if (c) found.set(t.txId, { ...c, txHash: t.txId, at: new Date(at).toISOString(), recorded: attempts.some((a) => parseDate(a.at) === at) });
      }
    }
    for (const t of this.#sent.get(address.toLowerCase()) ?? []) if (!found.has(t.txHash)) found.set(t.txHash, t);
    return [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  }

  #remember(address: string, action: Try["action"], txHash: string, sourceUrl = ""): void {
    // Studio lists only recorded attempts, without a hash, so a remembered one would count twice.
    if (this.network === "studionet") return;
    const key = address.toLowerCase();
    this.#sent.set(key, [...(this.#sent.get(key) ?? []), { action, txHash, sourceUrl, at: new Date().toISOString(), recorded: false }]);
  }

  /**
   * Whether the transaction that decided the market is final. Asked of the consensus contract, not of the node:
   * once the market's own deploy is final, the node's "finalized" reads return outcomes that are only accepted.
   */
  async #isFinal(address: string, code: bigint, decidedAt: string): Promise<boolean> {
    if (this.network === "studionet") return (await this.#finalCode(address)) === code;
    const when = parseDate(decidedAt);
    if (!when) return false;
    const lists = await Promise.all(["getLatestFinalizedTransactions", "getLatestAcceptedTransactions"].map((f) => this.#transactions(address, f, (oldest) => oldest < when)));
    const hashes = new Set<string>(lists.flat().filter((t) => Number(t.createdTimestamp) * 1000 === when).map((t) => t.txId));
    if (!decidedIsFinal(await Promise.all([...hashes].map((h) => this.transaction(h))))) return false;
    // Read again: the outcome above may be older than the transaction that is final now.
    const now = plain(await this.#read(address, "get_dict"));
    return BigInt(now.outcome_code) === code && now.resolved_at === decidedAt;
  }

  /** Studionet only: the outcome code in the node's finalized state, 0 when there is none. */
  async #finalCode(address: string): Promise<bigint> {
    const call = abi.calldata.makeCalldataObject("get_outcome_code", [], undefined);
    const data = abi.transactions.serialize([abi.calldata.encode(call), false]);
    const request = { type: "read", to: address, from: `0x${"0".repeat(39)}1`, data, status: "finalized" };
    return patient(async () => {
      const r = await fetch(this.#nodeRpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "gen_call", params: [request] }),
        signal: AbortSignal.timeout(30_000),
      });
      const { result, error } = (await r.json()) as any;
      if (/rate limit/i.test(error?.message ?? "")) throw new Error(error.message);
      const hex = typeof result === "string" ? result : result?.status?.code === 0 ? result.data : undefined;
      // Not finalized yet reads as "contract not found". Anything unexpected also counts as not final.
      if (error || !hex) return 0n;
      return BigInt(abi.calldata.decode(Buffer.from(hex.replace(/^0x/, ""), "hex")) as any);
    });
  }

  /** The newest entry that matches. Stops as soon as it finds one. */
  async #lookup(match: (e: RegistryEntry) => boolean): Promise<RegistryEntry | undefined> {
    for await (const e of this.#entries()) if (match(e)) return e;
    return undefined;
  }

  /** The factory's registry, newest first. */
  async #registry(): Promise<RegistryEntry[]> {
    const out: RegistryEntry[] = [];
    for await (const e of this.#entries()) out.push(e);
    return out;
  }

  async *#entries(): AsyncGenerator<RegistryEntry> {
    const count = Number(await this.#read(this.factory, "get_oracle_count"));
    let learned = false;
    try {
      // Four at a time: quicker than one by one, and gentle on a public RPC.
      for (let top = count - 1; top >= 0; top -= 4) {
        const batch = Array.from({ length: Math.min(4, top + 1) }, (_, k) => top - k);
        yield* await Promise.all(batch.map(async (i) => {
          const known = this.#cache.get(i);
          if (known) return known;
          const e = plain(await this.#read(this.factory, "get_oracle", [i]));
          const entry = { address: e.address, owner: e.owner, marketId: e.prediction_market_id };
          this.#cache.set(i, entry);
          learned = true;
          return entry;
        }));
      }
    } finally {
      if (learned) this.#cache.save();
    }
  }

  async #write(userId: string, address: string, functionName: string, args: unknown[], messageFees = 0n): Promise<string> {
    const account = this.wallets.account(userId);
    const reader = this.#client(this.#nodeRpc, account);
    const fees = await patient(async () => {
      let f: any;
      try {
        f = await reader.estimateTransactionFeesForWrite({ address, functionName, args, value: 0n });
      } catch (e) {
        if (/method.*(not found|does not exist)/i.test(text(e))) return undefined; // no fee policy
        // The testnet's public node cannot simulate a call that reads the web: use the default budget.
        if (!/internal error/i.test(text(e))) throw e;
        f = await reader.estimateTransactionFees();
      }
      if (messageFees > 0n && !f.messageAllocations?.length) {
        f = await reader.estimateTransactionFees({
          executionBudgetPerRound: f.distribution.executionBudgetPerRound,
          totalMessageFees: messageFees,
        });
      }
      return { distribution: f.distribution, feeValue: f.feeValue, ...(f.messageAllocations?.length ? { messageAllocations: f.messageAllocations } : {}) };
    }, { internal: true });
    const sender = this.#client(this.#rpc, account);
    return sendOnce<string>(
      () => sender.writeContract({ address, functionName, args, value: 0n, ...(fees ? { fees } : {}) }),
      () => patient(() => sender.getCurrentNonce({ address: account.address })),
    );
  }

  /** Budget for one market deploy, about 2 GEN on testnet; what is not used is refunded. */
  async #deployFees(): Promise<bigint> {
    if (this.network === "studionet") return 0n;
    const f = await patient(() => this.#client(this.#nodeRpc).estimateTransactionFees({
      leaderTimeunitsAllocation: 300n, validatorTimeunitsAllocation: 300n, appealRounds: 0n,
      executionBudgetPerRound: GEN, rotations: [1n], maxPriceGenPerTimeUnit: 2n,
      storageFeeMaxGasPrice: 300_000_000n, receiptFeeMaxGasPrice: 12_000_000n,
    }), { internal: true });
    return BigInt((f as any).feeValue);
  }

  async #fund(address: string, min = this.#funding.min, target = this.#funding.target): Promise<void> {
    const run = async () => {
      const pub = createPublicClient({ transport: http(this.#rpc) });
      const balance = await patient(() => pub.getBalance({ address: address as `0x${string}` }));
      if (balance >= min) return;
      const topUp = target - balance;
      if (this.network === "studionet") {
        await pub.request({ method: "sim_fundAccount", params: [address, Number(topUp)] } as any);
        return;
      }
      if (!this.#treasuryKey) throw new MarketError("no_funds", "The user wallet needs GEN and no treasury key is set");
      if (this.#sentToday() + topUp > this.#daily) {
        throw new MarketError("treasury_limit", "The treasury reached its limit for 24 hours: raise it, or find out who is using it");
      }
      const chain = { id: this.#chain.id, name: "genlayer", nativeCurrency: { name: "GEN", symbol: "GEN", decimals: 18 }, rpcUrls: { default: { http: [this.#rpc] } } };
      const wallet = createWalletClient({ account: privateKeyToAccount(this.#treasuryKey), chain, transport: http(this.#rpc) });
      // Safe to repeat: this returns as soon as the RPC takes the transaction, so a refusal means it was not sent.
      const hash = await patient(() => wallet.sendTransaction({ to: address as `0x${string}`, value: topUp }));
      this.#topUps.push({ at: Date.now(), amount: topUp });
      const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new MarketError("no_funds", "The treasury top-up failed");
    };
    return this.#inTurn("treasury", run);
  }

  #inTurn<T>(wallet: string, run: () => Promise<T>): Promise<T> {
    const next = (this.#queues.get(wallet) ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => {}).then(() => {
      if (this.#queues.get(wallet) === tail) this.#queues.delete(wallet);
    });
    this.#queues.set(wallet, tail);
    return next;
  }
}

/** True when each attempt needs a page (or a post); false when the definition lists fixed pages. */
export function needsSource(m: Market): boolean {
  return m.kind === "tweet_proxy" || Boolean(m.dataSourceDomains?.length);
}

export interface CreateResult {
  marketId: string;
  owner: string;
  /** Null for a new market until its transaction is accepted: then `find(userId, marketId)` has it. */
  address: string | null;
  txHash: string | null;
}

function reasoningOf(analysis: unknown): string | undefined {
  try {
    return JSON.parse(String(analysis)).reasoning || undefined;
  } catch {
    return undefined;
  }
}


/** The settle call inside a transaction, or undefined for any other call (such as the deploy). */
export function readCall(txCalldata: `0x${string}`): { action: Try["action"]; sourceUrl: string } | undefined {
  try {
    const first = [fromRlp(txCalldata, "hex")].flat()[0] as string;
    const call = plain(abi.calldata.decode(Buffer.from(first.slice(2), "hex")));
    if (call?.[""] === "expire") return { action: "expire", sourceUrl: "" };
    if (["resolve_with_attempt", "resolve"].includes(call?.[""])) return { action: "resolve", sourceUrl: String(call.args?.[0] ?? "") };
  } catch { /* not a method call */ }
  return undefined;
}
