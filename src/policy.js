// Policy engine — ported conceptually from Sentinel's lib/policy-engine.ts
// (kill switch → allowlist → per-tx limit → daily cap → approval threshold).
// Amounts are handled in stroops (1 XLM = 10,000,000 stroops) as BigInt to
// avoid float rounding exploits.
export const toStroops = (xlm) => {
  const n = Number(xlm);
  if (!Number.isFinite(n)) return 0n;
  return BigInt(Math.round(n * 10_000_000));
};

export function evaluatePayment({ policy, amount, recipient, spentToday = 0, frozen = false }) {
  const trace = [];
  if (frozen) return { status: "blocked", reason: "Kill switch active — agent signer disabled on-chain.", trace: ["Fleet frozen", "No transaction signed or submitted"] };
  trace.push("Kill switch off");
  const amt = toStroops(amount);
  if (amt <= 0n) return { status: "blocked", reason: "Amount must be greater than zero.", trace };
  if (!policy.allowlist.includes(recipient))
    return { status: "blocked", reason: "Recipient is not on the agent allowlist.", trace: [...trace, `Recipient ${recipient.slice(0, 8)}… not allowlisted`, "No transaction signed or submitted"] };
  trace.push("Recipient allowlisted");
  if (amt > toStroops(policy.perTxLimit))
    return { status: "blocked", reason: `Amount exceeds per-transaction limit of ${policy.perTxLimit} XLM.`, trace: [...trace, `${amount} XLM > ${policy.perTxLimit} XLM limit`, "No transaction signed or submitted"] };
  trace.push(`Within per-tx limit (${policy.perTxLimit} XLM)`);
  if (toStroops(spentToday) + amt > toStroops(policy.dailyCap))
    return { status: "blocked", reason: `Daily cap of ${policy.dailyCap} XLM would be exceeded (spent ${spentToday} XLM today).`, trace: [...trace, "Daily cap exceeded", "No transaction signed or submitted"] };
  trace.push(`Within daily cap (${policy.dailyCap} XLM)`);
  if (amt > toStroops(policy.approvalThreshold))
    return { status: "approval_required", reason: `Amount exceeds approval threshold of ${policy.approvalThreshold} XLM — owner co-signature required.`, trace: [...trace, "Approval threshold exceeded", "Held for owner co-sign (multisig)"] };
  return { status: "approved", reason: "All policy checks passed.", trace: [...trace, "Auto-approved — signing and submitting to Stellar testnet"] };
}
