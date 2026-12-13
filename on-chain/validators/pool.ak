use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use pools.{
  Claim, Left, PoolAction, PoolDatum, ProofStep, Recover, Right, empty_bitmap,
  is_claimed, leaf_hash, node_hash, root_from, set_claimed,
}

// Goteo pool — scalable self-claims.
//
// A pool UTxO holds a campaign's whole budget, its campaign token (minted by
// the `pool_campaign` policy, which also validated the pool at creation and
// collected the protocol fee) and a `PoolDatum` with the Merkle root of the
// allocation list. Recipients claim one by one:
//
//   Claim  — proves (index, beneficiary, amount) is in the tree and unclaimed;
//            the pool continues with the same datum (that bit set) and the
//            same value minus `amount`; and a contracts-library vesting
//            position for the beneficiary, on the pool's schedule, receives
//            `amount`. Funds can only flow into that position.
//   Recover — after `recovery_time`, the creator takes back the rest.
//
// The protocol only signs ONE transaction for a campaign of any size; each
// recipient pays for their own claim.

validator pool(vesting_hash: ScriptHash) {
  spend(
    datum: Option<PoolDatum>,
    redeemer: PoolAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(pd) = datum
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    let own_address = own_input.output.address
    // One pool input per transaction: no output can satisfy two claims.
    expect [_] =
      list.filter(
        tx.inputs,
        fn(input) {
          input.output.address.payment_credential == own_address.payment_credential
        },
      )
    when redeemer is {
      Claim { index, beneficiary, amount, proof } -> {
        expect index >= 0
        expect index < pd.size
        expect amount > 0
        expect !is_claimed(pd.claimed, index)
        expect root_from(leaf_hash(index, beneficiary, amount), proof) == pd.root
        // The pool continues: same address, same datum with the bit set, same
        // value minus the claimed amount (its campaign token included).
        expect [continuing] =
          list.filter(tx.outputs, fn(output) { output.address == own_address })
        expect InlineDatum(raw) = continuing.datum
        expect next: PoolDatum = raw
        expect next == PoolDatum { ..pd, claimed: set_claimed(pd.claimed, index) }
        expect None = continuing.reference_script
        let expected =
          assets.add(
            own_input.output.value,
            pd.reward_policy,
            pd.reward_name,
            -amount,
          )
        expect
          assets.without_lovelace(continuing.value) == assets.without_lovelace(
            expected,
          )
        expect assets.lovelace_of(continuing.value) >= assets.lovelace_of(expected)
        // The claimed amount lands in the beneficiary's vesting position.
        let position: Data =
          VestingDatum {
            beneficiary: VerificationKey(beneficiary),
            locker: VerificationKey(pd.locker),
            vesting: [
              VestedAsset {
                policy: pd.reward_policy,
                name: pd.reward_name,
                total: amount,
              },
            ],
            start_time: pd.start_time,
            end_time: pd.end_time,
            recovery_time: pd.recovery_time,
          }
        list.any(
          tx.outputs,
          fn(output) {
            and {
              output.address.payment_credential == Script(vesting_hash),
              output.datum == InlineDatum(position),
              assets.quantity_of(
                output.value,
                pd.reward_policy,
                pd.reward_name,
              ) >= amount,
              output.reference_script == None,
            }
          },
        )
      }
      Recover -> and {
          list.has(tx.extra_signatories, pd.locker),
          interval.is_entirely_after(tx.validity_range, pd.recovery_time),
        }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const test_pool_hash = #"99999999999999999999999999999999999999999999999999999999"

const test_vesting = #"22222222222222222222222222222222222222222222222222222222"

const creator = #"55555555555555555555555555555555555555555555555555555555"

const alice = #"66666666666666666666666666666666666666666666666666666666"

const bob = #"77777777777777777777777777777777777777777777777777777777"

const carol = #"88888888888888888888888888888888888888888888888888888888"

const dave = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const campaign_policy = #"33333333333333333333333333333333333333333333333333333333"

const campaign_name = #"c0ffee"

const pool_ref =
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: 0,
  }

// Alice 100 ADA, Bob 50 ADA, Carol 30 ADA, Dave 20 ADA: a 200 ADA pool.
fn leaves() -> List<ByteArray> {
  [
    leaf_hash(0, alice, 100_000_000),
    leaf_hash(1, bob, 50_000_000),
    leaf_hash(2, carol, 30_000_000),
    leaf_hash(3, dave, 20_000_000),
  ]
}

fn root() -> ByteArray {
  expect [l0, l1, l2, l3] = leaves()
  node_hash(node_hash(l0, l1), node_hash(l2, l3))
}

// Proof for Bob (index 1).
fn bob_proof() -> List<ProofStep> {
  expect [l0, _, l2, l3] = leaves()
  [Left(l0), Right(node_hash(l2, l3))]
}

fn pool_datum(claimed: ByteArray) -> PoolDatum {
  PoolDatum {
    root: root(),
    size: 4,
    claimed,
    reward_policy: assets.ada_policy_id,
    reward_name: assets.ada_asset_name,
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
    locker: creator,
  }
}

fn pool_value(lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(campaign_policy, campaign_name, 1)
}

fn pool_output(datum: PoolDatum, value: Assets) -> Output {
  Output {
    address: address.from_script(test_pool_hash),
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn pool_input() -> Input {
  Input {
    output_reference: pool_ref,
    output: pool_output(pool_datum(empty_bitmap(4)), pool_value(200_000_000)),
  }
}

fn position_for(
  beneficiary: VerificationKeyHash,
  amount: Int,
  start: Int,
) -> Output {
  let datum: Data =
    VestingDatum {
      beneficiary: VerificationKey(beneficiary),
      locker: VerificationKey(creator),
      vesting: [
        VestedAsset {
          policy: assets.ada_policy_id,
          name: assets.ada_asset_name,
          total: amount,
        },
      ],
      start_time: start,
      end_time: 2_000,
      recovery_time: 3_000,
    }
  Output {
    address: address.from_script(test_vesting),
    value: assets.from_lovelace(amount),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn claim_tx(outputs: List<Output>) -> Transaction {
  Transaction { ..placeholder, inputs: [pool_input()], outputs }
}

fn good_outputs() -> List<Output> {
  [
    pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(150_000_000)),
    position_for(bob, 50_000_000, 1_000),
  ]
}

fn bob_claims(tx: Transaction) -> Bool {
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Claim { index: 1, beneficiary: bob, amount: 50_000_000, proof: bob_proof() },
    pool_ref,
    tx,
  )
}

test claim_into_vesting_position() {
  bob_claims(claim_tx(good_outputs()))
}

test claim_by_a_relayer_needs_no_signature() {
  // Nobody signs: the funds can only reach Bob's position anyway.
  let tx = Transaction { ..claim_tx(good_outputs()), extra_signatories: [] }
  bob_claims(tx)
}

test claim_with_extra_ada_in_pool_is_fine() {
  let outputs =
    [
      pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(151_000_000)),
      position_for(bob, 50_000_000, 1_000),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_with_wrong_amount() fail {
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Claim { index: 1, beneficiary: bob, amount: 60_000_000, proof: bob_proof() },
    pool_ref,
    claim_tx(
      [
        pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(140_000_000)),
        position_for(bob, 60_000_000, 1_000),
      ],
    ),
  )
}

test claim_fails_for_someone_else() fail {
  // Carol tries to use Bob's allocation and proof.
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Claim { index: 1, beneficiary: carol, amount: 50_000_000, proof: bob_proof() },
    pool_ref,
    claim_tx(
      [
        pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(150_000_000)),
        position_for(carol, 50_000_000, 1_000),
      ],
    ),
  )
}

test claim_fails_with_wrong_index() fail {
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Claim { index: 0, beneficiary: bob, amount: 50_000_000, proof: bob_proof() },
    pool_ref,
    claim_tx(
      [
        pool_output(pool_datum(set_claimed(empty_bitmap(4), 0)), pool_value(150_000_000)),
        position_for(bob, 50_000_000, 1_000),
      ],
    ),
  )
}

test claim_fails_when_already_claimed() fail {
  let claimed = set_claimed(empty_bitmap(4), 1)
  pool.spend(
    test_vesting,
    Some(pool_datum(claimed)),
    Claim { index: 1, beneficiary: bob, amount: 50_000_000, proof: bob_proof() },
    pool_ref,
    claim_tx(
      [
        pool_output(pool_datum(claimed), pool_value(100_000_000)),
        position_for(bob, 50_000_000, 1_000),
      ],
    ),
  )
}

test claim_fails_out_of_range() fail {
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Claim { index: 4, beneficiary: bob, amount: 50_000_000, proof: bob_proof() },
    pool_ref,
    claim_tx(good_outputs()),
  )
}

test claim_fails_if_bit_not_recorded() fail {
  let outputs =
    [
      pool_output(pool_datum(empty_bitmap(4)), pool_value(150_000_000)),
      position_for(bob, 50_000_000, 1_000),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_if_datum_changed() fail {
  let tampered =
    PoolDatum { ..pool_datum(set_claimed(empty_bitmap(4), 1)), locker: bob }
  let outputs =
    [
      pool_output(tampered, pool_value(150_000_000)),
      position_for(bob, 50_000_000, 1_000),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_if_pool_loses_more() fail {
  let outputs =
    [
      pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(149_999_999)),
      position_for(bob, 50_000_000, 1_000),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_if_campaign_token_leaves() fail {
  let outputs =
    [
      pool_output(
        pool_datum(set_claimed(empty_bitmap(4), 1)),
        assets.from_lovelace(150_000_000),
      ),
      position_for(bob, 50_000_000, 1_000),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_without_pool_continuation() fail {
  bob_claims(claim_tx([position_for(bob, 50_000_000, 1_000)]))
}

test claim_fails_without_position() fail {
  let outputs =
    [
      pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(150_000_000)),
      Output {
        address: address.from_verification_key(bob),
        value: assets.from_lovelace(50_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_with_a_different_schedule() fail {
  // A position that vests from t=0 would release funds early.
  let outputs =
    [
      pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(150_000_000)),
      position_for(bob, 50_000_000, 0),
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_with_underfunded_position() fail {
  let short =
    Output { ..position_for(bob, 50_000_000, 1_000), value: assets.from_lovelace(49_999_999) }
  let outputs =
    [
      pool_output(pool_datum(set_claimed(empty_bitmap(4), 1)), pool_value(150_000_000)),
      short,
    ]
  bob_claims(claim_tx(outputs))
}

test claim_fails_with_two_pools_in_one_tx() fail {
  let other =
    Input {
      output_reference: OutputReference { ..pool_ref, output_index: 1 },
      output: pool_output(pool_datum(empty_bitmap(4)), pool_value(200_000_000)),
    }
  let tx = Transaction { ..claim_tx(good_outputs()), inputs: [pool_input(), other] }
  bob_claims(tx)
}

fn recover_tx(signers: List<VerificationKeyHash>, from: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [pool_input()],
    extra_signatories: signers,
    validity_range: interval.after(from),
  }
}

fn recover(tx: Transaction) -> Bool {
  pool.spend(
    test_vesting,
    Some(pool_datum(empty_bitmap(4))),
    Recover,
    pool_ref,
    tx,
  )
}

test recover_after_recovery_time() {
  recover(recover_tx([creator], 3_001))
}

test recover_fails_before_recovery_time() {
  !recover(recover_tx([creator], 2_999))
}

test recover_fails_without_creator_signature() {
  !recover(recover_tx([bob], 3_001))
}

test address_type_is_used() {
  // Keeps the Address import meaningful for readers: pools live at a script.
  let a: Address = address.from_script(test_pool_hash)
  a.payment_credential == Script(test_pool_hash)
}
