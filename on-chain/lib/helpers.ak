//// Test fixtures for the campaign policy. Nothing here is used by a validator.

use cardano/address.{VerificationKey}
use cardano/assets.{Assets, add, ada_asset_name, ada_policy_id, from_lovelace}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use protocol_settings.{GoteoConfig, ProtocolSettings}

/// Same shape as contracts-library's `SettingsDatum` (Constr 0 [current, next,
/// next_apply]); declared here because Aiken cannot import two modules that are
/// both named `types` (settings/types and vesting/types).
type MockSettingsDatum {
  current: Data,
  next: Option<Data>,
  next_apply: Option<Int>,
}

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

pub const test_vesting_hash =
  #"22222222222222222222222222222222222222222222222222222222"

pub const test_campaign_policy =
  #"33333333333333333333333333333333333333333333333333333333"

pub const test_treasury =
  #"44444444444444444444444444444444444444444444444444444444"

pub const test_creator =
  #"55555555555555555555555555555555555555555555555555555555"

pub const test_alice =
  #"66666666666666666666666666666666666666666666666666666666"

pub const test_bob =
  #"77777777777777777777777777777777777777777777777777777777"

pub const test_token_policy =
  #"88888888888888888888888888888888888888888888888888888888"

pub const test_token_name = "GOTEO"

/// A live protocol charging `fee_bps`, paid to `test_treasury`.
pub fn live_config(fee_bps: Int) -> GoteoConfig {
  GoteoConfig { paused: False, fee_bps, treasury: test_treasury }
}

pub fn paused_config() -> GoteoConfig {
  GoteoConfig { paused: True, fee_bps: 100, treasury: test_treasury }
}

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// A wallet UTxO owned by the campaign creator.
pub fn mock_input(output_reference: OutputReference) -> Input {
  Input {
    output_reference,
    output: Output {
      address: address.from_verification_key(test_creator),
      value: from_lovelace(500_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The Settings UTxO as a reference input: the settings NFT plus ADA, with
/// `config` as the current value.
pub fn mock_settings_input(config: GoteoConfig) -> Input {
  let current: Data = ProtocolSettings { config }
  Input {
    output_reference: mock_output_reference(9),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(
        MockSettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// A transaction carrying the Settings UTxO as a reference input.
pub fn with_settings(tx: Transaction, config: GoteoConfig) -> Transaction {
  Transaction { ..tx, reference_inputs: [mock_settings_input(config)] }
}

/// A well-formed schedule: vesting from t=1000 to t=2000, recoverable after
/// t=3000 (POSIX ms; the policy only checks the ordering).
pub fn vesting_datum(
  beneficiary: ByteArray,
  vesting: List<VestedAsset>,
) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary),
    locker: VerificationKey(test_creator),
    vesting,
    start_time: 1_000,
    end_time: 2_000,
    recovery_time: 3_000,
  }
}

pub fn ada_bundle(lovelace: Int) -> List<VestedAsset> {
  [VestedAsset { policy: ada_policy_id, name: ada_asset_name, total: lovelace }]
}

pub fn token_bundle(quantity: Int) -> List<VestedAsset> {
  [
    VestedAsset {
      policy: test_token_policy,
      name: test_token_name,
      total: quantity,
    },
  ]
}

/// An output at the vesting script carrying `datum` inline.
pub fn position(datum: VestingDatum, value: Assets) -> Output {
  let raw: Data = datum
  position_with_datum(InlineDatum(raw), value)
}

pub fn position_with_datum(datum: Datum, value: Assets) -> Output {
  Output {
    address: address.from_script(test_vesting_hash),
    value,
    datum,
    reference_script: None,
  }
}

/// A position paying `lovelace` to `beneficiary` over the default schedule.
pub fn ada_position(beneficiary: ByteArray, lovelace: Int) -> Output {
  position(
    vesting_datum(beneficiary, ada_bundle(lovelace)),
    from_lovelace(lovelace),
  )
}

/// A position paying `quantity` GOTEO tokens (plus min-ada) to `beneficiary`.
pub fn token_position(beneficiary: ByteArray, quantity: Int) -> Output {
  position(
    vesting_datum(beneficiary, token_bundle(quantity)),
    from_lovelace(1_500_000)
      |> add(test_token_policy, test_token_name, quantity),
  )
}

pub fn output_to_key(key: ByteArray, value: Assets) -> Output {
  Output {
    address: address.from_verification_key(key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn treasury_output(value: Assets) -> Output {
  output_to_key(test_treasury, value)
}
