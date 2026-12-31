# Market SDK

Define a market in plain language, put it on GenLayer, and resolve it at one moment.

> **Testnet preview.** It runs on GenLayer's Testnet Clarke only; do not use it with real money. The API can still
> change.

- **SDK** (TypeScript) for your backend, and an optional **HTTP API** over it that you host.
- **One wallet per user**, derived from one master secret. No wallet database.
- **No state of its own.** Market definitions, evidence, outcomes and reasoning live on GenLayer, in
  the Intelligent Oracle v2 contracts. This code only signs, sends and reads.

## The life of a market

1. **Define.** A user asks a question. The agent answers with a market definition: title,
   outcomes, rules, sources and resolution date. The user asks for changes until it is right.
2. **Create.** The definition goes on-chain from that user's wallet. It cannot change afterwards.
3. **Resolve.** On the resolution date, the source finder searches the market's domains for the page
   with the answer and submits it. GenLayer validators read the page, apply the rules and agree on an
   outcome. If the page does not settle it, the market stays open and is tried again.
4. **Read.** Use the outcome once `final` is `true`.

## Start the API

You need Node 24.2 or later, and three things for `.env`:

- **Test GEN** for the treasury wallet (`TREASURY_KEY`): claim it from the
  [testnet faucet](https://testnet-faucet.genlayer.foundation). Creating a market sets aside about 2 GEN; what is not used comes back.
- **A market factory** (`MARKET_FACTORY`), the contract that creates your markets. For a first try, use our test factory on
  Testnet Clarke: `0x2E85Bf37BC90a3c9d9E33eBeE33Cce9C8705ef9d`. For anything more, deploy your own, because a factory's owner can change
  the code of new markets:

  ```bash
  git clone https://github.com/genlayerlabs/intelligent-oracle && cd intelligent-oracle/scripts
  npm install
  # PRIVATE_KEY: a wallet with test GEN. It becomes the factory's owner.
  NETWORK=testnetClarke GENLAYER_RPC=https://rpc.clarke.genlayer.com PRIVATE_KEY=0x... npm run deploy
  ```

- **A model provider key** (`LLM_API_KEY`), for example from OpenRouter, for drafting definitions and finding sources.

Make up long random values for `API_TOKEN` and `WALLET_MASTER_SECRET` (`openssl rand -hex 32`). Then:

```bash
pnpm install
cp .env.example .env      # fill it in; the file is git-ignored
node --env-file=.env src/server.ts
```

Every call except `/health` needs `Authorization: Bearer <API_TOKEN>`. Call it from your backend only:
whoever holds the token can act for any user. It listens on `127.0.0.1`. To reach it from another machine, put an
HTTPS proxy in front, set `HOST`, and limit how often each of your users can call it.

| Call | Send | Get |
|---|---|---|
| `POST /v1/definitions` | `question`, or `messages` (the whole conversation) and the current `definition` | `status`, `reply`, `definition`, `check` |
| `POST /v1/definitions/check` | `definition` | `ok`, `errors`, `warnings`, `priceFeed` |
| `POST /v1/markets` | `userId`, `definition`, optional `marketId` | `marketId`, `owner`, `txHash`; `address` if it already exists |
| `GET /v1/markets?userId=&marketId=` | | the market; without `marketId`, the user's markets |
| `GET /v1/markets/:address` | | `status`, `outcome`, `final`, `reasoning`, `attempts` |
| `POST /v1/markets/:address/resolve` | `userId`, optional `sourceUrl` | `txHash`, `sourceUrl`; without a `sourceUrl` the finder searches for one |
| `POST /v1/markets/:address/source` | | what the finder would submit: `status`, `url`, `reason` |
| `POST /v1/markets/:address/expire` | `userId` | `txHash`; closes an unsettled market as void after its closing date |
| `POST /v1/keeper/run` | `markets`: a list of `userId` and `address` | `started`; the pass runs in the background |
| `GET /v1/status` | | treasury balance and what it sent today, last keeper pass, and every market it saw with its tries |
| `GET /v1/transactions/:hash` | | `status`, `ok`, `final` |
| `GET /v1/wallets/:userId` | | `address` |

`status` of a definition: `ready`, `needs_input` (the reply asks one question), `price_feed` (a price feed
answers it better), `not_marketable`, or `invalid`.

`status` of a market: `creating`, `waiting` (its date has not come), `open` (can be resolved now),
`undecided` (tried as often as allowed, see below), `resolved`, or `void` (closed without an outcome).
This API reports outcomes. It never holds or moves your users' stakes: what happens to them on `void` is up to your product.

Errors look like `{ "error": { "code": "too_early", "message": "..." } }`.

## Resolve markets on their date

A contract cannot wake itself up or search the web, so something on your side must do two things: notice that
a market is due, and find the page with the answer. Both are included.

- **The source finder** is a model with web search. It looks only at the domains in the definition and picks
  one page. It uses the same LLM key as the drafting agent.
- **The keeper** makes one pass over your markets: it skips those not due, resolves the ones that are,
  and closes the expired ones as void. It runs inside the API, so one process signs every transaction. A
  schedule on your side only says which markets to look at.

```bash
# markets.json: [{ "userId": "user-81723", "address": "0x..." }]
node --env-file=.env src/keeper.ts markets.json      # calls POST /v1/keeper/run
```

Run it from cron, for example every 15 minutes. If the last pass is still running, the call does nothing.

```
*/15 * * * * cd /srv/market-sdk && node --env-file=.env src/keeper.ts markets.json
```

`MARKET_API_URL` points it at another host; the default is this machine. Drop a market from the file once it is
final.

### Retries

| Setting | Default | What it does |
|---|---|---|
| `RETRY_BASE_MINUTES` | 60 | The wait after the first try. It doubles each time: 1 h, 2 h, 4 h, 8 h |
| `RETRY_MAX_MINUTES` | 1440 | The longest wait |
| `MAX_TRIES` | 5 | After this many tries without an answer, the market is `undecided` and the keeper stops |

- `MAX_TRIES` counts from the resolution date. A "will X happen by D" market can also be tried before D, at most
  about once a day; those tries do not count, so all of them are left to settle it after D.
- Only transactions from the owner's wallet count. Anyone can send one to a market, and a stranger's changes nothing.
- A try is a transaction asking the validators. It counts even when they could not read the page. Tries are read
  from the chain, so a restart does not reset them.
- `undecided` is this API's status. On-chain the market is still open: `resolve` with a better page still works.
- Once its closing date passes (14 days after the resolution date by default), the keeper closes the market as void. If the
  market takes a page, it first searches twice, at least `RETRY_BASE_MINUTES` apart, and a search that failed does not
  count. Without a source finder, or for a post on X, it never closes the market by itself: it says `needs_source`.
- A search that finds no page is not a try. Searches also wait longer each time.

## Dashboard

Set `DASHBOARD_TOKEN`, open `/dashboard` and enter it. Without that setting there is no dashboard. It shows the treasury balance with a warning when it is low, the
last keeper pass, and each market with its status, tries, next try and last error. It only reads. Markets appear after
the first keeper pass and stay in memory, so a restart empties the page until the next pass. For your own alerts, read
`GET /v1/status`: `treasury.low` and `markets[].market.status`.

If you already have a scheduler, skip the keeper and call `POST /v1/markets/:address/resolve` with only the
`userId` when a market is due. The answer `no_source_yet` means try again later.

**Can the finder change who wins?** It picks the one page validators read, on the definition's domains, and they
apply the rules to that page. On an official source a wrong page only costs one try. On a site where anyone can write
(a wiki, a forum, a video site), someone could publish a false page for it to find. For markets with money on them, use
official sources or fixed pages.

**Use your own agent instead.** `skills/market-definitions/SKILL.md` teaches any coding agent to define, create
and resolve markets through this API. Copy the folder into the agent's skills directory.

**Markets on a post on X** need the post's link. The finder does not look for posts: send it as `sourceUrl`.

**Search provider.** The finder uses OpenRouter's web search tool. For another provider, pass `searchTool` to
`SourceFinder`.

## Use the SDK directly

```ts
import { DraftingAgent, MarketClient, SourceFinder } from "@genlayer-foundation/market-sdk";

const agent = new DraftingAgent({ apiKey: process.env.LLM_API_KEY!, model: "openai/gpt-5-mini" });
const client = new MarketClient({
  walletMasterSecret: process.env.WALLET_MASTER_SECRET!,
  treasuryKey: process.env.TREASURY_KEY as `0x${string}`,
});

const draft = await agent.draft([{ role: "user", content: "Will the Fed cut rates in March 2027?" }]);
const { marketId } = await client.create("user-81723", draft.definition!);
const market = await client.waitFor(() => client.find("user-81723", marketId), (m) => m !== null);

// On the resolution date:
const finder = new SourceFinder({ apiKey: process.env.LLM_API_KEY!, model: "openai/gpt-5-mini" });
const source = await finder.find(await client.get(market!.address));
if (source.status === "found") await client.resolve("user-81723", market!.address, source.url);
const { outcome, final } = await client.get(market!.address);
```

## What to know before you build on it

- **Settle only when `final` is `true`.** `resolved` comes first, one to two minutes after you resolve. Until
  it is final, about 30 minutes later on Testnet Clarke, an appeal can change it.
- **A timeout is not a failure yet.** `GET /v1/transactions/:hash` then says `ok: null`, and the transaction can still
  settle the market minutes later. Look at the market, not only at the transaction. If it becomes final without a vote,
  it says `ok: false`: resolve again.
- **One word in a long document is easy to miss.** Validators read with an AI model. On a 26-page transcript, most of them
  once missed the only place where the speaker said the word, and the market settled wrong. Do not put money on "will X say
  this word" markets yet.
- **Creating takes time.** The address is known in one to three minutes. The market can be resolved
  after about 30 minutes, when its contract is deployed.
- **Something must run on the date.** Schedule the keeper, or call `resolve` from your own scheduler. Keep
  each market's address and user ID in your system.
- **Repeating a create is safe.** The same user and definition return the same market. The exception is the one to
  three minutes before a new market is listed: a restart, or a second server, can then send it twice.
- **Only markets of your factory are read.** Any other address is `not_found`, because any contract could answer like
  a market. Pay out only on what this API returns.
- **The treasury has a daily limit**, `TREASURY_DAILY_GEN` (100 by default). At the limit, new markets fail with
  `treasury_limit` until 24 hours have passed. The count restarts with the process.
- **You set who may resolve and when an unanswered market can be closed as void**, not the drafting agent: add `resolvePolicy` and
  `refundAfterSeconds` to the definition yourself. If you accept definitions from users as they are, check those two and
  `evidenceProxyUrl`: whoever runs that server decides what validators read.
- **Run one copy of the API.** Inside one copy, each wallet sends one transaction at a time. Two copies share the
  treasury wallet and can use the same nonce at once: one call then fails.
- **Set your own `MARKET_FACTORY`.** The API does not start without it. A new deployment with another factory only
  needs this variable changed. Keep the old deployment running until its last market is final.
- **The first start reads the factory's list of markets**, in the background. After that only new entries are read. Set
  `CACHE_FILE` to keep the list between restarts.
- **Only the user's wallet can resolve** its markets, unless the definition sets another
  `resolvePolicy`.
- **`WALLET_MASTER_SECRET` controls every user wallet.** Keep it in a secret manager with an offline
  backup. If it leaks, all wallets leak. If it is lost, open markets can no longer be resolved by their
  owners.
- **User wallets need GEN.** The treasury wallet tops one up before it sends. What a market does not
  use is refunded to the user's wallet and pays for its next one.
- **PDF files work when they contain text.** Scans, password-protected files and very long ones (over 400,000 characters) do not. The factory must hold a `web` contract with the PDF reader.
- **Public RPCs are rate-limited.** Calls slow down, and some fail with `502`, when several markets run at once. Set `GENLAYER_RPC` and `GENLAYER_NODE_RPC` to keyed endpoints for real
  traffic.
- **Everything on-chain is public**, including the text of each definition. User ids are not sent.

## The question dataset

`dataset/questions.json` holds questions by type (speech, policy, report, election, sports, nature, technology,
culture, social, price, edge). Each says what a good definition must contain. Some have follow-ups, the
changes a user asks for next. Some are `settled`: they already happened, so they can also test
resolution against the known answer.

```bash
LLM_API_KEY=... pnpm dataset                 # all of them
LLM_API_KEY=... pnpm dataset --type speech   # one type
```

It prints a pass or the exact problem per question, and saves every draft in `results.local.json`.
To add a question, copy an entry and change it.

`tools/live.ts` runs one definition end to end on the network.

## Develop

```bash
pnpm test
pnpm typecheck
pnpm build
```

`src/lint/` is copied from `genlayerlabs/intelligent-oracle` and `src/rules/` from
`genlayer-foundation/genlayer-oracle-kit` (MIT). Change them there. One change is only here so far: the
source-failure check in `src/lint/text.ts` takes the same time whatever the text.

## License

MIT, see `LICENSE`. Code copied from other repositories: `THIRD_PARTY_NOTICES.md`.
