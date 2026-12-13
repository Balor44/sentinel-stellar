import test from "node:test";
import assert from "node:assert";
import { detectAnomalies, evaluateWithAnomalies, deriveAlerts } from "../src/policy.js";
import { encodeDecision, decodeDecision, encodePolicy, decodePolicy, decodeApiKeys } from "../src/history.js";

const accounts = { vendor: "GVENDOR", rogue: "GROGUE" };
const settled = (amount, minsAgo = 60) => ({
  status: "settled", amount, recipient: "GVENDOR",
  at: new Date(Date.now() - minsAgo * 60000).toISOString(),
});

test("amount spike >5x average is high severity and escalates to approval", () => {
  const history = [settled(0.1), settled(0.1), settled(0.1)];
  const alerts = detectAnomalies({ amount: 1, recipient: "GVENDOR", history });
  assert.equal(alerts[0].severity, "high");
  const d = evaluateWithAnomalies({
    policy: { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: ["GVENDOR"] },
    amount: 1, recipient: "GVENDOR", spentToday: 0.3, frozen: false, history,
  });
  assert.equal(d.status, "approval_required");
});

test("velocity >=5 in 10 minutes is high severity", () => {
  const history = Array.from({ length: 5 }, () => settled(0.1, 2));
  const alerts = detectAnomalies({ amount: 0.1, recipient: "GVENDOR", history });
  assert.ok(alerts.some((a) => a.type === "velocity" && a.severity === "high"));
});

test("new recipient alert", () => {
  const alerts = detectAnomalies({ amount: 0.1, recipient: "GNEW", history: [settled(0.1)] });
  assert.ok(alerts.some((a) => a.type === "new_recipient"));
});

test("deriveAlerts covers blocked/held/rejected", () => {
  const alerts = deriveAlerts([
    { id: "1", status: "blocked", amount: 999, label: "overspend", reason: "limit", at: "2026-12-13T00:00:00Z" },
    { id: "2", status: "approval_required", amount: 3, label: "big", at: "2026-12-13T01:00:00Z" },
    { id: "3", status: "rejected", amount: 7, label: "trade", at: "2026-12-13T02:00:00Z" },
  ]);
  assert.deepEqual(alerts.map((a) => a.type).sort(), ["approval_required", "blocked", "rejected"]);
});

test("decision anchor round-trips agentId and rejected status", () => {
  const p = { id: "pay_x", status: "rejected", amount: 7, label: "big-trade", recipient: "GVENDOR", agentId: "trading", at: new Date().toISOString() };
  const { name, value } = encodeDecision(p, accounts);
  const back = decodeDecision(name, Buffer.from(value).toString("base64"), accounts);
  assert.equal(back.status, "rejected");
  assert.equal(back.agentId, "trading");
  assert.equal(back.amount, 7);
});

test("legacy decision anchor without agentId defaults to ops", () => {
  const value = Buffer.from("b|999|overspend|V|abc123").toString("base64");
  const back = decodeDecision("snt-pay_old", value, accounts);
  assert.equal(back.agentId, "ops");
  assert.equal(back.status, "blocked");
});

test("policy anchor round-trips", () => {
  const policy = { perTxLimit: 1.5, dailyCap: 6, approvalThreshold: 0.75, allowlist: ["GVENDOR"] };
  const back = decodePolicy(Buffer.from(encodePolicy(policy, accounts)).toString("base64"), accounts);
  assert.deepEqual(back, policy);
});

test("api key anchors decode active/revoked", () => {
  const keys = decodeApiKeys({
    "sntkey-aaa": Buffer.from("abc123").toString("base64"),
    "sntkey-bbb": Buffer.from("revoked").toString("base64"),
    "snt-other": Buffer.from("x").toString("base64"),
  });
  assert.deepEqual(keys, [
    { id: "aaa", hash: "abc123", revoked: false },
    { id: "bbb", hash: "revoked", revoked: true },
  ]);
});
