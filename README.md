# Sentinel for Stellar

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

- `src/policy.js` — policy engine (stroop-exact BigInt amounts), ported from Sentinel
- `src/stellar.js` — `@stellar/stellar-sdk` tx building/signing, Horizon via fetch
- `src/audit.js` — SHA-256 hash-chained audit log + verification
- `src/server.js` — API + dashboard (zero-framework Node http)
- `public/index.html` — judge-friendly dashboard, one-click demo steps
- `test/` — 8 unit tests (policy + audit tamper detection)

**Policy:** per-tx limit 5 XLM · daily cap 20 XLM · approval > 2 XLM · allowlist = vendor.

## Run it

```bash
npm install
npm run setup   # generates testnet accounts, friendbot-funds, configures multisig
npm start       # http://localhost:4021
npm test        # 8/8
npm run demo    # full end-to-end flow against the running server
```

Secrets are generated locally into `.env.local` (gitignored, testnet only).

## Deploy (zero-config)

Import this repo into Vercel (or any Node host) and deploy — **no environment
variables needed**. With no secrets configured, the server self-bootstraps:
it generates ephemeral Stellar **testnet** accounts, funds them via
friendbot, and configures the multisig on first request. A cold start
creates a fresh demo fleet; on-chain transactions are the durable record.
Optionally set `OWNER_SECRET` / `AGENT_SECRET` / `VENDOR_SECRET` /
`ROGUE_SECRET` (testnet keys from `npm run setup`) to pin fixed accounts.

## Honest limitations

- **x402-style, not full x402.** The HTTP 402 flow mirrors x402; settlement is a
  real Stellar testnet XLM payment. Full x402 on Stellar settles SEP-41 USDC
  via a facilitator (e.g. OpenZeppelin Channels) and needs testnet USDC from
  Circle's captcha faucet — roadmap, not claimed here.
- **Approval is policy-enforced + co-signed, not threshold-enforced.** Med
  threshold is 1 so small payments auto-settle; the owner co-signature on
  approvals is cryptographically required for that transaction (owner-sourced
  attestation op), but a compromised agent key could still pay ≤ limits
  without approval until frozen. Soroban smart accounts with delegated-auth
  policies are the production answer.
- **Kill switch IS network-enforced** — master weight 0 means the agent key
  cannot sign, verified with a direct bypass attempt (`tx_bad_auth`).
- Testnet XLM amounts stand in for stablecoin value; mainnet = USDC trustline
  + same policy engine. Single-process state file; production Sentinel uses
  Supabase with RLS.

## Roadmap

Full x402 USDC settlement via facilitator → Soroban smart-account policy
signer → MPP sessions → Sentinel SaaS per-agent pricing on Stellar.

MIT © 2026 Nwafor Obinna Balor

Built on Stellar. "Stellar" is a trademark of the Stellar Development Foundation. All rights reserved. This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation.
