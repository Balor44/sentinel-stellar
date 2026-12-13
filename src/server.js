import { createServer } from "node:http";
import { INDEX_HTML } from "./ui.js";
import { Keypair, payXlm, payWithOwnerApproval, setAgentMasterWeight, accountInfo, explorerTx, friendbot, configureMultisig, fetchAccount, fetchHistory, recordDecision } from "./stellar.js";
import { evaluatePayment } from "./policy.js";
import { appendAudit, verifyChain } from "./audit.js";
import { loadSecrets, loadState, saveState, spentToday } from "./state.js";
import { buildHistory, encodeDecision, frozenFromSigners } from "./history.js";

// Persistent state model (no database / KV):
//  1. Fleet identity: OWNER/AGENT/VENDOR/ROGUE testnet keys seeded as Vercel
//     env vars (sensitive) -> same accounts across cold starts/deployments.
//  2. History/audit: reconstructed from Horizon on init and refreshed before
//     decisions (settled = payment ops + memo labels; blocked/held = owner
//     manageData anchors; kill = agent master-key weight). See history.js.
//  3. Fallback: with no env secrets (one-click import), self-bootstrap an
//     ephemeral testnet fleet as before. Testnet only, never mainnet funds.
let ownerKp, agentKp, state;
let initPromise = null;
let localEvents = []; // audit events not yet visible on Horizon (indexing lag / anchor failure)
let lastRefresh = 0;
let lock = Promise.resolve();
const withLock = (fn) => (lock = lock.then(fn, fn));
const accountsMap = () => Object.fromEntries(Object.entries(state.accounts).map(([k, v]) => [k, v.publicKey]));

// Self-heal a seeded fleet: fund any missing account, configure multisig if
// the owner signer is absent. No-op for an already-provisioned fleet.
async function ensureFleet() {
  const pubs = accountsMap();
  const existing = await Promise.all(Object.values(pubs).map((p) => fetchAccount(p).catch(() => null)));
  const missing = Object.values(pubs).filter((_, i) => !existing[i]);
  if (missing.length) await Promise.all(missing.map((p) => friendbot(p)));
  const agent = await fetchAccount(pubs.agent);
  const hasOwnerSigner = agent?.signers?.some((s) => s.key === pubs.owner && Number(s.weight) === 2);
  if (!hasOwnerSigner) {
    const ms = await configureMultisig(agentKp, pubs.owner);
    state.multisigTx = ms.hash;
  }
}

// Rebuild payments/audit/frozen from Horizon, merging local records that
// Horizon has not indexed yet. Best-effort: on Horizon failure keep local.
async function refresh(force = false) {
  if (!force && Date.now() - lastRefresh < 2000) return;
  try {
    const pubs = accountsMap();
    const h = await fetchHistory(pubs.agent, pubs.owner);
    const built = buildHistory({ ...h, accounts: pubs });
    const chainIds = new Set(built.payments.map((p) => p.id));
    const chainTx = new Set(built.payments.map((p) => p.txHash).filter(Boolean));
    const localOnly = state.payments.filter((p) => !chainIds.has(p.id) && !(p.txHash && chainTx.has(p.txHash)));
    // Preserve richer local reason/trace for records we created this instance.
    const localById = new Map(state.payments.map((p) => [p.id, p]));
    state.payments = [...built.payments.map((p) => {
      const l = localById.get(p.id);
      return l && l.status === p.status ? { ...p, reason: l.reason, trace: l.trace } : p;
    }), ...localOnly].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const chainEventKeys = new Set(built.events.map((e) => `${e.event}:${e.paymentId ?? e.txHash}`));
    localEvents = localEvents.filter((e) => !chainEventKeys.has(`${e.event}:${e.paymentId ?? e.txHash}`));
    const events = [...built.events, ...localEvents].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    state.audit = [];
    for (const e of events) appendAudit(state.audit, e, e.at);
    state.frozen = h.agentAccount
      ? frozenFromSigners(h.agentAccount.signers, pubs.agent, pubs.owner)
      : built.frozen;
    if (built.multisigTx) state.multisigTx = built.multisigTx;
    state.persistence = {
      mode: state.persistent ? "env-seeded fleet + Horizon reconstruction" : "ephemeral fleet + Horizon reconstruction",
      reconstructedPayments: built.payments.length,
      anchoredDecisions: Object.keys(h.ownerData).filter((k) => k.startsWith("snt-")).length,
      refreshedAt: new Date().toISOString(),
    };
    lastRefresh = Date.now();
    saveState(state);
  } catch { /* Horizon unavailable: serve last known local state */ }
}

async function init() {
  const secrets = loadSecrets();
  if (secrets?.OWNER_SECRET && secrets?.AGENT_SECRET) {
    ownerKp = Keypair.fromSecret(secrets.OWNER_SECRET);
    agentKp = Keypair.fromSecret(secrets.AGENT_SECRET);
    state = loadState(secrets);
    await ensureFleet();
    await refresh(true);
    return;
  }
  const roles = ["OWNER", "AGENT", "VENDOR", "ROGUE"];
  const kp = Object.fromEntries(roles.map((r) => [r, Keypair.random()]));
  await Promise.all(roles.map((r) => friendbot(kp[r].publicKey())));
  const ms = await configureMultisig(kp.AGENT, kp.OWNER.publicKey());
  ownerKp = kp.OWNER; agentKp = kp.AGENT;
  const acct = (r) => ({ publicKey: kp[r].publicKey(), explorer: `https://stellar.expert/explorer/testnet/account/${kp[r].publicKey()}` });
  state = {
    network: "stellar-testnet", bootstrapped: true, persistent: false, multisigTx: ms.hash,
    accounts: { owner: acct("OWNER"), agent: acct("AGENT"), vendor: acct("VENDOR"), rogue: acct("ROGUE") },
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [kp.VENDOR.publicKey()] },
    frozen: false, payments: [], audit: [],
  };
  await refresh(true);
}
const ensureInit = () => (initPromise ??= init().catch((e) => { initPromise = null; throw e; }));
const persist = () => saveState(state);
const auditLocal = (entry) => {
  const e = { ...entry, at: new Date().toISOString() };
  localEvents.push(e);
  appendAudit(state.audit, e, e.at);
};

async function attemptPayment({ amount, recipient, label }) {
  await refresh(true); // daily cap + frozen must reflect on-chain truth
  const decision = evaluatePayment({ policy: state.policy, amount, recipient, spentToday: spentToday(state), frozen: state.frozen });
  const payment = { id: `pay_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, label, amount: Number(amount), recipient, status: decision.status, reason: decision.reason, trace: decision.trace, at: new Date().toISOString() };
  if (decision.status === "approved") {
    const tx = await payXlm(agentKp, recipient, amount, `sentinel:${label}`);
    Object.assign(payment, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures, anchored: true });
    auditLocal({ event: "payment_settled", paymentId: payment.id, amount: payment.amount, recipient, txHash: tx.hash, signatures: tx.signatures });
  } else {
    // Blocked/held never settle: anchor the decision on the owner account so
    // history, audit and pending approvals survive cold starts.
    try {
      const { name, value } = encodeDecision(payment, accountsMap());
      const anchor = await recordDecision(ownerKp, name, value);
      payment.anchored = true;
      payment.anchorTx = anchor.hash;
    } catch { payment.anchored = false; }
    auditLocal({ event: decision.status === "approval_required" ? "approval_required" : "payment_blocked", paymentId: payment.id, amount: payment.amount, recipient, txHash: null });
  }
  state.payments.unshift(payment);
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
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, initialized: Boolean(state), persistent: Boolean(process.env.OWNER_SECRET && process.env.AGENT_SECRET) });
    await ensureInit();
    if (url.pathname === "/api/state") {
      await refresh();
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
      const payment = await withLock(() => attemptPayment({ amount: 0.1, recipient: state.accounts.vendor.publicKey, label: "weather-api" }));
      if (payment.status !== "settled") return json(res, 403, { payment });
      return json(res, 200, { payment, data: { city: "Abuja", tempC: 31, condition: "Sunny" } });
    }
    if (url.pathname === "/api/pay" && req.method === "POST") {
      const { amount, recipient, label } = await body(req);
      return json(res, 200, { payment: await withLock(() => attemptPayment({ amount, recipient, label: label ?? "manual" })) });
    }
    if (url.pathname === "/api/approve" && req.method === "POST") {
      const { id } = await body(req);
      const result = await withLock(async () => {
        await refresh(true); // pending approval may come from a previous instance
        const p = state.payments.find((x) => x.id === id);
        if (!p || p.status !== "approval_required") return { code: 400, out: { error: "No such pending approval" } };
        if (state.frozen) return { code: 403, out: { error: "Kill switch active" } };
        const tx = await payWithOwnerApproval(agentKp, ownerKp, p.recipient, p.amount, p.id, p.label); // agent + owner co-sign
        Object.assign(p, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures, reason: "Owner co-signed (multisig) and settled." });
        auditLocal({ event: "approval_settled", paymentId: p.id, amount: p.amount, recipient: p.recipient, txHash: tx.hash, signatures: tx.signatures });
        persist();
        return { code: 200, out: { payment: p } };
      });
      return json(res, result.code, result.out);
    }
    if (url.pathname === "/api/kill" && req.method === "POST") {
      const { frozen } = await body(req);
      const out = await withLock(async () => {
        await refresh(true);
        const tx = await setAgentMasterWeight(state.accounts.agent.publicKey, ownerKp, frozen ? 0 : 1);
        state.frozen = Boolean(frozen);
        auditLocal({ event: frozen ? "kill_switch_on" : "kill_switch_off", txHash: tx.hash });
        persist();
        return { frozen: state.frozen, txHash: tx.hash, explorer: explorerTx(tx.hash) };
      });
      return json(res, 200, out);
    }
    json(res, 404, { error: "not found" });
  } catch (e) { json(res, 500, { error: String(e?.response?.data?.extras?.result_codes ?? e.message ?? e) }); }
};
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  createServer(handler).listen(process.env.PORT ?? 4021, () => console.log(`Sentinel for Stellar → http://localhost:${process.env.PORT ?? 4021}`));
}
