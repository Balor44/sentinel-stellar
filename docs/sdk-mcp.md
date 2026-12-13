# Agent SDK + MCP server

Two zero-dependency ways for an agent to use Sentinel for Stellar
(policy-gated payments on Stellar **testnet** — no real funds):

- **`sdk/`** — a JavaScript client (`SentinelClient`) for agent code.
  Node >= 18 or any modern browser; only needs `fetch`.
- **`mcp/`** — a Model Context Protocol server (stdio) that exposes
  Sentinel as tools to an LLM host such as Claude Desktop or Cursor.

Both talk to the same HTTP API (`GET /api/state`, `GET /api/weather`,
`POST /api/agent/weather`, `POST /api/pay`, `POST /api/approve`,
`POST /api/kill`, `GET /api/health`) on a Sentinel deployment. The
default base URL is the public testnet demo,
`https://sentinel-stellar.vercel.app`.

## SDK

Not yet published to npm; use it from this repo:

```js
import { SentinelClient } from "../sdk/index.js";
// or from another project, in package.json:
//   "sentinel-for-stellar-sdk": "file:../stellar-sentinel/sdk"

const sentinel = new SentinelClient({
  baseUrl: "https://sentinel-stellar.vercel.app", // default
  // agentId: "agent-1",   // optional: multi-agent deployments
  // fetch: myFetch,       // optional: injectable (tests, proxies)
  // headers: { authorization: "Bearer ..." }, // private deployments
  // timeoutMs: 30_000,    // default; 0 disables
});
```

### The agent loop

Check the budget before spending, then pay within policy. Policy
outcomes are **data, not exceptions** — a blocked or held payment
resolves normally so the agent can report it instead of crashing:

```js
const budget = await sentinel.checkBudget({ amount: 0.1, recipient });
if (budget.frozen) { /* kill switch on: do not spend */ }
console.log(budget.remainingToday, budget.prediction.decision);
// "approved" | "approval_required" | "blocked" (client-side mirror;
// the server is authoritative)

const { payment, data } = await sentinel.buyWeather(); // 0.10 XLM testnet
if (payment.status === "settled") console.log(payment.txHash, data);
else console.log(payment.status, payment.reason); // data === null

const p = await sentinel.payWithinPolicy({ amount: 999, recipient, label: "overspend" });
console.log(p.status); // "blocked" — with p.reason and p.trace
```

Runnable examples: [`sdk/examples/basic.js`](../sdk/examples/basic.js)
(read-only) and [`sdk/examples/agent-loop.js`](../sdk/examples/agent-loop.js).

### Methods

| Method | Endpoint | Returns |
| --- | --- | --- |
| `health()` | `GET /api/health` | `{ ok, ... }` |
| `state({ agentId? })` | `GET /api/state` | Raw state: accounts, policy, payments, audit, `frozen`, `spentToday` |
| `weatherTerms()` | `GET /api/weather` | The 402 payment `terms` (`amount`, `asset`, `network`, `payTo`) |
| `checkBudget({ amount?, recipient?, agentId? })` | derived from `/api/state` | `{ frozen, balance, spentToday, dailyCap, remainingToday, perTxLimit, approvalThreshold, allowlist, prediction }` |
| `payWithinPolicy({ amount, recipient, label?, agentId? })` | `POST /api/pay` | `Payment` with `status: "settled" \| "blocked" \| "approval_required"` |
| `buyWeather({ agentId? })` | `POST /api/agent/weather` | `{ payment, data }`; `data` is `null` when policy blocks/holds |
| `approve(id)` | `POST /api/approve` | Settled `Payment` (owner co-sign) — owner control |
| `freeze({ agentId? })` / `unfreeze({ agentId? })` | `POST /api/kill` | `{ frozen, txHash, explorer }` — owner control |
| `audit({ agentId?, limit? })` | derived from `/api/state` | `{ valid, serverValid, count, entries }`; chain re-verified locally via WebCrypto |
| `agents()` | `GET /api/agents` | `{ agents, source }` (see forward compatibility) |
| `alerts({ agentId?, limit? })` | `GET /api/alerts` | `{ alerts, source }` (see forward compatibility) |

Also exported: `SentinelError`, `predictDecision()` (the policy mirror
used by `checkBudget`), and `verifyAuditChain(entries)`. TypeScript
definitions ship in `sdk/index.d.ts`.

### Errors

Only transport failures and unexpected HTTP responses throw
`SentinelError`, with `.status` (0 for network/timeout), `.body`
(parsed response), and `.code` (`"http_error"`, `"network_error"`, or
`"timeout"`). Expected non-2xx policy answers do **not** throw: the
402 from `/api/weather` and the 403-with-payment from
`/api/agent/weather` are handled. Invalid arguments (missing
`amount`/`recipient`/`id`) throw `TypeError` before any request.

### Forward compatibility

Every method accepts an optional `agentId` (per call, or once in the
constructor); it is sent as a query/body field and ignored by
single-agent servers. `agents()` and `alerts()` call
`GET /api/agents` / `GET /api/alerts` when the deployment exposes them
and fall back to deriving the answer from `GET /api/state` on a 404,
reporting `source: "api"` or `"derived-from-state"`. Unknown fields in
server responses are passed through untouched, and `checkBudget` /
`audit` understand a per-agent slice (`state.agents[]`) when present.

## MCP server

`mcp/server.js` is a dependency-free MCP server over stdio
(newline-delimited JSON-RPC 2.0; Content-Length framing also accepted).
It implements `initialize`, `tools/list`, `tools/call`, and `ping`.
Tool results are JSON text; tool failures return `isError: true` with
the error message so the model can react. Logs go to stderr only.

Configuration is by environment:

| Variable | Meaning |
| --- | --- |
| `SENTINEL_BASE_URL` | Sentinel deployment (default `https://sentinel-stellar.vercel.app`) |
| `SENTINEL_AGENT_ID` | Optional default agent id |

### Tools

| Tool | Arguments | What it does |
| --- | --- | --- |
| `sentinel_state` | `agentId?` | Full state: accounts, policy, payments, audit, frozen flag |
| `check_budget` | `amount?`, `recipient?`, `agentId?` | Budget snapshot + policy prediction; spends nothing |
| `pay_within_policy` | `amount`, `recipient`, `label?`, `agentId?` | Policy-gated testnet payment; blocked/held returned as data |
| `buy_weather` | `agentId?` | Buys the paid weather API (0.10 XLM testnet) through Sentinel |
| `freeze` | `agentId?` | **Owner control:** kill switch on (agent signer disabled on-chain) |
| `unfreeze` | `agentId?` | **Owner control:** kill switch off |
| `audit_verify` | `limit?`, `agentId?` | Verify the hash-chained audit log, return recent entries |

### Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config),
with the absolute path to your checkout:

```json
{
  "mcpServers": {
    "sentinel-for-stellar": {
      "command": "node",
      "args": ["/absolute/path/to/stellar-sentinel/mcp/server.js"],
      "env": {
        "SENTINEL_BASE_URL": "https://sentinel-stellar.vercel.app"
      }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "sentinel-for-stellar": {
      "command": "node",
      "args": ["/absolute/path/to/stellar-sentinel/mcp/server.js"],
      "env": {
        "SENTINEL_BASE_URL": "https://sentinel-stellar.vercel.app"
      }
    }
  }
}
```

Then ask the model things like: *"Check my Sentinel budget, then buy
the weather API if policy allows it"* or *"Try paying 999 XLM to the
vendor and show me the policy trace."*

Quick manual check without a host:

```bash
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"manual","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"check_budget","arguments":{"amount":0.1}}}' \
  | node mcp/server.js
```

## Safety notes

- **Testnet only.** Amounts are Stellar testnet XLM; nothing here moves
  real funds. Do not point the SDK/MCP at a mainnet deployment without
  adding authentication and reviewing the policy first.
- **The demo API is unauthenticated**, including the owner controls
  (`approve`, `freeze`, `unfreeze` — and the MCP `freeze`/`unfreeze`
  tools). Anyone who can reach the base URL can call them. That is
  acceptable for a public testnet demo; a real deployment must gate
  owner controls (the SDK `headers` option exists for that).
- An LLM with `pay_within_policy` can spend up to the policy limits —
  that is the point of Sentinel — but consider whether your host should
  also get `freeze`/`unfreeze`, which are owner controls. Remove them
  from `TOOLS` in `mcp/server.js` if not.
- `checkBudget`'s prediction mirrors the policy engine client-side to
  avoid doomed requests; the server's decision is authoritative and
  can differ if state changed between the check and the payment.

## Tests

```bash
node --test test/sdk.test.js   # SDK (mock fetch) + MCP protocol + stdio e2e
node sdk/examples/basic.js     # read-only, against the live demo
```
