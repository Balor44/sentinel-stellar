import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { INDEX_HTML } from "./ui.js";
import { Keypair, payXlm, payWithOwnerApproval, setAgentMasterWeight, accountInfo, explorerTx, explorerAccount, friendbot, configureMultisig, fetchAccount, fetchHistory, fetchAgentHistory, treasuryInfo, recordDecision } from "./stellar.js";
import { evaluateWithAnomalies, deriveAlerts } from "./policy.js";
import { appendAudit, verifyChain } from "./audit.js";
import { loadSecrets, loadState, saveState, spentToday, AGENT_DEFS } from "./state.js";
import { buildHistory, encodeDecision, frozenFromSigners, encodePolicy, decodePolicy, decodeApiKeys } from "./history.js";
import { paymentRequiredResponse, createBuyerPayment, createFacilitatorBuyerPayment, verifyAndSettle, verifyAndSettleViaFacilitator, getAssetBalance, addTrustline, swapTestnetXlmForUsdc, ReplayStore, USDC_TESTNET_ASSET, encodeSettlementHeader } from "./x402.js";

// Persistent state model (no database / KV, testnet only):
//  1. Fleet identity: OWNER/AGENT/RESEARCH/TRADING/VENDOR/ROGUE testnet keys
//     seeded as Vercel env vars (sensitive) -> same accounts across cold
//     starts/deployments. Missing extra-agent keys -> ephemeral agents.
//  2. History/audit: reconstructed from Horizon (settled = payment ops +
//     memo labels; blocked/held/rejected = owner manageData anchors; kill =
//     agent master-key weight; policy + API-key hashes = owner anchors).
//  3. Fallback: no env secrets -> self-bootstrap ephemeral testnet fleet.
let ownerKp, vendorKp, state;
const x402Replay = new ReplayStore();
let x402Ready = false;
let agentKps = {}; // id -> Keypair
let initPromise = null;
let localEvents = [];
let lastRefresh = 0;
let lock = Promise.resolve();
const withLock = (fn) => (lock = lock.then(fn, fn));
const accountsMap = () => Object.fromEntries(Object.entries(state.accounts).map(([k, v]) => [k, v.publicKey]));
const agentDef = (id) => state.agents.find((a) => a.id === (id ?? "ops")) ?? state.agents[0];
const spentTodayFor = (agentId) => {
  const today = new Date().toISOString().slice(0, 10);
  return state.payments.filter((p) => (p.agentId ?? "ops") === agentId && p.status === "settled" && p.at?.startsWith(today))
    .reduce((a, p) => a + Number(p.amount), 0);
};

function makeAgents(publics, persistentById) {
  return AGENT_DEFS.map((d) => ({
    id: d.id, name: d.name, role: d.role,
    publicKey: publics[d.id], explorer: explorerAccount(publics[d.id]),
    persistent: Boolean(persistentById[d.id]),
    policy: { ...d.defaultPolicy, allowlist: [state.accounts.vendor.publicKey] },
    frozen: false, balance: null, signers: null, thresholds: null, spentToday: 0,
  }));
}

async function ensureFleet() {
  const pubs = accountsMap();
  const all = [...Object.values(pubs), ...state.agents.map((a) => a.publicKey)];
  const existing = await Promise.all(all.map((p) => fetchAccount(p).catch(() => null)));
  const missing = all.filter((_, i) => !existing[i]);
  if (missing.length) await Promise.all(missing.map((p) => friendbot(p)));
  for (const a of state.agents) {
    const acct = await fetchAccount(a.publicKey);
    const hasOwner = acct?.signers?.some((s) => s.key === pubs.owner && Number(s.weight) === 2);
    if (!hasOwner) {
      const ms = await configureMultisig(agentKps[a.id], pubs.owner);
      if (a.id === "ops") state.multisigTx = ms.hash;
    }
  }
}

async function refresh(force = false) {
  if (!force && Date.now() - lastRefresh < 2000) return;
  try {
    const pubs = accountsMap();
    const primary = await fetchHistory(pubs.agent, pubs.owner);
    const ownerData = primary.ownerData ?? {};
    let allPayments = [], allEvents = [], reconstructed = 0;
    for (const a of state.agents) {
      const h = a.id === "ops" ? primary : await fetchAgentHistory(a.publicKey);
      const built = buildHistory({
        operations: a.id === "ops" ? h.operations : [...h.operations, ...primary.operations.filter((op) => op.type === "manage_data" && op.name === "sentinel-approval")],
        transactions: h.transactions, ownerData, accounts: { ...pubs, agent: a.publicKey }, agentId: a.id,
      });
      reconstructed += built.payments.length;
      allPayments.push(...built.payments);
      allEvents.push(...built.events);
      a.frozen = h.agentAccount ? frozenFromSigners(h.agentAccount.signers, a.publicKey, pubs.owner) : built.frozen;
      a.balance = h.agentAccount?.balances?.find((b) => b.asset_type === "native")?.balance ?? a.balance;
      a.signers = h.agentAccount?.signers ?? a.signers;
      a.thresholds = h.agentAccount?.thresholds ?? a.thresholds;
      const anchoredPolicy = ownerData[`sentinel-policy-${a.id}`] ? decodePolicy(ownerData[`sentinel-policy-${a.id}`], pubs) : null;
      if (anchoredPolicy) a.policy = anchoredPolicy;
      if (a.id === "ops" && built.multisigTx) state.multisigTx = built.multisigTx;
    }
    const chainIds = new Set(allPayments.map((p) => p.id));
    const chainTx = new Set(allPayments.map((p) => p.txHash).filter(Boolean));
    const localOnly = state.payments.filter((p) => !chainIds.has(p.id) && !(p.txHash && chainTx.has(p.txHash)));
    const localById = new Map(state.payments.map((p) => [p.id, p]));
    state.payments = [...allPayments.map((p) => {
      const l = localById.get(p.id);
      return l && l.status === p.status ? { ...p, reason: l.reason, trace: l.trace, anomalies: l.anomalies } : p;
    }), ...localOnly].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const chainEventKeys = new Set(allEvents.map((e) => `${e.event}:${e.paymentId ?? e.txHash}:${e.agentId ?? ""}`));
    localEvents = localEvents.filter((e) => !chainEventKeys.has(`${e.event}:${e.paymentId ?? e.txHash}:${e.agentId ?? ""}`));
    const events = [...allEvents, ...localEvents].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    state.audit = [];
    for (const e of events) appendAudit(state.audit, e, e.at);
    const ops = agentDef("ops");
    state.frozen = state.agents.every((a) => a.frozen);
    state.policy = ops.policy;
    for (const a of state.agents) a.spentToday = spentTodayFor(a.id);
    state.apiKeys = decodeApiKeys(ownerData).map(({ id, revoked }) => ({ id, revoked }));
    state._apiKeyHashes = decodeApiKeys(ownerData);
    state.alerts = deriveAlerts(state.payments);
    state.persistence = {
      mode: state.persistent ? "env-seeded fleet + Horizon reconstruction" : "ephemeral fleet + Horizon reconstruction",
      reconstructedPayments: reconstructed,
      anchoredDecisions: Object.keys(ownerData).filter((k) => k.startsWith("snt-")).length,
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
    vendorKp = secrets.VENDOR_SECRET ? Keypair.fromSecret(secrets.VENDOR_SECRET) : null;
    state = loadState(secrets);
    const publics = { ops: state.accounts.agent.publicKey };
    const persistentById = { ops: state.persistent };
    agentKps = { ops: Keypair.fromSecret(secrets.AGENT_SECRET) };
    for (const d of AGENT_DEFS.slice(1)) {
      const secret = secrets[d.secretEnv] ?? process.env[d.secretEnv];
      if (secret) {
        agentKps[d.id] = Keypair.fromSecret(secret);
        publics[d.id] = agentKps[d.id].publicKey();
        persistentById[d.id] = true;
      } else {
        agentKps[d.id] = Keypair.random();
        publics[d.id] = agentKps[d.id].publicKey();
        persistentById[d.id] = false;
      }
    }
    state.agents = makeAgents(publics, persistentById);
    await ensureFleet();
    await refresh(true);
    return;
  }
  const roles = ["OWNER", "AGENT", "VENDOR", "ROGUE"];
  const kp = Object.fromEntries(roles.map((r) => [r, Keypair.random()]));
  agentKps = { ops: kp.AGENT, research: Keypair.random(), trading: Keypair.random() };
  const allPubs = [...roles.map((r) => kp[r].publicKey()), agentKps.research.publicKey(), agentKps.trading.publicKey()];
  await Promise.all(allPubs.map((p) => friendbot(p)));
  ownerKp = kp.OWNER; vendorKp = kp.VENDOR;
  const acct = (r) => ({ publicKey: kp[r].publicKey(), explorer: explorerAccount(kp[r].publicKey()) });
  state = {
    network: "stellar-testnet", bootstrapped: true, persistent: false,
    accounts: { owner: acct("OWNER"), agent: acct("AGENT"), vendor: acct("VENDOR"), rogue: acct("ROGUE") },
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: [kp.VENDOR.publicKey()] },
    frozen: false, payments: [], audit: [],
  };
  state.agents = makeAgents(
    { ops: kp.AGENT.publicKey(), research: agentKps.research.publicKey(), trading: agentKps.trading.publicKey() }, {});
  await ensureFleet();
  await refresh(true);
}
const ensureInit = () => (initPromise ??= init().catch((e) => { initPromise = null; throw e; }));
const persist = () => saveState(state);
const auditLocal = (entry) => {
  const e = { ...entry, at: new Date().toISOString() };
  localEvents.push(e);
  appendAudit(state.audit, e, e.at);
};

async function attemptPayment({ amount, recipient, label, agentId = "ops" }) {
  await refresh(true);
  const agent = agentDef(agentId);
  const history = state.payments.filter((p) => (p.agentId ?? "ops") === agent.id);
  const decision = evaluateWithAnomalies({
    policy: agent.policy, amount, recipient,
    spentToday: spentTodayFor(agent.id), frozen: agent.frozen, history,
  });
  const payment = {
    id: `pay_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    agentId: agent.id, label, amount: Number(amount), recipient,
    status: decision.status, reason: decision.reason, trace: decision.trace,
    anomalies: decision.anomalies ?? [], at: new Date().toISOString(),
  };
  if (decision.status === "approved") {
    const tx = await payXlm(agentKps[agent.id], recipient, amount, `sentinel:${label}`);
    Object.assign(payment, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures, anchored: true });
    auditLocal({ event: "payment_settled", agentId: agent.id, paymentId: payment.id, amount: payment.amount, recipient, txHash: tx.hash, signatures: tx.signatures });
  } else {
    try {
      const { name, value } = encodeDecision(payment, accountsMap());
      const anchor = await recordDecision(ownerKp, name, value);
      payment.anchored = true; payment.anchorTx = anchor.hash;
    } catch { payment.anchored = false; }
    auditLocal({ event: decision.status === "approval_required" ? "approval_required" : "payment_blocked", agentId: agent.id, paymentId: payment.id, amount: payment.amount, recipient, txHash: null });
  }
  state.payments.unshift(payment);
  agent.spentToday = spentTodayFor(agent.id);
  state.alerts = deriveAlerts(state.payments);
  persist();
  return payment;
}

// Real x402 (classic settlement) in Circle testnet USDC: policy-gated agent
// purchase. USDC obtained by swapping friendbot XLM on the testnet DEX —
// no Circle faucet captcha, no real funds. Amount treated as policy units.
async function attemptX402({ agentId = "ops" }) {
  await refresh(true);
  const agent = agentDef(agentId);
  const amount = 0.01;
  const recipient = state.accounts.vendor.publicKey;
  const history = state.payments.filter((p) => (p.agentId ?? "ops") === agent.id);
  const decision = evaluateWithAnomalies({ policy: agent.policy, amount, recipient, spentToday: spentTodayFor(agent.id), frozen: agent.frozen, history });
  const payment = { id: `pay_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, agentId: agent.id, label: "x402-weather", amount, asset: "USDC", recipient, status: decision.status, reason: decision.reason, trace: decision.trace, anomalies: decision.anomalies ?? [], at: new Date().toISOString() };
  if (decision.status !== "approved") {
    try { const { name, value } = encodeDecision(payment, accountsMap()); const a = await recordDecision(ownerKp, name, value); payment.anchored = true; payment.anchorTx = a.hash; } catch { payment.anchored = false; }
    auditLocal({ event: decision.status === "approval_required" ? "approval_required" : "payment_blocked", agentId: agent.id, paymentId: payment.id, amount, recipient, txHash: null });
    state.payments.unshift(payment); persist();
    return { payment };
  }
  if (!x402Ready) {
    if (vendorKp && !(await getAssetBalance(recipient, USDC_TESTNET_ASSET)).trustline) await addTrustline(vendorKp, USDC_TESTNET_ASSET);
    x402Ready = true;
  }
  const bal = await getAssetBalance(agent.publicKey, USDC_TESTNET_ASSET);
  if (!bal.trustline) await addTrustline(agentKps[agent.id], USDC_TESTNET_ASSET);
  if (!bal.balance || Number(bal.balance) < amount) await swapTestnetXlmForUsdc(agentKps[agent.id], "0.05");
  // Canonical facilitator settlement first; classic self-settlement fallback.
  let settled = null, settlementKind = "facilitator";
  try {
    const terms = paymentRequiredResponse({ payTo: recipient, amount: String(amount), url: "/api/x402/weather", description: "Weather data for Abuja (x402, Circle testnet USDC)", settlement: "facilitator" });
    const buyer = await createFacilitatorBuyerPayment({ keypair: agentKps[agent.id], requirement: terms.requirement });
    settled = await verifyAndSettleViaFacilitator({ header: buyer.headerValue, requirement: terms.requirement, replayStore: x402Replay });
    if (!settled.valid) throw new Error(settled.reason ?? "facilitator rejected");
  } catch {
    settlementKind = "classic";
    const terms = paymentRequiredResponse({ payTo: recipient, amount: String(amount), url: "/api/x402/weather", description: "Weather data for Abuja (x402, Circle testnet USDC)" });
    const buyer = await createBuyerPayment({ keypair: agentKps[agent.id], requirement: terms.requirement });
    settled = await verifyAndSettle({ header: buyer.headerValue, requirement: terms.requirement, replayStore: x402Replay });
    if (!settled.valid) throw new Error(`x402 settlement failed: ${settled.reason}`);
  }
  Object.assign(payment, { status: "settled", txHash: settled.transaction, explorer: explorerTx(settled.transaction), signatures: 1, anchored: true, reason: `x402 exact payment settled in Circle testnet USDC (${settlementKind} settlement, verified on Horizon).` });
  auditLocal({ event: "payment_settled", agentId: agent.id, paymentId: payment.id, amount, recipient, txHash: settled.transaction, signatures: 1 });
  state.payments.unshift(payment);
  agent.spentToday = spentTodayFor(agent.id);
  state.alerts = deriveAlerts(state.payments);
  persist();
  return { payment, data: { city: "Abuja", tempC: 31, condition: "Sunny" }, settlement: settled };
}

const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((resolve, reject) => {
  if (req.body && typeof req.body === "object") return resolve(req.body);
  let d = ""; req.on("data", (c) => d += c);
  req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  req.on("error", reject);
});
const publicState = () => {
  const { _apiKeyHashes, ...rest } = state;
  return { ...rest, spentToday: spentTodayFor('ops'), auditValid: verifyChain(state.audit) };
};
const validApiKey = (req) => {
  const key = req.headers?.["x-api-key"] ?? req.headers?.["X-Api-Key"];
  if (!key) return false;
  const hash = createHash("sha256").update(String(key)).digest("hex");
  return (state._apiKeyHashes ?? []).some((k) => !k.revoked && k.hash === hash);
};

export const handler = async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/" || url.pathname === "/index.html" || !url.pathname.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(INDEX_HTML);
    }
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, initialized: Boolean(state), persistent: Boolean(process.env.OWNER_SECRET && process.env.AGENT_SECRET), version: 2 });
    await ensureInit();
    if (url.pathname === "/api/state") {
      await refresh();
      const info = await accountInfo(state.accounts.agent.publicKey).catch(() => null);
      return json(res, 200, { ...publicState(), agentInfo: info });
    }
    if (url.pathname === "/api/agents") { await refresh(); return json(res, 200, { agents: state.agents }); }
    if (url.pathname === "/api/alerts") { await refresh(); return json(res, 200, { alerts: state.alerts ?? deriveAlerts(state.payments) }); }
    if (url.pathname === "/api/treasury") {
      await refresh();
      const pubs = accountsMap();
      const entries = await Promise.all([
        ...state.agents.map(async (a) => ({ label: a.name, kind: "agent", ...(await treasuryInfo(a.publicKey)) })),
        ...["owner", "vendor", "rogue"].map(async (r) => ({ label: r[0].toUpperCase() + r.slice(1), kind: r, ...(await treasuryInfo(pubs[r])) })),
      ]);
      return json(res, 200, { accounts: entries.filter(Boolean), network: "stellar-testnet" });
    }
    if (url.pathname === "/api/weather" && req.method === "GET") {
      return json(res, 402, { error: "Payment Required", terms: { amount: "0.10", asset: "XLM", network: "stellar:testnet", payTo: state.accounts.vendor.publicKey, description: "Weather data for Abuja" } });
    }
    if (url.pathname === "/api/x402/weather" && req.method === "GET") {
      const terms = paymentRequiredResponse({ payTo: state.accounts.vendor.publicKey, amount: "0.01", url: "/api/x402/weather", description: "Weather data for Abuja (x402, Circle testnet USDC)" });
      res.writeHead(402, terms.headers); return res.end(JSON.stringify(terms.body));
    }
    if (url.pathname === "/api/x402/weather" && req.method === "POST") {
      const header = req.headers?.["payment-signature"] ?? req.headers?.["x-payment"];
      if (!header) return json(res, 402, { error: "PAYMENT-SIGNATURE header required" });
      let settled;
      try { settled = await verifyAndSettleViaFacilitator({ header, replayStore: x402Replay }); } catch { settled = null; }
      if (!settled?.valid) settled = await verifyAndSettle({ header, replayStore: x402Replay });
      if (!settled.valid) return json(res, 402, { error: settled.reason });
      res.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": encodeSettlementHeader(settled) });
      return res.end(JSON.stringify({ data: { city: "Abuja", tempC: 31, condition: "Sunny" }, settlement: settled }));
    }
    if (url.pathname === "/api/x402/agent/weather" && req.method === "POST") {
      const { agentId } = await body(req).catch(() => ({}));
      const out = await withLock(() => attemptX402({ agentId: agentId ?? "ops" }));
      return json(res, out.payment.status === "settled" ? 200 : 403, out);
    }
    if (url.pathname === "/api/agent/weather" && req.method === "POST") {
      const { agentId } = await body(req).catch(() => ({}));
      const payment = await withLock(() => attemptPayment({ amount: 0.1, recipient: state.accounts.vendor.publicKey, label: "weather-api", agentId: agentId ?? "ops" }));
      if (payment.status !== "settled") return json(res, 403, { payment });
      return json(res, 200, { payment, data: { city: "Abuja", tempC: 31, condition: "Sunny" } });
    }
    if ((url.pathname === "/api/pay" || url.pathname === "/api/sdk/pay") && req.method === "POST") {
      if (url.pathname === "/api/sdk/pay") { await refresh(); if (!validApiKey(req)) return json(res, 401, { error: "Valid x-api-key required for SDK endpoint" }); }
      const { amount, recipient, label, agentId } = await body(req);
      return json(res, 200, { payment: await withLock(() => attemptPayment({ amount, recipient, label: label ?? "manual", agentId: agentId ?? "ops" })) });
    }
    if (url.pathname === "/api/approve" && req.method === "POST") {
      const { id } = await body(req);
      const result = await withLock(async () => {
        await refresh(true);
        const p = state.payments.find((x) => x.id === id);
        if (!p || p.status !== "approval_required") return { code: 400, out: { error: "No such pending approval" } };
        const agent = agentDef(p.agentId);
        if (agent.frozen) return { code: 403, out: { error: "Kill switch active" } };
        const tx = await payWithOwnerApproval(agentKps[agent.id], ownerKp, p.recipient, p.amount, p.id, p.label);
        Object.assign(p, { status: "settled", txHash: tx.hash, explorer: explorerTx(tx.hash), signatures: tx.signatures, reason: "Owner co-signed (multisig) and settled." });
        auditLocal({ event: "approval_settled", agentId: agent.id, paymentId: p.id, amount: p.amount, recipient: p.recipient, txHash: tx.hash, signatures: tx.signatures });
        agent.spentToday = spentTodayFor(agent.id);
        state.alerts = deriveAlerts(state.payments);
        persist();
        return { code: 200, out: { payment: p } };
      });
      return json(res, result.code, result.out);
    }
    if (url.pathname === "/api/reject" && req.method === "POST") {
      const { id } = await body(req);
      const result = await withLock(async () => {
        await refresh(true);
        const p = state.payments.find((x) => x.id === id);
        if (!p || p.status !== "approval_required") return { code: 400, out: { error: "No such pending approval" } };
        p.status = "rejected"; p.reason = "Owner rejected this payment.";
        try {
          const { name, value } = encodeDecision(p, accountsMap());
          const anchor = await recordDecision(ownerKp, name, value);
          p.anchored = true; p.anchorTx = anchor.hash;
        } catch { p.anchored = false; }
        auditLocal({ event: "approval_rejected", agentId: p.agentId ?? "ops", paymentId: p.id, amount: p.amount, recipient: p.recipient, txHash: null });
        state.alerts = deriveAlerts(state.payments);
        persist();
        return { code: 200, out: { payment: p } };
      });
      return json(res, result.code, result.out);
    }
    if (url.pathname === "/api/policy" && req.method === "POST") {
      const { agentId, perTxLimit, dailyCap, approvalThreshold, allowVendor, allowRogue } = await body(req);
      const nums = [perTxLimit, dailyCap, approvalThreshold].map(Number);
      if (nums.some((n) => !Number.isFinite(n) || n <= 0 || n > 1000)) return json(res, 400, { error: "Limits must be numbers between 0 and 1000 XLM" });
      const result = await withLock(async () => {
        await refresh(true);
        const agent = agentDef(agentId);
        const pubs = accountsMap();
        const allowlist = [];
        if (allowVendor !== false) allowlist.push(pubs.vendor);
        if (allowRogue) allowlist.push(pubs.rogue);
        agent.policy = { perTxLimit: nums[0], dailyCap: nums[1], approvalThreshold: nums[2], allowlist };
        // Persist owner-signed on-chain (manageData anchor) — survives cold starts.
        const tx = await recordDecision(ownerKp, `sentinel-policy-${agent.id}`, encodePolicy(agent.policy, pubs));
        if (agent.id === "ops") state.policy = agent.policy;
        auditLocal({ event: "policy_updated", agentId: agent.id, txHash: tx.hash });
        persist();
        return { agentId: agent.id, policy: agent.policy, anchorTx: tx.hash, explorer: explorerTx(tx.hash) };
      });
      return json(res, 200, result);
    }
    if (url.pathname === "/api/keys" && req.method === "POST") {
      const result = await withLock(async () => {
        await refresh(true);
        const id = randomBytes(4).toString("hex");
        const key = `sk_sentinel_${randomBytes(18).toString("base64url")}`;
        const hash = createHash("sha256").update(key).digest("hex");
        const tx = await recordDecision(ownerKp, `sntkey-${id}`, hash);
        state._apiKeyHashes = [...(state._apiKeyHashes ?? []), { id, hash, revoked: false }];
        state.apiKeys = state._apiKeyHashes.map(({ id: i, revoked }) => ({ id: i, revoked }));
        auditLocal({ event: "api_key_created", txHash: tx.hash });
        return { id, key, note: "Shown once. Hash anchored on-chain; use as x-api-key on /api/sdk/pay." };
      });
      return json(res, 200, result);
    }
    if (url.pathname === "/api/keys/revoke" && req.method === "POST") {
      const { id } = await body(req);
      const result = await withLock(async () => {
        await refresh(true);
        if (!(state._apiKeyHashes ?? []).some((k) => k.id === id)) return { code: 400, out: { error: "No such key" } };
        const tx = await recordDecision(ownerKp, `sntkey-${id}`, "revoked");
        state._apiKeyHashes = state._apiKeyHashes.map((k) => k.id === id ? { ...k, hash: "revoked", revoked: true } : k);
        state.apiKeys = state._apiKeyHashes.map(({ id: i, revoked }) => ({ id: i, revoked }));
        auditLocal({ event: "api_key_revoked", txHash: tx.hash });
        return { code: 200, out: { id, revoked: true } };
      });
      return json(res, result.code, result.out);
    }
    if (url.pathname === "/api/kill" && req.method === "POST") {
      const { frozen, agentId } = await body(req);
      const out = await withLock(async () => {
        await refresh(true);
        const targets = agentId ? [agentDef(agentId)] : state.agents;
        const txs = [];
        for (const agent of targets) {
          if (agent.frozen === Boolean(frozen)) continue;
          const tx = await setAgentMasterWeight(agent.publicKey, ownerKp, frozen ? 0 : 1);
          agent.frozen = Boolean(frozen);
          txs.push({ agentId: agent.id, txHash: tx.hash, explorer: explorerTx(tx.hash) });
          auditLocal({ event: frozen ? "kill_switch_on" : "kill_switch_off", agentId: agent.id, txHash: tx.hash });
        }
        state.frozen = state.agents.every((a) => a.frozen);
        persist();
        return { frozen: state.frozen, agents: state.agents.map((a) => ({ id: a.id, frozen: a.frozen })), txs, txHash: txs[0]?.txHash ?? null, explorer: txs[0]?.explorer ?? null };
      });
      return json(res, 200, out);
    }
    json(res, 404, { error: "not found" });
  } catch (e) { json(res, 500, { error: String(e?.response?.data?.extras?.result_codes ?? e.message ?? e) }); }
};
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  createServer(handler).listen(process.env.PORT ?? 4021, () => console.log(`Sentinel for Stellar → http://localhost:${process.env.PORT ?? 4021}`));
}
