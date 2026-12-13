import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk/minimal";
// Serverless filesystems are read-only except /tmp.
const FILE = process.env.VERCEL ? "/tmp/sentinel-stellar-state.json" : new URL("../data/state.json", import.meta.url);
const ENV = new URL("../.env.local", import.meta.url);
const ROLES = ["OWNER", "AGENT", "VENDOR", "ROGUE"];
export function loadSecrets() {
  // Deployed (e.g. Vercel): secrets come from environment variables.
  if (process.env.OWNER_SECRET && process.env.AGENT_SECRET) {
    return Object.fromEntries(ROLES.map((r) => [r + "_SECRET", process.env[r + "_SECRET"]]));
  }
  if (!existsSync(ENV)) return null; // no env/file secrets → server self-bootstraps ephemeral testnet accounts
  const env = {};
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.+)$/); if (m) env[m[1]] = m[2].trim();
  }
  return env;
}
export function loadState(secrets) {
  if (existsSync(FILE)) {
    try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { /* fall through */ }
  }
  // Serverless / fresh deploy: derive public state from env public keys.
  // State is in-memory per instance; on-chain txs are the durable record.
  const pub = (r) => process.env[r + "_PUBLIC"] ?? (secrets?.[r + "_SECRET"] ? Keypair.fromSecret(secrets[r + "_SECRET"]).publicKey() : null);
  if (!pub("AGENT")) throw new Error("Missing data/state.json and *_PUBLIC env vars — run: npm run setup");
  const acct = (r) => ({ publicKey: pub(r), explorer: `https://stellar.expert/explorer/testnet/account/${pub(r)}` });
  return {
    network: "stellar-testnet",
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
