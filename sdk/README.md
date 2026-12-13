# Sentinel for Stellar — Agent SDK

Zero-dependency JavaScript client for Sentinel, the policy layer for AI
agents paying on Stellar (testnet). Node >= 18 or any modern browser.

Not yet published to npm — use it from this repo:

```js
import { SentinelClient } from "../sdk/index.js";
// or, from another project:  "sentinel-for-stellar-sdk": "file:../stellar-sentinel/sdk"
```

```js
const sentinel = new SentinelClient({
  baseUrl: "https://sentinel-stellar.vercel.app", // default
  // agentId: "agent-1",        // optional, multi-agent deployments
  // fetch: myFetch,            // optional, injectable
});

const budget = await sentinel.checkBudget({ amount: 0.1 });
console.log(budget.remainingToday, budget.prediction.decision);

const { payment, data } = await sentinel.buyWeather(); // 0.10 XLM, policy-gated
console.log(payment.status, data);
```

Policy outcomes are data, not exceptions: `payWithinPolicy()` and
`buyWeather()` resolve with `payment.status` of `"settled"`, `"blocked"`,
or `"approval_required"`. Only transport failures and unexpected HTTP
errors throw `SentinelError` (with `.status`, `.body`, `.code`).

Methods: `health()`, `state()`, `weatherTerms()`, `checkBudget()`,
`payWithinPolicy()`, `buyWeather()`, `approve()`, `freeze()`,
`unfreeze()`, `audit()`, `agents()`, `alerts()`. `agents()` / `alerts()`
fall back to deriving answers from `/api/state` when a deployment does
not expose those endpoints yet.

Full guide, MCP server, and safety notes: [`../docs/sdk-mcp.md`](../docs/sdk-mcp.md).
Examples: [`examples/`](examples/).
