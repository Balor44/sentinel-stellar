// Read-only tour: health, budget, payment terms, audit. Spends nothing.
//   node sdk/examples/basic.js
//   SENTINEL_BASE_URL=http://localhost:4021 node sdk/examples/basic.js
import { SentinelClient } from "../index.js";

const sentinel = new SentinelClient({
  baseUrl: process.env.SENTINEL_BASE_URL ?? "https://sentinel-stellar.vercel.app",
});

console.log("health:", await sentinel.health());

const budget = await sentinel.checkBudget({ amount: 0.1 });
console.log(
  `budget: spent ${budget.spentToday}/${budget.dailyCap} XLM today, ` +
  `${budget.remainingToday} remaining, frozen=${budget.frozen}, ` +
  `0.10 XLM payment would be: ${budget.prediction.decision}`,
);

console.log("weather terms (HTTP 402):", await sentinel.weatherTerms());

const audit = await sentinel.audit({ limit: 3 });
console.log(`audit: ${audit.count} entries, chain valid = ${audit.valid}`);

const { alerts, source } = await sentinel.alerts({ limit: 5 });
console.log(`alerts (${source}):`, alerts.map((a) => a.type));
