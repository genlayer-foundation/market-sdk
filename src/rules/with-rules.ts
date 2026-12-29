// Compose extra rules with the market-spec linter, without changing the library.
//
//   import { lintMarketSpec } from "../market-lint/index.ts";
//   import { lintWithRules } from "./with-rules.ts";
//   import { priceQuestionRule } from "./price-question.ts";
//   const result = lintWithRules(lintMarketSpec, spec, { now: new Date() }, [priceQuestionRule()]);
//
// A rule is a pure function: (spec, options) -> issues. It must never fetch anything, so lint
// stays deterministic and offline, like the library itself.

export type Severity = "error" | "warning" | "info";

export interface Issue {
  code: string;
  severity: Severity;
  path: string;
  message: string;
}

export interface Result {
  ok: boolean;
  issues: Issue[];
  errors: Issue[];
  warnings: Issue[];
  infos: Issue[];
}

export type LintRule<Spec = Record<string, unknown>, Options = unknown> = (spec: Spec, options: Options) => Issue[];

export function lintWithRules<Spec, Options>(
  base: (spec: unknown, options?: Options) => Result,
  spec: unknown,
  options: Options,
  rules: LintRule<Spec, Options>[],
): Result {
  const result = base(spec, options);
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return result;
  const extra = rules.flatMap((rule) => rule(spec as Spec, options));
  const issues = [...result.issues, ...extra];
  const errors = issues.filter((i) => i.severity === "error");
  return {
    ok: errors.length === 0,
    issues,
    errors,
    warnings: issues.filter((i) => i.severity === "warning"),
    infos: issues.filter((i) => i.severity === "info"),
  };
}
