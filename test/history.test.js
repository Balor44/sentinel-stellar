import test from "node:test";
import assert from "node:assert";
import { buildHistory, encodeDecision, decodeDecision, frozenFromSigners } from "../src/history.js";
import { appendAudit, verifyChain } from "../src/audit.js";

const accounts = { owner: "GOWNER", agent: "GAGENT", vendor: "GVENDOR", rogue: "GROGUE" };
const b64 = (s) => Buffer.from(s).toString("base64");

test("decision anchor encode/decode round-trips within manageData limits", () => {
  const p = { id: "pay_abc123", status: "blocked", amount: 999, label: "overspend", recipient: "GVENDOR", at: "2026-12-13T10:00:00.000Z" };
  const { name, value } = encodeDecision(p, accounts);
  assert.ok(name.length <= 64 && Buffer.byteLength(value) <= 64);
  const back = decodeDecision(name, b64(value), accounts);
  assert.equal(back.id, "pay_abc123");
  assert.equal(back.status, "blocked");
  assert.equal(back.amount, 999);
  assert.equal(back.recipient, "GVENDOR");
  assert.match(back.reason, /per-transaction limit/);
});

test("reconstructs settled, held, blocked, kill state from Horizon records", () => {
  const held = { id: "pay_held1", status: "approval_required", amount: 3, label: "big-purchase", recipient: "GVENDOR", at: "2026-12-13T10:05:00.000Z" };
  const blocked = { id: "pay_blk1", status: "blocked", amount: 999, label: "overspend", recipient: "GVENDOR", at: "2026-12-13T10:04:00.000Z" };
  const ownerData = {};
  for (const p of [held, blocked]) { const e = encodeDecision(p, accounts); ownerData[e.name] = b64(e.value); }

  const operations = [
    { type: "set_options", signer_key: "GOWNER", signer_weight: 2, source_account: "GAGENT", transaction_hash: "txms", created_at: "2026-12-13T10:00:00Z" },
    { type: "payment", from: "GAGENT", to: "GVENDOR", amount: "0.1000000", asset_type: "native", transaction_hash: "txweather", created_at: "2026-12-13T10:01:00Z" },
    { type: "set_options", master_key_weight: 0, source_account: "GAGENT", transaction_hash: "txkill", created_at: "2026-12-13T10:06:00Z" },
  ];
  const transactions = [
    { hash: "txweather", memo_type: "text", memo: "sentinel:weather-api", signatures: ["a"] },
  ];
  const h = buildHistory({ operations, transactions, ownerData, accounts });
  assert.equal(h.frozen, true);
  assert.equal(h.multisigTx, "txms");
  const byId = Object.fromEntries(h.payments.map((p) => [p.id, p]));
  assert.equal(byId.pay_tx_txweather?.status ?? h.payments.find((p) => p.txHash === "txweather").status, "settled");
  assert.equal(h.payments.find((p) => p.txHash === "txweather").label, "weather-api");
  assert.equal(byId.pay_held1.status, "approval_required"); // pending survives cold start
  assert.equal(byId.pay_blk1.status, "blocked");
  assert.equal(h.payments[0].id, "pay_held1"); // newest first
  const log = [];
  for (const e of h.events) appendAudit(log, e, e.at);
  assert.equal(verifyChain(log), true);
  assert.deepEqual(log.map((e) => e.event), ["multisig_configured", "payment_settled", "payment_blocked", "approval_required", "kill_switch_on"]);
});

test("held payment superseded by attested settlement", () => {
  const held = { id: "pay_held1", status: "approval_required", amount: 3, label: "big-purchase", recipient: "GVENDOR", at: "2026-12-13T10:05:00.000Z" };
  const e = encodeDecision(held, accounts);
  const operations = [
    { type: "payment", from: "GAGENT", to: "GVENDOR", amount: "3.0000000", asset_type: "native", transaction_hash: "txbig", created_at: "2026-12-13T10:07:00Z" },
    { type: "manage_data", name: "sentinel-approval", value: b64("pay_held1"), source_account: "GOWNER", transaction_hash: "txbig", created_at: "2026-12-13T10:07:00Z" },
  ];
  const transactions = [{ hash: "txbig", memo_type: "text", memo: "sentinel:big-purchase", signatures: ["a", "b"] }];
  const h = buildHistory({ operations, transactions, ownerData: { [e.name]: b64(e.value) }, accounts });
  assert.equal(h.payments.length, 1);
  assert.equal(h.payments[0].id, "pay_held1");
  assert.equal(h.payments[0].status, "settled");
  assert.equal(h.payments[0].signatures, 2);
});

test("frozen derived from master signer weight", () => {
  assert.equal(frozenFromSigners([{ key: "GAGENT", weight: 1 }, { key: "GOWNER", weight: 2 }], "GAGENT", "GOWNER"), false);
  assert.equal(frozenFromSigners([{ key: "GAGENT", weight: 0 }, { key: "GOWNER", weight: 2 }], "GAGENT", "GOWNER"), true);
  assert.equal(frozenFromSigners([{ key: "GOWNER", weight: 2 }], "GAGENT", "GOWNER"), true);
});
