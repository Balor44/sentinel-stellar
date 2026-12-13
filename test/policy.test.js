import test from "node:test";
import assert from "node:assert";
import { evaluatePayment } from "../src/policy.js";
import { appendAudit, verifyChain } from "../src/audit.js";
const policy = { perTxLimit: 5, dailyCap: 20, approvalThreshold: 2, allowlist: ["GVENDOR"] };
const base = { policy, recipient: "GVENDOR", spentToday: 0, frozen: false };
test("small allowlisted payment auto-approved", () => assert.equal(evaluatePayment({ ...base, amount: 0.1 }).status, "approved"));
test("overspend blocked", () => assert.equal(evaluatePayment({ ...base, amount: 999 }).status, "blocked"));
test("non-allowlisted blocked", () => assert.equal(evaluatePayment({ ...base, amount: 0.5, recipient: "GROGUE" }).status, "blocked"));
test("over threshold needs approval", () => assert.equal(evaluatePayment({ ...base, amount: 3 }).status, "approval_required"));
test("daily cap blocked", () => assert.equal(evaluatePayment({ ...base, amount: 1, spentToday: 19.5 }).status, "blocked"));
test("kill switch blocks everything", () => assert.equal(evaluatePayment({ ...base, amount: 0.1, frozen: true }).status, "blocked"));
test("zero/negative blocked", () => assert.equal(evaluatePayment({ ...base, amount: 0 }).status, "blocked"));
test("audit chain verifies and detects tampering", () => {
  const log = []; appendAudit(log, { event: "a" }); appendAudit(log, { event: "b" });
  assert.equal(verifyChain(log), true);
  log[0].event = "tampered"; assert.equal(verifyChain(log), false);
});
