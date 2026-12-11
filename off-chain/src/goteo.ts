import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  type Payer,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  claimParts,
  type Credential,
  lockParts,
  nftNameFromRef,
  sortVestingBundle,
  type VestedAsset,
  vestedQuantity,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type GoteoConfig,
  type GoteoProvider,
  paymentKeyHash,
  type SettingsRef,
} from "./settings.js";

// Goteo — incentive campaigns with vested rewards, on the contracts-library
// linear-vesting contract and gated by a contracts-library Settings instance.
//
//   createCampaign  ONE transaction: mint the campaign token (our policy),
//                   lock one vesting position per recipient (library
//                   `lockParts`), pay the protocol fee to the treasury.
//   positions       read the vesting UTxOs a wallet can claim or recover.
//   claim           beneficiary withdraws what has vested (library `claimParts`).
//   recover         after `recoveryTime` the creator takes back what nobody
//                   claimed (library `cancelParts`).
//
// No Node-only dependencies: a frontend can import this module.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Basis-point denominator (mirrors `bps_denominator` on chain). */
export const BPS_DENOMINATOR = 10_000n;

/**
 * How many positions fit in one creation transaction. Each position is an
 * output with an inline datum; past this the transaction risks the 16 KB size
 * limit. Larger campaigns are split into several campaigns.
 */
export const MAX_POSITIONS_PER_TX = 30;

/** Min-ada for the treasury output when the fee is only ada. */
const MIN_TREASURY_LOVELACE = 1_500_000n;
/** Min-ada for an output that also carries native tokens. */
const MIN_TOKEN_OUTPUT_LOVELACE = 2_000_000n;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Aiken prefixes titles with the module, e.g. "campaign.campaign.mint". */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled (unparameterised) code of the campaign minting policy. */
export function getCampaignValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then the off-chain one.",
    );
  }
  return findValidator(bundledBlueprint, "campaign.mint");
}

/** Hash of the contracts-library linear-vesting validator. */
export function vestingScriptHash(): string {
  const script = vestingScript();
  return resolveScriptHash(script.code, script.version);
}

// ---------------------------------------------------------------- amounts ---

/**
 * A reward or a budget, by unit: "lovelace" or policy id + hex asset name.
 * Amounts are bigint, e.g. `{ lovelace: 100_000_000n }`.
 */
export type Amounts = Record<string, bigint>;

/** Fee owed on `total` units of one asset (rounded down, like on chain). */
export function requiredFee(total: bigint, feeBps: number): bigint {
  return (total * BigInt(feeBps)) / BPS_DENOMINATOR;
}

/** Sum several amounts by unit. */
export function sumAmounts(list: Amounts[]): Amounts {
  const sum: Amounts = {};
  for (const amounts of list) {
    for (const [unit, quantity] of Object.entries(amounts)) {
      sum[unit] = (sum[unit] ?? 0n) + quantity;
    }
  }
  return sum;
}

/** The fee owed on a budget, by unit; units owing 0 are omitted. */
export function campaignFee(budget: Amounts, feeBps: number): Amounts {
  const fee: Amounts = {};
  for (const [unit, total] of Object.entries(budget)) {
    const owed = requiredFee(total, feeBps);
    if (owed > 0n) fee[unit] = owed;
  }
  return fee;
}

/** A reward as a sorted vesting bundle (ada first, then by policy/name). */
export function rewardToBundle(reward: Amounts): VestedAsset[] {
  const bundle: VestedAsset[] = [];
  for (const [unit, total] of Object.entries(reward)) {
    if (total <= 0n) throw new Error(`Reward amounts must be positive (${unit}: ${total})`);
    if (unit === "lovelace") {
      bundle.push({ policyId: "", assetName: "", total });
    } else {
      if (!/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/.test(unit)) {
        throw new Error(`Invalid asset unit "${unit}" (expected policy id + hex asset name)`);
      }
      bundle.push({ policyId: unit.slice(0, 56), assetName: unit.slice(56), total });
    }
  }
  if (bundle.length === 0) throw new Error("A reward must contain at least one asset");
  return sortVestingBundle(bundle);
}

function bundleToAmounts(bundle: VestedAsset[]): Amounts {
  const amounts: Amounts = {};
  for (const a of bundle) amounts[a.policyId === "" ? "lovelace" : a.policyId + a.assetName] = a.total;
  return amounts;
}

/**
 * The address the protocol fee is paid to: the enterprise address (no stake
 * part) of the treasury key. The policy checks the payment key only, so any
 * address of that key counts; this is the one Goteo pays to.
 */
export function treasuryAddress(treasuryKeyHash: string, networkId: number): string {
  return serializeAddressObj(pubKeyAddress(treasuryKeyHash), networkId);
}

/** The payment credential (key or script) of a bech32 address. */
export function paymentCredential(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Cannot read the payment credential of ${address}`);
}

// ----------------------------------------------------------- vesting datum ---

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeCredential(value: PlutusJson | undefined): Credential {
  const index = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((index !== 0 && index !== 1) || hash === undefined) throw new Error("Bad credential");
  return { kind: index === 0 ? "key" : "script", hash };
}

function decodeInt(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("Bad integer");
  return BigInt(value.int);
}

/**
 * Decode a contracts-library `VestingDatum` from its inline-datum CBOR:
 * `Constr 0 [beneficiary, locker, [Constr 0 [policy, name, total]], start, end, recovery]`.
 */
export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constrIndex(json) !== 0 || json.fields?.length !== 6) throw new Error("Not a VestingDatum");
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields;
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: (vesting?.list ?? []).map((entry) => {
      const [policy, name, total] = entry.fields ?? [];
      if (policy?.bytes === undefined || name?.bytes === undefined) throw new Error("Bad asset");
      return { policyId: policy.bytes, assetName: name.bytes, total: decodeInt(total) };
    }),
    startTime: Number(decodeInt(start)),
    endTime: Number(decodeInt(end)),
    recoveryTime: Number(decodeInt(recovery)),
  };
}

// --------------------------------------------------------------- positions ---

/** A reward position: a vesting UTxO and what it holds right now. */
export type Position = {
  utxo: UTxO;
  datum: VestingDatum;
  /** The original reward, by unit. */
  total: Amounts;
  /** What is still locked in this UTxO (scheduled assets only). */
  remaining: Amounts;
  /** What the beneficiary could claim at `asOf`. */
  claimable: Amounts;
  /** Share of the schedule elapsed at `asOf`, 0..1. */
  progress: number;
  /** The time (POSIX ms) the figures above were computed for. */
  asOf: number;
};

/** Read a UTxO's quantity of `unit`. */
function quantityOf(utxo: UTxO, unit: string): bigint {
  const asset = utxo.output.amount.find((a) => a.unit === unit);
  return asset ? BigInt(asset.quantity) : 0n;
}

/** Describe a vesting UTxO at time `now`. Returns null for non-vesting UTxOs. */
export function describePosition(utxo: UTxO, now: number): Position | null {
  if (!utxo.output.plutusData) return null;
  let datum: VestingDatum;
  try {
    datum = decodeVestingDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  const total = bundleToAmounts(datum.vesting);
  const remaining: Amounts = {};
  const claimable: Amounts = {};
  for (const a of datum.vesting) {
    const unit = a.policyId === "" ? "lovelace" : a.policyId + a.assetName;
    const locked = quantityOf(utxo, unit);
    const mustStay = a.total - vestedQuantity(a.total, datum.startTime, datum.endTime, now);
    // Ada also pays the UTxO's min-ada floor: never report more than was scheduled.
    const inSchedule = locked < a.total ? locked : a.total;
    remaining[unit] = inSchedule;
    claimable[unit] = inSchedule > mustStay ? inSchedule - mustStay : 0n;
  }
  const span = datum.endTime - datum.startTime;
  const progress = Math.min(1, Math.max(0, (now - datum.startTime) / span));
  return { utxo, datum, total, remaining, claimable, progress, asOf: now };
}

// ----------------------------------------------------------------- contract ---

/** One recipient of a campaign. */
export type Recipient = {
  /** Bech32 address; its payment credential becomes the beneficiary. */
  address: string;
  /** What this recipient receives over the schedule. */
  reward: Amounts;
};

/** Times are POSIX milliseconds: start < end < recovery. */
export type Schedule = {
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

export type CreateCampaignInput = {
  recipients: Recipient[];
  schedule: Schedule;
  /**
   * Fee to pay instead of the one the Settings require. Only for tests that
   * prove the policy rejects an underpaid campaign.
   */
  feeOverride?: Amounts;
};

export type CreatedCampaign = {
  built: BuiltTx;
  /** Campaign id = token name (hex) = blake2b_256 of the seed UTxO reference. */
  campaignId: string;
  /** Policy id of the campaign token (one per Settings deployment). */
  policyId: string;
  /** The protocol fee this campaign pays, by unit. */
  fee: Amounts;
  /** The total budget across all positions, by unit. */
  budget: Amounts;
};

export type GoteoContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: GoteoProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * Who pays and gets the change: a wallet (Mesh or CIP-30), or a snapshot of
   * one — `{ changeAddress, utxos }` with the CBOR a CIP-30 wallet returns —
   * when the transaction is built here and signed elsewhere (the frontend).
   */
  wallet: Payer;
  /** The Settings instance this deployment obeys. */
  settings: SettingsRef;
};

export class GoteoContract {
  private readonly provider: GoteoProvider;
  private readonly wallet: Payer;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;
  /** Parameterised campaign policy (CBOR) and its id. */
  readonly campaignScript: string;
  readonly policyId: string;
  /** Where every reward position lives (the contracts-library vesting script). */
  readonly vestingAddress: string;

  constructor(input: GoteoContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    const scripts = GoteoContract.scripts(input.settings, this.networkId);
    this.campaignScript = scripts.campaignScript;
    this.policyId = scripts.policyId;
    this.vestingAddress = scripts.vestingAddress;
  }

  /**
   * Pure derivation of the campaign policy for a Settings deployment. Safe to
   * call from a frontend to display the policy id without a wallet.
   */
  static scripts(
    settings: SettingsRef,
    networkId: number,
  ): { campaignScript: string; policyId: string; vestingAddress: string; vestingHash: string } {
    const vestingHash = vestingScriptHash();
    const campaignScript = applyParamsToScript(getCampaignValidator(), [
      settings.policyId,
      settings.tokenName,
      vestingHash,
    ]);
    return {
      campaignScript,
      policyId: resolveScriptHash(campaignScript, LANGUAGE_VERSION),
      vestingAddress: vestingScriptAddress(networkId),
      vestingHash,
    };
  }

  /** The Settings UTxO and the configuration it holds. */
  async config(): Promise<{ utxo: UTxO; config: GoteoConfig }> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just -f off-chain/Justfile settings-init`).",
      );
    }
    return { utxo, config: decodeSettings(utxo.output.plutusData!).state.config };
  }

  /**
   * Build the transaction that creates a campaign: mints its token, locks one
   * vesting position per recipient (the wallet's key is the locker, so it can
   * recover unclaimed rewards after `recoveryTime`) and pays the protocol fee.
   * Returns the built, UNSIGNED transaction: `await built.sign()` then
   * `await built.submit()`.
   */
  createCampaign = async (input: CreateCampaignInput): Promise<CreatedCampaign> => {
    const { recipients, schedule } = input;
    if (recipients.length === 0) throw new Error("A campaign needs at least one recipient");
    if (recipients.length > MAX_POSITIONS_PER_TX) {
      throw new Error(
        `At most ${MAX_POSITIONS_PER_TX} recipients per transaction (got ${recipients.length}); split the campaign`,
      );
    }
    if (!(schedule.startTime < schedule.endTime && schedule.endTime < schedule.recoveryTime)) {
      throw new Error("Invalid schedule: require startTime < endTime < recoveryTime");
    }

    const { utxo: settingsUtxo, config } = await this.config();
    if (config.paused) throw new Error("The protocol is paused: no new campaigns for now");

    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const locker: Credential = { kind: "key", hash: paymentKeyHash(changeAddress) };

    const campaignId = nftNameFromRef({ txHash: seed.txHash, outputIndex: seed.outputIndex });
    const campaignUnit = this.policyId + campaignId;

    // One vesting position per recipient, built by the library (which also
    // refuses malformed schedules and bundles off-chain).
    const positions = recipients.map((r) =>
      lockParts({
        datum: {
          beneficiary: paymentCredential(r.address),
          locker,
          vesting: rewardToBundle(r.reward),
          ...schedule,
        },
        networkId: this.networkId,
      }),
    );

    const budget = sumAmounts(recipients.map((r) => r.reward));
    const fee = input.feeOverride ?? campaignFee(budget, config.feeBps);
    const feeHasTokens = Object.keys(fee).some((u) => u !== "lovelace");
    const treasuryParts =
      Object.keys(fee).length === 0
        ? []
        : [
            output({
              address: treasuryAddress(config.treasury, this.networkId),
              value: {
                ...fee,
                lovelace: maxBigInt(
                  fee.lovelace ?? 0n,
                  feeHasTokens ? MIN_TOKEN_OUTPUT_LOVELACE : MIN_TREASURY_LOVELACE,
                ),
              },
              label: "treasury",
            }),
          ];

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: this.campaignScript, version: LANGUAGE_VERSION },
          // Create { seed: OutputReference { transaction_id, output_index } }
          redeemer: { data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]) },
          assets: { [campaignId]: 1n },
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        ...positions,
        ...treasuryParts,
        // The campaign token goes back to the creator as a receipt.
        output({
          address: changeAddress,
          value: { lovelace: MIN_TOKEN_OUTPUT_LOVELACE, [campaignUnit]: 1n },
          label: "campaignToken",
        }),
      ],
      { payer: this.wallet },
    );
    return { built, campaignId, policyId: this.policyId, fee, budget };
  };

  /** Burn a campaign token the wallet holds (redeemer `Close`). */
  closeCampaign = async (campaignId: string): Promise<BuiltTx> => {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const unit = this.policyId + campaignId;
    const [holder] = await this.provider.fetchAddressUTxOs(changeAddress, unit);
    if (holder === undefined) throw new Error(`The wallet does not hold campaign token ${campaignId}`);
    return this.builder.build(
      [
        spend.pubKey({ utxo: holder, label: "campaignToken" }),
        mint.plutus({
          script: { code: this.campaignScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          assets: { [campaignId]: -1n },
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** The chain's current time (POSIX ms). */
  now = async (): Promise<number> => chainTime(this.provider);

  /**
   * Reward positions at the vesting script, described at the chain's current
   * time. Filter by beneficiary and/or locker (creator) address.
   */
  positions = async (filter: { beneficiary?: string; locker?: string } = {}): Promise<Position[]> => {
    const now = await this.now();
    const beneficiary = filter.beneficiary ? paymentCredential(filter.beneficiary).hash : null;
    const locker = filter.locker ? paymentCredential(filter.locker).hash : null;
    const utxos = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    return utxos
      .map((u) => describePosition(u, now))
      .filter((p): p is Position => p !== null)
      .filter((p) => beneficiary === null || p.datum.beneficiary.hash === beneficiary)
      .filter((p) => locker === null || p.datum.locker.hash === locker);
  };

  /**
   * The live positions of a campaign, given its creation tx hash. A claim
   * re-creates the position with the same datum (the library requires it), so
   * matching datums follows each position through partial claims.
   */
  campaignPositions = async (createTxHash: string): Promise<Position[]> => {
    const created = await this.provider.fetchUTxOs(createTxHash);
    const datums = new Set(
      created
        .filter((u) => u.output.address === this.vestingAddress && u.output.plutusData)
        .map((u) => u.output.plutusData!),
    );
    const now = await this.now();
    const live = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    return live
      .filter((u) => u.output.plutusData !== undefined && datums.has(u.output.plutusData))
      .map((u) => describePosition(u, now))
      .filter((p): p is Position => p !== null);
  };

  /** The unspent position at `txHash#outputIndex`, if any. */
  positionAt = async (txHash: string, outputIndex: number): Promise<UTxO | undefined> => {
    const live = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    return live.find((u) => u.input.txHash === txHash && u.input.outputIndex === outputIndex);
  };

  /**
   * Build the claim of everything vested so far in `position`. The wallet must
   * be the beneficiary's (its key signs). The claimed assets go to its change.
   */
  claim = async (position: UTxO): Promise<BuiltTx> => {
    const datum = decodeVestingDatum(position.output.plutusData!);
    const validFrom = await this.now();
    if (validFrom <= datum.startTime) {
      throw new Error(`Nothing has vested yet (vesting starts ${new Date(datum.startTime).toISOString()})`);
    }
    return this.builder.build(claimParts({ vestingUtxo: position, datum, validFrom }), {
      payer: this.wallet,
    });
  };

  /**
   * Build the recovery of an unclaimed position after its `recoveryTime`. The
   * wallet must be the locker's (the campaign creator).
   */
  recover = async (position: UTxO): Promise<BuiltTx> => {
    const datum = decodeVestingDatum(position.output.plutusData!);
    const validFrom = await this.now();
    if (validFrom <= datum.recoveryTime) {
      throw new Error(`Too early: recovery opens ${new Date(datum.recoveryTime).toISOString()}`);
    }
    return this.builder.build(cancelParts({ vestingUtxo: position, datum, validFrom }), {
      payer: this.wallet,
    });
  };
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
