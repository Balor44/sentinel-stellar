// The agent loop Sentinel is built for: check budget first, then pay
// within policy, and treat "blocked" / "approval_required" as normal
// outcomes to report — not crashes.
//
//   node sdk/examples/agent-loop.js
//
// Testnet only: buyWeather() settles a real 0.10 XLM *testnet* payment
// if policy allows it. The overspend attempt below is blocked pre-signing
// and moves no funds.
import { SentinelClient } from "../index.js";

const sentinel = new SentinelClient({
  baseUrl: process.env.SENTINEL_BASE_URL ?? "https://sentinel-stellar.vercel.app",
  // agentId: "agent-1", // multi-agent deployments
});

// 1. Before spending, ask what is left and what policy would say.
const state = await sentinel.state();
const vendor = state.accounts.vendor.publicKey;
const budget = await sentinel.checkBudget({ amount: 0.1, recipient: vendor });
if (budget.frozen) throw new Error("Kill switch is on — agent must not spend.");
console.log("prediction for 0.10 XLM:", budget.prediction.decision);

// 2. Buy a paid API through Sentinel (x402-style: 402 terms, policy gate,
//    Stellar testnet settlement, then data).
const { payment, data } = await sentinel.buyWeather();
if (payment.status === "settled") {
  console.log(`paid ${payment.amount} XLM, tx ${payment.txHash}`);
  console.log("weather:", data);
} else {
  console.log(`not settled (${payment.status}): ${payment.reason}`);
}

// 3. A payment outside policy comes back as data, with the trace.
const overspend = await sentinel.payWithinPolicy({
  amount: 999, recipient: vendor, label: "overspend-demo",
});
console.log(`999 XLM attempt: ${overspend.status} — ${overspend.reason}`);

// 4. Anything above the approval threshold is held for the owner.
//    (Not executed here: approve()/freeze()/unfreeze() are owner controls.)
// const held = await sentinel.payWithinPolicy({ amount: 3, recipient: vendor, label: "big-purchase" });
// if (held.status === "approval_required") await sentinel.approve(held.id);
