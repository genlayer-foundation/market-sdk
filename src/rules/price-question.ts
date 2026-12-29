// Example lint rule: "price question handoff".
//
// A question that is settled by an asset's market price at a time ("Will BTC close above
// 100,000 USD on 1 Jan?", "Will EUR/USD be below 1.05 at month end?") does not need validators
// to read and judge web pages: a price-feed oracle answers it deterministically, faster and
// cheaper. This rule flags such drafts and suggests settling them from a price feed instead.
//
// It is a heuristic and only warns by default. Keep a flagged market when the question needs
// judgement a feed cannot give (an announced price, a listing event, an official fixing
// published only as text).

import type { Issue, LintRule, Severity } from "./with-rules.ts";

export interface PriceQuestionOptions {
  /** Severity of the finding. Default "warning" (never blocks). */
  severity?: Severity;
  /** Message override, e.g. to name the price feed your platform offers. */
  message?: string;
  /** Extra asset words to recognise, lowercase (e.g. a token your platform lists). */
  extraAssets?: string[];
}

interface SpecLike {
  title?: unknown;
  description?: unknown;
  rules?: unknown;
  potentialOutcomes?: unknown;
}

// Price vocabulary: the question is about a quoted price or rate.
const PRICE_TERMS =
  /\b(price[sd]?|pric(?:ing)|trad(?:e|es|ed|ing)\s+(?:above|below|over|under|at)|clos(?:e|es|ed|ing)\s+(?:above|below|over|under|at|higher|lower)|market\s+cap(?:itali[sz]ation)?|exchange\s+rate|spot\s+rate|quoted?\s+at|worth\s+(?:more|less)\s+than|(?:all[- ]time|record)\s+high)\b/i;

// Assets usually covered by price feeds: crypto, FX, commodities, equity indices, stocks.
const ASSET_TERMS = [
  "bitcoin", "btc", "ether", "ethereum", "eth", "stablecoin", "token", "coin", "crypto",
  "gold", "silver", "platinum", "copper", "crude", "oil", "brent", "wti", "natural gas",
  "stock", "stocks", "share price", "shares", "equity", "index", "s&p 500", "s&p500", "nasdaq",
  "dow jones", "ftse", "nikkei", "dax", "usd", "eur", "jpy", "gbp", "chf", "cny", "dollar",
  "euro", "yen", "pound sterling", "forex", "fx",
];

// A currency or asset pair (BTC/USD, EUR-USD) or a $TICKER.
const PAIR = /\b[A-Z]{2,6}\s?[/-]\s?[A-Z]{2,6}\b/;
const TICKER = /\$[A-Z]{2,6}\b/;
// A numeric threshold: 100,000 / 1.05 / $3k / 5000 USD.
const THRESHOLD = /(?:[$€£¥]\s?\d|\d[\d,.]*\s?(?:k|m|bn|usd|eur|usdt|usdc|dollars?|euros?)\b|\b(?:above|below|over|under|exceed(?:s|ed)?|reach(?:es|ed)?|hit(?:s)?|at least|at most|higher than|lower than)\s+\$?\d)/i;

const DEFAULT_MESSAGE =
  "This question is settled by an asset's market price. A price-feed oracle answers it " +
  "deterministically and faster than validators reading web pages: consider settling it from " +
  "a price feed instead. Keep it here only if it needs judgement a feed cannot give.";

function texts(spec: SpecLike): string[] {
  const out: string[] = [];
  for (const key of ["title", "description"] as const) {
    if (typeof spec[key] === "string") out.push(spec[key] as string);
  }
  for (const key of ["rules", "potentialOutcomes"] as const) {
    const v = spec[key];
    if (Array.isArray(v)) for (const item of v) if (typeof item === "string") out.push(item);
  }
  return out;
}

function hasAsset(text: string, extra: string[]): boolean {
  const lower = ` ${text.toLowerCase()} `;
  return [...ASSET_TERMS, ...extra].some((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(lower);
  });
}

/** True when the draft looks like a price question. Exported for tests and other tools. */
export function looksLikePriceQuestion(spec: SpecLike, extraAssets: string[] = []): boolean {
  const all = texts(spec).join("\n");
  if (!all) return false;
  const priced = PRICE_TERMS.test(all) || PAIR.test(all) || TICKER.test(all);
  const asset = hasAsset(all, extraAssets) || PAIR.test(all) || TICKER.test(all);
  return priced && asset && THRESHOLD.test(all);
}

export function priceQuestionRule(opts: PriceQuestionOptions = {}): LintRule<SpecLike> {
  const severity = opts.severity ?? "warning";
  const extra = (opts.extraAssets ?? []).map((a) => a.toLowerCase());
  return (spec) => {
    if (!looksLikePriceQuestion(spec, extra)) return [];
    const issue: Issue = {
      code: "question.price_feed_handoff",
      severity,
      path: "title",
      message: opts.message ?? DEFAULT_MESSAGE,
    };
    return [issue];
  };
}
