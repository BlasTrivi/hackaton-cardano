use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  live_config, mock_input, mock_output_reference, output_to_key, paused_config,
  test_creator, test_settings_policy, test_settings_token_name, test_treasury,
  with_settings,
}
use pools.{PoolDatum, empty_bitmap}
use protocol_settings.{GoteoConfig}

// Goteo pool campaigns — the scalable mode.
//
// Mints the campaign token of a POOL campaign and validates the pool at birth:
// in ONE transaction the creator spends a seed UTxO, mints exactly one token
// named blake2b_256(serialise(seed)), sends it with the whole budget to the
// pool validator with a fresh PoolDatum (nothing claimed yet, a sane
// schedule), and pays the protocol fee on that budget to the treasury of the
// Settings instance this policy is bound to. From then on recipients claim
// through the pool validator (validators/pool.ak), one Merkle proof each.
//
// The direct mode (one position per recipient, up to ~30 per transaction)
// stays in validators/campaign.ak, unchanged.

pub const bps_denominator = 10_000

pub type PoolCampaignAction {
  CreatePool { seed: OutputReference }
  /// Burn pool campaign tokens. Minting is refused.
  ClosePool
}

pub fn pool_campaign_id(seed: OutputReference) -> ByteArray {
  blake2b_256(cbor.serialise(seed))
}

validator pool_campaign(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  pool_hash: ScriptHash,
) {
  mint(redeemer: PoolCampaignAction, policy_id: PolicyId, tx: Transaction) {
    let minted = assets.tokens(tx.mint, policy_id)
    when redeemer is {
      CreatePool { seed } -> {
        let config: GoteoConfig =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !config.paused
        expect
          list.any(tx.inputs, fn(input) { input.output_reference == seed })
        expect [Pair(name, quantity)] = dict.to_pairs(minted)
        expect name == pool_campaign_id(seed)
        expect quantity == 1
        // Exactly one pool is created, and it carries the campaign token.
        expect [pool_output] =
          list.filter(
            tx.outputs,
            fn(output) {
              output.address.payment_credential == Script(pool_hash)
            },
          )
        expect assets.quantity_of(pool_output.value, policy_id, name) == 1
        expect None = pool_output.reference_script
        expect InlineDatum(raw) = pool_output.datum
        expect pool: PoolDatum = raw
        expect pool.size > 0
        expect bytearray.length(pool.root) == 32
        expect pool.claimed == empty_bitmap(pool.size)
        expect pool.start_time < pool.end_time
        expect pool.end_time < pool.recovery_time
        // The budget is what the pool holds of the reward asset.
        let budget =
          assets.quantity_of(pool_output.value, pool.reward_policy, pool.reward_name)
        expect budget > 0
        // The fee, in the reward asset, to the treasury key.
        let paid =
          list.foldl(
            tx.outputs,
            0,
            fn(output, acc) {
              if output.address.payment_credential == VerificationKey(
                config.treasury,
              ) {
                acc + assets.quantity_of(
                  output.value,
                  pool.reward_policy,
                  pool.reward_name,
                )
              } else {
                acc
              }
            },
          )
        paid >= budget * config.fee_bps / bps_denominator
      }
      ClosePool -> list.all(dict.values(minted), fn(q) { q < 0 })
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const pool_policy = #"abababababababababababababababababababababababababababab"

const test_pool_hash = #"99999999999999999999999999999999999999999999999999999999"

const seed = mock_output_reference(0)

fn token(quantity: Int) -> Assets {
  assets.from_asset(pool_policy, pool_campaign_id(seed), quantity)
}

fn datum(size: Int) -> PoolDatum {
  PoolDatum {
    root: #"0000000000000000000000000000000000000000000000000000000000000000",
    size,
    claimed: empty_bitmap(size),
    reward_policy: assets.ada_policy_id,
    reward_name: assets.ada_asset_name,
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
    locker: test_creator,
  }
}

fn pool_out(d: PoolDatum, value: Assets) -> Output {
  Output {
    address: address.from_script(test_pool_hash),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

// A 1 000 ADA pool for 300 recipients, 1% fee = 10 ADA.
fn good_pool() -> Output {
  pool_out(
    datum(300),
    assets.from_lovelace(1_000_000_000) |> assets.merge(token(1)),
  )
}

fn fee(lovelace: Int) -> Output {
  output_to_key(test_treasury, assets.from_lovelace(lovelace))
}

fn create(outputs: List<Output>, mint: Assets, config: GoteoConfig) -> Bool {
  let tx =
    Transaction { ..placeholder, inputs: [mock_input(seed)], outputs, mint }
      |> with_settings(config)
  pool_campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_pool_hash,
    CreatePool { seed },
    pool_policy,
    tx,
  )
}

test create_pool() {
  create([good_pool(), fee(10_000_000)], token(1), live_config(100))
}

test create_pool_fails_when_fee_is_short() {
  !create([good_pool(), fee(9_999_999)], token(1), live_config(100))
}

test create_pool_fails_when_paused() fail {
  create([good_pool(), fee(10_000_000)], token(1), paused_config())
}

test create_pool_fails_without_token_in_pool() fail {
  let pool = pool_out(datum(300), assets.from_lovelace(1_000_000_000))
  create(
    [pool, output_to_key(test_creator, token(1)), fee(10_000_000)],
    token(1),
    live_config(100),
  )
}

test create_pool_fails_with_claims_already_marked() fail {
  let d = PoolDatum { ..datum(300), claimed: #"80" }
  let pool =
    pool_out(d, assets.from_lovelace(1_000_000_000) |> assets.merge(token(1)))
  create([pool, fee(10_000_000)], token(1), live_config(100))
}

test create_pool_fails_with_bad_schedule() fail {
  let d = PoolDatum { ..datum(300), recovery_time: 2_000 }
  let pool =
    pool_out(d, assets.from_lovelace(1_000_000_000) |> assets.merge(token(1)))
  create([pool, fee(10_000_000)], token(1), live_config(100))
}

test create_pool_fails_with_two_pools() fail {
  create([good_pool(), good_pool(), fee(20_000_000)], token(1), live_config(100))
}

test create_pool_fails_without_seed() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(5))],
      outputs: [good_pool(), fee(10_000_000)],
      mint: token(1),
    }
      |> with_settings(live_config(100))
  pool_campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_pool_hash,
    CreatePool { seed },
    pool_policy,
    tx,
  )
}

test close_pool_burns() {
  let tx = Transaction { ..placeholder, mint: token(-1) }
  pool_campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_pool_hash,
    ClosePool,
    pool_policy,
    tx,
  )
}
