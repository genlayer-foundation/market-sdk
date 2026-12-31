# INTEGRATIONS

## Outbound

| Target | Transport | Auth (env var) | Endpoint | Cadence | Degrades to | Source |
|---|---|---|---|---|---|---|
| GenLayer chain RPC | JSON-RPC | user wallets from `WALLET_MASTER_SECRET`; `TREASURY_KEY` | `GENLAYER_RPC`, default `https://rpc.testnet-chain.genlayer.com` | per create, resolve, top-up, transaction read, finality check, and count of tries (consensus data contract) | rate limits retried, then an error | `src/client.ts` (`#write`, `#fund`, `transaction`, `#isFinal`, `#tries`) |
| GenLayer node RPC | JSON-RPC (`gen_call`) | none | `GENLAYER_NODE_RPC`, default `https://rpc.clarke.genlayer.com` | per read | rate limits retried, then an error | `src/client.ts` (`#read`) |
| Intelligent Oracle v2 factory | on-chain | user wallet | `MARKET_FACTORY`, required by the API | per create and registry read | error | `src/client.ts` (`#create`, `#entries`) |
| LLM provider | HTTPS, OpenAI-compatible | `LLM_API_KEY` | `LLM_BASE_URL`, `LLM_MODEL` | up to 3 calls per draft | unset key: `/v1/definitions` answers `no_agent` | `src/agent.ts` (`#complete`) |
| LLM provider with web search | HTTPS; OpenRouter `openrouter:web_search` tool by default | `LLM_API_KEY` | `LLM_BASE_URL`, `FINDER_MODEL` | up to 2 calls per search | unset key: the caller must send `sourceUrl`; the keeper reports `needs_source` | `src/finder.ts` (`#complete`) |
| Gym source catalogue | HTTPS GET | none | `https://gym.genlayer.foundation/api/benchmarks/sources-bench/sources` | per draft and check; Wikipedia and ESPN are then marked blocked, whatever it says | bundled snapshot, corrected the same way | `src/definition.ts` (`loadCatalog`, `correctCatalog`) |

## Inbound

| Source | Transport | Auth | Entry point | Source |
|---|---|---|---|---|
| The host's backend | HTTP JSON on `HOST` (default `127.0.0.1`) and `PORT` | `API_TOKEN` (bearer) | `/v1/*`; `/health` is open | `src/server.ts` |
| Scheduler (cron) | HTTP `POST /v1/keeper/run`, sent by `src/keeper.ts <markets.json>` to `MARKET_API_URL` | `API_TOKEN` | `/v1/keeper/run` | `src/server.ts`, `src/keeper.ts` |
| Browser | HTTP | `DASHBOARD_TOKEN` (reads `/v1/status` only; unset: no dashboard) | `/dashboard` | `src/server.ts`, `dashboard/` |
