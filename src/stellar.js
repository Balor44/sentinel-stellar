import { Account, Keypair, Networks, Operation, TransactionBuilder, Asset, Memo, BASE_FEE } from "@stellar/stellar-sdk/minimal";
// Horizon transport via native fetch (SDK used for tx building/signing).
const HORIZON = "https://horizon-testnet.stellar.org";
export const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerAccount = (a) => `https://stellar.expert/explorer/testnet/account/${a}`;

export async function friendbot(publicKey) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`); // 400 = already funded
}
async function loadAccount(publicKey) {
  const r = await fetch(`${HORIZON}/accounts/${publicKey}`);
  if (!r.ok) throw new Error(`loadAccount ${r.status}`);
  const data = await r.json();
  return { account: new Account(publicKey, data.sequence), data };
}
async function submit(sourceKp, build, extraSigners = []) {
  const { account } = await loadAccount(sourceKp.publicKey());
  const tx = build(new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })).setTimeout(60).build();
  tx.sign(sourceKp, ...extraSigners);
  const r = await fetch(`${HORIZON}/transactions`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ tx: tx.toXDR() }) });
  const res = await r.json();
  if (!r.ok) throw new Error(`submit failed: ${JSON.stringify(res.extras?.result_codes ?? res)}`);
  return { hash: res.hash, ledger: res.ledger, signatures: tx.signatures.length };
}
// Native XLM payment from the agent account. extraSigners = [owner] for approvals.
export const payXlm = (agentKp, destination, amount, memo, extraSigners = []) =>
  submit(agentKp, (b) => b.addOperation(Operation.payment({ destination, asset: Asset.native(), amount: String(amount) })).addMemo(Memo.text(memo.slice(0, 28))), extraSigners);

// One-time: add owner as weight-2 signer; thresholds low/med=1 (agent can pay
// small amounts alone), high=2 (only owner can change signers / kill switch).
export const configureMultisig = (agentKp, ownerPublic) =>
  submit(agentKp, (b) => b.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: ownerPublic, weight: 2 }, lowThreshold: 1, medThreshold: 1, highThreshold: 2 })));

// Kill switch, enforced ON-CHAIN: owner (weight 2 ≥ high threshold) sets the
// agent master key weight to 0, so the agent key alone can no longer sign
// payments. Unfreeze restores weight 1. Signed by owner only.
export const setAgentMasterWeight = (agentPublic, ownerKp, weight) =>
  submit(ownerKp, (b) => b.addOperation(Operation.setOptions({ source: agentPublic, masterWeight: weight })));

// Approval settlement: agent payment + owner-sourced manageData attestation in
// one transaction, so the owner co-signature is cryptographically required and
// verifiable on-chain (Stellar rejects unused extra signatures: tx_bad_auth_extra).
export const payWithOwnerApproval = (agentKp, ownerKp, destination, amount, paymentId) =>
  submit(agentKp, (b) => b
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: String(amount) }))
    .addOperation(Operation.manageData({ source: ownerKp.publicKey(), name: "sentinel-approval", value: paymentId }))
    .addMemo(Memo.text("sentinel:approved")), [ownerKp]);

export async function accountInfo(publicKey) {
  const { data } = await loadAccount(publicKey);
  return { balance: data.balances.find((b) => b.asset_type === "native")?.balance, signers: data.signers, thresholds: data.thresholds };
}
export { Keypair };
