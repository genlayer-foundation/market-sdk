import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { abi } from "genlayer-js";
import { toHex, toRlp } from "viem";
import {
  checkDefinition, createApi, decidedIsFinal, defaultMarketId, DraftingAgent, MarketClient, MarketError, newMasterSecret, onAllowedDomain, readTransaction, runKeeper,
  clientFromEnv, readCall, RegistryCache, retryPlan, score, sendOnce, waitAfter, SourceFinder, toCreateParams, UserWallets, type FoundSource, type Market, type MarketDefinition, type Question, type Try, patient, safeMessage,
} from "../src/index.ts";
import { mapsSourceFailureToOutcome } from "../src/lint/text.ts";
import { loadCatalog, snapshotCatalog } from "../src/definition.ts";

const SECRET = "11".repeat(32);
const now = new Date("2026-12-22T00:00:00Z");
const good: MarketDefinition = {
  title: "Will the Fed Chair say \"recession\" at the March 2027 FOMC press conference?",
  description: "Whether the Chair says the word.",
  potentialOutcomes: ["Yes", "No"],
  rules: ["Yes if the Chair says it.", "If no listed source shows the result, the market stays undetermined."],
  dataSourceDomains: ["www.federalreserve.gov"],
  resolutionDate: "2027-03-31",
};

test("wallets: stable, distinct, and strict about ids", () => {
  const w = new UserWallets(SECRET);
  assert.equal(w.addressFor("a"), new UserWallets(SECRET).addressFor("a"));
  assert.notEqual(w.addressFor("a"), w.addressFor("b"));
  assert.notEqual(w.addressFor("a"), new UserWallets(SECRET, 2).addressFor("a"));
  for (const bad of ["", " a", "a\n", "x".repeat(129), "e\u0301", "a\ud800", 7]) assert.throws(() => w.addressFor(bad as string));
  assert.equal(JSON.stringify(w), "{}");
  assert.equal(newMasterSecret().length, 64);
});

test("wallets: a bad secret is refused without being printed", () => {
  for (const bad of ["zz".repeat(32), "abcd"]) {
    assert.throws(() => new UserWallets(bad), (e: Error) => !e.message.includes(bad));
  }
});

test("check: passes a good definition, reports a bad one", () => {
  assert.equal(checkDefinition(good, { now }).ok, true);
  const bad = checkDefinition({ ...good, rules: ["No if the result cannot be determined."] }, { now });
  assert.ok(bad.errors.some((e) => e.code === "rules.silent_refund"));
  assert.equal(checkDefinition(null, { now }).ok, false);
});

test("check: spots a price question", () => {
  const r = checkDefinition({ ...good, title: "Will BTC close above $150,000 on March 31, 2027?" }, { now });
  assert.equal(r.priceFeed, true);
  assert.equal(checkDefinition(good, { now }).priceFeed, false);
});

test("create params match the contract", () => {
  const { kind, params } = toCreateParams(good, "m-1");
  assert.equal(kind, "web");
  assert.deepEqual(params.get("data_source_domains"), ["federalreserve.gov"]);
  assert.equal(params.get("resolve_policy"), "owner");
  assert.equal(params.get("refund_after_seconds"), 1209600n);
  assert.equal(params.has("owner"), false);
});

test("market id: same user and definition, same id, whatever the key order", () => {
  const shuffled = Object.fromEntries(Object.entries(good).reverse()) as unknown as MarketDefinition;
  assert.equal(defaultMarketId("0xAB", good), defaultMarketId("0xab", shuffled));
  assert.notEqual(defaultMarketId("0xab", good), defaultMarketId("0xcd", good));
});

/** A provider that answers with the given tool calls, in order, and records what it was sent. */
function llm(...answers: unknown[]) {
  const sent: any[] = [];
  const fetchFn = (async (url: any, init: any) => {
    if (String(url).includes("gym.genlayer")) throw new Error("offline");
    sent.push(JSON.parse(init.body));
    const args = answers[Math.min(sent.length, answers.length) - 1];
    return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "propose", arguments: JSON.stringify(args) } }] } }] });
  }) as typeof fetch;
  return { sent, agent: new DraftingAgent({ apiKey: "k", model: "m" }, { fetch: fetchFn }) };
}
const ask = [{ role: "user" as const, content: "Will the Fed Chair say recession?" }];

test("agent: repairs a definition with the check's errors", async () => {
  const { agent, sent } = llm({ status: "ready", reply: "x", definition: { ...good, potentialOutcomes: ["Yes"] } }, { status: "ready", reply: "ok", definition: good });
  const d = await agent.draft(ask, undefined, now);
  assert.equal(d.status, "ready");
  assert.equal(sent.length, 2);
  assert.match(sent[1].messages.at(-1).content, /outcome/i);
});

test("agent: asks again after a broken answer", async () => {
  const { agent, sent } = llm({ status: "nonsense" }, { status: "ready", reply: "ok", definition: good });
  assert.equal((await agent.draft(ask, undefined, now)).status, "ready");
  assert.equal(sent.length, 2);
  await assert.rejects(llm({ status: "nonsense" }).agent.draft(ask, undefined, now), /unknown status/);
});

test("agent: gives up after three tries and says so", async () => {
  const { agent, sent } = llm({ status: "ready", reply: "x", definition: { ...good, potentialOutcomes: ["Yes"] } });
  const d = await agent.draft(ask, undefined, now);
  assert.equal(d.status, "invalid");
  assert.equal(sent.length, 3);
});

test("agent: hands price questions over, and never drops the current definition", async () => {
  const { agent, sent } = llm({ status: "price_feed", reply: "Use a feed." });
  const d = await agent.draft(ask, good, now);
  assert.deepEqual(d, { status: "price_feed", reply: "Use a feed." });
  assert.ok(sent[0].messages.some((m: any) => m.content.startsWith("Current definition:")));
});

// ---- API ----
const client = new MarketClient({ walletMasterSecret: SECRET });
const { agent } = llm({ status: "ready", reply: "ok", definition: { ...good, resolutionDate: "2099-01-01" } });
const calls: unknown[][] = [];
client.create = async (...a) => (calls.push(a), { marketId: "m-1", owner: "0x1", address: null, txHash: "0x2" });
client.get = async () => { throw new MarketError("not_found", "nope"); };
client.list = async () => { throw new Error("rpc https://secret-rpc.example/key failed"); };
const server = createApi({ token: "t0k", client, agent }).listen(0);
after(() => server.close());
const call = async (method: string, path: string, body?: unknown, token = "t0k") => {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return { status: r.status, body: (await r.json()) as any };
};

test("api: only health is public", async () => {
  assert.equal((await call("GET", "/health", undefined, "wrong")).status, 200);
  assert.equal((await call("POST", "/v1/markets", {}, "wrong")).status, 401);
  assert.throws(() => createApi({ token: "", client }));
});

test("api: question in, definition out, then create", async () => {
  const d = await call("POST", "/v1/definitions", { question: "Will the Fed Chair say recession?" });
  assert.equal(d.body.status, "ready");
  const c = await call("POST", "/v1/markets", { userId: "u1", definition: d.body.definition });
  assert.equal(c.status, 202);
  assert.equal(calls[0]![0], "u1");
});

test("api: expire reaches the client with the user", async () => {
  client.expire = async (...a) => (calls.push(["expire", ...a]), { txHash: "0x3" });
  const address = `0x${"2".repeat(40)}`;
  assert.equal((await call("POST", `/v1/markets/${address}/expire`, { userId: "u1" })).status, 202);
  assert.deepEqual(calls.at(-1), ["expire", "u1", address]);
});

test("api: bad input is a 4xx, and upstream errors do not leak", async () => {
  assert.equal((await call("POST", "/v1/definitions", { messages: [{ role: "system", content: "x" }] })).status, 400);
  assert.equal((await call("POST", "/v1/markets", "not json")).status, 400);
  assert.equal((await call("POST", "/v1/markets", { userId: " u" })).status, 400);
  assert.equal((await call("GET", `/v1/markets/0x${"1".repeat(40)}`)).status, 404);
  assert.equal((await call("GET", "/nope")).status, 404);
  assert.equal((await call("GET", "/v1/wallets/%E0")).status, 400);
  const up = await call("GET", "/v1/markets?userId=u1");
  assert.equal(up.status, 502);
  assert.ok(!JSON.stringify(up.body).includes("secret-rpc"));
});

test("api: wallet address matches the SDK", async () => {
  assert.equal((await call("GET", "/v1/wallets/u%201")).body.address, client.walletAddress("u 1"));
});

test("send: repeats a rate-limited send only when nothing was broadcast", async () => {
  const limited = Object.assign(new Error("An unknown RPC error occurred."), { details: "Rate Limit Exceeded" });
  const run = async (error: Error, moves: boolean) => {
    let sends = 0;
    const send = async () => {
      if (++sends === 1) throw error;
      return "0xhash";
    };
    const out = await sendOnce(send, async () => (moves ? sends : 0), { pauseMs: 1 }).catch(() => "thrown");
    return [out, sends];
  };
  assert.deepEqual(await run(limited, false), ["0xhash", 2]);
  assert.deepEqual(await run(Object.assign(new Error("failed"), { cause: { code: -32017 } }), false), ["0xhash", 2]);
  assert.deepEqual(await run(limited, true), ["thrown", 1]);
  assert.deepEqual(await run(new Error("socket hang up"), false), ["thrown", 1]);
});

test("reads: an internal error is repeated only where asked", async () => {
  const run = async (internal: boolean) => {
    let n = 0;
    const out = await patient(async () => { if (++n < 3) throw new Error("Internal error"); return "ok"; }, { pauseMs: 1, internal }).catch(() => "thrown");
    return [out, n];
  };
  assert.deepEqual(await run(true), ["ok", 3]);
  assert.deepEqual(await run(false), ["thrown", 1]);
});

test("transaction: a lost vote is a failure, also once final; a timeout is not decided yet", () => {
  const ok = (t: object) => readTransaction(t).ok;
  assert.equal(ok({ statusName: "COMMITTING" }), null);
  assert.equal(ok({ statusName: "ACCEPTED", resultName: "MAJORITY_AGREE", txExecutionResultName: "FINISHED_WITH_RETURN" }), true);
  assert.equal(ok({ statusName: "ACCEPTED", txExecutionResultName: "FINISHED_WITH_ERROR" }), false);
  assert.equal(ok({ statusName: "UNDETERMINED" }), false);
  // Live on Clarke: 0xc42d…ba42 was LEADER_TIMEOUT, then settled its market two minutes later.
  for (const statusName of ["LEADER_TIMEOUT", "VALIDATORS_TIMEOUT"]) assert.equal(ok({ statusName }), null);
  assert.equal(ok({ statusName: "FINALIZED", resultName: "MAJORITY_DISAGREE", txExecutionResultName: "FINISHED_WITH_RETURN" }), false);
  assert.deepEqual(readTransaction({ statusName: "FINALIZED", resultName: "MAJORITY_AGREE" }), { status: "FINALIZED", final: true, ok: true });
  // Seen on Clarke: a leader timed out, no other validator took it, and it became final without a vote.
  assert.equal(ok({ statusName: "FINALIZED", resultName: "IDLE", txExecutionResultName: "NOT_VOTED" }), false);
  // Seen on Studio: the leader answered, the validators timed out, the market stayed open.
  assert.equal(ok({ statusName: "FINALIZED", result_name: "TIMEOUT", txExecutionResultName: "FINISHED_WITH_RETURN" }), false);
  assert.equal(ok({ statusName: "FINALIZED", result_name: "MAJORITY_AGREE", txExecutionResultName: "FINISHED_WITH_RETURN" }), true);
});

test("final: only once everything that took effect in the deciding second is final", () => {
  const tx = (final: boolean, ok: boolean | null) => ({ final, ok });
  assert.equal(decidedIsFinal([]), false);
  assert.equal(decidedIsFinal([tx(false, true)]), false);
  assert.equal(decidedIsFinal([tx(true, true)]), true);
  assert.equal(decidedIsFinal([tx(true, false)]), false, "a failed transaction decides nothing");
  assert.equal(decidedIsFinal([tx(true, true), tx(false, true)]), false, "either one may have decided it");
  assert.equal(decidedIsFinal([tx(true, true), tx(true, false)]), true);
});

test("catalogue: sites that refuse validators are blocked, in the bundled and the live list", async () => {
  const live = { generatedAt: "x", sources: [
    { source: "en.wikipedia.org", status: "direct" }, { source: "site.api.espn.com", status: "direct" },
    { source: "www.espncricinfo.com", status: "alt", alternative: "www.espn.com" }, { source: "www.bbc.com", status: "direct" },
  ] };
  const loaded = await loadCatalog((async () => Response.json(live)) as typeof fetch);
  assert.deepEqual(loaded.sources.map((s) => s.status), ["blocked", "blocked", "blocked", "direct"]);
  assert.ok(!JSON.stringify(loaded).includes("www.espn.com"), "a refused site is nobody's alternative");
  for (const s of snapshotCatalog.sources) {
    if (/(^|\.)(wikipedia\.org|espn\.com)$/.test(s.source)) assert.equal(s.status, "blocked", s.source);
    assert.doesNotMatch(s.alternative ?? "", /wikipedia\.org|espn\.com/);
  }
  const wiki = { ...good, dataSourceDomains: undefined, resolutionURLs: ["https://en.wikipedia.org/wiki/Recession"] };
  assert.ok(checkDefinition(wiki, { now }).warnings.some((w) => w.code === "sources.catalog_blocked"));
});

// ---- dataset ----
const { questions } = JSON.parse(readFileSync(new URL("../dataset/questions.json", import.meta.url), "utf8")) as { questions: Question[] };

test("dataset: ids are unique and every question says what it expects", () => {
  assert.equal(new Set(questions.map((q) => q.id)).size, questions.length);
  for (const q of questions) assert.ok(q.question && q.type && (q.expect.status || q.expect.statusIn), q.id);
});

test("score: passes a match, names each mismatch", () => {
  const q: Question = { id: "q", type: "speech", question: "?", expect: { status: "ready", outcomes: ["Yes", "No"], sources: ["federalreserve.gov"], after: "2027-03-17" } };
  assert.deepEqual(score(q, { status: "ready", reply: "", definition: good }), []);
  const off = score(q, { status: "ready", reply: "", definition: { ...good, dataSourceDomains: ["example.com"], resolutionDate: "2027-01-01" } });
  assert.equal(off.length, 2);
  assert.equal(score(q, { status: "price_feed", reply: "" }).length, 1);
});

const market = (over: Partial<Market> = {}): Market => ({
  address: `0x${"3".repeat(40)}`, marketId: "m", owner: "0x1", status: "open", outcome: null, outcomeCode: "0", final: false,
  title: "T", rules: ["R"], potentialOutcomes: ["Yes", "No"], kind: "web", resolutionMode: "not_before_date",
  dataSourceDomains: ["federalreserve.gov"], resolutionDate: "2026-12-01", expiresAt: "2026-12-15T00:00:00.000Z", attempts: [], ...over,
});
const says = (...contents: string[]) => {
  const sent: any[] = [];
  const f = (async (_: any, init: any) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: contents[Math.min(sent.length, contents.length) - 1] } }] });
  }) as typeof fetch;
  return { sent, finder: new SourceFinder({ apiKey: "k", model: "m" }, { fetch: f }) };
};

test("finder: only domains of the market, one repair, then an error", async () => {
  const ok = says('{"status":"found","url":"https://evil.example/a","reason":"x"}', 'Here:\n{"status":"found","url":"https://www.federalreserve.gov/a.htm","reason":"official"}');
  assert.deepEqual(await ok.finder.find(market()), { status: "found", url: "https://www.federalreserve.gov/a.htm", reason: "official" });
  assert.deepEqual(ok.sent[0].tools[0].parameters.allowed_domains, ["federalreserve.gov"]);
  assert.equal((await says('{"status":"not_yet","reason":"later"}').finder.find(market())).status, "not_yet");
  for (const bad of ['{"status":"found","url":"https://evil.example/a"}', "no idea", ""]) {
    await assert.rejects(says(bad).finder.find(market()), /usable|empty/, "a broken search is not an empty one: expired markets are refunded on that");
  }
  for (const bad of ["https://federalreserve.gov.evil.io/", "https://federalreserve.gov@evil.io/", "ftp://federalreserve.gov/", "nope"]) {
    assert.equal(onAllowedDomain(bad, ["federalreserve.gov"]), false, bad);
  }
});

const PAGE = "https://www.federalreserve.gov/a";
const sentAt = (...when: string[]): Try[] => when.map((at) => ({ action: "resolve", at, txHash: "0x1", sourceUrl: PAGE, recorded: false }));
const FOUND: FoundSource = { status: "found", url: PAGE, reason: "" }, NOT_YET: FoundSource = { status: "not_yet", reason: "" };

test("keeper: resolves what is due, rests between tries, refunds only after looking", async () => {
  const at = new Date("2026-12-10T00:00:00Z"), late = new Date("2026-12-20T00:00:00Z");
  const looked = (hoursAgo: number) => new Map([[market().address, { count: 1, at: late.getTime() - hoursAgo * 3600_000 }]]);
  const run = async (m: Market, found: FoundSource | undefined, now = at, searches = new Map()) => {
    const did: string[] = [];
    const client = {
      get: async () => m,
      resolve: async (_u: string, _a: string, s = "") => (did.push(`resolve ${s}`), { txHash: "0x1" }),
      expire: async () => (did.push("expire"), { txHash: "0x2" }),
    };
    const [r] = await runKeeper(client, found && { find: async () => found }, [{ userId: "u", address: m.address }], { now, searches });
    return [r!.action, ...did];
  };
  const five = sentAt("2026-12-05T00:00:00Z", "2026-12-05T01:00:00Z", "2026-12-05T03:00:00Z", "2026-12-05T07:00:00Z", "2026-12-05T15:00:00Z");
  assert.deepEqual(await run(market(), FOUND), ["resolving", `resolve ${PAGE}`]);
  assert.deepEqual(await run(market(), NOT_YET), ["not_yet"]);
  assert.deepEqual(await run(market(), undefined), ["needs_source"]);
  assert.deepEqual(await run(market({ status: "waiting" }), FOUND), ["none"]);
  assert.deepEqual(await run(market({ tries: sentAt("2026-12-09T23:30:00Z") }), FOUND), ["none"], "1 h after the first try");
  assert.deepEqual(await run(market({ tries: sentAt("2026-12-09T22:30:00Z") }), FOUND), ["resolving", `resolve ${PAGE}`]);
  assert.deepEqual(await run(market({ tries: sentAt("2026-12-09T20:00:00Z", "2026-12-09T22:30:00Z") }), FOUND), ["none"], "2 h after the second");
  assert.deepEqual(await run(market({ status: "undecided", tries: five }), FOUND), ["undecided"]);
  assert.deepEqual(await run(market({ status: "undecided", tries: five }), FOUND, late), ["expiring", "expire"]);
  assert.deepEqual(await run(market(), NOT_YET, late), ["not_yet"], "one empty search is not enough for a refund");
  assert.deepEqual(await run(market(), NOT_YET, late, looked(0.5)), ["none"]);
  assert.deepEqual(await run(market(), NOT_YET, late, looked(2)), ["expiring", "expire"]);
  assert.deepEqual(await run(market(), undefined, late), ["needs_source"]);
  assert.deepEqual(await run(market(), FOUND, late), ["resolving", `resolve ${PAGE}`]);
  assert.deepEqual(await run(market({ tries: sentAt("2026-12-15T00:00:00Z") }), FOUND, late), ["expiring", "expire"]);
  assert.deepEqual(await run(market({ tries: sentAt("2026-12-19T23:55:00Z") }), FOUND, late), ["none"], "still with the validators");
  assert.deepEqual(await run(market({ dataSourceDomains: [] }), undefined), ["resolving", "resolve "]);
});

test("keeper: a page that always fails gets a few tries, not one per pass", async () => {
  const tries: Try[] = [];
  let expired = 0, finds = 0;
  const start = Date.parse("2026-12-02T00:00:00Z");
  let now = new Date(start);
  const client = {
    get: async () => market({ tries: [...tries], ...(tries.length >= 5 ? { status: "undecided" as const } : {}) }),
    resolve: async () => (tries.push(...sentAt(now.toISOString())), { txHash: "0x1" }),
    expire: async () => (expired++, tries.push({ ...sentAt(now.toISOString())[0]!, action: "expire" }), { txHash: "0x2" }),
  };
  for (let i = 0; i < 96 * 12; i++) {
    now = new Date(start + i * 900_000);
    await runKeeper(client, { find: async () => (finds++, FOUND) }, [{ userId: "u", address: market().address }], { now });
  }
  assert.equal(tries.length, 5);
  assert.equal(finds, 5);
  assert.equal(expired, 0);
  const gaps = tries.slice(1).map((t, i) => (Date.parse(t.at) - Date.parse(tries[i]!.at)) / 3600_000);
  assert.deepEqual(gaps, [1, 2, 4, 8]);
});

test("keeper: a deadline market keeps its tries for after the deadline", async () => {
  const tries: Try[] = [], start = Date.parse("2026-12-01T00:00:00Z"), date = "2026-12-21";
  let now = new Date(start), expired = 0;
  const m = () => market({ resolutionMode: "event_before_deadline", dataSourceDomains: [], resolutionDate: date, expiresAt: "2027-01-04T00:00:00.000Z", tries: [...tries] });
  const client = {
    get: async () => m(),
    resolve: async () => (tries.push(...sentAt(now.toISOString())), { txHash: "0x1" }),
    expire: async () => (expired++, { txHash: "0x2" }),
  };
  for (let i = 0; i < 24 * 4 * 30; i++) {
    now = new Date(start + i * 900_000);
    await runKeeper(client, undefined, [{ userId: "u", address: m().address }], { now });
  }
  const after = tries.filter((t) => Date.parse(t.at) >= Date.parse(date));
  assert.equal(after.length, 5, "all of MAX_TRIES are left at the deadline");
  assert.equal(after[0]!.at, "2026-12-21T00:00:00.000Z");
  assert.ok(tries.length - after.length <= 24, "about once a day before it");
  assert.equal(expired, 0);
});

test("keeper: errors do not show RPC addresses", () => {
  assert.equal(safeMessage(new Error("HTTP request failed: https://rpc.example/v1/KEY123\nmore")), "HTTP request failed: [address]");
});

test("check: hostile text is refused fast, and the silent refund check still works", () => {
  const start = performance.now();
  const evil = (n: number) => ({ ...good, potentialOutcomes: ["a", "b"], rules: Array(Math.ceil(n / 3900)).fill("a if data ".repeat(390)) });
  checkDefinition(evil(8000), { now });
  assert.equal(checkDefinition(evil(200_000), { now }).errors[0]!.code, "definition.too_long");
  assert.ok(performance.now() - start < 1000);
  for (const [text, outcome, found] of [
    ["No if the result cannot be determined.", "No", true],
    ["The market is No when the source is unavailable", "No", true],
    ["If the source is unavailable, the market resolves to No.", "No", true],
    ["If the page can't be read, it settles as \"U.S.\"", "U.S.", true],
    ["If the source is unavailable, the market stays undetermined.", "No", false],
    ["If the source is down it stays open. Resolves No if he loses.", "No", false],
    ["If the source is unavailable nothing resolves as noted.", "No", false],
  ] as const) assert.equal(mapsSourceFailureToOutcome(text, outcome), found, text);
});

test("agent: settings come from the host, never from the model", async () => {
  const { agent } = llm({ status: "ready", reply: "ok", definition: { ...good, resolvePolicy: "anyone", refundAfterSeconds: 1, extra: 1 } });
  const d = (await agent.draft(ask, { ...good, refundAfterSeconds: 86_400 }, now)).definition as any;
  assert.deepEqual([d.resolvePolicy, d.refundAfterSeconds, d.extra, d.title], [undefined, 86_400, undefined, good.title]);
});

test("api: many questions at once are refused, long ones too, and no dashboard without its own token", async () => {
  let release = () => {};
  const held = new Promise<any>((ok) => (release = () => ok({ status: "needs_input", reply: "" })));
  const s = createApi({ token: "t", client, agent: { draft: () => held } as any }).listen(0);
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const post = (question: string) => fetch(`${url}/v1/definitions`, { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ question }) });
  assert.equal((await post("x".repeat(20_001))).status, 400);
  const first = [1, 2, 3, 4].map(() => post("q"));
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal((await post("q")).status, 429);
  release();
  assert.deepEqual((await Promise.all(first)).map((r) => r.status), [200, 200, 200, 200]);
  assert.equal((await fetch(`${url}/dashboard`)).status, 401);
  s.close();
});

test("keeper: searches that find nothing also wait longer", async () => {
  let finds = 0;
  const searches = new Map(), start = Date.parse("2026-12-02T00:00:00Z");
  const client = { get: async () => market(), resolve: async () => ({ txHash: "" }), expire: async () => ({ txHash: "" }) };
  for (let i = 0; i < 96; i++) {
    await runKeeper(client, { find: async () => (finds++, NOT_YET) }, [{ userId: "u", address: market().address }], { now: new Date(start + i * 900_000), searches });
  }
  assert.equal(finds, 5); // hours 0, 1, 3, 7, 15
});

test("retry: doubles up to the longest wait, then stops", () => {
  const p = { maxTries: 4, baseMs: 60_000, maxMs: 150_000 };
  assert.deepEqual([0, 1, 2, 3].map((n) => waitAfter(n, p)), [0, 60_000, 120_000, 150_000]);
  assert.deepEqual(retryPlan([], p), { exhausted: false });
  assert.deepEqual(retryPlan(sentAt("2026-12-01T00:00:00.000Z"), p), { exhausted: false, nextTryAt: "2026-12-01T00:01:00.000Z" });
  assert.equal(retryPlan(sentAt("a", "b", "c", "d"), p).exhausted, true);
});

test("tries: reads a settle call, ignores a deploy", () => {
  // The failed resolve of 0x9758…E4F9 on Clarke, as the chain returns it.
  const call = abi.calldata.encode(abi.calldata.makeCalldataObject("resolve_with_attempt", [PAGE, "sdk:1"], undefined));
  const rlp = (parts: Uint8Array[]) => toRlp(parts.map((x) => toHex(x)));
  assert.deepEqual(readCall(rlp([call, new Uint8Array()])), { action: "resolve", sourceUrl: PAGE });
  assert.equal(readCall(rlp([new TextEncoder().encode("# code"), call])), undefined);
  assert.equal(readCall("0x"), undefined);
});

test("registry cache: trusts an entry once it is final, survives a restart, ignores another factory", () => {
  const file = join(mkdtempSync(join(tmpdir(), "cache-")), "sub", "registry.json");
  const e = { address: "0x1", owner: "0x2", marketId: "m" }, t = 1_000_000_000_000, h = 3600_000;
  const c = new RegistryCache("net:f", file);
  c.set(0, e, t);
  assert.deepEqual(c.get(0, t + 1000), e);
  assert.equal(c.get(0, t + h), undefined);
  c.set(0, e, t + 2 * h);
  assert.deepEqual(c.get(0, t + 100 * h), e);
  c.save();
  assert.deepEqual(new RegistryCache("net:f", file).get(0, t + 100 * h), e);
  assert.equal(new RegistryCache("net:other", file).get(0, t + 100 * h), undefined);
  c.set(0, { ...e, address: "0x9" }, t + 101 * h); // replaced by an appeal: not trusted yet
  assert.equal(c.get(0, t + 102 * h), undefined);
});

test("env: the factory is required and limits must make sense", () => {
  const env = { WALLET_MASTER_SECRET: SECRET, MARKET_FACTORY: `0x${"a".repeat(40)}` };
  assert.equal(clientFromEnv(env).retry.maxTries, 5);
  assert.deepEqual(clientFromEnv({ ...env, MAX_TRIES: "3", RETRY_BASE_MINUTES: "10", RETRY_MAX_MINUTES: "30" }).retry, { maxTries: 3, baseMs: 600_000, maxMs: 1_800_000 });
  assert.throws(() => clientFromEnv({ ...env, MARKET_FACTORY: "" }), /MARKET_FACTORY/);
  for (const bad of ["0", "x", "1.5"]) assert.throws(() => clientFromEnv({ ...env, MAX_TRIES: bad }), /MAX_TRIES/);
});

test("api: the keeper runs in the background and the status shows it", async () => {
  const m = market({ status: "undecided", tries: sentAt("2026-12-05T00:00:00Z"), expiresAt: undefined });
  let release = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  const client = { network: "testnetClarke", factory: "0xf", retry: { maxTries: 1, baseMs: 1, maxMs: 1 }, get: async () => (await held, m), treasury: async () => ({ address: "0xt", balance: 1234n * 10n ** 16n, sentToday: 5n * 10n ** 17n, dailyLimit: 10n ** 20n }) } as unknown as MarketClient;
  const s = createApi({ token: "t", client, dashboardToken: "view" }).listen(0);
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const req = async (method: string, path: string, token: string, b?: unknown) => {
    const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${token}` }, ...(b ? { body: JSON.stringify(b) } : {}) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const list = { markets: [{ userId: "u", address: m.address }] };
  assert.equal((await req("POST", "/v1/keeper/run", "view", list)).status, 401, "the dashboard token only reads");
  assert.equal((await req("GET", `/v1/markets/${m.address}`, "view")).status, 401);
  assert.equal((await req("POST", "/v1/keeper/run", "t", { markets: [{ userId: "u", address: "x" }] })).status, 400);
  assert.deepEqual((await req("POST", "/v1/keeper/run", "t", list)).body, { started: true, markets: 1 });
  assert.equal((await req("POST", "/v1/keeper/run", "t", list)).body.started, false, "one pass at a time");
  release();
  await new Promise((ok) => setTimeout(ok, 50));
  const st = (await req("GET", "/v1/status", "view")).body;
  assert.deepEqual(st.treasury, { address: "0xt", balanceGen: 12.34, sentTodayGen: 0.5, dailyLimitGen: 100, lowBelowGen: 20, low: true });
  assert.equal(st.keeper.running, false);
  assert.equal(st.markets[0].action, "undecided");
  assert.equal(st.markets[0].market.tries.length, 1);
  assert.ok(!("userId" in st.markets[0]), "user ids stay out of the dashboard");
  const page = await fetch(`${url}/dashboard`);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal((await fetch(`${url}/dashboard/app.js`)).status, 200);
  assert.equal((await fetch(`${url}/dashboard/../package.json`)).status, 401);
  s.close();
});

test("api: resolve without a page uses the finder", async () => {
  let answer: FoundSource = { status: "found", url: "https://www.federalreserve.gov/a", reason: "" };
  const got: unknown[] = [];
  const client = { get: async () => market(), resolve: async (...a: unknown[]) => (got.push(a[2]), { txHash: "0x1" }) } as unknown as MarketClient;
  const s = createApi({ token: "t", client, finder: { find: async () => answer } }).listen(0);
  const post = (path: string) => fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/v1/markets/${market().address}${path}`, {
    method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ userId: "u" }),
  });
  assert.deepEqual(await (await post("/resolve")).json(), { txHash: "0x1", sourceUrl: answer.url });
  answer = { status: "not_yet", reason: "Not published" };
  const no = await post("/resolve");
  assert.equal(no.status, 409);
  assert.equal(((await no.json()) as any).error.code, "no_source_yet");
  assert.equal(((await (await post("/source")).json()) as any).status, "not_yet");
  assert.deepEqual(got, ["https://www.federalreserve.gov/a"]);
  s.close();
});

test("PDF files are accepted, as a fixed page and from the finder", async () => {
  const pdf = "https://www.federalreserve.gov/a.pdf";
  const { dataSourceDomains, ...rest } = good;
  assert.equal(checkDefinition({ ...rest, resolutionURLs: [pdf] }, { now }).ok, true);
  assert.equal((await says(JSON.stringify({ status: "found", url: pdf })).finder.find(market())).url, pdf);
});
