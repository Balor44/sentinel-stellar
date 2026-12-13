// Sentinel for Stellar — Agent SDK.
//
// Zero-dependency JavaScript client for the Sentinel policy API
// (Stellar testnet). Works in Node >= 18 and modern browsers: it only
// needs a global `fetch` (or an injected one) and, for audit-chain
// verification, WebCrypto (`crypto.subtle`) when available.
//
// Design notes:
// - Policy outcomes are data, not exceptions. A payment that Sentinel
//   blocks or holds for owner approval is returned normally with
//   `payment.status` of "blocked" / "approval_required"; only transport
//   failures and unexpected HTTP errors throw `SentinelError`.
// - Forward-compatible: every method accepts an optional `agentId`, and
//   `agents()` / `alerts()` transparently fall back to deriving their
//   answer from `GET /api/state` on deployments that do not yet expose
//   `GET /api/agents` / `GET /api/alerts` (404). Unknown fields in server
//   responses are passed through untouched.

/**
 * @typedef {Object} SentinelClientOptions
 * @property {string} [baseUrl] Base URL of a Sentinel deployment.
 *   Defaults to the public testnet demo.
 * @property {typeof fetch} [fetch] Injectable fetch implementation
 *   (tests, proxies, non-standard runtimes). Defaults to `globalThis.fetch`.
 * @property {string} [agentId] Default agent id sent with requests that
 *   accept one. Per-call `agentId` overrides it. Ignored by servers that
 *   run a single agent.
 * @property {Record<string,string>} [headers] Extra headers sent on every
 *   request (e.g. an Authorization header on a private deployment).
 * @property {number} [timeoutMs] Per-request timeout. Default 30000.
 *   Set to 0 to disable.
 */

/**
 * @typedef {Object} Payment
 * @property {string} id Payment / decision id.
 * @property {string} label Human-readable label.
 * @property {number} amount Amount in XLM (testnet).
 * @property {string} recipient Recipient Stellar public key.
 * @property {"settled"|"blocked"|"approval_required"} status Outcome.
 * @property {string} [reason] Why Sentinel decided this way.
 * @property {string[]} [trace] Policy trace lines, in evaluation order.
 * @property {string} [txHash] Stellar transaction hash, when settled.
 * @property {string} [explorer] Block-explorer URL, when settled.
 * @property {number} [signatures] Signatures on the settled transaction.
 * @property {string} [agentId] Owning agent, on multi-agent deployments.
 */

/**
 * @typedef {Object} BudgetCheck
 * @property {boolean} frozen Whether the kill switch is active.
 * @property {number|null} balance Agent balance in XLM, if reported.
 * @property {number} spentToday XLM settled today.
 * @property {number} dailyCap Daily spending cap in XLM.
 * @property {number} remainingToday `dailyCap - spentToday`, floored at 0.
 * @property {number} perTxLimit Per-transaction limit in XLM.
 * @property {number} approvalThreshold Amounts above this need owner co-sign.
 * @property {string[]} allowlist Allowlisted recipient public keys.
 * @property {null|{amount:number, recipient:(string|null),
 *   decision:"approved"|"approval_required"|"blocked", reasons:string[]}}
 *   prediction Client-side mirror of the policy engine for a candidate
 *   payment (null when no amount was given). The server is authoritative.
 */

/** Error thrown for transport failures and unexpected HTTP responses. */
export class SentinelError extends Error {
  /**
   * @param {string} message
   * @param {{status?:number, body?:unknown, code?:string, cause?:unknown}} [info]
   */
  constructor(message, { status = 0, body = null, code = "sentinel_error", cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "SentinelError";
    /** HTTP status, or 0 for network/timeout failures. */
    this.status = status;
    /** Parsed response body, when the server sent one. */
    this.body = body;
    /** Machine-readable code: "http_error" | "network_error" | "timeout". */
    this.code = code;
  }
}

const DEFAULT_BASE_URL = "https://sentinel-stellar.vercel.app";
const STROOPS_PER_XLM = 10_000_000;
const toStroops = (xlm) => {
  const n = Number(xlm);
  return Number.isFinite(n) ? BigInt(Math.round(n * STROOPS_PER_XLM)) : 0n;
};
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Pick the per-agent slice of a state payload. Handles today's
 * single-agent shape and a future multi-agent shape
 * (`state.agents: [{ id|agentId, policy, frozen, spentToday, ... }]`).
 */
function agentSlice(state, agentId) {
  if (agentId && Array.isArray(state?.agents)) {
    const found = state.agents.find((a) => a && (a.id === agentId || a.agentId === agentId));
    if (found) return found;
  }
  return state ?? {};
}

export class SentinelClient {
  /**
   * @param {SentinelClientOptions|string} [options] Options, or a base URL.
   */
  constructor(options = {}) {
    if (typeof options === "string") options = { baseUrl: options };
    const {
      baseUrl = DEFAULT_BASE_URL,
      fetch: fetchImpl = globalThis.fetch,
      agentId = undefined,
      headers = {},
      timeoutMs = 30_000,
    } = options;
    if (typeof fetchImpl !== "function") {
      throw new TypeError("SentinelClient needs a fetch implementation (Node >= 18, a browser, or options.fetch).");
    }
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.fetch = fetchImpl;
    this.agentId = agentId;
    this.headers = { ...headers };
    this.timeoutMs = timeoutMs;
  }

  #agentId(perCall) {
    return perCall ?? this.agentId;
  }

  #withAgent(body, perCall) {
    const agentId = this.#agentId(perCall);
    return agentId === undefined ? body : { ...body, agentId };
  }

  #query(path, params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const s = qs.toString();
    return s ? `${path}?${s}` : path;
  }

  /**
   * Low-level request. Returns `{ status, body }` for statuses listed in
   * `allowStatuses` as well as 2xx; throws SentinelError otherwise.
   * @private
   */
  async #request(path, { method = "GET", body, allowStatuses = [] } = {}) {
    const url = `${this.baseUrl}${path}`;
    const init = { method, headers: { accept: "application/json", ...this.headers } };
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let timer;
    if (this.timeoutMs > 0 && typeof AbortController !== "undefined") {
      const controller = new AbortController();
      init.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), this.timeoutMs);
    }
    let res;
    try {
      res = await this.fetch(url, init);
    } catch (err) {
      const timedOut = err?.name === "AbortError";
      throw new SentinelError(
        timedOut ? `Sentinel request timed out after ${this.timeoutMs}ms: ${method} ${path}`
                 : `Sentinel request failed: ${method} ${path} (${err?.message ?? err})`,
        { code: timedOut ? "timeout" : "network_error", cause: err },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await res.text().catch(() => "");
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    if ((res.status >= 200 && res.status < 300) || allowStatuses.includes(res.status)) {
      return { status: res.status, body: parsed };
    }
    const detail = isPlainObject(parsed) && parsed.error ? `: ${parsed.error}` : "";
    throw new SentinelError(`Sentinel ${method} ${path} -> HTTP ${res.status}${detail}`, {
      status: res.status, body: parsed, code: "http_error",
    });
  }

  /** Health probe. `GET /api/health`. @returns {Promise<Object>} */
  async health() {
    return (await this.#request("/api/health")).body;
  }

  /**
   * Full fleet state: accounts, policy, payments, audit chain, frozen flag.
   * `GET /api/state`.
   * @param {{agentId?:string}} [opts]
   * @returns {Promise<Object>} Raw state payload (unknown fields preserved).
   */
  async state({ agentId } = {}) {
    const path = this.#query("/api/state", { agentId: this.#agentId(agentId) });
    return (await this.#request(path)).body;
  }

  /**
   * Payment terms for the x402-style paid weather API. The endpoint answers
   * `402 Payment Required` with terms; that is the expected response here,
   * not an error. `GET /api/weather`.
   * @returns {Promise<{amount:string, asset:string, network:string,
   *   payTo:string, description?:string}>} The `terms` object.
   */
  async weatherTerms() {
    const { body } = await this.#request("/api/weather", { allowStatuses: [402] });
    return body?.terms ?? body;
  }

  /**
   * Budget snapshot, optionally predicting the policy decision for a
   * candidate payment. Derived from `GET /api/state`; makes no payment.
   * @param {{amount?:number|string, recipient?:string, agentId?:string}} [opts]
   * @returns {Promise<BudgetCheck>}
   */
  async checkBudget({ amount, recipient, agentId } = {}) {
    const state = await this.state({ agentId });
    const slice = agentSlice(state, this.#agentId(agentId));
    const policy = slice.policy ?? state.policy ?? {};
    const spentToday = Number(slice.spentToday ?? state.spentToday ?? 0);
    const dailyCap = Number(policy.dailyCap ?? 0);
    const frozen = Boolean(slice.frozen ?? state.frozen);
    const balanceRaw = slice.agentInfo?.balance ?? state.agentInfo?.balance ?? slice.balance;
    const budget = {
      frozen,
      balance: balanceRaw === undefined || balanceRaw === null ? null : Number(balanceRaw),
      spentToday,
      dailyCap,
      remainingToday: Math.max(0, dailyCap - spentToday),
      perTxLimit: Number(policy.perTxLimit ?? 0),
      approvalThreshold: Number(policy.approvalThreshold ?? 0),
      allowlist: Array.isArray(policy.allowlist) ? [...policy.allowlist] : [],
      prediction: null,
    };
    if (amount !== undefined && amount !== null) {
      budget.prediction = predictDecision({ policy, amount, recipient, spentToday, frozen });
    }
    return budget;
  }

  /**
   * Ask Sentinel to pay, subject to policy. `POST /api/pay`.
   * Blocked / approval-required outcomes resolve normally — check
   * `payment.status`. Only transport/HTTP failures throw.
   * @param {{amount:number|string, recipient:string, label?:string,
   *   agentId?:string}} payment
   * @returns {Promise<Payment>}
   */
  async payWithinPolicy({ amount, recipient, label = "agent-payment", agentId } = {}) {
    if (amount === undefined || amount === null || !Number.isFinite(Number(amount))) {
      throw new TypeError("payWithinPolicy: `amount` (XLM) is required and must be a number.");
    }
    if (!recipient || typeof recipient !== "string") {
      throw new TypeError("payWithinPolicy: `recipient` (Stellar public key) is required.");
    }
    const body = this.#withAgent({ amount: Number(amount), recipient, label }, agentId);
    const { body: res } = await this.#request("/api/pay", { method: "POST", body });
    return res?.payment ?? res;
  }

  /**
   * Buy the paid weather API through Sentinel (x402-style flow):
   * Sentinel policy-checks and settles 0.10 XLM on Stellar testnet, then
   * returns the data. `POST /api/agent/weather`.
   * @param {{agentId?:string}} [opts]
   * @returns {Promise<{payment:Payment, data:(Object|null)}>} `data` is
   *   null when policy blocked/held the payment (HTTP 403 with payment).
   */
  async buyWeather({ agentId } = {}) {
    const body = this.#withAgent({}, agentId);
    const { status, body: res } = await this.#request("/api/agent/weather", {
      method: "POST", body, allowStatuses: [403],
    });
    if (status === 403 && res?.payment) return { payment: res.payment, data: null };
    return { payment: res?.payment ?? null, data: res?.data ?? null };
  }

  /**
   * Owner-approve a held payment (multisig co-sign). `POST /api/approve`.
   * This is an owner control — see the safety notes in docs/sdk-mcp.md.
   * @param {string|{id:string, agentId?:string}} idOrOpts Payment id.
   * @returns {Promise<Payment>}
   */
  async approve(idOrOpts) {
    const { id, agentId } = typeof idOrOpts === "string" ? { id: idOrOpts } : (idOrOpts ?? {});
    if (!id) throw new TypeError("approve: payment `id` is required.");
    const body = this.#withAgent({ id }, agentId);
    const { body: res } = await this.#request("/api/approve", { method: "POST", body });
    return res?.payment ?? res;
  }

  /**
   * Engage the kill switch: the agent signer is disabled on-chain
   * (master weight -> 0). Owner control. `POST /api/kill {frozen:true}`.
   * @param {{agentId?:string}} [opts]
   * @returns {Promise<{frozen:boolean, txHash?:string, explorer?:string}>}
   */
  async freeze({ agentId } = {}) {
    const body = this.#withAgent({ frozen: true }, agentId);
    return (await this.#request("/api/kill", { method: "POST", body })).body;
  }

  /**
   * Release the kill switch. Owner control. `POST /api/kill {frozen:false}`.
   * @param {{agentId?:string}} [opts]
   * @returns {Promise<{frozen:boolean, txHash?:string, explorer?:string}>}
   */
  async unfreeze({ agentId } = {}) {
    const body = this.#withAgent({ frozen: false }, agentId);
    return (await this.#request("/api/kill", { method: "POST", body })).body;
  }

  /**
   * Hash-chained audit log, verified locally when WebCrypto is available
   * (falls back to the server's `auditValid` flag).
   * @param {{agentId?:string, limit?:number}} [opts] `limit` keeps only the
   *   most recent N entries in the returned list (verification always
   *   covers the full chain).
   * @returns {Promise<{valid:(boolean|null), serverValid:(boolean|null),
   *   count:number, entries:Object[]}>} `valid` is null only when neither
   *   local verification nor a server flag is available.
   */
  async audit({ agentId, limit } = {}) {
    const state = await this.state({ agentId });
    const slice = agentSlice(state, this.#agentId(agentId));
    const entries = Array.isArray(slice.audit) ? slice.audit
      : Array.isArray(state.audit) ? state.audit : [];
    const serverValid = typeof (slice.auditValid ?? state.auditValid) === "boolean"
      ? (slice.auditValid ?? state.auditValid) : null;
    const localValid = await verifyAuditChain(entries);
    return {
      valid: localValid ?? serverValid,
      serverValid,
      count: entries.length,
      entries: limit ? entries.slice(-limit) : entries,
    };
  }

  /**
   * List agents. Uses `GET /api/agents` when the deployment exposes it;
   * on 404 derives a single-agent list from `GET /api/state`.
   * @returns {Promise<{agents:Object[], source:"api"|"derived-from-state"}>}
   */
  async agents() {
    try {
      const { body } = await this.#request("/api/agents");
      const agents = Array.isArray(body) ? body : (body?.agents ?? []);
      return { agents, source: "api" };
    } catch (err) {
      if (!(err instanceof SentinelError) || err.status !== 404) throw err;
    }
    const state = await this.state();
    if (Array.isArray(state?.agents) && state.agents.length) {
      return { agents: state.agents, source: "derived-from-state" };
    }
    return {
      source: "derived-from-state",
      agents: [{
        id: this.agentId ?? "default",
        publicKey: state?.accounts?.agent?.publicKey ?? null,
        frozen: Boolean(state?.frozen),
        policy: state?.policy ?? null,
        spentToday: state?.spentToday ?? null,
        balance: state?.agentInfo?.balance ?? null,
      }],
    };
  }

  /**
   * Alerts (blocked payments, pending approvals, kill switch).
   * Uses `GET /api/alerts` when available; on 404 derives alerts from
   * `GET /api/state` payments.
   * @param {{agentId?:string, limit?:number}} [opts]
   * @returns {Promise<{alerts:Object[], source:"api"|"derived-from-state"}>}
   */
  async alerts({ agentId, limit } = {}) {
    const path = this.#query("/api/alerts", { agentId: this.#agentId(agentId), limit });
    try {
      const { body } = await this.#request(path);
      const alerts = Array.isArray(body) ? body : (body?.alerts ?? []);
      return { alerts: limit ? alerts.slice(0, limit) : alerts, source: "api" };
    } catch (err) {
      if (!(err instanceof SentinelError) || err.status !== 404) throw err;
    }
    const state = await this.state({ agentId });
    const slice = agentSlice(state, this.#agentId(agentId));
    const payments = Array.isArray(slice.payments) ? slice.payments
      : Array.isArray(state.payments) ? state.payments : [];
    const alerts = [];
    if (slice.frozen ?? state.frozen) {
      alerts.push({ type: "kill_switch_on", severity: "critical",
        message: "Kill switch active — agent signer disabled on-chain." });
    }
    for (const p of payments) {
      if (p.status === "approval_required") {
        alerts.push({ type: "approval_required", severity: "warning", paymentId: p.id,
          amount: p.amount, label: p.label, at: p.at,
          message: p.reason ?? "Payment held for owner approval." });
      } else if (p.status === "blocked") {
        alerts.push({ type: "payment_blocked", severity: "info", paymentId: p.id,
          amount: p.amount, label: p.label, at: p.at,
          message: p.reason ?? "Payment blocked by policy." });
      }
    }
    return { alerts: limit ? alerts.slice(0, limit) : alerts, source: "derived-from-state" };
  }
}

/**
 * Client-side mirror of the server policy engine, in the same order:
 * kill switch -> amount -> allowlist -> per-tx limit -> daily cap ->
 * approval threshold. Amounts compared in stroops to avoid float drift.
 * The server remains authoritative; use this to avoid doomed requests.
 * @returns {{amount:number, recipient:(string|null),
 *   decision:"approved"|"approval_required"|"blocked", reasons:string[]}}
 */
export function predictDecision({ policy = {}, amount, recipient, spentToday = 0, frozen = false }) {
  const amt = Number(amount);
  const out = (decision, reasons) => ({ amount: amt, recipient: recipient ?? null, decision, reasons });
  if (frozen) return out("blocked", ["Kill switch active — agent signer disabled on-chain."]);
  if (!Number.isFinite(amt) || toStroops(amt) <= 0n) return out("blocked", ["Amount must be greater than zero."]);
  if (recipient !== undefined && recipient !== null
      && Array.isArray(policy.allowlist) && !policy.allowlist.includes(recipient)) {
    return out("blocked", ["Recipient is not on the agent allowlist."]);
  }
  if (toStroops(amt) > toStroops(policy.perTxLimit ?? 0)) {
    return out("blocked", [`Amount exceeds per-transaction limit of ${policy.perTxLimit} XLM.`]);
  }
  if (toStroops(spentToday) + toStroops(amt) > toStroops(policy.dailyCap ?? 0)) {
    return out("blocked", [`Daily cap of ${policy.dailyCap} XLM would be exceeded (spent ${spentToday} XLM today).`]);
  }
  if (toStroops(amt) > toStroops(policy.approvalThreshold ?? 0)) {
    return out("approval_required",
      [`Amount exceeds approval threshold of ${policy.approvalThreshold} XLM — owner co-signature required.`]);
  }
  return out("approved", ["All policy checks passed (predicted; server decides)."]);
}

/**
 * Verify a Sentinel hash-chained audit log locally: each entry's `hash`
 * is SHA-256 of the JSON entry without `hash`, chained via `prevHash`
 * from "GENESIS". Uses WebCrypto; returns null when unavailable.
 * @param {Object[]} entries
 * @returns {Promise<boolean|null>}
 */
export async function verifyAuditChain(entries) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !Array.isArray(entries)) return null;
  const encoder = new TextEncoder();
  let prev = "GENESIS";
  for (const entry of entries) {
    if (!entry || entry.prevHash !== prev || typeof entry.hash !== "string") return false;
    const { hash, ...body } = entry;
    const digest = await subtle.digest("SHA-256", encoder.encode(JSON.stringify(body)));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== hash) return false;
    prev = hash;
  }
  return true;
}

export default SentinelClient;
