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

// --- Anomaly / velocity detection (ported concept from Sentinel main) ------
// Pure function over settled-payment history. Returns alert objects; a
// high-severity anomaly escalates an otherwise-approved payment to owner
// approval in evaluateWithAnomalies().
export function detectAnomalies({ amount, recipient, history = [], now = Date.now() }) {
  const alerts = [];
  const settled = history.filter((p) => p.status === "settled");
  const amt = Number(amount);
  if (settled.length >= 3) {
    const avg = settled.reduce((a, p) => a + Number(p.amount), 0) / settled.length;
    if (avg > 0 && amt > 5 * avg)
      alerts.push({ type: "amount_spike", severity: "high", message: `${amt} XLM is ${(amt / avg).toFixed(1)}x the agent's average settled payment (${avg.toFixed(2)} XLM).` });
    else if (avg > 0 && amt > 3 * avg)
      alerts.push({ type: "amount_spike", severity: "medium", message: `${amt} XLM is ${(amt / avg).toFixed(1)}x the agent's average settled payment (${avg.toFixed(2)} XLM).` });
  }
  const recent = settled.filter((p) => now - Date.parse(p.at) < 10 * 60 * 1000);
  if (recent.length >= 5)
    alerts.push({ type: "velocity", severity: "high", message: `${recent.length} settled payments in the last 10 minutes (velocity limit 5).` });
  else if (recent.length >= 3)
    alerts.push({ type: "velocity", severity: "medium", message: `${recent.length} settled payments in the last 10 minutes.` });
  if (settled.length >= 1 && !settled.some((p) => p.recipient === recipient))
    alerts.push({ type: "new_recipient", severity: "medium", message: "First settled payment to this recipient." });
  return alerts;
}

export function evaluateWithAnomalies(args) {
  const decision = evaluatePayment(args);
  const anomalies = detectAnomalies(args);
  if (decision.status === "approved" && anomalies.some((a) => a.severity === "high")) {
    return {
      status: "approval_required",
      reason: `Anomaly escalation: ${anomalies.find((a) => a.severity === "high").message} Owner co-signature required.`,
      trace: [...decision.trace, "Anomaly detector: high severity", "Escalated to owner approval"],
      anomalies,
    };
  }
  return { ...decision, anomalies };
}

// Alerts feed derived deterministically from payment history (so it survives
// cold starts with Horizon reconstruction): blocks, holds, rejections and
// anomaly flags recomputed chronologically.
export function deriveAlerts(payments = []) {
  const alerts = [];
  const chrono = [...payments].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const settledSoFar = [];
  for (const p of chrono) {
    if (p.status === "blocked") alerts.push({ id: `al_${p.id}`, type: "blocked", severity: "high", agentId: p.agentId ?? "ops", paymentId: p.id, at: p.at, message: `Blocked ${p.amount} XLM (${p.label}): ${p.reason}` });
    if (p.status === "approval_required") alerts.push({ id: `al_${p.id}`, type: "approval_required", severity: "medium", agentId: p.agentId ?? "ops", paymentId: p.id, at: p.at, message: `Held ${p.amount} XLM (${p.label}) for owner approval.` });
    if (p.status === "rejected") alerts.push({ id: `al_${p.id}`, type: "rejected", severity: "medium", agentId: p.agentId ?? "ops", paymentId: p.id, at: p.at, message: `Owner rejected ${p.amount} XLM (${p.label}).` });
    if (p.status === "settled") {
      for (const a of detectAnomalies({ amount: p.amount, recipient: p.recipient, history: settledSoFar, now: Date.parse(p.at) }))
        alerts.push({ id: `al_${p.id}_${a.type}`, type: a.type, severity: a.severity, agentId: p.agentId ?? "ops", paymentId: p.id, at: p.at, message: a.message });
      settledSoFar.push(p);
    }
  }
  return alerts.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
