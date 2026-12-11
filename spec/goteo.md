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

The only new validator is the **campaign minting policy** (`validators/campaign.ak`).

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

## Known limits

- One creation transaction holds up to ~30 positions (transaction size).
  Larger campaigns are split into several campaigns, or use the Merkle-claim
  extension (roadmap): one pool UTxO with a Merkle root, users self-claim into
  a vesting position.
- The campaign policy validates every vesting output of the creation
  transaction, so creation cannot be combined with claims of other positions in
  the same transaction.
- contracts-library is pre-release (v0.x) and not audited.
