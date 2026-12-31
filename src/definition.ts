// A market definition: what is asked, the possible outcomes, the rules, the sources and the one
// moment it resolves. Same JSON as the Intelligent Oracle v2 market spec.
import { lintMarketSpec } from "./lint/index.ts";
import type { CatalogLookup } from "./lint/types.ts";
import { priceQuestionRule } from "./rules/price-question.ts";
import { lintWithRules, type Issue } from "./rules/with-rules.ts";
import snapshot from "./catalog-snapshot.json" with { type: "json" };

export interface MarketDefinition {
  kind?: "web" | "tweet_proxy";
  title: string;
  description: string;
  potentialOutcomes: string[];
  rules: string[];
  /** ISO date (00:00 UTC) or datetime. */
  resolutionDate: string;
  /** not_before_date: resolves on or after the date. event_before_deadline: the event may settle it earlier. */
  resolutionMode?: "not_before_date" | "event_before_deadline";
  noEventOutcome?: string;
  /** Domains the answer page must come from, or fixed pages. Never both. */
  dataSourceDomains?: string[];
  resolutionURLs?: string[];
  targetHandle?: string;
  evidenceProxyUrl?: string;
  noEventSentinel?: string;
  anchorRequired?: boolean;
  /** Default "owner": only the user's own wallet resolves. */
  resolvePolicy?: "owner" | "allowlist" | "anyone" | "anyone_after_grace";
  resolvers?: string[];
  graceSeconds?: number;
  allowAdminVoid?: boolean;
  voidDelaySeconds?: number;
  refundAfterSeconds?: number;
}

export interface CheckResult {
  ok: boolean;
  errors: Issue[];
  warnings: Issue[];
  /** A price feed would settle this better than validators reading pages. */
  priceFeed: boolean;
}

export const DEFAULTS = { resolvePolicy: "owner", refundAfterSeconds: 14 * 24 * 3600 } as const;

export interface Catalog {
  generatedAt: string;
  sources: { source: string; status: string; alternative?: string }[];
}

/**
 * Sites the catalogue lists as readable, but that refused many validators on Testnet Clarke in December 2026
 * (HTTP 429 or 403). Remove one here once the catalogue is measured again.
 */
const REFUSES_VALIDATORS = ["wikipedia.org", "espn.com"];
const refuses = (source = "") => {
  const host = source.split("/")[0]!.toLowerCase();
  return REFUSES_VALIDATORS.some((h) => host === h || host.endsWith(`.${h}`));
};

/** Marks those sites as blocked, and no longer offers them as another site's alternative. */
export function correctCatalog(catalog: Catalog): Catalog {
  const sources = catalog.sources.map((s) =>
    refuses(s.source) || (s.status === "alt" && refuses(s.alternative)) ? { source: s.source, status: "blocked" } : s);
  return { ...catalog, sources };
}

export const snapshotCatalog = correctCatalog(snapshot as Catalog);
/** GenVM gives a market about 4 KB for all its text, so nothing longer can be created. */
export const MAX_DEFINITION_CHARS = 10_000;
const CATALOG_URL = "https://gym.genlayer.foundation/api/benchmarks/sources-bench/sources";
const HOST = /^[a-zA-Z0-9._\-/]{1,200}$/;

/** The live catalogue of sources validators can read; the bundled snapshot when it is unreachable. */
export async function loadCatalog(fetchFn: typeof fetch = fetch): Promise<Catalog> {
  try {
    const r = await fetchFn(CATALOG_URL, { signal: AbortSignal.timeout(4000) });
    const data = (await r.json()) as Catalog;
    if (!r.ok || !Array.isArray(data?.sources)) return snapshotCatalog;
    // The list goes into a prompt: drop anything that is not a plain host.
    const sources = data.sources.filter((s) => HOST.test(s?.source ?? "") && (!s.alternative || HOST.test(s.alternative)));
    return correctCatalog({ generatedAt: String(data.generatedAt), sources });
  } catch {
    return snapshotCatalog;
  }
}

export function catalogLookup(catalog: Catalog): CatalogLookup {
  const byHost = new Map<string, Catalog["sources"][number]>();
  for (const s of catalog.sources) {
    const host = s.source.split("/")[0]!.toLowerCase().replace(/^www\./, "");
    if (!byHost.has(host) || !s.source.includes("/")) byHost.set(host, s);
  }
  return (host) => {
    let h = host.toLowerCase().replace(/^www\./, "");
    while (h.includes(".")) {
      const hit = byHost.get(h);
      if (hit) return { status: hit.status as "direct" | "alt" | "blocked", alternative: hit.alternative };
      h = h.slice(h.indexOf(".") + 1);
    }
    return undefined;
  };
}

/** Free, offline, deterministic. Errors block creation; warnings do not. */
export function checkDefinition(
  definition: unknown,
  { catalog = snapshotCatalog, now = new Date() }: { catalog?: Catalog; now?: Date } = {},
): CheckResult {
  if ((JSON.stringify(definition) ?? "").length > MAX_DEFINITION_CHARS) {
    const tooLong: Issue = { code: "definition.too_long", severity: "error", path: "", message: `The definition is limited to ${MAX_DEFINITION_CHARS} characters.` };
    return { ok: false, errors: [tooLong], warnings: [], priceFeed: false };
  }
  const spec = definition && typeof definition === "object" ? { ...DEFAULTS, ...definition } : definition;
  const r = lintWithRules(lintMarketSpec, spec, { now, catalog: catalogLookup(catalog) }, [priceQuestionRule()] as never);
  // Owner-only is this SDK's intended default, not a finding.
  const warnings = r.warnings.filter((i) => i.code !== "policy.owner_only");
  const isPrice = (i: Issue) => i.code === "question.price_feed_handoff";
  return { ok: r.ok, errors: r.errors, warnings, priceFeed: r.issues.some(isPrice) };
}

/** Arguments of the factory's `create_oracle(kind, params)`. */
export function toCreateParams(d: MarketDefinition, marketId: string) {
  const kind = d.kind ?? "web";
  const p = new Map<string, unknown>([
    ["prediction_market_id", marketId],
    ["title", d.title],
    ["description", d.description],
    ["potential_outcomes", d.potentialOutcomes],
    ["rules", d.rules],
    ["resolution_date", d.resolutionDate],
    ["resolution_mode", d.resolutionMode ?? (kind === "tweet_proxy" ? "event_before_deadline" : "not_before_date")],
    ["resolve_policy", d.resolvePolicy ?? DEFAULTS.resolvePolicy],
    ["refund_after_seconds", BigInt(d.refundAfterSeconds ?? DEFAULTS.refundAfterSeconds)],
  ]);
  if (d.noEventOutcome) p.set("no_event_outcome", d.noEventOutcome);
  if (d.resolvers?.length) p.set("resolvers", d.resolvers);
  if (d.graceSeconds) p.set("grace_seconds", BigInt(d.graceSeconds));
  if (d.allowAdminVoid) {
    p.set("allow_admin_void", true);
    p.set("void_delay_seconds", BigInt(d.voidDelaySeconds ?? 0));
  }
  if (kind === "web") {
    const domains = (d.dataSourceDomains ?? []).map((x) => x.trim().toLowerCase().replace(/^www\./, "")).filter(Boolean);
    if (domains.length) p.set("data_source_domains", domains);
    else p.set("resolution_urls", d.resolutionURLs ?? []);
  } else {
    p.set("target_handle", String(d.targetHandle ?? "").replace(/^@/, ""));
    p.set("evidence_proxy_url", d.evidenceProxyUrl);
    p.set("anchor_required", d.anchorRequired ?? true);
    if (d.noEventSentinel) p.set("no_event_sentinel", d.noEventSentinel);
  }
  return { kind, params: p };
}
