use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// Goteo's protocol-wide configuration lives in a contracts-library Settings
// UTxO. This module only *reads* it. The Settings validator itself is not
// compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to launch it and to change it (propose, then apply after the delay):
//
//   just -f off-chain/Justfile settings-init <fee_bps> <treasury_key_hash>
//   just -f off-chain/Justfile set-fee <fee_bps>
//   just -f off-chain/Justfile pause | unpause
//
// The campaign policy is bound to one Settings deployment through its
// parameters (`settings_policy`, `settings_token_name`), so nobody can point it
// at a Settings UTxO they control.

/// Largest admissible fee: 10_000 basis points = 100% of a campaign budget.
pub const max_fee_bps = 10_000

/// What the protocol owner governs.
pub type GoteoConfig {
  /// While `True`, no new campaign can be created. Positions that already
  /// exist are plain contracts-library vesting UTxOs: claims and recoveries
  /// keep working, so pausing never traps a beneficiary's funds.
  paused: Bool,
  /// Protocol fee, in basis points of every asset in a campaign's budget.
  fee_bps: Int,
  /// Payment key hash that must receive the fee.
  treasury: VerificationKeyHash,
}

/// The value stored in the Settings datum's `current` field. A single-field
/// record encodes as `Constr(0, [_])`, the shape the library's
/// `settings_typed` validator requires, so the configuration is nested.
pub type ProtocolSettings {
  config: GoteoConfig,
}

/// Read the configuration from the transaction's reference input that holds
/// the settings NFT. Fails if that reference input is missing or malformed, or
/// if the fee is out of range. `settings_policy` and `settings_token_name` must
/// come from validator parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> GoteoConfig {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  let config = settings.config
  expect config.fee_bps >= 0
  expect config.fee_bps <= max_fee_bps
  config
}
