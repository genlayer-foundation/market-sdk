// One market end to end on a live network: define, create, wait, resolve, read.
//   WALLET_MASTER_SECRET=... TREASURY_KEY=... node tools/live.ts <definition.json> <userId> [sourceUrl]
import { readFileSync } from "node:fs";
import { clientFromEnv } from "../src/server.ts";

const [file, userId, sourceUrl = ""] = process.argv.slice(2);
if (!file || !userId) throw new Error("usage: live.ts <definition.json> <userId> [sourceUrl]");
const client = clientFromEnv();
const started = Date.now();
const log = (what: string, v: unknown = "") =>
  console.log(`${new Date().toISOString()} +${Math.round((Date.now() - started) / 1000)}s ${what} ${typeof v === "string" ? v : JSON.stringify(v)}`);

const settled = async (txHash: string) => {
  const t = await client.waitFor(() => client.transaction(txHash), (x) => x.ok !== null);
  log("transaction", t);
  if (!t.ok) throw new Error("the transaction failed");
};

const created = await client.create(userId, JSON.parse(readFileSync(file, "utf8")));
log("create", created);
if (created.txHash) await settled(created.txHash);
const market = await client.waitFor(() => client.find(userId, created.marketId), (m) => m !== null);
log("accepted", { address: market!.address, status: market!.status });
const open = await client.waitFor(() => client.get(market!.address), (m) => m.status !== "creating", { intervalMs: 60_000 });
log("deployed", { status: open.status });
if (open.status === "open") {
  const r = await client.resolve(userId, open.address, sourceUrl);
  log("resolve", r);
  await settled(r.txHash);
}
log("result", await client.get(open.address));
// Accepted is not final: an appeal can still change it.
const done = await client.waitFor(() => client.get(open.address), (m) => m.final || m.status === "open", { intervalMs: 60_000 });
log("final", { status: done.status, outcome: done.outcome, final: done.final });
