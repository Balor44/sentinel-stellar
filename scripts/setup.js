// One-time testnet setup: generate owner/agent/vendor/rogue accounts, fund via
// friendbot, configure agent multisig (owner weight 2, high threshold 2).
// Secrets go to .env.local (gitignored). Public state to data/state.json.
import { writeFileSync, existsSync } from "node:fs";
import { Keypair, friendbot, configureMultisig, explorerAccount } from "../src/stellar.js";
if (existsSync(new URL("../.env.local", import.meta.url))) { console.log(".env.local already exists — refusing to overwrite keys."); process.exit(0); }
const roles = ["OWNER", "AGENT", "VENDOR", "ROGUE"];
const kp = Object.fromEntries(roles.map((r) => [r, Keypair.random()]));
for (const r of roles) { await friendbot(kp[r].publicKey()); console.log(r, kp[r].publicKey()); }
const ms = await configureMultisig(kp.AGENT, kp.OWNER.publicKey());
console.log("multisig tx", ms.hash);
writeFileSync(new URL("../.env.local", import.meta.url), roles.map((r) => `${r}_SECRET=${kp[r].secret()}`).join("\n") + "\n");
const state = {
  network: "stellar-testnet",
  accounts: Object.fromEntries(roles.map((r) => [r.toLowerCase(), { publicKey: kp[r].publicKey(), explorer: explorerAccount(kp[r].publicKey()) }])),
  policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [kp.VENDOR.publicKey()] },
  frozen: false, payments: [], audit: [], multisigTx: ms.hash,
};
writeFileSync(new URL("../data/state.json", import.meta.url), JSON.stringify(state, null, 2));
console.log("Setup complete. Policy: per-tx 5 XLM, daily 20 XLM, approval >2 XLM, allowlist=[vendor].");
