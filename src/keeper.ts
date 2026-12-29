#!/usr/bin/env node
// The keeper: one pass over your markets. It resolves the ones that are due, waits longer after each try,
// and closes the expired ones. The API runs it, so one process signs everything. Run this file on a
// schedule (cron): it only tells the API which markets to look at.
//   node src/keeper.ts markets.json      [{ "userId": "...", "address": "0x..." }, ...]
import { readFileSync } from "node:fs";
import { needsSource, type Market, type MarketClient } from "./client.ts";
import type { SourceFinder } from "./finder.ts";
import { DEFAULT_RETRY, resolvePlan, retryPlan, waitAfter, type RetryPolicy } from "./retry.ts";

export interface KeeperMarket {
  userId: string;
  address: string;
}

export interface KeeperResult extends KeeperMarket {
  action: "none" | "resolving" | "expiring" | "not_yet" | "needs_source" | "undecided" | "error";
  detail?: string;
  txHash?: string;
  /** The market as it was before the action. */
  market?: Market;
}

type Client = Pick<MarketClient, "get" | "resolve" | "expire">;

/** Searches that found nothing, per market. They cost LLM calls, so they also wait longer each time. */
export type Searches = Map<string, { count: number; at: number }>;

const PENDING_MS = 15 * 60_000; // a transaction this recent may still be with the validators

export async function runKeeper(
  client: Client,
  finder: Pick<SourceFinder, "find"> | undefined,
  markets: KeeperMarket[],
  { now = new Date(), retry = DEFAULT_RETRY, searches = new Map(), onResult }:
    { now?: Date; retry?: RetryPolicy; searches?: Searches; onResult?: (r: KeeperResult) => void } = {},
): Promise<KeeperResult[]> {
  let current: Market | undefined; // so that an error still says which market it was
  const step = async ({ userId, address }: KeeperMarket): Promise<Omit<KeeperResult, "userId" | "address">> => {
    current = undefined;
    const m = (current = await client.get(address));
    const did = (action: KeeperResult["action"], more: Partial<KeeperResult> = {}) => ({ action, market: m, ...more });
    if (m.status !== "open" && m.status !== "undecided") return did("none", { detail: m.status });
    const closings = (m.tries ?? []).filter((t) => t.action === "expire");
    if (now.getTime() - Date.parse(m.tries?.at(-1)?.at ?? "") < PENDING_MS) return did("none", { detail: "just sent, waiting for the validators" });

    const expired = m.expiresAt !== undefined && now.getTime() >= Date.parse(m.expiresAt);
    const close = async () => {
      const plan = retryPlan(closings, retry);
      if (plan.exhausted) return did("undecided", { detail: "closing it failed too many times" });
      if (plan.nextTryAt && now.getTime() < Date.parse(plan.nextTryAt)) return did("none", { detail: `closing again after ${plan.nextTryAt}` });
      return did("expiring", await client.expire(userId, address));
    };
    const plan = resolvePlan(m.tries ?? [], m.resolutionDate, retry, now.getTime());
    const tries = plan.due;
    if (plan.exhausted) return expired ? close() : did("undecided", { detail: `tried ${tries.length} times without an answer` });
    if (!expired && plan.nextTryAt && now.getTime() < Date.parse(plan.nextTryAt)) return did("none", { detail: `next try after ${plan.nextTryAt}` });

    if (!needsSource(m)) {
      // Fixed pages. Past the refund window with a try on record, stop trying and refund.
      if (expired && tries.length) return close();
      return did("resolving", await client.resolve(userId, address));
    }
    if (!finder || m.kind === "tweet_proxy") return did("needs_source");
    const key = address.toLowerCase();
    const searched = searches.get(key);
    const again = searched ? searched.at + waitAfter(searched.count, retry) : 0;
    if (now.getTime() < again) return did("none", { detail: `next search after ${new Date(again).toISOString()}` });
    const found = await finder.find(m, now);
    if (found.status === "found" && !(expired && tries.some((t) => t.sourceUrl === found.url))) {
      searches.delete(key);
      return did("resolving", { detail: found.url, ...(await client.resolve(userId, address, found.url)) });
    }
    // Refund only when the page was already tried, or after two searches, some time apart, came back empty:
    // never because nobody looked, and never because one search went wrong.
    if (expired && (found.status === "found" || searched)) return close();
    searches.set(key, { count: (searched?.count ?? 0) + 1, at: now.getTime() });
    return did("not_yet", { detail: found.reason });
  };
  const out: KeeperResult[] = [];
  for (const { userId, address } of markets) {
    let r: KeeperResult;
    try {
      r = { userId, address, ...(await step({ userId, address })) };
    } catch (e) {
      r = { userId, address, action: "error", detail: safeMessage(e), ...(current ? { market: current } : {}) };
    }
    out.push(r);
    onResult?.(r);
  }
  return out;
}

/** The first line of an error, without addresses: an RPC address can hold a key. */
export function safeMessage(e: unknown): string {
  return String((e as Error)?.message ?? e).split("\n")[0]!.replace(/\b(?:https?|wss?):\/\/\S+/gi, "[address]").slice(0, 300);
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: keeper.ts <markets.json>");
  const url = process.env.MARKET_API_URL || `http://127.0.0.1:${process.env.PORT || 8080}`;
  const r = await fetch(`${url}/v1/keeper/run`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.API_TOKEN ?? ""}` },
    body: JSON.stringify({ markets: JSON.parse(readFileSync(file, "utf8")) }),
  });
  console.log(await r.text());
  if (!r.ok) process.exitCode = 1;
}
