import test from "node:test";
import assert from "node:assert";
import {
  Account, Keypair, Networks, SorobanDataBuilder, Transaction,
} from "@stellar/stellar-sdk/minimal";
import {
  FACILITATORS, ReplayStore, USDC_TESTNET_ASSET, createBuyerPayment,
  createFacilitatorBuyerPayment,
  decodeHeader, encodeHeader, facilitatorSupported, fromBaseUnits,
  inspectClassicPaymentTx, parsePaymentHeader, paymentRequiredResponse,
  paymentRequirement, paymentRequirements, selfIssuedTestAsset, toBaseUnits,
  validateAccepted, verifyAndSettle, verifyAndSettleViaFacilitator,
  verifyPaymentTx,
} from "../src/x402.js";

const buyer = Keypair.random();
const seller = Keypair.random();
const SEQ = "123456789";

// Minimal fake Horizon testnet: records submitted classic payments and
// serves them back as transaction + operations records.
function fakeHorizon() {
  const txs = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const json = (status, body) => ({
      status, ok: status >= 200 && status < 300, json: async () => body,
    });
    if (u.pathname === "/transactions" && init.method === "POST") {
      const xdr = new URLSearchParams(init.body).get("tx");
      const tx = new Transaction(xdr, Networks.TESTNET);
      const hash = tx.hash().toString("hex");
      if (txs.has(hash)) {
        return json(400, { extras: { result_codes: { transaction: "tx_bad_seq" } } });
      }
      const op = tx.operations[0];
      txs.set(hash, {
        tx: {
          hash, successful: true, ledger: 4242,
          created_at: "2026-12-13T10:00:00Z",
          memo_type: tx.memo.type,
          memo: tx.memo.type === "text" ? tx.memo.value.toString() : undefined,
          asset_balance_changes: [],
        },
        ops: [{
          type: op.type, from: op.source ?? tx.source, to: op.destination,
          amount: op.amount, asset_type: "credit_alphanum4",
          asset_code: op.asset.getCode(), asset_issuer: op.asset.getIssuer(),
          transaction_successful: true,
        }],
      });
      return json(200, { hash, ledger: 4242 });
    }
    const m = /^\/transactions\/([0-9a-f]{64})(\/operations)?$/.exec(u.pathname);
    if (m) {
      const rec = txs.get(m[1]);
      if (!rec) return json(404, { title: "Resource Missing" });
      return m[2]
        ? json(200, { _embedded: { records: rec.ops } })
        : json(200, rec.tx);
    }
    if (u.pathname.startsWith("/accounts/")) {
      return json(200, { sequence: SEQ, balances: [] });
    }
    return json(404, {});
  };
  return { fetchImpl, txs };
}

test("base units convert exactly at 7 decimals", () => {
  assert.equal(toBaseUnits("0.01"), "100000");
  assert.equal(toBaseUnits("1"), "10000000");
  assert.equal(toBaseUnits("0.0000001"), "1");
  assert.equal(fromBaseUnits("100000"), "0.0100000");
  assert.throws(() => toBaseUnits("0.00000001"), /decimal places/);
  assert.throws(() => toBaseUnits("-1"), /invalid amount/);
});

test("paymentRequirements is x402 v2 exact on stellar:testnet in real testnet USDC", () => {
  const req = paymentRequirements({ payTo: seller.publicKey(), amount: "0.01", url: "/api/weather" });
  assert.equal(req.x402Version, 2);
  assert.equal(req.resource.url, "/api/weather");
  const [accept] = req.accepts;
  assert.equal(accept.scheme, "exact");
  assert.equal(accept.network, "stellar:testnet");
  assert.equal(accept.amount, "100000");
  assert.equal(accept.asset, USDC_TESTNET_ASSET.contract);
  assert.equal(accept.payTo, seller.publicKey());
  assert.equal(accept.extra.assetIssuer, USDC_TESTNET_ASSET.issuer);
  assert.equal(accept.extra.isRealTestnetUsdc, true);
  assert.match(accept.extra.memo, /^x402:[0-9a-f]{16}$/);
  // Fresh nonce per 402 so a settled payment cannot satisfy another attempt.
  const again = paymentRequirements({ payTo: seller.publicKey(), amount: "0.01" });
  assert.notEqual(again.accepts[0].extra.nonce, accept.extra.nonce);
});

test("402 response carries base64 PAYMENT-REQUIRED header", () => {
  const res = paymentRequiredResponse({ payTo: seller.publicKey(), amount: "0.05" });
  assert.equal(res.status, 402);
  const decoded = decodeHeader(res.headers["PAYMENT-REQUIRED"]);
  assert.deepEqual(decoded.accepts[0], res.requirement);
});

test("self-issued fallback is labelled NOT USDC", () => {
  const issuer = Keypair.random();
  const asset = selfIssuedTestAsset(issuer.publicKey());
  const req = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01", asset });
  assert.equal(req.asset, `SNTUSD:${issuer.publicKey()}`);
  assert.equal(req.extra.isRealTestnetUsdc, false);
  assert.match(req.extra.assetLabel, /NOT USDC/);
});

test("buyer payment round-trips through PAYMENT-SIGNATURE and X-PAYMENT", async () => {
  const requirement = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const paid = await createBuyerPayment({ keypair: buyer, requirement, sequence: SEQ });
  assert.equal(paid.headerName, "PAYMENT-SIGNATURE");
  assert.equal(paid.payer, buyer.publicKey());
  const parsed = parsePaymentHeader(paid.headerValue);
  assert.equal(parsed.x402Version, 2);
  assert.deepEqual(parsed.accepted, requirement);
  assert.equal(parsed.payload.settlement, "classic");
  const viaHeaders = parsePaymentHeader({ "x-payment": paid.headerValue });
  assert.deepEqual(viaHeaders.accepted, requirement);
  const inspected = inspectClassicPaymentTx(paid.transactionXdr, requirement);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.payer, buyer.publicKey());
});

test("classic verifyAndSettle settles on (fake) Horizon and blocks replay", async () => {
  const { fetchImpl } = fakeHorizon();
  const replayStore = new ReplayStore();
  const requirement = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const paid = await createBuyerPayment({ keypair: buyer, requirement, sequence: SEQ });

  const settled = await verifyAndSettle({
    header: paid.headerValue, requirement, replayStore, fetchImpl,
  });
  assert.equal(settled.valid, true);
  assert.equal(settled.success, true);
  assert.equal(settled.transaction, paid.transactionHash);
  assert.equal(settled.payer, buyer.publicKey());
  assert.equal(settled.amount, "100000");
  assert.equal(settled.isRealTestnetUsdc, true);

  const replay = await verifyAndSettle({
    header: paid.headerValue, requirement, replayStore, fetchImpl,
  });
  assert.equal(replay.valid, false);
  assert.equal(replay.reason, "replay");
});

test("verifyPaymentTx rejects wrong memo / unknown tx, accepts settled hash", async () => {
  const { fetchImpl } = fakeHorizon();
  const requirement = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const paid = await createBuyerPayment({
    keypair: buyer, requirement, sequence: SEQ, submit: true, fetchImpl,
  });
  const ok = await verifyPaymentTx({
    txHash: paid.transactionHash, requirement, fetchImpl,
  });
  assert.equal(ok.valid, true);

  const other = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const wrongMemo = await verifyPaymentTx({
    txHash: paid.transactionHash, requirement: other, fetchImpl,
  });
  assert.equal(wrongMemo.valid, false);
  assert.equal(wrongMemo.reason, "memo_mismatch");

  const missing = await verifyPaymentTx({
    txHash: "0".repeat(64), requirement, fetchImpl,
  });
  assert.equal(missing.reason, "tx_not_found");
});

test("tampered accepted terms are rejected before settlement", async () => {
  const { fetchImpl } = fakeHorizon();
  const requirement = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const paid = await createBuyerPayment({ keypair: buyer, requirement, sequence: SEQ });

  for (const [patch, reason] of [
    [{ amount: "1" }, "amount_mismatch"],
    [{ payTo: buyer.publicKey() }, "pay_to_mismatch"],
    [{ network: "stellar:pubnet" }, "unsupported_network"],
    [{ scheme: "upto" }, "unsupported_scheme"],
    [{ asset: "USDC:GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" }, "asset_mismatch"],
  ]) {
    const payload = structuredClone(paid.paymentPayload);
    Object.assign(payload.accepted, patch);
    assert.equal(validateAccepted(payload.accepted, requirement).reason, reason);
    const res = await verifyAndSettle({
      header: encodeHeader(payload), requirement, fetchImpl,
    });
    assert.equal(res.valid, false);
    assert.equal(res.reason, reason);
  }
});

test("payment built for a different amount/payTo fails inspection", async () => {
  const cheap = paymentRequirement({ payTo: seller.publicKey(), amount: "0.01" });
  const pricey = paymentRequirement({
    payTo: seller.publicKey(), amount: "1", nonce: cheap.extra.nonce,
  });
  const paid = await createBuyerPayment({ keypair: buyer, requirement: cheap, sequence: SEQ });
  assert.equal(inspectClassicPaymentTx(paid.transactionXdr, pricey).reason, "amount_mismatch");
});

test("facilitator client speaks supported/verify/settle", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const body = url.endsWith("/supported")
      ? { kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet" }] }
      : url.endsWith("/verify")
        ? { isValid: true, payer: buyer.publicKey() }
        : {
            success: true, transaction: "ab".repeat(32),
            network: "stellar:testnet", payer: buyer.publicKey(), amount: "100000",
          };
    return { status: 200, ok: true, json: async () => body };
  };
  const supported = await facilitatorSupported({ fetchImpl });
  assert.equal(supported.kinds[0].network, "stellar:testnet");
  assert.ok(calls[0].url.startsWith(FACILITATORS.coinbaseTestnet));

  const requirement = paymentRequirement({
    payTo: seller.publicKey(), amount: "0.01", settlement: "facilitator",
  });
  const paymentPayload = {
    x402Version: 2, accepted: requirement,
    payload: { transaction: "AAAA" },
  };
  const settled = await verifyAndSettleViaFacilitator({
    paymentPayload, requirement, fetchImpl,
  });
  assert.equal(settled.success, true);
  assert.equal(settled.transaction, "ab".repeat(32));
  const verifyBody = JSON.parse(calls[1].init.body);
  assert.equal(verifyBody.x402Version, 2);
  assert.deepEqual(verifyBody.paymentRequirements, requirement);
});

test("facilitator buyer payload carries one signed address-credential auth entry", async () => {
  const requirement = paymentRequirement({
    payTo: seller.publicKey(), amount: "0.01", settlement: "facilitator",
  });
  const rpcServer = {
    getAccount: async (pub) => new Account(pub, SEQ),
    simulateTransaction: async () => ({
      latestLedger: 1000,
      transactionData: { build: () => new SorobanDataBuilder().build() },
      result: { auth: [] },
    }),
  };
  const paid = await createFacilitatorBuyerPayment({ keypair: buyer, requirement, rpcServer });
  assert.equal(paid.validUntilLedger, 1000 + 12); // 60s / ~5s per ledger
  const tx = new Transaction(paid.transactionXdr, Networks.TESTNET);
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].type, "invokeHostFunction");
  assert.equal(tx.operations[0].auth.length, 1);
  assert.equal(
    tx.operations[0].auth[0].credentials().switch().name,
    "sorobanCredentialsAddress",
  );
  const parsed = parsePaymentHeader(paid.headerValue);
  assert.deepEqual(parsed.accepted, requirement);
  assert.equal(parsed.payload.transaction, paid.transactionXdr);
});

test("verifyPaymentTx accepts facilitator-settled SAC transfer via balance changes", async () => {
  const requirement = paymentRequirement({
    payTo: seller.publicKey(), amount: "0.01", settlement: "facilitator",
  });
  const hash = "cd".repeat(32);
  const fetchImpl = async (url) => {
    const body = url.endsWith("/operations?limit=200")
      ? {
          _embedded: {
            records: [{
              type: "invoke_host_function",
              asset_balance_changes: [{
                asset_type: "credit_alphanum4", asset_code: "USDC",
                asset_issuer: USDC_TESTNET_ASSET.issuer, type: "transfer",
                from: buyer.publicKey(), to: seller.publicKey(),
                amount: "0.0100000",
              }],
            }],
          },
        }
      : { hash, successful: true, ledger: 99, memo_type: "none" };
    return { status: 200, ok: true, json: async () => body };
  };
  const res = await verifyPaymentTx({ txHash: hash, requirement, fetchImpl });
  assert.equal(res.valid, true);
  assert.equal(res.payer, buyer.publicKey());
  assert.equal(res.settlement, "soroban-transfer");
});

test("ReplayStore persists via toJSON/fromJSON and expires", () => {
  let t = 1000;
  const store = new ReplayStore({ ttlMs: 100, now: () => t });
  assert.equal(store.checkAndMark("k"), true);
  assert.equal(store.checkAndMark("k"), false);
  const restored = ReplayStore.fromJSON(store.toJSON(), { ttlMs: 100, now: () => t });
  assert.equal(restored.has("k"), true);
  t += 101;
  assert.equal(restored.has("k"), false);
});

test("malformed headers throw typed errors", () => {
  assert.throws(() => parsePaymentHeader(""), /no PAYMENT-SIGNATURE/);
  assert.throws(() => parsePaymentHeader("!!!not-base64-json!!!"), /not base64 JSON/);
  assert.throws(
    () => parsePaymentHeader(encodeHeader({ x402Version: 9, payload: {} })),
    /unsupported x402Version/,
  );
});
