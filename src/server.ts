#!/usr/bin/env node
// A small HTTP API over the SDK, for you to host. It stores nothing. Start with one copy: see the README.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { DraftingAgent } from "./agent.ts";
import { MarketClient, MarketError, needsSource, type Market, type NetworkName } from "./client.ts";
import { checkDefinition, loadCatalog } from "./definition.ts";
import { SourceFinder } from "./finder.ts";
import { runKeeper, safeMessage, type KeeperMarket, type KeeperResult, type Searches } from "./keeper.ts";
import { checkUserId } from "./wallets.ts";

const MAX_BODY = 1024 * 1024;
const MAX_CHAT_CHARS = 20_000;
const MAX_LLM_CALLS = 4; // at once; they are slow, and you pay for each
const MAX_KEEPER_MARKETS = 2000;
const GEN = 10n ** 18n;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PAGE: Record<string, [file: string, type: string]> = {
  "/dashboard": ["index.html", "text/html; charset=utf-8"],
  "/dashboard/app.js": ["app.js", "text/javascript"],
  "/dashboard/styles.css": ["styles.css", "text/css"],
  "/dashboard/logo.svg": ["logo.svg", "image/svg+xml"],
};
const HTTP_STATUS: Record<string, number> = { not_found: 404, invalid_definition: 422, no_funds: 503, treasury_limit: 503, busy: 429, not_allowed: 403 };

const digest = (s: string) => createHash("sha256").update(s).digest();

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new MarketError("bad_request", "The body is too large");
    chunks.push(c);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    v = null;
  }
  if (!v || typeof v !== "object") throw new MarketError("bad_request", "The body must be a JSON object");
  return v;
}

const user = (v: unknown) => {
  try {
    return checkUserId(v);
  } catch (e) {
    throw new MarketError("bad_request", (e as Error).message);
  }
};

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new MarketError("bad_request", "The path is not valid URL encoding");
  }
};

export interface ApiOptions {
  token: string;
  client: MarketClient;
  agent?: DraftingAgent;
  /** Finds the answer page when a resolve call brings none. */
  finder?: Pick<SourceFinder, "find">;
  /** Opens the dashboard and nothing else. Without it there is no dashboard: the API token does not belong in a browser. */
  dashboardToken?: string;
  /** The treasury counts as low below this many GEN. */
  treasuryLowGen?: number;
}

export function createApi({ token, client, agent, finder, dashboardToken, treasuryLowGen = 20 }: ApiOptions) {
  if (!token) throw new Error("API_TOKEN is required");
  const expected = digest(`Bearer ${token}`);
  const viewer = dashboardToken ? digest(`Bearer ${dashboardToken}`) : undefined;

  // What the dashboard shows. In memory only: after a restart, the next keeper pass fills it again.
  const seen = new Map<string, { market?: Market; action?: string; detail?: string; checkedAt: string }>();
  const searches: Searches = new Map();
  const keeper: { running: boolean; startedAt?: string; finishedAt?: string; markets: number } = { running: false, markets: 0 };
  const note = (r: KeeperResult) => {
    const { address, action, detail } = r;
    const key = address.toLowerCase();
    const market = r.market ?? seen.get(key)?.market;
    seen.set(key, { action, ...(detail ? { detail } : {}), ...(market ? { market } : {}), checkedAt: new Date().toISOString() });
    if (action !== "none") console.log(JSON.stringify({ keeper: action, address, detail, txHash: r.txHash }));
  };

  async function treasury() {
    const t = await client.treasury();
    if (!t) return null;
    const gen = (wei: bigint) => Number((wei * 100n) / GEN) / 100;
    const balance = gen(t.balance);
    return { address: t.address, balanceGen: balance, sentTodayGen: gen(t.sentToday), dailyLimitGen: gen(t.dailyLimit), lowBelowGen: treasuryLowGen, low: balance < treasuryLowGen };
  }

  async function keep(markets: KeeperMarket[]) {
    Object.assign(keeper, { running: true, startedAt: new Date().toISOString(), markets: markets.length });
    try {
      const t = await treasury().catch(() => null);
      if (t?.low) console.warn(`The treasury is low: ${t.balanceGen} GEN left in ${t.address}`);
      await runKeeper(client, finder, markets, { retry: client.retry, searches, onResult: note });
    } catch (e) {
      console.error(`The keeper stopped: ${safeMessage(e)}`);
    } finally {
      Object.assign(keeper, { running: false, finishedAt: new Date().toISOString() });
    }
  }

  let llmCalls = 0;
  async function llm<T>(run: () => Promise<T>): Promise<T> {
    if (llmCalls >= MAX_LLM_CALLS) throw new MarketError("busy", "Too many questions at once. Try again in a moment.");
    llmCalls++;
    try {
      return await run();
    } finally {
      llmCalls--;
    }
  }

  async function route(req: IncomingMessage): Promise<[number, unknown]> {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const at = `${req.method} ${path}`;
    if (at === "GET /health") return [200, { ok: true, network: client.network, factory: client.factory, agent: Boolean(agent), finder: Boolean(finder) }];
    const auth = digest(req.headers.authorization ?? "");
    const isViewer = viewer !== undefined && at === "GET /v1/status" && timingSafeEqual(auth, viewer);
    if (!isViewer && !timingSafeEqual(auth, expected)) return [401, { error: { code: "unauthorized", message: "Missing or wrong token" } }];

    if (at === "GET /v1/status") {
      return [200, {
        network: client.network, factory: client.factory, agent: Boolean(agent), finder: Boolean(finder),
        treasury: await treasury(), keeper, retry: client.retry,
        markets: [...seen].map(([address, v]) => ({ address, ...v })),
      }];
    }
    if (at === "POST /v1/keeper/run") {
      const { markets } = await body(req);
      if (!Array.isArray(markets) || markets.length > MAX_KEEPER_MARKETS || !markets.every((m: any) => ADDRESS.test(m?.address))) {
        throw new MarketError("bad_request", `Send markets: [{ userId, address }], at most ${MAX_KEEPER_MARKETS}`);
      }
      const list = markets.map((m: any) => ({ userId: user(m.userId), address: m.address as string }));
      if (keeper.running) return [202, { started: false, reason: "The last pass is still running" }];
      void keep(list);
      return [202, { started: true, markets: list.length }];
    }
    if (at === "POST /v1/definitions") {
      if (!agent) throw new MarketError("no_agent", "The drafting agent is not configured");
      const b = await body(req);
      const messages = Array.isArray(b.messages) ? b.messages : typeof b.question === "string" ? [{ role: "user", content: b.question }] : [];
      const valid = messages.length > 0 && messages.length <= 50 && messages.at(-1).role === "user"
        && messages.every((m: any) => ["user", "assistant"].includes(m?.role) && typeof m.content === "string");
      if (!valid) throw new MarketError("bad_request", "Send a question, or messages ending with a user message");
      if (JSON.stringify([messages, b.definition]).length > MAX_CHAT_CHARS) throw new MarketError("bad_request", `The conversation is limited to ${MAX_CHAT_CHARS} characters`);
      return [200, await llm(() => agent.draft(messages, b.definition))];
    }
    if (at === "POST /v1/definitions/check") {
      return [200, checkDefinition((await body(req)).definition, { catalog: await loadCatalog() })];
    }
    if (at === "POST /v1/markets") {
      const b = await body(req);
      const r = await client.create(user(b.userId), b.definition, { marketId: b.marketId });
      return [r.address ? 200 : 202, r];
    }
    if (at === "GET /v1/markets") {
      const userId = user(url.searchParams.get("userId"));
      const marketId = url.searchParams.get("marketId");
      if (!marketId) return [200, { markets: await client.list(userId) }];
      const m = await client.find(userId, marketId);
      if (!m) throw new MarketError("not_found", "Not on chain yet, or its transaction failed: check the transaction");
      return [200, m];
    }
    const market = /^\/v1\/markets\/(0x[0-9a-fA-F]{40})(\/resolve|\/expire|\/source)?$/.exec(path);
    if (market && !market[2] && req.method === "GET") return [200, await client.get(market[1]!)];
    if (market?.[2] && req.method === "POST") {
      if (market[2] === "/source") {
        const m = await client.get(market[1]!);
        if (!finder) throw new MarketError("no_finder", "The source finder is not configured");
        if (!m.dataSourceDomains?.length) throw new MarketError("no_search", "This market does not take a page from a search");
        return [200, await llm(() => finder.find(m))];
      }
      const b = await body(req);
      if (market[2] === "/expire") return [202, await client.expire(user(b.userId), market[1]!)];
      const userId = user(b.userId);
      let sourceUrl: string = b.sourceUrl ?? "";
      if (!sourceUrl && finder) {
        const m = await client.get(market[1]!);
        if (["open", "undecided"].includes(m.status) && needsSource(m) && m.kind !== "tweet_proxy") {
          const found = await llm(() => finder.find(m));
          if (found.status !== "found") throw new MarketError("no_source_yet", found.reason);
          sourceUrl = found.url!;
        }
      }
      return [202, { ...(await client.resolve(userId, market[1]!, sourceUrl)), ...(sourceUrl ? { sourceUrl } : {}) }];
    }
    const tx = /^\/v1\/transactions\/(0x[0-9a-fA-F]{64})$/.exec(path);
    if (tx && req.method === "GET") return [200, await client.transaction(tx[1]!)];
    const wallet = /^\/v1\/wallets\/([^/]+)$/.exec(path);
    if (wallet && req.method === "GET") return [200, { address: client.walletAddress(user(decoded(wallet[1]!))) }];
    return [404, { error: { code: "not_found", message: "No such endpoint" } }];
  }

  return createServer(async (req, res) => {
    const page = req.method === "GET" && viewer ? PAGE[(req.url ?? "").split("?")[0]!] : undefined;
    if (page) {
      // The page itself holds no data: it asks for a token and then reads /v1/status.
      res.writeHead(200, {
        "content-type": page[1], "cache-control": "no-cache", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'",
      }).end(readFileSync(new URL(`../dashboard/${page[0]}`, import.meta.url)));
      return;
    }
    let status: number;
    let out: string;
    try {
      const [code, value] = await route(req);
      status = code;
      out = JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch (e) {
      if (e instanceof MarketError) {
        status = HTTP_STATUS[e.code] ?? (e.code === "bad_request" ? 400 : 409);
        out = JSON.stringify({ error: { code: e.code, message: e.message, details: e.details } });
      } else {
        // Details stay in your log; provider and RPC messages are not for callers.
        console.error(`${req.method} ${req.url?.split("?")[0]} failed: ${safeMessage(e)} ${/rate limit/i.test(String((e as any).details)) ? "(rate limit)" : ""}`);
        status = 502;
        out = JSON.stringify({ error: { code: "upstream", message: "GenLayer or the LLM provider did not answer. Try again." } });
      }
    }
    res.writeHead(status, { "content-type": "application/json" }).end(out);
  });
}

/** A positive number from the environment, or undefined when it is not set. */
function positive(env: NodeJS.ProcessEnv, name: string): number | undefined {
  if (!env[name]) return undefined;
  const n = Number(env[name]);
  if (!(n > 0)) throw new Error(`${name} must be a number above 0`);
  return n;
}

export function clientFromEnv(env = process.env): MarketClient {
  // Each deployment names its own factory, so nobody creates markets in someone else's by accident.
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.MARKET_FACTORY ?? "")) throw new Error("MARKET_FACTORY is required: the address of your factory");
  const maxTries = positive(env, "MAX_TRIES");
  if (maxTries !== undefined && !Number.isInteger(maxTries)) throw new Error("MAX_TRIES must be a whole number");
  const base = positive(env, "RETRY_BASE_MINUTES");
  const longest = positive(env, "RETRY_MAX_MINUTES");
  const daily = positive(env, "TREASURY_DAILY_GEN");
  return new MarketClient({
    network: (env.GENLAYER_NETWORK || "testnetClarke") as NetworkName,
    walletMasterSecret: env.WALLET_MASTER_SECRET ?? "",
    treasuryKey: (env.TREASURY_KEY || undefined) as `0x${string}` | undefined,
    rpc: env.GENLAYER_RPC,
    nodeRpc: env.GENLAYER_NODE_RPC,
    factory: env.MARKET_FACTORY,
    cacheFile: env.CACHE_FILE || undefined,
    ...(daily ? { treasuryDaily: BigInt(Math.round(daily * 1000)) * (GEN / 1000n) } : {}),
    retry: {
      ...(maxTries ? { maxTries } : {}),
      ...(base ? { baseMs: base * 60_000 } : {}),
      ...(longest ? { maxMs: longest * 60_000 } : {}),
    },
  });
}

export function agentFromEnv(env = process.env): DraftingAgent | undefined {
  if (!env.LLM_API_KEY) return undefined;
  return new DraftingAgent(
    { apiKey: env.LLM_API_KEY, model: env.LLM_MODEL || "openai/gpt-5-mini", baseUrl: env.LLM_BASE_URL || undefined },
    { priceFeedMessage: env.PRICE_FEED_MESSAGE || undefined },
  );
}

/** Same provider as the agent. The search tool is OpenRouter's; for another provider pass your own `searchTool`. */
export function finderFromEnv(env = process.env): SourceFinder | undefined {
  if (!env.LLM_API_KEY) return undefined;
  return new SourceFinder({
    apiKey: env.LLM_API_KEY,
    model: env.FINDER_MODEL || env.LLM_MODEL || "openai/gpt-5-mini",
    baseUrl: env.LLM_BASE_URL || undefined,
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "127.0.0.1"; // set 0.0.0.0 only behind a proxy that speaks HTTPS
  const client = clientFromEnv();
  createApi({
    token: process.env.API_TOKEN ?? "", client, agent: agentFromEnv(), finder: finderFromEnv(),
    dashboardToken: process.env.DASHBOARD_TOKEN || undefined, treasuryLowGen: positive(process.env, "TREASURY_LOW_GEN"),
  }).listen(port, host, () => console.log(`market API on ${host}:${port}, ${process.env.DASHBOARD_TOKEN ? "dashboard at /dashboard" : "no dashboard: DASHBOARD_TOKEN is not set"}`));
  client.warm().then((n) => console.log(`${n} markets in the factory`), (e) => console.error(`The list of markets was not read: ${safeMessage(e)}`));
}
