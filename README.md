# Goteo — incentives that drip, not dump

**Goteo** ("drip" in Spanish) lets Cardano protocols run **incentive campaigns
whose rewards vest over time**. A DEX, a lending market or any dApp funds a
campaign in **one transaction**; every recipient gets a vesting position they
claim little by little with their own key; whatever nobody claims returns to
the creator. Every campaign is **validated on chain** and pays a **protocol fee**.

Built for the **Cardano DevX Hackathon 2026** with
[cardano-init](https://github.com/input-output-hk/cardano-init),
[Aiken](https://aiken-lang.org), [MeshJS](https://meshjs.dev) and IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library)
(Linear vesting + Settings).

## Team

| Member | Role | Contact |
| --- | --- | --- |
| Blas Trivisonno | Full-stack developer (on-chain, off-chain, frontend) | [@BlasTrivi](https://github.com/BlasTrivi) · blastrivi@gmail.com |

## The business

| | |
| --- | --- |
| **Who pays** | Protocols and projects that need to attract and retain users: DEXs, lending markets, launchpads, DAOs. On other chains this is a large market (Merkl, Galxe and similar incentive platforms); on Cardano, teams still distribute rewards by hand. |
| **How Goteo earns** | A fee in basis points of every campaign budget, collected **on chain** in the same transaction that creates the campaign (currently **1 %**). Paid in each asset of the budget (ADA or the project's token). |
| **The gap it fills** | AlphaGrowth's DeFi audit scored Cardano 51.3 / 100 and flagged **Incentives & points** as a weak spot. Airdrops paid all at once get dumped; Goteo's linear vesting rewards users who stay. |

## Deployed on preprod

| Item | Value |
| --- | --- |
| **Campaign policy id** (Goteo's validator) | `bf47eeb8f294610548d5db939167a56eac92beb04dbdbe2a94a19e0b` |
| **Positions** — contracts-library linear vesting script address | [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) (script hash `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`) |
| **Settings NFT** — contracts-library `settings_typed` policy id | `e417a4d304026e347c096103939bba6aed022cfc3a80c4fb328a3b7f` (token name `settings`) |
| **Settings script address** | [`addr_test1wrjp0fxnqspxudrup9ss8yumhf4w6q3vlsagp38mx29rklcah8227`](https://preprod.cardanoscan.io/address/addr_test1wrjp0fxnqspxudrup9ss8yumhf4w6q3vlsagp38mx29rklcah8227) |
| Settings launch transaction | [`061885b60c0f3fe47b6d5e4c089cb41154ad7781188a2b3682de5963d81ee489`](https://preprod.cardanoscan.io/transaction/061885b60c0f3fe47b6d5e4c089cb41154ad7781188a2b3682de5963d81ee489) |
| Protocol config | fee **1 %** (100 bps) → treasury key `20e9202a9a0a013eb4320ef7ccbf43bc37efc620776c7a5dd6840052`, live |
| Settings deployment (seed, owner key, delay) | [`off-chain/deployments/preprod.json`](off-chain/deployments/preprod.json) |

`just -f off-chain/Justfile dev` prints all of these for the active network.

### A full campaign on preprod

Run end to end from the web app with a Lace wallet, on Dec 11, 2026:

| Step | Transaction |
| --- | --- |
| 1. Launch Settings (1 % fee) | [`061885b6…1ee489`](https://preprod.cardanoscan.io/transaction/061885b60c0f3fe47b6d5e4c089cb41154ad7781188a2b3682de5963d81ee489) |
| 2. Create a campaign: 50 ₳ + 30 ₳ over 10 minutes. One tx mints the campaign token, locks two vesting positions and pays the fee | [`0f28bef4…bb6c41`](https://preprod.cardanoscan.io/transaction/0f28bef4fe7a674ca958dea324b19e36b5cfd6435ed3c317554d76b7d7bb6c41) |
| 3. Beneficiary claims the vested share mid-schedule | [`f798dd61…afdaf16`](https://preprod.cardanoscan.io/transaction/f798dd61817773d75708371b79389e90d69eb1a370e8d85ff805061faefdaf16) |
| 4. Claims again later | [`eeee3d25…25ff428`](https://preprod.cardanoscan.io/transaction/eeee3d2590667b7975869623c4b6fc1a5cffc581c3261af9769abfb4a25ff428) |
| 5. Claims the rest once fully vested (position closed) | [`e035f77c…99c2ff1`](https://preprod.cardanoscan.io/transaction/e035f77c7819c8aa4aeb86e780dec45d2aa0bd9f558ae4cf75fece78899c2ff1) |
| 6. Creator recovers the 30 ₳ nobody claimed, after the recovery time | [`06c65c63…2a2c1014d`](https://preprod.cardanoscan.io/transaction/06c65c6362791049a9503324e9b1b246ed51966b1d751b702382feb2a2c1014d) |

## How it works

```mermaid
flowchart LR
  C[Creator wallet] -- "1 tx: mint campaign token<br/>+ N vesting positions<br/>+ protocol fee" --> P{{Goteo campaign policy}}
  S[(Settings UTxO<br/>fee · treasury · paused)] -. reference input .-> P
  P --> V1[(Vesting position<br/>Alice)]
  P --> V2[(Vesting position<br/>Bob)]
  P --> T[Treasury]
  V1 -- "Claim (vested share)" --> A[Alice]
  V2 -- "Cancel after recovery time" --> C
```

| Contract | Source | What it does in Goteo |
| --- | --- | --- |
| **Campaign policy** | [`on-chain/validators/campaign.ak`](on-chain/validators/campaign.ak) — **new** | Mints one unique campaign token per campaign (id = `blake2b_256(seed)`), validates **every** vesting position of the campaign, enforces the protocol fee and the pause flag. |
| **Linear vesting** | contracts-library (precompiled in `@contracts-library/meshjs`) | Holds each reward. Beneficiary `Claim`s the vested share; creator `Cancel`s (recovers) after the recovery time. |
| **Settings** | contracts-library (`settings_typed`) | Holds `GoteoConfig { paused, fee_bps, treasury }`. Changes go through propose → apply with a delay: a public timelock on fee changes. |

### Why the campaign policy matters (security)

The contracts-library vesting contract runs **no script when funds are locked**,
and its spec warns that a lock with a bad schedule can **never** be claimed nor
recovered, and that an underfunded lock blocks every partial claim. Goteo's
campaign policy closes that gap for every campaign. Creation fails unless each
position has:

- an **inline** `VestingDatum`;
- `start_time < end_time < recovery_time`;
- a non-empty, sorted, duplicate-free bundle with positive totals;
- enough value to cover every scheduled total;
- no reference script.

It also requires that the campaign token is **one-shot** (its seed UTxO is spent),
that the fee is paid **in every asset** of the budget to the treasury key of the
**exact** Settings instance the policy is parameterised with, and that the
protocol is not paused. Pausing only blocks **new** campaigns: claims and
recoveries never depend on Goteo, so funds can't get trapped.

Full specification: [`spec/goteo.md`](spec/goteo.md).

## Quick start

Requirements (Linux, macOS or WSL on Windows): `just`, Node 22+, Aiken v1.1.24 and,
for the end-to-end test, Yaci DevKit (`npm i -g @bloxbean/yaci-devkit@0.12`).
`cardano-init doctor` checks them all.

```bash
just build    # compile the validators and the off-chain library
just test     # Aiken tests + off-chain unit tests + end-to-end test on a local devnet
```

### Web app (preprod)

```bash
cp frontend/.env.example frontend/.env   # put your preprod provider key in it (Demeter or Blockfrost)
just frontend                            # → http://localhost:3000
```

Connect Lace or Eternl **on preprod**. Then:

- **My rewards** — claim what has vested.
- **Create campaign** — recipients, amounts and schedule.
- **My campaigns** — follow progress and recover what was not claimed.
- **Protocol** — policy id, addresses, fee and status.

The page has no build step and no dependencies. It talks to the wallet
(CIP-30) and to a small server that builds every transaction with the same
off-chain library the tests use. The wallet signs; keys never leave it.

### Command line

From the project root (`just -f off-chain/Justfile --list` shows them all):

```bash
just -f off-chain/Justfile new-wallet                         # throwaway CLI wallet in off-chain/.env.local
just -f off-chain/Justfile send <address> <ada>               # pay test ADA to another wallet
just -f off-chain/Justfile settings-init 100                  # launch Settings: 1% fee to your key
just -f off-chain/Justfile create recipients.example.json 5 60 60   # starts in 5 min, vests 60 min
just -f off-chain/Justfile positions [address]                # what an address can claim
just -f off-chain/Justfile campaign <create-tx-hash>          # live positions of a campaign
just -f off-chain/Justfile claim <txhash#index>
just -f off-chain/Justfile recover <txhash#index>
just -f off-chain/Justfile set-fee 150 | pause | unpause      # governance (propose, then apply)
```

`CARDANO_NETWORK` in [`.env`](.env) selects the network (**preprod**). A local
devnet started with `just -f devnet/Justfile dev` takes over automatically.

## Tests

| Suite | Command | What it covers |
| --- | --- | --- |
| Aiken (28 tests) | `just test-on-chain` | Fee math and rounding; one-shot campaign id; pause; missing Settings; fee short, paid to the wrong key or in the wrong asset; every malformed position (bad schedule, underfunded, empty, duplicate or zero bundle, datum hash, garbage datum); burn-only `Close`. |
| Off-chain unit (23 tests) | `just test-off-chain` | Fee and budget math, bundle sorting, vesting-datum decoding, claimable amounts, Settings datum round trips, policy derivation per deployment. |
| End-to-end on Yaci devnet | `just test-integration` (part of `just test`) | Launch Settings → **underpaid campaign rejected by the policy** → create a campaign for Alice and Bob → Alice claims half-way → **Bob cannot claim Alice's reward** → Alice claims the rest → **no early recovery** → creator recovers Bob's unclaimed reward → campaign token burned. |

## Project layout

```
├── on-chain/validators/campaign.ak   # Goteo campaign minting policy + tests
├── on-chain/lib/protocol_settings.ak # reads GoteoConfig from the Settings UTxO
├── off-chain/src/goteo.ts            # GoteoContract: create, positions, claim, recover, close
├── off-chain/src/settings.ts         # Settings: launch, propose, apply, decode
├── off-chain/src/server.ts           # web app server (builds txs for the browser wallet)
├── off-chain/src/cli.ts              # command line
├── off-chain/deployments/            # Settings deployments per network (public data)
├── frontend/public/                  # web app (HTML/CSS/JS, no build step)
├── devnet/                           # Yaci DevKit end-to-end harness
└── spec/goteo.md                     # protocol specification
```

## Roadmap

- **Merkle claims for large campaigns**: one pool UTxO with a Merkle root of
  (recipient, amount); users self-claim straight into a vesting position, so a
  campaign can reach thousands of users without the creator signing thousands
  of outputs.
- **Event-triggered rewards**: unlock a reward when a certified on-chain event
  happens (contracts-library event-triggered assets).
- **Mainnet** with an audited contracts-library release.

## Credits and notes

- First commit generated by `cardano-init --contracts-library --devnet yaci`.
- contracts-library is pre-release (v0.x) and not audited. Goteo pins
  `contracts-library-aiken v0.1.0` and `@contracts-library/meshjs 0.2.0`.
