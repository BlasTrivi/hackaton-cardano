# Goteo — incentives that drip, not dump

**Goteo** ("drip" in Spanish) lets Cardano protocols run **incentive campaigns
whose rewards vest over time**. A DEX, a lending market or any dApp funds a
campaign in **one transaction**; every recipient gets a vesting position they
claim little by little with their own key; whatever nobody claims returns to
the creator. Every campaign is **validated on chain** and pays a **protocol fee**.

Two modes, same guarantees:

- **Direct** — the creation transaction locks one vesting position per
  recipient (up to ~30). Recipients just claim.
- **Pool · Merkle** — the creation transaction locks the whole budget in
  **one pool UTxO** holding the Merkle root of the allocation list. Each
  recipient (or anyone on their behalf) proves their allocation and the
  validator moves it into **their own vesting position**. One signature from
  the creator, **no limit on the number of recipients**.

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
| **Campaign policy id** (Goteo's validator, direct mode) | `bf47eeb8f294610548d5db939167a56eac92beb04dbdbe2a94a19e0b` |
| **Pool campaign policy id** (Goteo's validator, pool mode) | `90f49cc5fcef3648ab9b8613b6ceae1a7fc9cceaacc1a43b9f35a6a3` |
| **Pool script address** (Goteo's pool validator) | [`addr_test1wzx0u5dtplcpu3zexqguszk63mwmcszfu24s3xdt6fnkufsnwk883`](https://preprod.cardanoscan.io/address/addr_test1wzx0u5dtplcpu3zexqguszk63mwmcszfu24s3xdt6fnkufsnwk883) |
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

### A pool campaign on preprod

Created from the command line and claimed from both the CLI and the web app
(Lace), on Dec 13, 2026. Allocation list:
[`off-chain/pools/preprod/4e42e781….json`](off-chain/pools/preprod/4e42e78194e031e1dab98f2c898af1ff352962ab0a1a27a88388bb742c7c15ae.json)
(Merkle root `31a9a9fb…2805e2`).

| Step | Transaction |
| --- | --- |
| 1. Create a pool: 100 ₳ for 4 recipients (40 + 25 + 20 + 15), 1 % fee, in **one** tx | [`c781d82c…22964f`](https://preprod.cardanoscan.io/transaction/c781d82cd69a0f17275c392b6ecd292bca29f71ebca82797ef366015c322964f) |
| 2. Recipient #1 claims 25 ₳ from the CLI: Merkle proof → own vesting position | [`33287710…ef10b31`](https://preprod.cardanoscan.io/transaction/33287710170d1a1ee9026cc37f67eb860144bf4e46a5a70a859b06185ef10b31) |
| 3. Recipient #0 claims 40 ₳ from the **web app** with Lace: the server builds the proof, the wallet signs | [`55df4005…a2fb3f`](https://preprod.cardanoscan.io/transaction/55df4005f1437a1bb1051925a5e73548760b3a9b79942828da9392e501a2fb3f) |
| 4. Recipients #2 and #3 never claimed: after the recovery time the creator recovers the 35 ₳ left and burns the campaign token | [`d936f7ca…ecf449`](https://preprod.cardanoscan.io/transaction/d936f7caa134f04cf0494845e5cfb6fe37b449c629d9af70f490f831b1ecf449) |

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
| **Pool campaign policy** | [`on-chain/validators/pool_campaign.ak`](on-chain/validators/pool_campaign.ak) — **new** | Pool mode: mints the one-shot campaign token, checks the single pool output (token inside, fresh `PoolDatum`: 32-byte root, empty claim bitmap, `start < end < recovery`) and the fee on the budget. |
| **Pool** | [`on-chain/validators/pool.ak`](on-chain/validators/pool.ak) — **new** | Pool mode: `Claim` verifies the Merkle proof of `(index, beneficiary, amount)`, flips that index in the claim bitmap and **forces** the amount into a contracts-library vesting position for the beneficiary, on the pool's schedule. `Recover`: the creator, after the recovery time. |

#### Pool mode

```mermaid
flowchart LR
  C[Creator wallet] -- "1 tx: budget + campaign token<br/>+ Merkle root + fee" --> PL[(Pool UTxO<br/>root · claim bitmap)]
  A[Alice or any relayer] -- "Claim(index, amount, proof)" --> PL
  PL -- "same pool, bit set,<br/>budget − amount" --> PL
  PL -- "amount, forced" --> VA[(Vesting position<br/>Alice)]
  VA -- "Claim (vested share)" --> AW[Alice]
  PL -- "Recover after recovery time" --> C
```

- **Leaves** are `blake2b_256(0x00 ‖ index (4 bytes) ‖ beneficiary key hash ‖ amount (16 bytes))`,
  **nodes** `blake2b_256(0x01 ‖ left ‖ right)`: fixed-width, domain-separated, so
  a leaf can never pass for a node.
- **No double claims**: the pool datum keeps one bit per recipient; a claim must
  find its bit clear and the continuing pool must have it set — and nothing
  else changed.
- **Claims are permissionless but safe**: anyone may submit (and pay for) a
  claim, yet the funds can only land in the beneficiary's own vesting position.
- **One pool input per transaction**, so one vesting output can't satisfy two claims.
- Rewards still vest: the pool only feeds the same contracts-library vesting
  positions the direct mode uses.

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

- **My rewards** — claim what has vested, and claim pool allocations into vesting.
- **Create campaign** — recipients, amounts and schedule; choose **Direct** or **Pool · Merkle**.
- **My campaigns** — follow progress and recover what was not claimed.
- **Protocol** — policy id, addresses, fee and status.

Without a wallet, the **Explore** tab still shows the live pools, the
recorded preprod runs of both modes and lets you look up the rewards of any
address (read-only).

The page has no build step and no dependencies. It talks to the wallet
(CIP-30) and to a small server that builds every transaction with the same
off-chain library the tests use. The wallet signs; keys never leave it.

### Hosting the web app

[`render.yaml`](render.yaml) deploys it on Render's free plan: **New →
Blueprint**, pick this repository and paste a preprod Demeter key
(`DEMETER_API_KEY`) or set `BLOCKFROST_PROJECT_ID` instead. The validators come
from the committed blueprint and the Settings deployment from
`off-chain/deployments/preprod.json`, so nothing else is needed.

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

# Pool mode (one asset for everyone, any number of recipients)
just -f off-chain/Justfile create-pool pool-demo.json 1 10 10   # publishes pools/<network>/<id>.json
just -f off-chain/Justfile pools                              # live pools and claim progress
just -f off-chain/Justfile pool-claim <campaign-id> <index>   # claim (or relay) one allocation
just -f off-chain/Justfile pool-recover <campaign-id>         # creator, after the recovery time
```

`CARDANO_NETWORK` in [`.env`](.env) selects the network (**preprod**). A local
devnet started with `just -f devnet/Justfile dev` takes over automatically.

## Tests

| Suite | Command | What it covers |
| --- | --- | --- |
| Aiken (64 tests) | `just test-on-chain` | **Direct (28):** fee math and rounding; one-shot campaign id; pause; missing Settings; fee short, paid to the wrong key or in the wrong asset; every malformed position (bad schedule, underfunded, empty, duplicate or zero bundle, datum hash, garbage datum); burn-only `Close`. **Pool (21 + 9 + 6):** claim into vesting, relayed claim; wrong amount, index or beneficiary; double claim; out of range; bitmap or datum tampering; pool losing more than the claim; campaign token leaving; missing or underfunded or mis-scheduled position; two pools in one tx; recovery timing and signature; pool creation (fee, pause, seed, token, pre-marked claims, schedule, two pools); bitmap and Merkle proof primitives. |
| Off-chain unit (40 tests) | `just test-off-chain` | Fee and budget math, bundle sorting, vesting-datum decoding, claimable amounts, Settings datum round trips, policy derivation per deployment; Merkle tree (fixed test vectors, proofs for 1–100 leaves, tampered proofs) and claim bitmap. |
| End-to-end on Yaci devnet (2 scenarios) | `just test-integration` (part of `just test`) | **Direct:** launch Settings → **underpaid campaign rejected by the policy** → create a campaign for Alice and Bob → Alice claims half-way → **Bob cannot claim Alice's reward** → Alice claims the rest → **no early recovery** → creator recovers Bob's unclaimed reward → campaign token burned. **Pool:** 8 recipients, 950 ₳ in one tx → **underpaid pool rejected** → Alice self-claims into vesting → **Alice relays Bob's claim, funds go to Bob** → **double claim and forged allocation list refused** → **no early recovery** → creator recovers the rest, token burned. |

## Project layout

```
├── on-chain/validators/campaign.ak   # Goteo campaign minting policy (direct mode) + tests
├── on-chain/validators/pool_campaign.ak # pool mode: creation policy + tests
├── on-chain/validators/pool.ak       # pool mode: Merkle claims into vesting, recovery + tests
├── on-chain/lib/pools.ak             # Merkle leaf/node hashing, proofs, claim bitmap
├── on-chain/lib/protocol_settings.ak # reads GoteoConfig from the Settings UTxO
├── off-chain/src/goteo.ts            # GoteoContract: create, positions, claim, recover, close
├── off-chain/src/pools.ts            # GoteoPools: create, list, claim, recover
├── off-chain/src/merkle.ts           # Merkle tree + proofs (matches on-chain hashing)
├── off-chain/src/settings.ts         # Settings: launch, propose, apply, decode
├── off-chain/src/server.ts           # web app server (builds txs for the browser wallet)
├── off-chain/src/cli.ts              # command line
├── off-chain/deployments/            # Settings deployments per network (public data)
├── off-chain/pools/                  # published allocation lists of pool campaigns
├── frontend/public/                  # web app (HTML/CSS/JS, no build step)
├── devnet/                           # Yaci DevKit end-to-end harness
└── spec/goteo.md                     # protocol specification
```

## Roadmap

- **Allocation lists on IPFS** for pool campaigns (today they are published as
  JSON in the repo / served by the app), and batched claims for busy pools.
- **Event-triggered rewards**: unlock a reward when a certified on-chain event
  happens (contracts-library event-triggered assets).
- **Mainnet** with an audited contracts-library release.

## Credits and notes

- First commit generated by `cardano-init --contracts-library --devnet yaci`.
- contracts-library is pre-release (v0.x) and not audited. Goteo pins
  `contracts-library-aiken v0.1.0` and `@contracts-library/meshjs 0.2.0`.
