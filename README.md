# Sentinel for Stellar

**Policy layer for agent wallets: limits, allowlists, human approval, on-chain kill switch.**
Status: working Stellar testnet demo, submitted to Stellar Hacks. Main Sentinel product is in MVP/funding stage, not claimed as production finance infrastructure.
Maintainer: [Nwafor Obinna Balor](https://github.com/Balor44) · Site: https://obinna-nwafor.vercel.app · X: [@0x_ObinnaNwafor](https://x.com/0x_ObinnaNwafor)

**Agents got wallets. Who sets the limits?**

AI agents can now pay for APIs on Stellar (x402 / MPP). Sentinel is the policy
layer between the agent and its wallet: spend limits, allowlists, human
approval, and an on-chain kill switch — so an agent can spend autonomously
*within bounds its owner set*, and not one stroop beyond.

Built for **Stellar Hacks: Full Orbit** (DoraHacks). Standalone port of
[Sentinel](https://sentinel-virid-seven.vercel.app)'s policy engine to Stellar.

**Live demo:** https://sentinel-stellar.vercel.app ·
**Repo:** https://github.com/Balor44/sentinel-stellar

## Demo (60 seconds)

1. **Agent buys weather API — 0.10 XLM** ✅ `GET /api/weather` returns
   `402 Payment Required` with payment terms (x402-style). The agent pays
   through Sentinel policy; payment settles on Stellar testnet, data returned.
2. **Agent tries 999 XLM** ❌ Blocked before signing — exceeds 5 XLM per-tx limit. No transaction exists.
3. **Agent pays a non-allowlisted address** ❌ Blocked before signing.
4. **Agent pays 3 XLM** ⚠️ Held — over the 2 XLM approval threshold. Owner
   approves; transaction settles with **2 signatures** (agent + owner
   co-signature with on-chain approval attestation).
5. **Kill switch** 🛑 Owner sets the agent master-key weight to **0 on-chain**
   (multisig high threshold). The agent key alone can no longer sign *anything*
   — a direct payment bypassing Sentinel is rejected by the network itself
   (`tx_bad_auth`). Unfreeze restores weight 1.

Every decision (approved, blocked, held, frozen) is written to a
**hash-chained audit log** — tamper-evident, verifiable in the dashboard.

## Verified on Stellar testnet (2026-12-13)

| Step | Result | Transaction |
|---|---|---|
| Multisig setup (owner weight 2, high threshold 2) | ✅ | [`053e54ab…`](https://stellar.expert/explorer/testnet/tx/053e54abdfc51ecb5f4369cc4a0c808f3db0f10cf5f25dad338d82886cdd8895) |
| Weather API payment 0.10 XLM (1 sig) | ✅ settled | [`0e400f5f…`](https://stellar.expert/explorer/testnet/tx/0e400f5f55b1e1d4e5cd69cca809ace12edb9d1cea2a37766d3efd4208c75fb8) |
| Overspend 999 XLM | ❌ blocked, no tx | — |
| Non-allowlisted 0.5 XLM | ❌ blocked, no tx | — |
| Approval payment 3 XLM (2 sigs) | ✅ settled | [`56a0eaef…`](https://stellar.expert/explorer/testnet/tx/56a0eaeff3983995928e6c545d9173a283d4b155c97c30f6f4be05c2f0b5b341) |
| Kill switch ON (master weight → 0) | ✅ on-chain | [`8118c8bd…`](https://stellar.expert/explorer/testnet/tx/8118c8bdb4e12dc31e4e8590e05db77d7480003ae1130212357c11c7b8079a85) |
| Direct agent payment while frozen | ❌ `tx_bad_auth` from network | — |
| Kill switch OFF (weight → 1) | ✅ on-chain | [`d014b46d…`](https://stellar.expert/explorer/testnet/tx/d014b46d04a002a50579290ebef364346ada5628026c5b1f4379892259874ca5) |

Agent account: [`GDOQWUU6…BF5F`](https://stellar.expert/explorer/testnet/account/GDOQWUU6BCP3VUKG6MFRIAXDVCHTJLQPLIRRMQFBAGPNB4IFZOPPBF5F)
· Owner: [`GBDS27VE…EVYM`](https://stellar.expert/explorer/testnet/account/GBDS27VEQXVP373N57MBTPXP4HHKK5RZUVEK4FRJPEEC7RGMZKFMEVYM)
· Full run log: `demo-evidence.log`

## Architecture

```
Agent ──402 terms──▶ Sentinel policy engine ──▶ Stellar testnet (Horizon)
                        │  kill switch? allowlist? per-tx limit?
                        │  daily cap? approval threshold?
                        ├─ blocked → no signature, no tx, audit entry
                        ├─ held    → owner co-signs (multisig + attestation)
                        └─ approved→ sign & submit, audit entry with tx hash
Owner ──kill switch──▶ setOptions masterWeight=0 (weight-2 signer, high threshold)
```

- `src/policy.js` — policy engine (stroop-exact BigInt amounts) + anomaly/velocity detection, ported from Sentinel
- `src/x402.js` — x402 v2 exact payments in Circle testnet USDC (classic settlement + facilitator client)
- `sdk/` — zero-dependency JS Agent SDK · `mcp/` — MCP server (7 tools)
- `src/stellar.js` — `@stellar/stellar-sdk` tx building/signing, Horizon via fetch
- `src/audit.js` — SHA-256 hash-chained audit log + verification
- `src/history.js` — durable-state reconstruction from Horizon (pure, unit-tested)
- `src/server.js` — API + dashboard (zero-framework Node http)
- `public/index.html` — organized multi-view app (Overview, Agents, Policies, Transactions, Approvals, Audit Ledger, Treasury, Alerts, Developers, Settings), guided demo checklist
- `test/` — 50 unit tests (policy, anomaly, audit tamper detection, history reconstruction, x402, SDK/MCP)

**Policies (per agent, editable in UI, anchored on-chain):**
Ops 5/20/>2 XLM · Research 1/5/>0.5 XLM · Trading 10/50/>5 XLM
(per-tx / daily cap / approval threshold) · allowlist = vendor.
Anomaly rules: >5× average settled or ≥5 settled/10 min escalates to owner
approval; new-recipient alerts. Approvals can be approved (co-sign) or
rejected (anchored on-chain).

## Run it

```bash
npm install
npm run setup   # generates testnet accounts, friendbot-funds, configures multisig
npm start       # http://localhost:4021
npm test        # 50/50
npm run demo    # full end-to-end flow against the running server
```

Secrets are generated locally into `.env.local` (gitignored, testnet only).

## v2 — organized app, multi-agent fleet, x402 USDC, SDK + MCP

The dashboard is a full app shell like production Sentinel — **Overview**
(KPIs, settled-volume chart, guided demo checklist with live ticks),
**Agents** (3 real testnet accounts: Ops / Research / Trading, per-agent
policies and budget bars), **Policies** (editable; owner-signed
`manageData` anchors persist edits), **Transactions**, **Approvals**
(approve co-sign / reject), **Audit Ledger**, **Treasury** (Horizon
balances/reserves), **Alerts** (blocks + anomaly feed), **Developers**
(API, SDK, MCP, x402), **Settings** (fleet persistence, API keys —
hashes anchored on-chain, `/api/sdk/pay` requires a valid key).

**Real x402 in Circle testnet USDC** (`GET /api/x402/weather` → 402 +
`PAYMENT-REQUIRED`; `POST /api/x402/agent/weather` policy-gated purchase;
`POST /api/x402/weather` with `PAYMENT-SIGNATURE` → verify/settle +
`PAYMENT-RESPONSE`). Settlement is canonical x402 v2 *exact* via Coinbase's testnet
facilitator (Soroban SAC transfer auth, fee sponsored), with classic
self-settlement as fallback — both verified live on testnet; see
`docs/x402.md` for evidence txs. Testnet USDC is obtained by swapping
friendbot XLM on the testnet DEX, so **no Circle faucet captcha and no
real funds** are involved. Verified settled 0.01 USDC:
classic [`8d3ed842…`](https://stellar.expert/explorer/testnet/tx/8d3ed84295b1551baafea404655b0b410d04855791796bb7c832dbaa0cf69dfa),
facilitator [`0088a9d6…`](https://stellar.expert/explorer/testnet/tx/0088a9d6921fde6da11c55d07f869b80f7c4f62ffa1dcf437da9452b2dfa4e6a).

**Agent SDK + MCP:** `sdk/` (`SentinelClient`: checkBudget,
payWithinPolicy, buyWeather, freeze/unfreeze, audit verify) and `mcp/`
(stdio MCP server: `sentinel_state`, `check_budget`, `pay_within_policy`,
`buy_weather`, `freeze`, `unfreeze`, `audit_verify`). See
`docs/sdk-mcp.md`.

## Persistent state (production deployment)

The live deployment is **persistent across cold starts and redeploys** —
same agent address, payment history, audit log, pending approvals and
kill-switch state — with **no database or KV store**. Stellar testnet
itself is the durable store:

1. **Fleet identity** — a fixed testnet fleet (owner / ops / research /
   trading agents / vendor / rogue) is seeded as Vercel environment
   variables (`OWNER_SECRET`, `AGENT_SECRET`, `RESEARCH_SECRET`,
   `TRADING_SECRET`, `VENDOR_SECRET`, `ROGUE_SECRET` as Sensitive vars,
   plus `*_PUBLIC`). Every instance derives the same accounts. The server
   self-heals the fleet on boot (friendbot-funds missing accounts,
   configures the multisig if absent).
2. **Settled history** — reconstructed from Horizon: payment operations on
   the agent account, labels from tx memos (`sentinel:<label>`), owner
   approvals from the `sentinel-approval` manageData attestation.
3. **Blocked / held decisions** — these never settle, so each is anchored
   on-chain as a `manageData` entry on the owner account
   (`snt-<paymentId>`), making blocked attempts, the hash-chained audit
   log and **pending approvals** survive cold starts too.
4. **Kill switch** — read from the agent master-key weight on-chain;
   daily-cap spend is recomputed from reconstructed settled payments.
   State is refreshed from Horizon before every decision, so concurrent
   serverless instances converge on on-chain truth.

Persistent agent:
[`GDCXV3QW…ZIDLM`](https://stellar.expert/explorer/testnet/account/GDCXV3QWUCVVAZ3RLRK3RT3VSYOIOGSWVXK6B7MAPGEZ5DDVT75ZIDLM)
· multisig setup tx
[`7245fbf1…`](https://stellar.expert/explorer/testnet/tx/7245fbf13693ccadc9509299fb204a1a191973664ddd21c751e39c6bb9ac3672).
Verified 2026-12-13: process restart and redeployment reconstruct the
identical fleet, history and audit chain (`auditValid: true`); a held
3 XLM approval and an active kill switch both survived restarts.

## Deploy (zero-config fallback)

Import this repo into Vercel (or any Node host) and deploy — **no environment
variables needed**. With no secrets configured, the server self-bootstraps:
it generates ephemeral Stellar **testnet** accounts, funds them via
friendbot, and configures the multisig on first request. A cold start
creates a fresh demo fleet. Set the eight `*_SECRET` / `*_PUBLIC` env vars
above (testnet keys from `npm run setup`) to pin a persistent fleet
instead, as the production deployment does.

## Honest limitations

- **x402 facilitator is Coinbase's testnet facilitator** (fee-sponsored,
  testnet only). Mainnet would need a mainnet facilitator/API key and
  real-funds review. Classic self-settlement remains as fallback. The
  original XLM weather flow remains as the simple demo path.
- **Approval is policy-enforced + co-signed, not threshold-enforced.** Med
  threshold is 1 so small payments auto-settle; the owner co-signature on
  approvals is cryptographically required for that transaction (owner-sourced
  attestation op), but a compromised agent key could still pay ≤ limits
  without approval until frozen. Soroban smart accounts with delegated-auth
  policies are the production answer.
- **Kill switch IS network-enforced** — master weight 0 means the agent key
  cannot sign, verified with a direct bypass attempt (`tx_bad_auth`).
- Testnet XLM amounts stand in for stablecoin value; mainnet = USDC trustline
  + same policy engine. Production Sentinel uses Supabase with RLS.
- **Persistence bounds:** reconstruction reads the latest 200 agent + 200
  owner operations from Horizon; each anchored blocked/held decision adds a
  manageData entry (0.5 XLM testnet reserve on the owner account). Horizon
  indexing lag (seconds) is bridged by merging in-instance records. Fine
  for a testnet demo fleet; a production deployment would use a database
  with the chain as settlement/audit anchor.

## Roadmap

Soroban smart-account policy
signer → MPP sessions → Sentinel SaaS per-agent pricing on Stellar.

MIT © 2026 Nwafor Obinna Balor

Built on Stellar. "Stellar" is a trademark of the Stellar Development Foundation. All rights reserved. This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation.
