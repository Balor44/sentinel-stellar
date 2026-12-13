import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk/minimal";
// Serverless filesystems are read-only except /tmp. The state file is only a
// local-dev cache: durable state is env-seeded fleet keys + Horizon history
// reconstruction (src/history.js).
const FILE = process.env.VERCEL ? "/tmp/sentinel-stellar-state.json" : new URL("../data/state.json", import.meta.url);
const ENV = new URL("../.env.local", import.meta.url);
const ROLES = ["OWNER", "AGENT", "VENDOR", "ROGUE", "RESEARCH", "TRADING"];
// Multi-agent fleet: three real testnet accounts, per-agent policies.
// ops = original persistent agent; research/trading seeded via
// RESEARCH_SECRET/TRADING_SECRET env (Vercel sensitive) or ephemeral locally.
export const AGENT_DEFS = [
  { id: "ops", name: "Ops Agent", role: "Payments & API purchases", secretEnv: "AGENT_SECRET", publicEnv: "AGENT_PUBLIC",
    defaultPolicy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2 } },
  { id: "research", name: "Research Agent", role: "Data & API micro-payments", secretEnv: "RESEARCH_SECRET", publicEnv: "RESEARCH_PUBLIC",
    defaultPolicy: { perTxLimit: 1, dailyCap: 5, approvalThreshold: 0.5 } },
  { id: "trading", name: "Trading Agent", role: "Higher-value settlements", secretEnv: "TRADING_SECRET", publicEnv: "TRADING_PUBLIC",
    defaultPolicy: { perTxLimit: 10, dailyCap: 50, approvalThreshold: 5 } },
];

export function loadSecrets() {
  // Deployed (e.g. Vercel): fleet secrets come from environment variables.
  // This pins the SAME agent/owner/vendor/rogue accounts across cold starts
  // and deployments - the persistent-fleet mode.
  if (process.env.OWNER_SECRET && process.env.AGENT_SECRET) {
    return {
      ...Object.fromEntries(ROLES.map((r) => [r + "_SECRET", process.env[r + "_SECRET"]])),
      ...Object.fromEntries(ROLES.map((r) => [r + "_PUBLIC", process.env[r + "_PUBLIC"]])),
      source: "env",
    };
  }
  if (!existsSync(ENV)) return null; // no secrets -> server self-bootstraps ephemeral testnet accounts
  const env = {};
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.+)$/); if (m) env[m[1]] = m[2].trim();
  }
  return { ...env, source: "env-file" };
}

export const publicOf = (secrets, role) =>
  secrets?.[role + "_PUBLIC"] ?? (secrets?.[role + "_SECRET"] ? Keypair.fromSecret(secrets[role + "_SECRET"]).publicKey() : null);

export function loadState(secrets) {
  const pub = (r) => publicOf(secrets, r);
  // Env-seeded fleet: always derive from the seeded keys. Never let a stale
  // state file (e.g. /tmp from a previous ephemeral fleet) override them.
  if (secrets?.source === "env" && pub("AGENT")) return fleetState(pub, true);
  if (existsSync(FILE)) {
    try {
      const cached = JSON.parse(readFileSync(FILE, "utf8"));
      if (!pub("AGENT") || cached.accounts?.agent?.publicKey === pub("AGENT")) return cached;
    } catch { /* fall through */ }
  }
  if (!pub("AGENT")) throw new Error("Missing data/state.json and *_PUBLIC env vars - run: npm run setup");
  return fleetState(pub, false);
}

function fleetState(pub, persistent) {
  const acct = (r) => ({ publicKey: pub(r), explorer: `https://stellar.expert/explorer/testnet/account/${pub(r)}` });
  return {
    network: "stellar-testnet",
    persistent,
    accounts: { owner: acct("OWNER"), agent: acct("AGENT"), vendor: acct("VENDOR"), rogue: acct("ROGUE") },
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [pub("VENDOR")] },
    frozen: false, payments: [], audit: [],
  };
}
export const saveState = (s) => { try { writeFileSync(FILE, JSON.stringify(s, null, 2)); } catch { /* read-only fs on serverless */ } };
export const spentToday = (s) => {
  const today = new Date().toISOString().slice(0, 10);
  return s.payments.filter((p) => p.status === "settled" && p.at?.startsWith(today)).reduce((a, p) => a + Number(p.amount), 0);
};
