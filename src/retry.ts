// When to try a market again. Each wait is twice the one before; after `maxTries` the market is
// "undecided" and nothing tries it again by itself. Tries are counted from the chain.
export interface RetryPolicy {
  /** Resolves sent before the market counts as undecided. */
  maxTries: number;
  /** The wait after the first try. It doubles after each one. */
  baseMs: number;
  /** The longest wait. */
  maxMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxTries: 5, baseMs: 3600_000, maxMs: 24 * 3600_000 };

/** One transaction that tried to settle a market. */
export interface Try {
  action: "resolve" | "expire";
  at: string;
  txHash: string;
  sourceUrl: string;
  /** False when the validators recorded no answer: the page could not be read, or the vote is not in yet. */
  recorded: boolean;
}

export function waitAfter(tries: number, p: RetryPolicy): number {
  return tries < 1 ? 0 : Math.min(p.baseMs * 2 ** (tries - 1), p.maxMs);
}

export function retryPlan(tries: Try[], p: RetryPolicy): { exhausted: boolean; nextTryAt?: string } {
  if (tries.length >= p.maxTries) return { exhausted: true };
  const last = tries.at(-1);
  return last ? { exhausted: false, nextTryAt: new Date(Date.parse(last.at) + waitAfter(tries.length, p)).toISOString() } : { exhausted: false };
}

/** Reads a market's date. No zone means UTC, as in the contract. */
export function parseDate(s: string): number {
  return Date.parse(/T/.test(s) && !/(Z|[+-]\d{2}:\d{2})$/.test(s) ? s + "Z" : s);
}

/**
 * The plan for resolving a market. `maxTries` counts from the resolution date: a "will X happen by D" market can be
 * tried before D, but those tries must not use up the ones that settle it as "it did not happen".
 */
export function resolvePlan(tries: Try[], resolutionDate: string | undefined, p: RetryPolicy, now = Date.now()) {
  const sent = tries.filter((t) => t.action === "resolve");
  const from = parseDate(resolutionDate ?? "") || 0;
  const due = sent.filter((t) => Date.parse(t.at) >= from);
  return { due, ...retryPlan(now < from ? sent : due, now < from ? { ...p, maxTries: Infinity } : p) };
}
