// Compares one draft with what the dataset expects. Returns the problems; none means a pass.
import type { Draft } from "./agent.ts";
import { CATCH_ALL_OUTCOME_RE } from "./lint/constants.ts";

export interface Question {
  id: string;
  type: string;
  question: string;
  /** Changes the user asks for next, one at a time. */
  followUps?: string[];
  expect: {
    status?: string;
    statusIn?: string[];
    outcomes?: string[];
    minOutcomes?: number;
    catchAll?: boolean;
    mode?: string;
    noEvent?: string;
    /** At least one of these must be among the sources. */
    sources?: string[];
    /** The resolution date must be later than this. */
    after?: string;
  };
  /** The real answer, for events that already happened. */
  settled?: { outcome: string; sourceUrl: string; why: string };
  forbidInTitle?: string;
  forbidInRules?: string;
  forbidSources?: string[];
  note?: string;
}

/** "Other" in the languages the dataset uses. */
const CATCH_ALL = new RegExp(`${CATCH_ALL_OUTCOME_RE.source}|\\b(?:otr[oa]s?|ningun[oa])\\b`, "i");
const norm = (s: string) => s.trim().toLowerCase();

export function score(q: Question, d: Draft): string[] {
  const out: string[] = [];
  const e = q.expect;
  const allowed = e.statusIn ?? (e.status ? [e.status] : []);
  if (allowed.length && !allowed.includes(d.status)) out.push(`status ${d.status}, expected ${allowed.join(" or ")}`);
  const m = d.definition;
  if (d.status !== "ready" || !m) return out;

  const labels = m.potentialOutcomes.map(norm);
  if (e.outcomes && [...labels].sort().join("|") !== e.outcomes.map(norm).sort().join("|")) out.push(`outcomes ${m.potentialOutcomes.join(" / ")}`);
  if (e.minOutcomes && labels.length < e.minOutcomes) out.push(`only ${labels.length} outcomes`);
  if (e.catchAll && !m.potentialOutcomes.some((o) => CATCH_ALL.test(o))) out.push("no catch-all outcome");
  if (e.mode && (m.resolutionMode ?? "not_before_date") !== e.mode) out.push(`mode ${m.resolutionMode ?? "not_before_date"}`);
  if (e.noEvent && norm(m.noEventOutcome ?? "") !== norm(e.noEvent)) out.push(`no-event outcome ${m.noEventOutcome ?? "missing"}`);
  if (e.after && !(Date.parse(m.resolutionDate) > Date.parse(e.after))) out.push(`resolves ${m.resolutionDate}, expected after ${e.after}`);

  const hosts = [...(m.dataSourceDomains ?? []), ...(m.resolutionURLs ?? []).map((u) => new URL(u).hostname)].map(norm);
  const under = (host: string, root: string) => host === root || host.endsWith(`.${root}`);
  if (e.sources && !hosts.some((h) => e.sources!.some((s) => under(h, s)))) out.push(`sources ${hosts.join(", ") || "none"}`);
  for (const s of q.forbidSources ?? []) if (hosts.some((h) => under(h, s))) out.push(`uses ${s}`);
  if (q.forbidInTitle && norm(m.title).includes(q.forbidInTitle)) out.push(`title keeps "${q.forbidInTitle}"`);
  if (q.forbidInRules && m.rules.some((r) => norm(r).includes(q.forbidInRules!))) out.push(`a rule says "${q.forbidInRules}"`);
  return out;
}
