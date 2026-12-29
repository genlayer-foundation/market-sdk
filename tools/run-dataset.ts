// Runs the dataset through the drafting agent and scores every definition.
//   LLM_API_KEY=... node tools/run-dataset.ts [--type speech] [--id price-btc] [--no-follow-ups] [--out results.local.json]
import { readFileSync, writeFileSync } from "node:fs";
import type { Draft, Message } from "../src/agent.ts";
import { score, type Question } from "../src/score.ts";
import { agentFromEnv } from "../src/server.ts";

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const agent = agentFromEnv();
if (!agent) throw new Error("LLM_API_KEY is required");
const { questions } = JSON.parse(readFileSync(new URL("../dataset/questions.json", import.meta.url), "utf8")) as { questions: Question[] };
const todo = questions.filter((q) => (!arg("--type") || q.type === arg("--type")) && (!arg("--id") || q.id === arg("--id")));

async function run(q: Question) {
  const messages: Message[] = [{ role: "user", content: q.question }];
  const turns: { user: string; draft: Draft }[] = [];
  const problems: string[] = [];
  let current: Draft["definition"];
  try {
    for (const user of [q.question, ...(process.argv.includes("--no-follow-ups") ? [] : (q.followUps ?? []))]) {
      if (turns.length) messages.push({ role: "user", content: user });
      const before = JSON.stringify(current);
      const draft = await agent!.draft(messages, current);
      messages.push({ role: "assistant", content: draft.reply });
      turns.push({ user, draft });
      if (turns.length === 1) problems.push(...score(q, draft));
      else if (draft.status !== "ready") problems.push(`follow-up ${turns.length - 1}: ${draft.status}`);
      else if (JSON.stringify(draft.definition) === before) problems.push(`follow-up ${turns.length - 1}: nothing changed`);
      current = draft.definition ?? current;
    }
  } catch (e) {
    problems.push(`error: ${(e as Error).message}`);
  }
  console.log(`${problems.length ? "FAIL" : "ok  "} ${q.id}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  return { id: q.id, type: q.type, problems, turns };
}

// Four at a time: quick, without tripping a provider's rate limit.
const results: Awaited<ReturnType<typeof run>>[] = [];
const queue = [...todo];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let q = queue.shift(); q; q = queue.shift()) results.push(await run(q));
}));
const types = [...new Set(todo.map((q) => q.type))];
for (const t of types) {
  const of = results.filter((r) => r.type === t);
  console.log(`${t}: ${of.filter((r) => !r.problems.length).length}/${of.length}`);
}
console.log(`total: ${results.filter((r) => !r.problems.length).length}/${results.length}`);
const out = arg("--out") ?? "results.local.json";
writeFileSync(out, JSON.stringify(results, null, 2));
