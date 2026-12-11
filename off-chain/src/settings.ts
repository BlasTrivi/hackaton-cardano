import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// Goteo's protocol configuration lives in a contracts-library Settings
// instance (beta): `ProtocolSettings { config: GoteoConfig }`, read by the
// campaign minting policy as a reference input. Changing it takes two
// transactions: `propose` writes the new value as pending, and `apply` makes
// it current once `applyDelay` ms have passed since the proposal's validity
// window closed. That delay is a public timelock: campaign creators can see a
// fee change coming before it takes effect.
//
// This module has no Node-only dependencies, so a frontend can import it.

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type GoteoProvider = IFetcher & ISubmitter;

/** Largest admissible fee: 10 000 basis points = 100 %. */
export const MAX_FEE_BPS = 10_000;

/** What the protocol owner governs. Mirrors `GoteoConfig` on chain. */
export type GoteoConfig = {
  /** While true, no new campaign can be created (existing positions still work). */
  paused: boolean;
  /** Protocol fee in basis points of every asset in a campaign budget. */
  feeBps: number;
  /** Payment key hash (56 hex chars) that receives the fee. */
  treasury: string;
};

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); campaigns are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/**
 * The Settings instance a campaign policy obeys: the settings NFT (policy id +
 * hex token name) and the address of the UTxO holding it.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The current configuration and any pending proposal. */
export type SettingsState = {
  config: GoteoConfig;
  pending: { config: GoteoConfig; applyAfter: number } | null;
};

/** Throws unless `config` is admissible on chain. */
export function assertValidConfig(config: GoteoConfig): void {
  if (!Number.isSafeInteger(config.feeBps) || config.feeBps < 0 || config.feeBps > MAX_FEE_BPS) {
    throw new Error(`Invalid fee: ${config.feeBps} bps (expected an integer 0..${MAX_FEE_BPS})`);
  }
  if (!/^[0-9a-f]{56}$/.test(config.treasury)) {
    throw new Error(`Invalid treasury key hash: ${config.treasury} (expected 56 lowercase hex chars)`);
  }
}

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the campaign policy reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { config: GoteoConfig { paused, fee_bps, treasury } }` as
 * Plutus data: `Constr 0 [Constr 0 [Bool, Int, ByteArray]]`, where `False` is
 * `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsData(config: GoteoConfig): Data {
  assertValidConfig(config);
  return mConStr0([
    mConStr0([config.paused ? mConStr1([]) : mConStr0([]), config.feeBps, config.treasury]),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

const NOT_A_RECORD = "Settings value is not a Goteo ProtocolSettings record";

/** Decode `ProtocolSettings { config }` from its Plutus JSON. */
export function decodeConfig(value: PlutusJson | undefined): GoteoConfig {
  if (constrIndex(value) !== 0 || value?.fields?.length !== 1) throw new Error(NOT_A_RECORD);
  const inner = value.fields[0];
  if (constrIndex(inner) !== 0 || inner?.fields?.length !== 3) throw new Error(NOT_A_RECORD);
  const [pausedJson, feeJson, treasuryJson] = inner.fields;
  const flag = constrIndex(pausedJson);
  if ((flag !== 0 && flag !== 1) || feeJson?.int === undefined || treasuryJson?.bytes === undefined) {
    throw new Error(NOT_A_RECORD);
  }
  return { paused: flag === 1, feeBps: Number(feeJson.int), treasury: treasuryJson.bytes };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(datumCbor: string): {
  state: SettingsState;
  datum: SettingsDatum;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const config = decodeConfig(current);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { config: decodeConfig(nextValue), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { config, pending },
    datum: {
      current: protocolSettingsData(config),
      next: pending ? protocolSettingsData(pending.config) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** The payment key hash behind an address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`Address ${address} has no payment key`);
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `GoteoProvider`).
   */
  provider: GoteoProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `config`. Returns the built, UNSIGNED transaction
 * (`await built.sign()` then `await built.submit()`) and the deployment to
 * persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & { config: GoteoConfig; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: protocolSettingsData(input.config), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.ref = settingsRefFor(input.deployment, networkConfig(input.network).networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just -f off-chain/Justfile settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!) };
  }

  /** The current configuration and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `config`, valid from `now` (default:
   * the chain's). Returns the built, UNSIGNED transaction and the earliest time
   * (POSIX ms) it can be applied.
   */
  async propose(
    config: GoteoConfig,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(config),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
