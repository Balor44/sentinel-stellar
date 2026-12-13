// x402 payments on Stellar TESTNET for Sentinel.
//
// Two settlement paths, one wire format (x402 v2):
//
//  1. "classic" (self-facilitated, implemented end-to-end here, no new deps):
//     the buyer signs a classic Stellar payment operation (asset code:issuer)
//     with memo `x402:<nonce>`; the seller submits it to Horizon testnet and
//     verifies amount / asset / payTo / memo on-chain. This is NOT what a
//     stock x402 facilitator settles (see below), so payloads carry
//     `payload.settlement: "classic"` and must not be sent to a facilitator.
//
//  2. "facilitator" (canonical x402 v2 `exact` on Stellar): the buyer signs a
//     Soroban authorization entry for `transfer(from, to, amount)` on the
//     asset's SEP-41 contract (SAC); a facilitator verifies + settles and
//     sponsors the fee. createFacilitatorBuyerPayment builds that payload
//     with the already-installed stellar-sdk (no @x402/* deps) and was
//     verified live against Coinbase's testnet facilitator (docs/x402.md).
//     Payloads from @x402/stellar work with the same facilitator client.
//
// Asset honesty: the default asset is Circle's testnet USDC (issuer below,
// SAC below). It is real testnet USDC with no monetary value. The fallback
// self-issued asset (SNTUSD) is labelled as such everywhere and is never
// presented as USDC. Nothing here touches mainnet: network is pinned to
// stellar:testnet and Horizon calls go to horizon-testnet by default.

import { randomBytes } from "node:crypto";
import {
  Account, Address, Asset, BASE_FEE, Contract, Keypair, Memo, Networks,
  Operation, StrKey, Transaction, TransactionBuilder, authorizeEntry,
  nativeToScVal, rpc, xdr,
} from "@stellar/stellar-sdk/minimal";

export const X402_VERSION = 2;
export const STELLAR_TESTNET = "stellar:testnet";
export const HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const SOROBAN_RPC_TESTNET_URL = "https://soroban-testnet.stellar.org";

// Circle testnet USDC. Classic issuer (trustlines / classic payments) and
// Stellar Asset Contract (SEP-41 address used as `asset` in x402 v2
// requirements and invoked by facilitators). Source: Stellar developer docs,
// x402 quickstart + seller/agent guide; Circle USDC-on-Stellar quickstart.
export const USDC_TESTNET_ASSET = Object.freeze({
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  decimals: 7,
  label: "Circle testnet USDC (testnet only, no real value)",
  isRealTestnetUsdc: true,
});

export const FACILITATORS = Object.freeze({
  // Coinbase hosted facilitator: Stellar testnet only, fees sponsored.
  // GET /supported answered without a key when checked 2026-12-13 and lists
  // { x402Version: 2, scheme: "exact", network: "stellar:testnet",
  //   extra: { areFeesSponsored: true } }.
  coinbaseTestnet: "https://www.x402.org/facilitator",
  // Built on Stellar (OpenZeppelin Relayer): testnet + mainnet, API key
  // required (401 without one). Testnet key: https://channels.openzeppelin.com/testnet/gen
  openZeppelinTestnet: "https://channels.openzeppelin.com/x402/testnet",
});

export class X402Error extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "X402Error";
    this.code = code;
  }
}

// ---------------------------------------------------------------- amounts

/** Decimal string/number -> base-unit string. Exact, no float rounding. */
export function toBaseUnits(amount, decimals = 7) {
  const s = String(amount).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new X402Error("invalid_amount", `invalid amount: ${amount}`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) {
    throw new X402Error("invalid_amount", `amount ${s} has more than ${decimals} decimal places`);
  }
  const units = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return units.toString();
}

/** Base-unit string -> decimal string with full precision (7dp on Stellar). */
export function fromBaseUnits(baseUnits, decimals = 7) {
  const units = BigInt(baseUnits);
  if (units < 0n) throw new X402Error("invalid_amount", "negative base units");
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const frac = (units % scale).toString().padStart(decimals, "0");
  return decimals === 0 ? whole.toString() : `${whole}.${frac}`;
}

// ------------------------------------------------------------------ assets

/**
 * Self-issued fallback test asset. Clearly NOT USDC: it only has value
 * inside a demo where the issuer hands it out. `issuer` is a G... account
 * the operator controls; buyers/sellers need a trustline to it.
 */
export function selfIssuedTestAsset(issuer, code = "SNTUSD") {
  return normalizeAsset({
    code,
    issuer,
    decimals: 7,
    label: `${code} — self-issued Sentinel test asset (NOT USDC, no value)`,
    isRealTestnetUsdc: false,
  });
}

export function normalizeAsset(asset) {
  if (asset == null || asset === "USDC") return { ...USDC_TESTNET_ASSET };
  let a = asset;
  if (typeof asset === "string") {
    const [code, issuer] = asset.split(":");
    a = { code, issuer };
  }
  const { code, issuer, contract = null, decimals = 7 } = a;
  if (!/^[A-Za-z0-9]{1,12}$/.test(code ?? "")) {
    throw new X402Error("invalid_asset", `invalid asset code: ${code}`);
  }
  if (!StrKey.isValidEd25519PublicKey(issuer ?? "")) {
    throw new X402Error("invalid_asset", `invalid asset issuer: ${issuer}`);
  }
  if (contract != null && !(StrKey.isValidContract?.(contract) ?? /^C[A-Z2-7]{55}$/.test(contract))) {
    throw new X402Error("invalid_asset", `invalid asset contract: ${contract}`);
  }
  const isRealTestnetUsdc =
    code === USDC_TESTNET_ASSET.code && issuer === USDC_TESTNET_ASSET.issuer;
  return {
    code,
    issuer,
    contract,
    decimals,
    label: a.label ?? (isRealTestnetUsdc
      ? USDC_TESTNET_ASSET.label
      : `${code}:${issuer} (testnet asset, not Circle USDC)`),
    isRealTestnetUsdc,
  };
}

/** x402 v2 `asset` identifier: SAC contract when known, else CODE:ISSUER. */
export const assetId = (asset) => {
  const a = normalizeAsset(asset);
  return a.contract ?? `${a.code}:${a.issuer}`;
};

const stellarAsset = (a) => new Asset(a.code, a.issuer);

// ------------------------------------------------------- payment required

function resolveAmountBaseUnits({ amount, amountBaseUnits }, decimals) {
  if (amount != null && amountBaseUnits != null) {
    if (toBaseUnits(amount, decimals) !== BigInt(amountBaseUnits).toString()) {
      throw new X402Error("invalid_amount", "amount and amountBaseUnits disagree");
    }
  }
  const units = amountBaseUnits != null
    ? BigInt(amountBaseUnits).toString()
    : toBaseUnits(amount ?? "0.01", decimals);
  if (BigInt(units) <= 0n) throw new X402Error("invalid_amount", "amount must be positive");
  return units;
}

/**
 * One PaymentRequirements entry (an element of `accepts`).
 * opts: { payTo, amount | amountBaseUnits, asset, maxTimeoutSeconds,
 *         nonce, settlement: "classic" | "facilitator", extra }
 * A fresh nonce is generated per call: issue one 402 per payment attempt so
 * the memo binds settlement to that attempt (replay protection).
 */
export function paymentRequirement(opts = {}) {
  const asset = normalizeAsset(opts.asset);
  const { payTo } = opts;
  if (!StrKey.isValidEd25519PublicKey(payTo ?? "")) {
    throw new X402Error("invalid_pay_to", `payTo must be a classic G... account, got: ${payTo}`);
  }
  const nonce = opts.nonce ?? randomBytes(8).toString("hex");
  if (!/^[A-Za-z0-9_-]{4,23}$/.test(nonce)) {
    throw new X402Error("invalid_nonce", "nonce must be 4-23 chars of [A-Za-z0-9_-] (memo is 28 bytes)");
  }
  const settlement = opts.settlement ?? "classic";
  if (!["classic", "facilitator"].includes(settlement)) {
    throw new X402Error("invalid_settlement", `settlement must be "classic" or "facilitator"`);
  }
  return {
    scheme: "exact",
    network: STELLAR_TESTNET,
    amount: resolveAmountBaseUnits(opts, asset.decimals),
    asset: assetId(asset),
    payTo,
    maxTimeoutSeconds: opts.maxTimeoutSeconds ?? 60,
    extra: {
      ...(opts.extra ?? {}),
      assetCode: asset.code,
      assetIssuer: asset.issuer,
      ...(asset.contract ? { assetContract: asset.contract } : {}),
      decimals: asset.decimals,
      assetLabel: asset.label,
      isRealTestnetUsdc: asset.isRealTestnetUsdc,
      nonce,
      memo: `x402:${nonce}`,
      settlement,
      areFeesSponsored: settlement === "facilitator",
    },
  };
}

/**
 * Full x402 v2 PaymentRequired object for a 402 response.
 * opts: paymentRequirement opts + { resource | url, description, mimeType, error }
 */
export function paymentRequirements(opts = {}) {
  const resource = typeof opts.resource === "object" && opts.resource !== null
    ? opts.resource
    : {
        url: opts.url ?? opts.resource ?? "/",
        description: opts.description ?? "Sentinel x402-protected resource (Stellar testnet)",
        mimeType: opts.mimeType ?? "application/json",
      };
  return {
    x402Version: X402_VERSION,
    ...(opts.error ? { error: opts.error } : {}),
    resource,
    accepts: [paymentRequirement(opts)],
  };
}

export const encodeHeader = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

export function decodeHeader(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new X402Error("missing_payment_header", "empty payment header");
  }
  const s = value.trim();
  try {
    return JSON.parse(s.startsWith("{") ? s : Buffer.from(s, "base64").toString("utf8"));
  } catch {
    throw new X402Error("malformed_payment_header", "payment header is not base64 JSON");
  }
}

/** Framework-agnostic 402 response the parent server can send as-is. */
export function paymentRequiredResponse(opts = {}) {
  const body = paymentRequirements(opts);
  return {
    status: 402,
    headers: {
      "PAYMENT-REQUIRED": encodeHeader(body),
      "content-type": "application/json",
    },
    body,
    requirement: body.accepts[0],
  };
}

export function settlementResponse({ success, transaction = "", payer, amount, errorReason } = {}) {
  return {
    success: Boolean(success),
    transaction,
    network: STELLAR_TESTNET,
    ...(payer ? { payer } : {}),
    ...(amount != null ? { amount: String(amount) } : {}),
    ...(errorReason ? { errorReason } : {}),
  };
}

export const encodeSettlementHeader = (resp) => encodeHeader(settlementResponse(resp));

// --------------------------------------------------------- payment payload

function headerValue(input) {
  if (typeof input === "string") return input;
  if (input && typeof input.get === "function") {
    return input.get("payment-signature") ?? input.get("x-payment");
  }
  if (input && typeof input === "object") {
    for (const [k, v] of Object.entries(input)) {
      const key = k.toLowerCase();
      if (key === "payment-signature" || key === "x-payment") return Array.isArray(v) ? v[0] : v;
    }
  }
  return null;
}

/**
 * Parse a buyer's PAYMENT-SIGNATURE header (x402 v2) or legacy X-PAYMENT
 * header (v1). Accepts the raw header string, a headers object, or a
 * Headers instance. Returns a normalized PaymentPayload:
 * { x402Version, resource?, accepted, payload, extensions? }
 */
export function parsePaymentHeader(input) {
  const value = headerValue(input);
  if (!value) throw new X402Error("missing_payment_header", "no PAYMENT-SIGNATURE / X-PAYMENT header");
  return normalizePaymentPayload(decodeHeader(value));
}

export function normalizePaymentPayload(obj) {
  if (!obj || typeof obj !== "object" || !obj.payload || typeof obj.payload !== "object") {
    throw new X402Error("malformed_payment_payload", "payment payload must carry a payload object");
  }
  if (obj.x402Version === 2 || obj.accepted) {
    if (!obj.accepted || typeof obj.accepted !== "object") {
      throw new X402Error("malformed_payment_payload", "x402 v2 payload must carry accepted requirements");
    }
    return { ...obj, x402Version: 2 };
  }
  if (obj.x402Version === 1 || obj.scheme) {
    // v1 shape: { x402Version:1, scheme, network, payload }
    return {
      x402Version: 1,
      accepted: {
        scheme: obj.scheme,
        network: obj.network,
        amount: obj.amount ?? obj.maxAmountRequired,
        asset: obj.asset,
        payTo: obj.payTo,
        maxTimeoutSeconds: obj.maxTimeoutSeconds,
        extra: obj.extra ?? {},
      },
      payload: obj.payload,
    };
  }
  throw new X402Error("unsupported_x402_version", `unsupported x402Version: ${obj.x402Version}`);
}

/** Accept a PaymentRequired object, a single requirement, or undefined. */
export function resolveRequirement(requirementOrRequired, accepted) {
  if (!requirementOrRequired) return accepted ?? null;
  if (Array.isArray(requirementOrRequired.accepts)) {
    return requirementOrRequired.accepts.find(
      (r) => r.scheme === "exact" && r.network === STELLAR_TESTNET,
    ) ?? requirementOrRequired.accepts[0];
  }
  return requirementOrRequired;
}

function assetMatches(acceptedAsset, requirement) {
  const extra = requirement.extra ?? {};
  const candidates = new Set([
    requirement.asset,
    extra.assetContract,
    extra.assetCode && extra.assetIssuer ? `${extra.assetCode}:${extra.assetIssuer}` : null,
  ]);
  return candidates.has(acceptedAsset);
}

/** Check the buyer's `accepted` echoes the requirement the seller issued. */
export function validateAccepted(accepted, requirement) {
  if (!accepted) return { valid: false, reason: "missing_accepted" };
  if (accepted.scheme !== "exact") return { valid: false, reason: "unsupported_scheme" };
  if (accepted.network !== STELLAR_TESTNET) return { valid: false, reason: "unsupported_network" };
  if (String(accepted.amount) !== String(requirement.amount)) {
    return { valid: false, reason: "amount_mismatch" };
  }
  if (accepted.payTo !== requirement.payTo) return { valid: false, reason: "pay_to_mismatch" };
  if (!assetMatches(accepted.asset, requirement)) return { valid: false, reason: "asset_mismatch" };
  const wantNonce = requirement.extra?.nonce;
  const gotNonce = accepted.extra?.nonce;
  if (wantNonce && gotNonce && wantNonce !== gotNonce) {
    return { valid: false, reason: "nonce_mismatch" };
  }
  return { valid: true };
}

// ----------------------------------------------------------- replay guard

/**
 * In-memory replay guard keyed by `${txHash}:${nonce}`. On serverless the
 * parent must persist it (toJSON/fromJSON) or back it with durable state —
 * a fresh process forgets settled payments, though the per-attempt nonce +
 * memo check still stops a payment settling a *different* 402.
 */
export class ReplayStore {
  constructor({ ttlMs = 24 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.seen = new Map();
  }
  #prune() {
    const t = this.now();
    for (const [k, exp] of this.seen) if (exp <= t) this.seen.delete(k);
  }
  has(key) {
    this.#prune();
    return this.seen.has(key);
  }
  /** Returns true if the key was fresh (and records it), false on replay. */
  checkAndMark(key) {
    if (this.has(key)) return false;
    this.seen.set(key, this.now() + this.ttlMs);
    return true;
  }
  mark(key) {
    this.seen.set(key, this.now() + this.ttlMs);
  }
  toJSON() {
    this.#prune();
    return { entries: [...this.seen.entries()] };
  }
  static fromJSON(json, opts) {
    const store = new ReplayStore(opts);
    for (const [k, exp] of json?.entries ?? []) store.seen.set(k, exp);
    return store;
  }
}

const replayKey = (txHash, requirement) =>
  `${String(txHash).toLowerCase()}:${requirement?.extra?.nonce ?? ""}`;

// ---------------------------------------------------------------- Horizon

const horizon = (opts = {}) => (opts.horizonUrl ?? HORIZON_TESTNET_URL).replace(/\/$/, "");
const doFetch = (opts = {}) => opts.fetchImpl ?? globalThis.fetch;

async function horizonJson(path, opts = {}) {
  const r = await doFetch(opts)(`${horizon(opts)}${path}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new X402Error("horizon_error", `Horizon ${path.split("?")[0]} -> ${r.status}`);
  return r.json();
}

async function submitTxXdr(xdr, opts = {}) {
  const r = await doFetch(opts)(`${horizon(opts)}/transactions`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: xdr }),
  });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body };
}

function toKeypair(keypairOrSecret) {
  if (!keypairOrSecret) throw new X402Error("missing_keypair", "keypair or secret required");
  return typeof keypairOrSecret === "string"
    ? Keypair.fromSecret(keypairOrSecret)
    : keypairOrSecret;
}

async function loadSequence(publicKey, opts) {
  const acct = await horizonJson(`/accounts/${publicKey}`, opts);
  if (!acct) throw new X402Error("account_not_found", `account not found on testnet: ${publicKey}`);
  return acct.sequence;
}

async function buildAndSubmit(keypair, build, opts) {
  const sequence = opts.sequence ?? (await loadSequence(keypair.publicKey(), opts));
  const tx = build(
    new TransactionBuilder(new Account(keypair.publicKey(), sequence), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    }),
  ).setTimeout(opts.timeoutSeconds ?? 60).build();
  tx.sign(keypair);
  const { ok, body } = await submitTxXdr(tx.toXDR(), opts);
  if (!ok) {
    throw new X402Error("submit_failed",
      `Horizon submit failed: ${JSON.stringify(body.extras?.result_codes ?? body)}`);
  }
  return { hash: body.hash, ledger: body.ledger };
}

/** Balance + trustline state for an asset. balance is a decimal string. */
export async function getAssetBalance(publicKey, asset, opts = {}) {
  const a = normalizeAsset(asset);
  const acct = await horizonJson(`/accounts/${publicKey}`, opts);
  if (!acct) return { exists: false, trustline: false, balance: null };
  const line = (acct.balances ?? []).find(
    (b) => b.asset_code === a.code && b.asset_issuer === a.issuer,
  );
  return { exists: true, trustline: Boolean(line), balance: line?.balance ?? null };
}

/** Add a trustline so the account can hold/receive the asset. */
export async function addTrustline(keypairOrSecret, asset, opts = {}) {
  const kp = toKeypair(keypairOrSecret);
  const a = normalizeAsset(asset);
  return buildAndSubmit(kp, (b) => b.addOperation(Operation.changeTrust({ asset: stellarAsset(a) })), opts);
}

/**
 * Quote testnet USDC from the Stellar DEX: how much (free, friendbot) XLM a
 * path-payment-strict-receive of `amount` USDC would cost right now.
 * This is how a buyer gets real Circle testnet USDC without the Circle
 * faucet's reCAPTCHA. Testnet only; the XLM and USDC have no real value.
 */
export async function quoteTestnetUsdc(amount = "0.1", opts = {}) {
  const a = USDC_TESTNET_ASSET;
  const q = new URLSearchParams({
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: a.code,
    destination_asset_issuer: a.issuer,
    destination_amount: String(amount),
    source_assets: "native",
  });
  const data = await horizonJson(`/paths/strict-receive?${q}`, opts);
  const record = data?._embedded?.records?.[0];
  if (!record) throw new X402Error("no_dex_path", "no testnet DEX path XLM -> USDC");
  return {
    sourceAmountXlm: record.source_amount,
    destinationAmountUsdc: record.destination_amount,
    path: record.path ?? [],
  };
}

/**
 * Swap testnet XLM for Circle testnet USDC on the testnet DEX
 * (pathPaymentStrictReceive, buyer must already have a USDC trustline).
 * sendMaxXlm defaults to 3x the live quote as a slippage cap.
 */
export async function swapTestnetXlmForUsdc(keypairOrSecret, amountUsdc = "0.1", opts = {}) {
  const kp = toKeypair(keypairOrSecret);
  const sendMax = opts.sendMaxXlm
    ?? (Number((await quoteTestnetUsdc(amountUsdc, opts)).sourceAmountXlm) * 3).toFixed(7);
  const result = await buildAndSubmit(kp, (b) => b.addOperation(
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: String(sendMax),
      destination: kp.publicKey(),
      destAsset: stellarAsset(USDC_TESTNET_ASSET),
      destAmount: String(amountUsdc),
      path: [],
    }),
  ), opts);
  return { ...result, amountUsdc: String(amountUsdc), sendMaxXlm: String(sendMax) };
}

// ------------------------------------------------------------ buyer (classic)

/**
 * Build (and optionally submit) a classic-settlement buyer payment.
 * opts: { keypair | secret, requirement | paymentRequired, sequence?,
 *         submit = false, horizonUrl, fetchImpl, timeoutSeconds }
 * With `sequence` supplied this is fully offline. The buyer needs a
 * trustline + balance of the asset and a little testnet XLM for the fee.
 * Returns { paymentPayload, headerName, headerValue, headers,
 *           transactionXdr, transactionHash, payer, amount, assetLabel }.
 */
export async function createBuyerPayment(opts = {}) {
  const kp = toKeypair(opts.keypair ?? opts.secret);
  const requirement = resolveRequirement(opts.requirement ?? opts.paymentRequired);
  if (!requirement) throw new X402Error("missing_requirement", "requirement or paymentRequired required");
  const check = validateAccepted(requirement, requirement);
  if (!check.valid) throw new X402Error(check.reason, `invalid requirement: ${check.reason}`);
  const extra = requirement.extra ?? {};
  const asset = normalizeAsset({
    code: extra.assetCode ?? "USDC",
    issuer: extra.assetIssuer ?? USDC_TESTNET_ASSET.issuer,
    contract: extra.assetContract ?? null,
    decimals: extra.decimals ?? 7,
    label: extra.assetLabel,
  });
  const sequence = opts.sequence ?? (await loadSequence(kp.publicKey(), opts));
  const timeout = opts.timeoutSeconds ?? requirement.maxTimeoutSeconds ?? 60;
  const tx = new TransactionBuilder(new Account(kp.publicKey(), sequence), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({
      destination: requirement.payTo,
      asset: stellarAsset(asset),
      amount: fromBaseUnits(requirement.amount, asset.decimals),
    }))
    .addMemo(Memo.text(extra.memo ?? `x402:${extra.nonce ?? "payment"}`))
    .setTimeout(timeout)
    .build();
  tx.sign(kp);
  const transactionXdr = tx.toXDR();
  const transactionHash = tx.hash().toString("hex");
  const paymentPayload = {
    x402Version: X402_VERSION,
    ...(opts.paymentRequired?.resource || opts.resource
      ? { resource: opts.resource ?? opts.paymentRequired.resource }
      : {}),
    accepted: requirement,
    payload: { transaction: transactionXdr, payer: kp.publicKey(), settlement: "classic" },
  };
  let ledger = null;
  if (opts.submit) {
    const { ok, body } = await submitTxXdr(transactionXdr, opts);
    if (!ok) {
      throw new X402Error("submit_failed",
        `Horizon submit failed: ${JSON.stringify(body.extras?.result_codes ?? body)}`);
    }
    paymentPayload.payload.transactionHash = body.hash;
    ledger = body.ledger;
  }
  const headerValue = encodeHeader(paymentPayload);
  return {
    paymentPayload,
    headerName: "PAYMENT-SIGNATURE",
    headerValue,
    headers: { "PAYMENT-SIGNATURE": headerValue },
    transactionXdr,
    transactionHash,
    ledger,
    payer: kp.publicKey(),
    amount: requirement.amount,
    assetLabel: asset.label,
    isRealTestnetUsdc: asset.isRealTestnetUsdc,
  };
}

// ----------------------------------------------------------- verification

/**
 * Pre-flight check of a classic payment transaction XDR against a
 * requirement, without touching the network. Signature *validity* is
 * enforced by Horizon at submit time (multisig-aware); here we only require
 * at least one signature to be present.
 */
export function inspectClassicPaymentTx(xdr, requirement, opts = {}) {
  let tx;
  try {
    tx = new Transaction(xdr, Networks.TESTNET);
  } catch {
    return { valid: false, reason: "malformed_transaction" };
  }
  const extra = requirement.extra ?? {};
  const decimals = extra.decimals ?? 7;
  if (tx.operations.length !== 1 || tx.operations[0].type !== "payment") {
    return { valid: false, reason: "not_single_payment" };
  }
  const op = tx.operations[0];
  if (op.destination !== requirement.payTo) return { valid: false, reason: "pay_to_mismatch" };
  if (toBaseUnits(op.amount, decimals) !== String(requirement.amount)) {
    return { valid: false, reason: "amount_mismatch" };
  }
  const wantCode = extra.assetCode ?? "USDC";
  const wantIssuer = extra.assetIssuer ?? USDC_TESTNET_ASSET.issuer;
  if (op.asset.isNative() || op.asset.getCode() !== wantCode || op.asset.getIssuer() !== wantIssuer) {
    return { valid: false, reason: "asset_mismatch" };
  }
  const memo = tx.memo?.type === "text" ? tx.memo.value?.toString() : null;
  if ((opts.requireMemo ?? true) && extra.memo && memo !== extra.memo) {
    return { valid: false, reason: "memo_mismatch" };
  }
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  if (maxTime > 0 && maxTime * 1000 <= (opts.now ?? Date.now())) {
    return { valid: false, reason: "payment_expired" };
  }
  if (!tx.signatures?.length) return { valid: false, reason: "unsigned_transaction" };
  return {
    valid: true,
    payer: op.source ?? tx.source,
    transactionHash: tx.hash().toString("hex"),
    amount: String(requirement.amount),
  };
}

function opMatchesRequirement(op, requirement) {
  const extra = requirement.extra ?? {};
  const decimals = extra.decimals ?? 7;
  return op.type === "payment"
    && op.to === requirement.payTo
    && op.asset_code === (extra.assetCode ?? "USDC")
    && op.asset_issuer === (extra.assetIssuer ?? USDC_TESTNET_ASSET.issuer)
    && toBaseUnits(op.amount, decimals) === String(requirement.amount);
}

function balanceChangeMatches(change, requirement) {
  // Facilitator-settled SAC transfers surface in Horizon as invokeHostFunction
  // operations plus asset_balance_changes on the transaction record.
  const extra = requirement.extra ?? {};
  const decimals = extra.decimals ?? 7;
  return change.to === requirement.payTo
    && change.asset_code === (extra.assetCode ?? "USDC")
    && change.asset_issuer === (extra.assetIssuer ?? USDC_TESTNET_ASSET.issuer)
    && toBaseUnits(change.amount, decimals) === String(requirement.amount);
}

/**
 * Verify an already-settled transaction on Horizon testnet: successful,
 * memo/nonce bound (classic path), exact amount of the exact asset to payTo.
 * Validation failures return { valid:false, reason }; transport errors throw.
 * opts: { txHash, requirement | paymentRequired, replayStore, requireMemo,
 *         horizonUrl, fetchImpl }
 */
export async function verifyPaymentTx(opts = {}) {
  const requirement = resolveRequirement(opts.requirement ?? opts.paymentRequired, opts.accepted);
  if (!requirement) throw new X402Error("missing_requirement", "requirement required");
  const txHash = String(opts.txHash ?? "").toLowerCase();
  const fail = (reason) => ({
    valid: false, success: false, reason, transaction: txHash, network: STELLAR_TESTNET,
  });
  if (!/^[0-9a-f]{64}$/.test(txHash)) return fail("invalid_tx_hash");
  if (opts.replayStore?.has(replayKey(txHash, requirement))) return fail("replay");

  const tx = await horizonJson(`/transactions/${txHash}`, opts);
  if (!tx) return fail("tx_not_found");
  if (tx.successful !== true) return fail("tx_failed");

  const extra = requirement.extra ?? {};
  const requireMemo = opts.requireMemo ?? (extra.settlement !== "facilitator");
  if (requireMemo && extra.memo) {
    if (tx.memo_type !== "text" || tx.memo !== extra.memo) return fail("memo_mismatch");
  }

  const ops = await horizonJson(`/transactions/${txHash}/operations?limit=200`, opts);
  const records = ops?._embedded?.records ?? [];
  const paymentOp = records.find((op) => opMatchesRequirement(op, requirement));
  // SAC transfers carry asset_balance_changes on the invokeHostFunction op.
  const changes = [
    ...(tx.asset_balance_changes ?? []),
    ...records.flatMap((op) => op.asset_balance_changes ?? []),
  ];
  const change = changes.find((c) => balanceChangeMatches(c, requirement));
  const payer = paymentOp?.from ?? change?.from ?? null;
  if (!payer) return fail("payment_not_found");
  if (opts.expectedPayer && payer !== opts.expectedPayer) return fail("payer_mismatch");

  opts.replayStore?.mark(replayKey(txHash, requirement));
  return {
    valid: true,
    success: true,
    transaction: txHash,
    network: STELLAR_TESTNET,
    payer,
    amount: String(requirement.amount),
    assetLabel: extra.assetLabel ?? null,
    isRealTestnetUsdc: Boolean(extra.isRealTestnetUsdc),
    ledger: tx.ledger,
    createdAt: tx.created_at,
    settlement: paymentOp ? "classic" : "soroban-transfer",
  };
}

/**
 * Seller entry point for classic settlement: parse the buyer's header,
 * check `accepted` against the issued requirement, submit the signed
 * payment to Horizon testnet (unless already settled / submit:false),
 * then verify it on-chain. Replay of the same tx+nonce is rejected.
 * opts: { header | headers | paymentPayload, requirement | paymentRequired,
 *         replayStore, submit = true, horizonUrl, fetchImpl }
 */
export async function verifyAndSettle(opts = {}) {
  const paymentPayload = opts.paymentPayload
    ? normalizePaymentPayload(opts.paymentPayload)
    : parsePaymentHeader(opts.header ?? opts.headers);
  const requirement = resolveRequirement(
    opts.requirement ?? opts.paymentRequired, paymentPayload.accepted,
  );
  const fail = (reason, extraFields = {}) => ({
    valid: false, success: false, reason, network: STELLAR_TESTNET, ...extraFields,
  });
  const check = validateAccepted(paymentPayload.accepted, requirement);
  if (!check.valid) return fail(check.reason);

  const payload = paymentPayload.payload;
  if (payload.transactionHash) {
    return verifyPaymentTx({ ...opts, txHash: payload.transactionHash, requirement });
  }
  if (!payload.transaction) return fail("missing_transaction");
  if (payload.settlement && payload.settlement !== "classic") {
    return fail("unsupported_settlement_for_classic_path");
  }
  const inspected = inspectClassicPaymentTx(payload.transaction, requirement, opts);
  if (!inspected.valid) return fail(inspected.reason);
  const key = replayKey(inspected.transactionHash, requirement);
  if (opts.replayStore?.has(key)) return fail("replay", { transaction: inspected.transactionHash });

  if (opts.submit === false) {
    return {
      valid: true, success: false, settled: false,
      transaction: inspected.transactionHash, payer: inspected.payer,
      amount: inspected.amount, network: STELLAR_TESTNET,
    };
  }
  const { ok, body } = await submitTxXdr(payload.transaction, opts);
  if (!ok) {
    // Idempotent retry: the tx may already be on-chain (e.g. buyer submitted).
    const already = await verifyPaymentTx({
      ...opts, txHash: inspected.transactionHash, requirement,
    }).catch(() => null);
    if (already?.valid) return already;
    return fail("submit_failed", {
      transaction: inspected.transactionHash,
      resultCodes: body.extras?.result_codes ?? null,
    });
  }
  return verifyPaymentTx({ ...opts, txHash: body.hash, requirement });
}

// ------------------------------------------------- buyer (facilitator/SAC)

/**
 * Build a canonical x402 v2 `exact` buyer payload for Stellar: a Soroban
 * `transfer(from, to, amount)` invocation on the asset contract carrying a
 * signed address-credential authorization entry expiring after roughly
 * maxTimeoutSeconds. A facilitator (verifyAndSettleViaFacilitator) rebuilds
 * and submits it, sponsoring the fee; the buyer needs the asset balance +
 * trustline but no XLM for fees. Requires the asset to have a SAC contract
 * (Circle testnet USDC does; a self-issued classic asset does not, unless a
 * SAC is deployed for it — use classic settlement there).
 * opts: { keypair | secret, requirement | paymentRequired,
 *         rpcUrl, rpcServer (injectable for tests) }
 * Returns the same shape as createBuyerPayment plus validUntilLedger.
 */
export async function createFacilitatorBuyerPayment(opts = {}) {
  const kp = toKeypair(opts.keypair ?? opts.secret);
  const requirement = resolveRequirement(opts.requirement ?? opts.paymentRequired);
  if (!requirement) throw new X402Error("missing_requirement", "requirement or paymentRequired required");
  const check = validateAccepted(requirement, requirement);
  if (!check.valid) throw new X402Error(check.reason, `invalid requirement: ${check.reason}`);
  const contractId = requirement.extra?.assetContract
    ?? (/^C[A-Z2-7]{55}$/.test(requirement.asset) ? requirement.asset : null);
  if (!contractId) {
    throw new X402Error("missing_asset_contract",
      "facilitator settlement needs a SEP-41 asset contract; use classic settlement");
  }
  const server = opts.rpcServer ?? new rpc.Server(opts.rpcUrl ?? SOROBAN_RPC_TESTNET_URL);
  const args = [
    new Address(kp.publicKey()).toScVal(),
    new Address(requirement.payTo).toScVal(),
    nativeToScVal(BigInt(requirement.amount), { type: "i128" }),
  ];
  const account = await server.getAccount(kp.publicKey());
  const simTx = new TransactionBuilder(account, {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call("transfer", ...args))
    .setTimeout(requirement.maxTimeoutSeconds ?? 60)
    .build();
  const sim = await server.simulateTransaction(simTx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new X402Error("simulation_failed", `Soroban simulation failed: ${sim.error}`);
  }
  // ~5s per ledger: auth entry expires maxTimeoutSeconds out. Facilitators
  // reject expirations beyond their own bound (+2 ledgers tolerance).
  const validUntilLedger = sim.latestLedger
    + Math.ceil((requirement.maxTimeoutSeconds ?? 60) / 5);
  // Address credentials (not source-account): the facilitator is the
  // transaction source at settle time, the buyer only authorizes transfer.
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(kp.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString(
          BigInt(`0x${randomBytes(7).toString("hex")}`).toString(),
        ),
        signatureExpirationLedger: validUntilLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(contractId).toScAddress(),
          functionName: "transfer",
          args,
        }),
      ),
      subInvocations: [],
    }),
  });
  const signedEntry = await authorizeEntry(entry, kp, validUntilLedger, Networks.TESTNET);
  const account2 = await server.getAccount(kp.publicKey());
  const prepared = new TransactionBuilder(account2, {
    // 1-stroop fee: facilitator rebuilds with sponsored fee; a realistic
    // resource fee here trips testnet facilitator fee limits (Stellar docs).
    fee: "1", networkPassphrase: Networks.TESTNET,
  })
    .setSorobanData(sim.transactionData.build())
    .addOperation(Operation.invokeContractFunction({
      contract: contractId, function: "transfer", args, auth: [signedEntry],
    }))
    .setTimeout(requirement.maxTimeoutSeconds ?? 60)
    .build();
  const paymentPayload = {
    x402Version: X402_VERSION,
    ...(opts.paymentRequired?.resource || opts.resource
      ? { resource: opts.resource ?? opts.paymentRequired.resource }
      : {}),
    accepted: requirement,
    payload: { transaction: prepared.toXDR() },
  };
  const headerValue = encodeHeader(paymentPayload);
  return {
    paymentPayload,
    headerName: "PAYMENT-SIGNATURE",
    headerValue,
    headers: { "PAYMENT-SIGNATURE": headerValue },
    transactionXdr: prepared.toXDR(),
    transactionHash: prepared.hash().toString("hex"),
    payer: kp.publicKey(),
    amount: requirement.amount,
    assetLabel: requirement.extra?.assetLabel ?? null,
    isRealTestnetUsdc: Boolean(requirement.extra?.isRealTestnetUsdc),
    validUntilLedger,
  };
}

// ------------------------------------------------------------- facilitator

async function facilitatorCall(path, { facilitatorUrl, apiKey, fetchImpl, body, retries = 2 } = {}) {
  const base = (facilitatorUrl ?? FACILITATORS.coinbaseTestnet).replace(/\/$/, "");
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await (fetchImpl ?? globalThis.fetch)(`${base}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, ok: r.ok, body: json };
    } catch (e) {
      // Observed live: facilitator connections occasionally drop mid-verify.
      // Retrying /settle with the same payload is replay-safe on-chain (the
      // auth-entry nonce can only be consumed once), though a settle that
      // succeeded before the drop may then report failure — verify by
      // checking the seller balance / Horizon if that matters.
      lastError = e;
      if (attempt < retries) await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

/** GET {facilitator}/supported — which (version, scheme, network) kinds settle. */
export async function facilitatorSupported(opts = {}) {
  const { status, body } = await facilitatorCall("/supported", opts);
  return { status, kinds: body.kinds ?? [], raw: body };
}

function facilitatorBody(opts) {
  const paymentPayload = opts.paymentPayload
    ? normalizePaymentPayload(opts.paymentPayload)
    : parsePaymentHeader(opts.header ?? opts.headers);
  const requirement = resolveRequirement(
    opts.requirement ?? opts.paymentRequired, paymentPayload.accepted,
  );
  return {
    paymentPayload,
    requirement,
    body: { x402Version: X402_VERSION, paymentPayload, paymentRequirements: requirement },
  };
}

/**
 * Canonical x402 v2 facilitator flow. The paymentPayload must be a Soroban
 * auth-entry payload (e.g. built by @x402/stellar ExactStellarScheme);
 * classic payloads from createBuyerPayment will be rejected by facilitators.
 * Returns { valid, success, transaction, payer, amount, network, raw }.
 */
export async function verifyAndSettleViaFacilitator(opts = {}) {
  const { paymentPayload, requirement, body } = facilitatorBody(opts);
  const check = validateAccepted(paymentPayload.accepted, requirement);
  if (!check.valid) {
    return { valid: false, success: false, reason: check.reason, network: STELLAR_TESTNET };
  }
  let replayId = null;
  try {
    replayId = new Transaction(paymentPayload.payload.transaction, Networks.TESTNET)
      .hash().toString("hex");
  } catch { /* payload may not carry a decodable tx; facilitator decides */ }
  const key = replayId ? replayKey(replayId, requirement) : null;
  if (key && opts.replayStore?.has(key)) {
    return { valid: false, success: false, reason: "replay", network: STELLAR_TESTNET };
  }

  const verify = await facilitatorCall("/verify", { ...opts, body });
  if (verify.body?.isValid !== true) {
    return {
      valid: false, success: false, network: STELLAR_TESTNET,
      reason: verify.body?.invalidReason ?? `facilitator_verify_${verify.status}`,
      raw: verify.body,
    };
  }
  if (opts.settle === false) {
    return {
      valid: true, success: false, settled: false, network: STELLAR_TESTNET,
      payer: verify.body.payer ?? null, raw: verify.body,
    };
  }
  const settle = await facilitatorCall("/settle", { ...opts, body });
  const ok = settle.body?.success === true;
  if (ok && key) opts.replayStore?.mark(key);
  if (ok && settle.body.transaction) {
    opts.replayStore?.mark(replayKey(settle.body.transaction, requirement));
  }
  return {
    valid: ok,
    success: ok,
    transaction: settle.body?.transaction ?? "",
    network: settle.body?.network ?? STELLAR_TESTNET,
    payer: settle.body?.payer ?? verify.body.payer ?? null,
    amount: settle.body?.amount ?? String(requirement.amount),
    ...(ok ? {} : { reason: settle.body?.errorReason ?? `facilitator_settle_${settle.status}` }),
    raw: settle.body,
  };
}
