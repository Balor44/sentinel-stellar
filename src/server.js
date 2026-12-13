import { createServer } from "node:http";
import { INDEX_HTML } from "./ui.js";
import { Keypair, payXlm, payWithOwnerApproval, setAgentMasterWeight, accountInfo, explorerTx, friendbot, configureMultisig } from "./stellar.js";
import { evaluatePayment } from "./policy.js";
import { appendAudit, verifyChain } from "./audit.js";
import { loadSecrets, loadState, saveState, spentToday } from "./state.js";

// Secrets: env vars (deployed) or .env.local (local). If neither exists
// (e.g. one-click Vercel import with no env vars set), self-bootstrap:
// generate ephemeral TESTNET accounts, fund via friendbot, configure
// multisig. No secret ever needs pasting into a dashboard. Testnet only —
// a cold start simply creates a fresh demo fleet.
let ownerKp, agentKp, state;
let initPromise = null;
async function init() {
  const secrets = loadSecrets();
  if (secrets?.OWNER_SECRET && secrets?.AGENT_SECRET) {
    ownerKp = Keypair.fromSecret(secrets.OWNER_SECRET);
    agentKp = Keypair.fromSecret(secrets.AGENT_SECRET);
    state = loadState(secrets);
    return;
  }
  const roles = ["OWNER", "AGENT", "VENDOR", "ROGUE"];
  const kp = Object.fromEntries(roles.map((r) => [r, Keypair.random()]));
  await Promise.all(roles.map((r) => friendbot(kp[r].publicKey())));
  const ms = await configureMultisig(kp.AGENT, kp.OWNER.publicKey());
  ownerKp = kp.OWNER; agentKp = kp.AGENT;
  const acct = (r) => ({ publicKey: kp[r].publicKey(), explorer: `https://stellar.expert/explorer/testnet/account/${kp[r].publicKey()}` });
  state = {
    network: "stellar-testnet", bootstrapped: true, multisigTx: ms.hash,
    accounts: { owner: acct("OWNER"), agent: acct("AGENT"), vendor: acct("VENDOR"), rogue: acct("ROGUE") },
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [kp.VENDOR.publicKey()] },
    frozen: false, payments: [], audit: [],
  };
}
const ensureInit = () => (initPromise ??= init().catch((e) => { initPromise = null; throw e; }));
const persist = () => saveState(state);

async function attemptPayment({ amount, recipient, label }) {
  const decision = evaluatePayment({ policy: state.policy, amount, recipient, spentToday: spentToday(state), frozen: state.frozen });
  const payment = { id: `pay_${Date.now()}`, label, amount: Number(amount), recipient, status: decision.status, reason: decision.reason, trace: decision.trace, at: new Date().toISOString() };
  if (decision.status === "approved") {
    const tx = await payXlm(agentKp, recipient, amount, `sentinel:${label}`);
    Object.assign(payment, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures });
  }
  state.payments.unshift(payment);
  appendAudit(state.audit, { event: "payment_decision", paymentId: payment.id, amount: payment.amount, recipient, status: payment.status, txHash: payment.txHash ?? null });
  persist();
  return payment;
}

const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((resolve, reject) => {
  if (req.body && typeof req.body === "object") return resolve(req.body); // Vercel may pre-parse
  let d = ""; req.on("data", (c) => d += c);
  req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  req.on("error", reject);
});

export const handler = async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    // UI + health must never block on (or fail with) testnet bootstrap:
    // friendbot + multisig on cold start can exceed serverless limits.
    if (url.pathname === "/" || url.pathname === "/index.html") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(INDEX_HTML); }
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, initialized: Boolean(state) });
    await ensureInit();
    if (url.pathname === "/api/state") {
      const info = await accountInfo(state.accounts.agent.publicKey).catch(() => null);
      return json(res, 200, { ...state, spentToday: spentToday(state), agentInfo: info, auditValid: verifyChain(state.audit) });
    }
    // x402-style paid API: unpaid request → 402 with payment terms.
    // Honest label: this mirrors the x402 HTTP flow; settlement is a real
    // Stellar testnet XLM payment gated by Sentinel policy (see README).
    if (url.pathname === "/api/weather" && req.method === "GET") {
      return json(res, 402, { error: "Payment Required", terms: { amount: "0.10", asset: "XLM", network: "stellar:testnet", payTo: state.accounts.vendor.publicKey, description: "Weather data for Abuja" } });
    }
    if (url.pathname === "/api/agent/weather" && req.method === "POST") {
      const payment = await attemptPayment({ amount: 0.1, recipient: state.accounts.vendor.publicKey, label: "weather-api" });
      if (payment.status !== "settled") return json(res, 403, { payment });
      return json(res, 200, { payment, data: { city: "Abuja", tempC: 31, condition: "Sunny" } });
    }
    if (url.pathname === "/api/pay" && req.method === "POST") {
      const { amount, recipient, label } = await body(req);
      return json(res, 200, { payment: await attemptPayment({ amount, recipient, label: label ?? "manual" }) });
    }
    if (url.pathname === "/api/approve" && req.method === "POST") {
      const { id } = await body(req);
      const p = state.payments.find((x) => x.id === id);
      if (!p || p.status !== "approval_required") return json(res, 400, { error: "No such pending approval" });
      if (state.frozen) return json(res, 403, { error: "Kill switch active" });
      const tx = await payWithOwnerApproval(agentKp, ownerKp, p.recipient, p.amount, p.id); // agent + owner co-sign
      Object.assign(p, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures, reason: "Owner co-signed (multisig) and settled." });
      appendAudit(state.audit, { event: "approval_settled", paymentId: p.id, amount: p.amount, txHash: tx.hash, signatures: tx.signatures });
      persist();
      return json(res, 200, { payment: p });
    }
    if (url.pathname === "/api/kill" && req.method === "POST") {
      const { frozen } = await body(req);
      const tx = await setAgentMasterWeight(state.accounts.agent.publicKey, ownerKp, frozen ? 0 : 1);
      state.frozen = Boolean(frozen);
      appendAudit(state.audit, { event: frozen ? "kill_switch_on" : "kill_switch_off", txHash: tx.hash });
      persist();
      return json(res, 200, { frozen: state.frozen, txHash: tx.hash, explorer: explorerTx(tx.hash) });
    }
    json(res, 404, { error: "not found" });
  } catch (e) { json(res, 500, { error: String(e?.response?.data?.extras?.result_codes ?? e.message ?? e) }); }
};
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  createServer(handler).listen(process.env.PORT ?? 4021, () => console.log(`Sentinel for Stellar → http://localhost:${process.env.PORT ?? 4021}`));
}
