// Durable history reconstruction from Stellar testnet (Horizon).
//
// Persistence model (no database / KV needed):
//  - Settled payments are payment operations on the agent account; the tx
//    memo carries the Sentinel label (`sentinel:<label>`), and owner-approved
//    settlements carry a `sentinel-approval` manageData attestation whose
//    value is the held payment's id.
//  - Blocked / approval-held decisions never settle, so they are anchored
//    on-chain as manageData entries on the OWNER account
//    (name `snt-<paymentId>`, compact pipe-encoded value, <=64 bytes).
//  - Kill-switch state is the agent master-key weight on-chain; kill /
//    unfreeze / multisig setup are setOptions operations.
// On any cold start the full payment history + hash-chained audit log is
// rebuilt deterministically from Horizon, so state survives redeploys and
// serverless instance churn. This module is pure (no I/O) for testability.

const b64decode = (v) => {
  try { return Buffer.from(String(v), "base64").toString("utf8"); } catch { return ""; }
};

// --- decision anchoring (blocked / held) -----------------------------------
export function encodeDecision(payment, accounts) {
  const code = payment.status === "approval_required" ? "h" : payment.status === "rejected" ? "r" : "b";
  const recip = payment.recipient === accounts.vendor ? "V"
    : payment.recipient === accounts.rogue ? "R"
    : "O" + String(payment.recipient ?? "").slice(0, 8);
  const label = String(payment.label ?? "manual").replace(/[|\s]+/g, "-").slice(0, 20);
  const epoch36 = Math.floor(Date.parse(payment.at) / 1000).toString(36);
  const value = [code, payment.amount, label, recip, epoch36, payment.agentId ?? "ops"].join("|");
  return { name: `snt-${payment.id}`.slice(0, 64), value: value.slice(0, 64) };
}

export function decodeDecision(name, base64Value, accounts) {
  if (!name.startsWith("snt-")) return null;
  const [code, amount, label, recip, epoch36, agentId] = b64decode(base64Value).split("|");
  if (code !== "b" && code !== "h" && code !== "r") return null;
  const recipient = recip === "V" ? accounts.vendor
    : recip === "R" ? accounts.rogue
    : recip?.startsWith("O") ? recip.slice(1) + "…" : accounts.vendor;
  const amt = Number(amount);
  const status = code === "h" ? "approval_required" : code === "r" ? "rejected" : "blocked";
  const reason = status === "approval_required"
    ? "Amount exceeds approval threshold of 2 XLM — owner co-signature required. (reconstructed from on-chain anchor)"
    : status === "rejected"
      ? "Owner rejected this payment. (reconstructed from on-chain anchor)"
      : recipient !== accounts.vendor
      ? "Recipient is not on the agent allowlist. (reconstructed from on-chain anchor)"
      : amt > 5
        ? "Amount exceeds per-transaction limit of 5 XLM. (reconstructed from on-chain anchor)"
        : "Blocked by policy (daily cap or kill switch). (reconstructed from on-chain anchor)";
  return {
    id: name.slice(4), label: label || "manual", amount: amt, recipient, agentId: agentId || "ops",
    status, reason, anchored: true,
    trace: ["Reconstructed from owner-account manageData anchor on Stellar testnet"],
    at: new Date(parseInt(epoch36, 36) * 1000).toISOString(),
  };
}

// --- reconstruction ---------------------------------------------------------
// operations/transactions: Horizon records for the AGENT account.
// ownerData: Horizon `data` map of the owner account (name -> base64 value).
// accounts: { owner, agent, vendor, rogue } public keys.
export function buildHistory({ operations = [], transactions = [], ownerData = {}, accounts, agentId = "ops", includeAnchors = true }) {
  const txByHash = new Map(transactions.map((t) => [t.hash, t]));
  // paymentId attested by owner co-signature, per transaction hash
  const attested = new Map();
  for (const op of operations) {
    if (op.type === "manage_data" && op.name === "sentinel-approval") {
      attested.set(op.transaction_hash, b64decode(op.value));
    }
  }

  const payments = [];
  const events = []; // plain audit events, chronological after sort
  let frozen = false;
  let multisigTx = null;

  const seen = new Set();
  const ops = [...operations]
    .filter((op) => { const k = op.id ?? `${op.type}:${op.transaction_hash}:${op.name ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  for (const op of ops) {
    const at = new Date(op.created_at).toISOString();
    if (op.type === "payment" && op.from === accounts.agent) {
      const tx = txByHash.get(op.transaction_hash);
      const memo = tx?.memo_type === "text" ? tx.memo : null;
      const label = memo?.startsWith("sentinel:") ? memo.slice(9) : memo?.startsWith("x402:") ? "x402-weather" : "payment";
      const signatures = tx?.signatures?.length ?? 1;
      const id = attested.get(op.transaction_hash) || `pay_tx_${op.transaction_hash.slice(0, 12)}`;
      const payment = {
        id, label, amount: Number(op.amount), asset: op.asset_type === "native" ? "XLM" : op.asset_code, recipient: op.to, agentId,
        status: "settled", at, txHash: op.transaction_hash, signatures, anchored: true,
        explorer: `https://stellar.expert/explorer/testnet/tx/${op.transaction_hash}`,
        reason: signatures >= 2
          ? "Owner co-signed (multisig) and settled. (reconstructed from Horizon)"
          : "All policy checks passed; settled on Stellar testnet. (reconstructed from Horizon)",
        trace: ["Reconstructed from Horizon payment operation"],
      };
      payments.push(payment);
      events.push({ event: signatures >= 2 ? "approval_settled" : "payment_settled", agentId, paymentId: id, amount: payment.amount, recipient: op.to, txHash: op.transaction_hash, signatures, at });
    } else if (op.type === "invoke_host_function") {
      // x402 facilitator settlement: Soroban SAC transfer, visible as an
      // asset balance change on the invoke operation.
      const change = (op.asset_balance_changes ?? []).find((c) => c.type === "transfer" && c.from === accounts.agent);
      if (change) {
        const id = `pay_tx_${op.transaction_hash.slice(0, 12)}`;
        const payment = {
          id, label: "x402-weather", amount: Number(change.amount),
          asset: change.asset_code ?? "USDC", recipient: change.to, agentId,
          status: "settled", at, txHash: op.transaction_hash, signatures: 1, anchored: true,
          explorer: `https://stellar.expert/explorer/testnet/tx/${op.transaction_hash}`,
          reason: "x402 exact payment settled via facilitator in Circle testnet USDC. (reconstructed from Horizon)",
          trace: ["Reconstructed from Horizon Soroban transfer"],
        };
        payments.push(payment);
        events.push({ event: "payment_settled", agentId, paymentId: id, amount: payment.amount, recipient: change.to, txHash: op.transaction_hash, signatures: 1, at });
      }
    } else if (op.type === "manage_data" && op.name?.startsWith("sentinel-policy-")) {
      events.push({ event: "policy_updated", agentId: op.name.slice(16), txHash: op.transaction_hash, at });
    } else if (op.type === "manage_data" && op.name?.startsWith("sntkey-")) {
      events.push({ event: b64decode(op.value) === "revoked" ? "api_key_revoked" : "api_key_created", txHash: op.transaction_hash, at });
    } else if (op.type === "set_options") {
      if (op.signer_key === accounts.owner && Number(op.signer_weight) === 2) {
        multisigTx = op.transaction_hash;
        events.push({ event: "multisig_configured", txHash: op.transaction_hash, at });
      }
      if (op.master_key_weight !== undefined && op.master_key_weight !== null && op.source_account === accounts.agent) {
        frozen = Number(op.master_key_weight) === 0;
        events.push({ event: frozen ? "kill_switch_on" : "kill_switch_off", txHash: op.transaction_hash, at });
      }
    }
  }

  // Anchored blocked / held decisions from owner account data entries.
  const settledIds = new Set(payments.map((p) => p.id));
  for (const [name, value] of Object.entries(includeAnchors ? ownerData ?? {} : {})) {
    const p = decodeDecision(name, value, accounts);
    if (!p || (p.agentId ?? "ops") !== agentId) continue;
    events.push({
      event: p.status === "approval_required" ? "approval_required" : p.status === "rejected" ? "approval_rejected" : "payment_blocked",
      paymentId: p.id, amount: p.amount, recipient: p.recipient, txHash: null, at: p.at,
    });
    // A held payment that later settled is represented by its settled record.
    if (!settledIds.has(p.id)) payments.push(p);
  }

  payments.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { payments, events, frozen, multisigTx };
}

// Frozen iff the agent master key weight is 0 (or the master signer entry is
// absent while the owner signer exists). Authoritative on-chain state.
export function frozenFromSigners(signers = [], agentPublic, ownerPublic) {
  const master = signers.find((s) => s.key === agentPublic);
  if (master) return Number(master.weight) === 0;
  return signers.some((s) => s.key === ownerPublic);
}

// --- persistent policy + API keys (owner manageData anchors) ---------------
// Policy anchor: name `sentinel-policy-<agentId>`, value
// "perTxLimit|dailyCap|approvalThreshold|allowCodes" (V=vendor, R=rogue).
// <=64 bytes, owner-signed, survives cold starts. Returns null if absent/bad.
export function encodePolicy(policy, accounts) {
  const codes = [policy.allowlist.includes(accounts.vendor) ? "V" : "", policy.allowlist.includes(accounts.rogue) ? "R" : ""].join("") || "-";
  return [policy.perTxLimit, policy.dailyCap, policy.approvalThreshold, codes].join("|").slice(0, 64);
}
export function decodePolicy(base64Value, accounts) {
  const [perTxLimit, dailyCap, approvalThreshold, codes] = b64decode(base64Value).split("|");
  const nums = [perTxLimit, dailyCap, approvalThreshold].map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const allowlist = [];
  if (codes?.includes("V")) allowlist.push(accounts.vendor);
  if (codes?.includes("R")) allowlist.push(accounts.rogue);
  return { perTxLimit: nums[0], dailyCap: nums[1], approvalThreshold: nums[2], allowlist };
}
// API key anchor: name `sntkey-<id>`, value = sha256 hex of the key (64 bytes)
// or "revoked". Plaintext is shown once at creation, never stored.
export function decodeApiKeys(ownerData = {}) {
  return Object.entries(ownerData)
    .filter(([name]) => name.startsWith("sntkey-"))
    .map(([name, value]) => ({ id: name.slice(7), hash: b64decode(value), revoked: b64decode(value) === "revoked" }));
}
