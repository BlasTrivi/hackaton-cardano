# Goteo — incentive campaigns with vested rewards

Goteo lets a protocol (a DEX, a lending market, any dApp) pay incentives to its
users without dumping them on the market: every reward is released linearly
over a schedule, and whatever nobody claims returns to the campaign creator.
A campaign is created in **one** transaction, validated on chain, and a protocol
fee is collected on every campaign.

Goteo is built on two contracts from IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library):

| Library contract | Role in Goteo |
| --- | --- |
| **Linear vesting** (`linear_vesting`) | Holds every reward position. Beneficiaries `Claim`, creators `Cancel` (recover) after the recovery time. |
| **Settings** (`settings_typed`) | Holds the protocol configuration: pause flag, fee, treasury. Changes go through propose → apply with a delay. |

Goteo adds three validators of its own:

- the **campaign minting policy** (`validators/campaign.ak`) — direct mode;
- the **pool campaign policy** (`validators/pool_campaign.ak`) and the **pool**
  spending validator (`validators/pool.ak`) — pool mode (Merkle self-claims),
  described in [Pool mode](#pool-mode-merkle-self-claims).

## Actors

- **Protocol owner** — launched the Settings instance; the only key that may
  propose and apply configuration changes.
- **Creator** — a project running a campaign. Funds it, is the `locker` of every
  position, receives the campaign token.
- **Beneficiary** — a user receiving a reward. Claims with their own key.
- **Treasury** — the payment key hash that receives protocol fees.

## Assets

- **Campaign token** — one per campaign, minted under the campaign policy. Its
  name is the **campaign id**: `blake2b_256(serialise_data(seed))`, where `seed`
  is the output reference of a UTxO spent by the creation transaction. Unique
  by construction (a UTxO can be spent once). It works as a receipt the creator
  holds and can burn when the campaign is over.
- **Reward positions** — UTxOs at the library's vesting script with an inline
  `VestingDatum { beneficiary, locker, vesting, start_time, end_time, recovery_time }`.
- **Settings NFT** — locks the configuration UTxO (library-managed).

## Protocol configuration (Settings `current` value)

```
ProtocolSettings { config: GoteoConfig { paused: Bool, fee_bps: Int, treasury: VerificationKeyHash } }
```

Nested in a single field because `settings_typed` only admits `Constr(0, [_])`.
`fee_bps` is in basis points (100 = 1 %) and must be in `0..10_000`.

## Validator: campaign minting policy

**Parameters** (fixed at deployment, so they cannot be spoofed):
`settings_policy`, `settings_token_name` (the Settings instance it obeys) and
`vesting_hash` (the library's vesting script).

**Redeemer** `Create { seed }` — all of the following must hold:

1. The Settings UTxO is a reference input and its config decodes, with
   `0 <= fee_bps <= 10_000`.
2. `config.paused == False`.
3. `seed` is spent by the transaction.
4. Exactly one token is minted under the policy, named `campaign_id(seed)`, quantity 1.
5. Every output whose payment credential is `Script(vesting_hash)` is a valid
   position:
   - inline datum that decodes as `VestingDatum`;
   - `start_time < end_time < recovery_time`;
   - non-empty bundle, keys strictly ascending (`bundle_well_formed` from the
     library), every `total > 0`;
   - the output holds at least `total` of every listed asset;
   - no reference script.
6. There is at least one position.
7. For every asset in the summed budget, the outputs paid to
   `VerificationKey(config.treasury)` hold at least `floor(total * fee_bps / 10_000)`.

**Redeemer** `Close` — every quantity minted under the policy is negative (burn only).

## Transactions

| Transaction | Inputs | Outputs | Scripts run |
| --- | --- | --- | --- |
| **Create campaign** | creator UTxOs (one is the seed); Settings UTxO as reference | N positions at the vesting script; fee to the treasury; campaign token to the creator | campaign policy (`Create`) |
| **Claim** | a position | its remainder back to the same address and datum (unless fully vested); claimed value to the beneficiary | vesting (`Claim`) |
| **Recover** | a position after `recovery_time` | everything to the creator | vesting (`Cancel`) |
| **Close campaign** | the campaign token | — | campaign policy (`Close`) |
| **Change config** | Settings UTxO | Settings UTxO with a pending / applied value | Settings (`Propose`, then `Apply`) |

## Invariants

- **No unrecoverable positions in a Goteo campaign.** The vesting contract does
  not validate locks; its spec warns that a bad schedule locks funds forever.
  Rule 5 rejects any such position at creation, so every Goteo position can be
  claimed by its beneficiary and recovered by its creator.
- **No underfunded positions.** A position holding less than its totals would
  block every partial claim until `end_time` (library spec). Rule 5 forbids it.
- **The fee is always paid**, in each asset of the budget, to the treasury of
  the Settings instance the policy is bound to (rule 7).
- **Campaign ids are unique and unforgeable** (rules 3–4): one seed, one id.
- **Pausing never traps funds.** `paused` only blocks new campaigns. Claims and
  recoveries are pure vesting-contract actions and keep working.
- **Configuration changes are announced.** A new fee or treasury becomes
  effective only via the library's propose → apply flow, after the configured
  delay, so creators can see a change coming.

## Pool mode (Merkle self-claims)

For campaigns of any size. The creator signs **one** transaction that locks the
whole budget in a single **pool UTxO**; each recipient later moves their own
allocation into their own vesting position.

**Allocation list** — entries `(index, beneficiary key hash, amount)`, one reward
asset for all, `index = 0..size-1`. Published off chain
(`off-chain/pools/<network>/<campaign id>.json`, served by the web app).

**Merkle tree** — blake2b-256, domain-separated and fixed-width:

```
leaf(i, pkh, amt) = blake2b_256(0x00 ‖ i as 4 bytes BE ‖ pkh (28 bytes) ‖ amt as 16 bytes BE)
node(l, r)        = blake2b_256(0x01 ‖ l ‖ r)
```

A level with an odd count carries its last node up unchanged. A proof is a list
of `Left { sibling }` / `Right { sibling }` steps from the leaf to the root.

**Pool datum**

```
PoolDatum { root, size, claimed, reward_policy, reward_name,
            start_time, end_time, recovery_time, locker }
```

`claimed` is a bitmap of `ceil(size / 8)` bytes, bit `i` (most significant bit
first) set once allocation `i` is claimed.

### Validator: pool campaign minting policy

**Parameters**: `settings_policy`, `settings_token_name`, `pool_hash`.

**Redeemer** `CreatePool { seed }` — all of the following must hold:

1. The Settings config is read as in the direct mode and `paused == False`.
2. `seed` is spent; exactly one token is minted, named `blake2b_256(serialise_data(seed))`, quantity 1.
3. Exactly one output pays to `Script(pool_hash)`; it holds the campaign token,
   no reference script, and an inline `PoolDatum` with `size > 0`, a 32-byte
   `root`, `claimed == empty_bitmap(size)` and `start_time < end_time < recovery_time`.
4. `budget` = what the pool output holds of the reward asset, `> 0`.
5. Outputs to `VerificationKey(config.treasury)` hold at least
   `floor(budget * fee_bps / 10_000)` of the reward asset.

**Redeemer** `ClosePool` — burn only.

### Validator: pool (spend)

**Parameter**: `vesting_hash`. In every case the transaction spends exactly one
input from the pool script (so one vesting output can never satisfy two claims).

**Redeemer** `Claim { index, beneficiary, amount, proof }`:

1. `0 <= index < size`, `amount > 0`, bit `index` of `claimed` is clear.
2. `root_from(leaf(index, beneficiary, amount), proof) == root`.
3. Exactly one output goes back to the pool's own address, with no reference
   script and inline datum equal to the input datum with **only** bit `index`
   set; its value equals the input value minus `amount` of the reward asset
   (ada may only go up, to cover min-ada).
4. Some output pays to `Script(vesting_hash)` with no reference script, at least
   `amount` of the reward asset and the inline datum
   `VestingDatum { beneficiary: VerificationKey(beneficiary), locker: VerificationKey(locker), vesting: [(reward asset, amount)], start_time, end_time, recovery_time }`
   copied from the pool.

Anyone may build and pay for a claim (a relayer, a frontend, a bot); the funds
can only reach the beneficiary's own vesting position.

**Redeemer** `Recover` — signed by `locker`, and the validity range is entirely
after `recovery_time`. The off-chain code also burns the campaign token.

### Pool transactions

| Transaction | Inputs | Outputs | Scripts run |
| --- | --- | --- | --- |
| **Create pool** | creator UTxOs (one is the seed); Settings UTxO as reference | the pool (budget + token + datum); fee to the treasury | pool campaign policy (`CreatePool`) |
| **Pool claim** | the pool | the pool, bit set, minus `amount`; a vesting position for the beneficiary | pool (`Claim`) |
| **Pool recover** | the pool after `recovery_time` | the rest to the creator; token burned | pool (`Recover`), pool campaign policy (`ClosePool`) |

Each claimed allocation then follows the direct-mode lifecycle (vesting `Claim`
by the beneficiary, `Cancel` by the creator after `recovery_time`).

## Known limits

- Direct mode: one creation transaction holds up to ~30 positions
  (transaction size). Pool mode has no such limit.
- Pool mode: every claim spends the single pool UTxO, so claims of one pool are
  serialised (about one per block). Batched claims are on the roadmap. One
  reward asset per pool.
- The campaign policy validates every vesting output of the creation
  transaction, so creation cannot be combined with claims of other positions in
  the same transaction.
- contracts-library is pre-release (v0.x) and not audited.
