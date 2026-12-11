use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  DatumHash, InlineDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/vesting/linear.{bundle_well_formed}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{
  ada_bundle, ada_position, live_config, mock_input, mock_output_reference,
  output_to_key, paused_config, position, position_with_datum, test_alice,
  test_bob, test_campaign_policy, test_creator, test_settings_policy,
  test_settings_token_name, test_token_name, test_token_policy,
  test_vesting_hash, token_position, treasury_output, vesting_datum,
  with_settings,
}
use protocol_settings.{GoteoConfig}

// Goteo — incentive campaigns with vested rewards.
//
// A campaign is created in ONE transaction that:
//   • spends a seed UTxO and mints exactly one campaign token under this
//     policy, named blake2b_256(serialise(seed)) — a unique, unforgeable
//     campaign id;
//   • creates one or more reward positions: outputs at the contracts-library
//     linear-vesting script, one per beneficiary;
//   • pays the protocol fee (a share of every asset in the budget) to the
//     treasury key set in the protocol Settings.
//
// The contracts-library vesting contract runs no script when a position is
// locked, and its spec leaves lock validation to off-chain builders (a
// malformed schedule can lock funds forever). This policy closes that gap for
// every Goteo campaign: it rejects the creation unless EVERY position has an
// inline vesting datum with `start < end < recovery`, a non-empty, sorted,
// strictly-positive bundle, and enough value to cover each scheduled total.
// After creation, positions are ordinary vesting UTxOs: beneficiaries claim
// with the library's `Claim`, and the locker recovers leftovers with `Cancel`.

/// Basis-point denominator: a fee of `fee_bps` takes `fee_bps / 10_000`.
pub const bps_denominator = 10_000

/// Redeemer of the campaign policy.
pub type CampaignAction {
  /// Create a campaign seeded by `seed`, which the transaction must spend.
  Create { seed: OutputReference }
  /// Burn campaign tokens (e.g. once a campaign is over). Minting is refused.
  Close
}

/// The campaign id (and token name) derived from its seed UTxO. Mirrors
/// `nftNameFromRef` in @contracts-library/meshjs.
pub fn campaign_id(seed: OutputReference) -> ByteArray {
  blake2b_256(cbor.serialise(seed))
}

/// Fee owed on `total` units of one asset, rounded down.
pub fn required_fee(total: Int, fee_bps: Int) -> Int {
  total * fee_bps / bps_denominator
}

/// Validate one reward position and return the budget it schedules. Fails the
/// transaction on anything that could leave funds unclaimable or unprotected.
pub fn position_budget(output: Output) -> Assets {
  expect InlineDatum(raw) = output.datum
  expect datum: VestingDatum = raw
  // Same ordering the vesting validator requires on Claim and Cancel: with a
  // bad schedule the UTxO could never be claimed nor recovered.
  expect datum.start_time < datum.end_time
  expect datum.end_time < datum.recovery_time
  // A position must schedule something, listed once, in canonical order.
  expect datum.vesting != []
  expect bundle_well_formed(datum.vesting)
  expect None = output.reference_script
  list.foldl(
    datum.vesting,
    assets.zero,
    fn(asset: VestedAsset, budget: Assets) {
      expect asset.total > 0
      // A shortfall would block every partial claim until `end_time`.
      expect
        assets.quantity_of(output.value, asset.policy, asset.name) >= asset.total
      assets.add(budget, asset.policy, asset.name, asset.total)
    },
  )
}

/// Every asset of `budget` must be paid at least its fee in `paid`.
pub fn fee_paid(budget: Assets, paid: Assets, fee_bps: Int) -> Bool {
  list.all(
    assets.flatten(budget),
    fn(entry) {
      let (policy, name, total) = entry
      assets.quantity_of(paid, policy, name) >= required_fee(total, fee_bps)
    },
  )
}

/// The campaign minting policy. Parameterised by the Settings deployment it
/// obeys and by the contracts-library vesting script that holds positions.
validator campaign(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
) {
  mint(redeemer: CampaignAction, policy_id: PolicyId, tx: Transaction) {
    let minted = assets.tokens(tx.mint, policy_id)
    when redeemer is {
      Create { seed } -> {
        let config: GoteoConfig =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        // Governance can stop new campaigns; existing positions are unaffected.
        expect !config.paused
        // One-shot: the seed is spent here, so this id can never be minted again.
        expect
          list.any(tx.inputs, fn(input) { input.output_reference == seed })
        expect [Pair(name, quantity)] = dict.to_pairs(minted)
        expect name == campaign_id(seed)
        expect quantity == 1
        // Validate every position and add up the campaign budget.
        let budget =
          list.foldl(
            tx.outputs,
            assets.zero,
            fn(output, acc) {
              if output.address.payment_credential == Script(vesting_hash) {
                assets.merge(acc, position_budget(output))
              } else {
                acc
              }
            },
          )
        expect !assets.is_zero(budget)
        // Everything sent to the treasury key counts towards the fee.
        let paid =
          list.foldl(
            tx.outputs,
            assets.zero,
            fn(output, acc) {
              if output.address.payment_credential == VerificationKey(
                config.treasury,
              ) {
                assets.merge(acc, output.value)
              } else {
                acc
              }
            },
          )
        fee_paid(budget, paid, config.fee_bps)
      }
      Close -> list.all(dict.values(minted), fn(quantity) { quantity < 0 })
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_seed = mock_output_reference(0)

fn create_tx(
  outputs: List<Output>,
  mint: Assets,
  config: GoteoConfig,
) -> Transaction {
  Transaction { ..placeholder, inputs: [mock_input(test_seed)], outputs, mint }
    |> with_settings(config)
}

fn campaign_token(quantity: Int) -> Assets {
  assets.from_asset(test_campaign_policy, campaign_id(test_seed), quantity)
}

fn run(redeemer: CampaignAction, tx: Transaction) -> Bool {
  campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    redeemer,
    test_campaign_policy,
    tx,
  )
}

fn run_create(tx: Transaction) -> Bool {
  run(Create { seed: test_seed }, tx)
}

// Alice gets 100 ADA and Bob 50 ADA: a 150 ADA budget. At 1% (100 bps) the
// fee is 1.5 ADA.
fn two_positions() -> List<Output> {
  [ada_position(test_alice, 100_000_000), ada_position(test_bob, 50_000_000)]
}

// -- fee arithmetic -------------------------------------------------------------

test required_fee_rounds_down() {
  and {
    required_fee(150_000_000, 100) == 1_500_000,
    required_fee(99, 100) == 0,
    required_fee(10_000, 1) == 1,
    required_fee(1_000, 0) == 0,
    required_fee(1_000, 10_000) == 1_000,
  }
}

test campaign_id_is_32_bytes() {
  bytearray.length(campaign_id(test_seed)) == 32
}

test campaign_id_depends_on_seed() {
  campaign_id(mock_output_reference(0)) != campaign_id(mock_output_reference(1))
}

// -- Create: happy paths --------------------------------------------------------

test create_with_ada_rewards_and_fee() {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  run_create(create_tx(outputs, campaign_token(1), live_config(100)))
}

test create_with_token_rewards_pays_fee_in_tokens() {
  // 1_000_000 + 500_000 GOTEO at 2% (200 bps): 30_000 GOTEO to the treasury.
  let outputs =
    [
      token_position(test_alice, 1_000_000),
      token_position(test_bob, 500_000),
      treasury_output(
        assets.from_lovelace(2_000_000)
          |> assets.add(test_token_policy, test_token_name, 30_000),
      ),
    ]
  run_create(create_tx(outputs, campaign_token(1), live_config(200)))
}

test create_with_zero_fee_needs_no_treasury_output() {
  run_create(create_tx(two_positions(), campaign_token(1), live_config(0)))
}

test create_with_mixed_bundle() {
  // One position vesting both ADA and tokens; bundle sorted (ADA policy "" first).
  let bundle =
    list.concat(
      ada_bundle(10_000_000),
      [
        VestedAsset {
          policy: test_token_policy,
          name: test_token_name,
          total: 400,
        },
      ],
    )
  let value =
    assets.from_lovelace(10_000_000)
      |> assets.add(test_token_policy, test_token_name, 400)
  let outputs =
    [
      position(vesting_datum(test_alice, bundle), value),
      treasury_output(
        assets.from_lovelace(1_000_000)
          |> assets.add(test_token_policy, test_token_name, 4),
      ),
    ]
  run_create(create_tx(outputs, campaign_token(1), live_config(100)))
}

// -- Create: governance -----------------------------------------------------------

test create_fails_when_paused() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  run_create(create_tx(outputs, campaign_token(1), paused_config()))
}

test create_fails_without_settings_reference() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(test_seed)],
      outputs: two_positions(),
      mint: campaign_token(1),
    }
  run_create(tx)
}

// -- Create: one-shot campaign token ----------------------------------------------

test create_fails_without_spending_seed() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  let tx =
    Transaction {
      ..create_tx(outputs, campaign_token(1), live_config(100)),
      inputs: [mock_input(mock_output_reference(1))],
    }
  run_create(tx)
}

test create_fails_with_wrong_campaign_name() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  let mint = assets.from_asset(test_campaign_policy, "not-the-id", 1)
  run_create(create_tx(outputs, mint, live_config(100)))
}

test create_fails_minting_two_tokens() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  run_create(create_tx(outputs, campaign_token(2), live_config(100)))
}

test create_fails_minting_an_extra_name() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000)), ..two_positions()]
  let mint =
    campaign_token(1) |> assets.add(test_campaign_policy, "extra", 1)
  run_create(create_tx(outputs, mint, live_config(100)))
}

// -- Create: fee --------------------------------------------------------------------

test create_fails_without_positions() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_500_000))]
  run_create(create_tx(outputs, campaign_token(1), live_config(100)))
}

test create_fails_when_fee_is_short() fail {
  let outputs = [treasury_output(assets.from_lovelace(1_499_999)), ..two_positions()]
  run_create(create_tx(outputs, campaign_token(1), live_config(100)))
}

test create_fails_when_fee_goes_to_another_key() fail {
  let outputs =
    [output_to_key(test_creator, assets.from_lovelace(1_500_000)), ..two_positions()]
  run_create(create_tx(outputs, campaign_token(1), live_config(100)))
}

test create_fails_when_token_fee_is_paid_in_ada() fail {
  let outputs =
    [
      token_position(test_alice, 1_000_000),
      treasury_output(assets.from_lovelace(50_000_000)),
    ]
  run_create(create_tx(outputs, campaign_token(1), live_config(200)))
}

// -- Create: position safety --------------------------------------------------------

fn create_with_position(p: Output) -> Bool {
  // Fee 0, so only the position checks decide.
  run_create(create_tx([p], campaign_token(1), live_config(0)))
}

test create_fails_when_start_is_not_before_end() fail {
  let datum =
    VestingDatum {
      ..vesting_datum(test_alice, ada_bundle(5_000_000)),
      start_time: 2_000,
    }
  create_with_position(position(datum, assets.from_lovelace(5_000_000)))
}

test create_fails_when_recovery_is_not_after_end() fail {
  let datum =
    VestingDatum {
      ..vesting_datum(test_alice, ada_bundle(5_000_000)),
      recovery_time: 2_000,
    }
  create_with_position(position(datum, assets.from_lovelace(5_000_000)))
}

test create_fails_when_position_is_underfunded() fail {
  create_with_position(
    position(
      vesting_datum(test_alice, ada_bundle(5_000_000)),
      assets.from_lovelace(4_999_999),
    ),
  )
}

test create_fails_with_empty_bundle() fail {
  create_with_position(
    position(vesting_datum(test_alice, []), assets.from_lovelace(5_000_000)),
  )
}

test create_fails_with_duplicate_assets_in_bundle() fail {
  let bundle = list.concat(ada_bundle(1_000_000), ada_bundle(1_000_000))
  create_with_position(
    position(vesting_datum(test_alice, bundle), assets.from_lovelace(2_000_000)),
  )
}

test create_fails_with_zero_total() fail {
  create_with_position(
    position(vesting_datum(test_alice, ada_bundle(0)), assets.from_lovelace(2_000_000)),
  )
}

test create_fails_with_datum_hash_position() fail {
  create_with_position(
    position_with_datum(
      DatumHash(#"0000000000000000000000000000000000000000000000000000000000000000"),
      assets.from_lovelace(5_000_000),
    ),
  )
}

test create_fails_with_garbage_datum() fail {
  let garbage: Data = 42
  create_with_position(
    position_with_datum(InlineDatum(garbage), assets.from_lovelace(5_000_000)),
  )
}

test create_fails_if_any_position_is_bad() fail {
  let bad =
    position(
      vesting_datum(test_bob, ada_bundle(5_000_000)),
      assets.from_lovelace(1_000_000),
    )
  run_create(
    create_tx(
      [ada_position(test_alice, 5_000_000), bad],
      campaign_token(1),
      live_config(0),
    ),
  )
}

// -- Close ------------------------------------------------------------------------

test close_burns_campaign_token() {
  let tx = Transaction { ..placeholder, mint: campaign_token(-1) }
  run(Close, tx)
}

test close_cannot_mint() fail {
  let tx = Transaction { ..placeholder, mint: campaign_token(1) }
  run(Close, tx)
}
