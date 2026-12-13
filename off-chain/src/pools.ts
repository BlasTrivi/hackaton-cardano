import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  type Payer,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  spend,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { lockParts, nftNameFromRef } from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  type Amounts,
  findValidator,
  LANGUAGE_VERSION,
  paymentCredential,
  requiredFee,
  type Schedule,
  treasuryAddress,
  vestingScriptHash,
} from "./goteo.js";
import {
  type Allocation,
  type AllocationTree,
  buildTree,
  claimedCount,
  emptyBitmap,
  isClaimed,
  type ProofStep,
  setClaimed,
} from "./merkle.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type GoteoProvider,
  paymentKeyHash,
  type SettingsRef,
} from "./settings.js";

// Goteo POOLS — the scalable mode. One transaction from the creator funds a
// pool UTxO with the whole budget and the Merkle root of the allocation list;
// each recipient then self-claims straight into a contracts-library vesting
// position, with a Merkle proof. See on-chain/validators/pool.ak.
//
// The allocation list itself is public data the creator publishes (here: a
// JSON file per pool, see `PoolRecord`); the chain only stores its root.

/** Min-ada kept in the pool UTxO next to the campaign token and the budget. */
const POOL_MIN_LOVELACE = 2_000_000n;
const MIN_TREASURY_LOVELACE = 1_500_000n;
const MIN_TOKEN_OUTPUT_LOVELACE = 2_000_000n;

/** The pool's datum, decoded. Mirrors `PoolDatum` on chain. */
export type PoolState = {
  root: string;
  size: number;
  claimed: string;
  /** "lovelace" or policy id + hex name. */
  unit: string;
  startTime: number;
  endTime: number;
  recoveryTime: number;
  locker: string;
};

/** A live pool on chain. */
export type Pool = {
  utxo: UTxO;
  campaignId: string;
  state: PoolState;
  /** What is left in the pool of the reward asset (min-ada excluded for ada). */
  remaining: bigint;
  claimedCount: number;
};

/**
 * What the creator publishes so recipients can claim: the allocation list
 * (with each recipient's address, for display) and the pool's parameters.
 */
export type PoolRecord = {
  campaignId: string;
  createTx: string;
  unit: string;
  schedule: Schedule;
  root: string;
  allocations: { index: number; address: string; beneficiary: string; amount: string }[];
};

function unitParts(unit: string): { policy: string; name: string } {
  return unit === "lovelace" ? { policy: "", name: "" } : { policy: unit.slice(0, 56), name: unit.slice(56) };
}

export function poolDatumData(s: PoolState): Data {
  const { policy, name } = unitParts(s.unit);
  return mConStr0([s.root, s.size, s.claimed, policy, name, s.startTime, s.endTime, s.recoveryTime, s.locker]);
}

type PlutusJson = { constructor?: number | bigint; fields?: PlutusJson[]; int?: number | bigint; bytes?: string };

export function decodePoolDatum(cbor: string): PoolState {
  const json = deserializeDatum<PlutusJson>(cbor);
  const f = json.fields ?? [];
  const bytes = (i: number) => {
    const b = f[i]?.bytes;
    if (b === undefined) throw new Error("Not a PoolDatum");
    return b;
  };
  const int = (i: number) => {
    const n = f[i]?.int;
    if (n === undefined) throw new Error("Not a PoolDatum");
    return Number(n);
  };
  if (f.length !== 9) throw new Error("Not a PoolDatum");
  const policy = bytes(3);
  return {
    root: bytes(0),
    size: int(1),
    claimed: bytes(2),
    unit: policy === "" ? "lovelace" : policy + bytes(4),
    startTime: int(5),
    endTime: int(6),
    recoveryTime: int(7),
    locker: bytes(8),
  };
}

function proofData(proof: ProofStep[]): Data[] {
  return proof.map((s) => (s.side === "left" ? mConStr0([s.sibling]) : mConStr1([s.sibling])));
}

/** Allocations from (address, amount) pairs, in order. */
export function allocationsFor(recipients: { address: string; amount: bigint }[]): Allocation[] {
  return recipients.map((r, index) => {
    const credential = paymentCredential(r.address);
    if (credential.kind !== "key") throw new Error(`Pool recipients need a key address (${r.address})`);
    return { index, beneficiary: credential.hash, amount: r.amount };
  });
}

export type GoteoPoolsInput = {
  provider: GoteoProvider;
  network: NetworkInput;
  /** Who pays, signs and gets the change (a wallet or a snapshot of one). */
  wallet: Payer;
  settings: SettingsRef;
};

export class GoteoPools {
  private readonly provider: GoteoProvider;
  private readonly wallet: Payer;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;
  readonly poolScript: string;
  readonly poolHash: string;
  readonly poolAddress: string;
  readonly policyScript: string;
  readonly policyId: string;

  constructor(input: GoteoPoolsInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    const s = GoteoPools.scripts(input.settings, this.networkId);
    this.poolScript = s.poolScript;
    this.poolHash = s.poolHash;
    this.poolAddress = s.poolAddress;
    this.policyScript = s.policyScript;
    this.policyId = s.policyId;
  }

  /** Pure derivation of the pool validator and the pool-campaign policy. */
  static scripts(settings: SettingsRef, networkId: number) {
    if (bundledBlueprint === null) throw new Error("No blueprint bundled; build on-chain first.");
    const poolScript = applyParamsToScript(findValidator(bundledBlueprint, "pool.spend"), [vestingScriptHash()]);
    const poolHash = resolveScriptHash(poolScript, LANGUAGE_VERSION);
    const policyScript = applyParamsToScript(findValidator(bundledBlueprint, "pool_campaign.mint"), [
      settings.policyId,
      settings.tokenName,
      poolHash,
    ]);
    return {
      poolScript,
      poolHash,
      poolAddress: serializeAddressObj(scriptAddress(poolHash), networkId),
      policyScript,
      policyId: resolveScriptHash(policyScript, LANGUAGE_VERSION),
    };
  }

  /**
   * Build the creation of a pool campaign: mint its token, lock the whole
   * budget + the token in the pool with the Merkle root, pay the fee.
   * Returns the UNSIGNED transaction and the record to publish.
   */
  createPool = async (input: {
    recipients: { address: string; amount: bigint }[];
    unit: string;
    schedule: Schedule;
    /** Only for tests that prove an underpaid pool is rejected. */
    feeOverride?: Amounts;
  }): Promise<{ built: BuiltTx; record: PoolRecord; tree: AllocationTree; fee: Amounts; budget: bigint }> => {
    const { schedule, unit } = input;
    if (!(schedule.startTime < schedule.endTime && schedule.endTime < schedule.recoveryTime)) {
      throw new Error("Invalid schedule: require startTime < endTime < recoveryTime");
    }
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (!settingsUtxo) throw new Error("Settings UTxO not found");
    const config = decodeSettings(settingsUtxo.output.plutusData!).state.config;
    if (config.paused) throw new Error("The protocol is paused: no new campaigns for now");

    const allocations = allocationsFor(input.recipients);
    const tree = buildTree(allocations);
    const budget = allocations.reduce((s, a) => s + a.amount, 0n);

    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const campaignId = nftNameFromRef({ txHash: seed.txHash, outputIndex: seed.outputIndex });
    const locker = paymentKeyHash(changeAddress);

    const state: PoolState = {
      root: tree.root,
      size: tree.size,
      claimed: emptyBitmap(tree.size),
      unit,
      ...schedule,
      locker,
    };
    const poolValue: Amounts =
      unit === "lovelace"
        ? { lovelace: budget + POOL_MIN_LOVELACE, [this.policyId + campaignId]: 1n }
        : { lovelace: POOL_MIN_LOVELACE, [unit]: budget, [this.policyId + campaignId]: 1n };
    // On chain the budget is what the pool holds of the reward asset, so for
    // ada the fee is charged on the min-ada too.
    const feeBase = unit === "lovelace" ? budget + POOL_MIN_LOVELACE : budget;
    const owed = requiredFee(feeBase, config.feeBps);
    const fee: Amounts = input.feeOverride ?? (owed > 0n ? { [unit]: owed } : {});
    const feeTokens = Object.keys(fee).some((u) => u !== "lovelace");
    const treasuryParts =
      Object.keys(fee).length === 0
        ? []
        : [
            output({
              address: treasuryAddress(config.treasury, this.networkId),
              value: {
                ...fee,
                lovelace:
                  (fee.lovelace ?? 0n) > (feeTokens ? MIN_TOKEN_OUTPUT_LOVELACE : MIN_TREASURY_LOVELACE)
                    ? fee.lovelace!
                    : feeTokens
                      ? MIN_TOKEN_OUTPUT_LOVELACE
                      : MIN_TREASURY_LOVELACE,
              },
              label: "treasury",
            }),
          ];

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: this.policyScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]) },
          assets: { [campaignId]: 1n },
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        output({
          address: this.poolAddress,
          value: poolValue,
          datum: { type: "inline", data: poolDatumData(state) },
          label: "pool",
        }),
        ...treasuryParts,
      ],
      { payer: this.wallet },
    );

    const record: PoolRecord = {
      campaignId,
      createTx: built.txHash,
      unit,
      schedule,
      root: tree.root,
      allocations: input.recipients.map((r, i) => ({
        index: i,
        address: r.address,
        beneficiary: allocations[i]!.beneficiary,
        amount: r.amount.toString(),
      })),
    };
    return { built, record, tree, fee, budget };
  };

  /** Live pools of this deployment (UTxOs at the pool script holding our token). */
  pools = async (): Promise<Pool[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.poolAddress);
    const pools: Pool[] = [];
    for (const utxo of utxos) {
      const token = utxo.output.amount.find((a) => a.unit.startsWith(this.policyId) && a.quantity === "1");
      if (!token || !utxo.output.plutusData) continue;
      let state: PoolState;
      try {
        state = decodePoolDatum(utxo.output.plutusData);
      } catch {
        continue;
      }
      const held = BigInt(utxo.output.amount.find((a) => a.unit === state.unit)?.quantity ?? "0");
      pools.push({
        utxo,
        campaignId: token.unit.slice(56),
        state,
        remaining: state.unit === "lovelace" ? held - POOL_MIN_LOVELACE : held,
        claimedCount: claimedCount(state.claimed, state.size),
      });
    }
    return pools;
  };

  /** The live pool of a campaign, if any. */
  pool = async (campaignId: string): Promise<Pool | undefined> =>
    (await this.pools()).find((p) => p.campaignId === campaignId);

  /**
   * Build the claim of allocation `index` of a pool into its beneficiary's
   * vesting position. The wallet only pays fees and min-ada: anyone can relay a
   * claim, the funds can only reach the beneficiary's position.
   */
  claim = async (record: PoolRecord, index: number): Promise<BuiltTx> => {
    const pool = await this.pool(record.campaignId);
    if (!pool) throw new Error("This pool is not on chain (closed or recovered?)");
    const allocations: Allocation[] = record.allocations.map((a) => ({
      index: a.index,
      beneficiary: a.beneficiary,
      amount: BigInt(a.amount),
    }));
    const tree = buildTree(allocations);
    if (tree.root !== pool.state.root) throw new Error("The allocation list does not match the pool's Merkle root");
    const allocation = allocations[index];
    if (!allocation) throw new Error(`No allocation ${index}`);
    if (isClaimed(pool.state.claimed, index)) throw new Error("Already claimed");

    const next: PoolState = { ...pool.state, claimed: setClaimed(pool.state.claimed, index) };
    const remaining: Amounts = {};
    for (const a of pool.utxo.output.amount) remaining[a.unit] = BigInt(a.quantity);
    remaining[pool.state.unit] = (remaining[pool.state.unit] ?? 0n) - allocation.amount;
    if (remaining[pool.state.unit]! < 0n) throw new Error("The pool does not hold enough to pay this allocation");
    if (remaining[pool.state.unit] === 0n) delete remaining[pool.state.unit];

    const { policy, name } = unitParts(pool.state.unit);
    return this.builder.build(
      [
        spend.plutus({
          utxo: pool.utxo,
          script: { code: this.poolScript, version: LANGUAGE_VERSION },
          redeemer: {
            data: mConStr0([index, allocation.beneficiary, allocation.amount, proofData(tree.proof(index))]),
          },
        }),
        output({
          address: this.poolAddress,
          value: remaining,
          datum: { type: "inline", data: poolDatumData(next) },
          label: "pool",
        }),
        lockParts({
          datum: {
            beneficiary: { kind: "key", hash: allocation.beneficiary },
            locker: { kind: "key", hash: pool.state.locker },
            vesting: [{ policyId: policy, assetName: name, total: allocation.amount }],
            startTime: pool.state.startTime,
            endTime: pool.state.endTime,
            recoveryTime: pool.state.recoveryTime,
          },
          networkId: this.networkId,
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** After the recovery time, the creator takes back what is left in the pool. */
  recover = async (campaignId: string): Promise<BuiltTx> => {
    const pool = await this.pool(campaignId);
    if (!pool) throw new Error("This pool is not on chain");
    const now = await chainTime(this.provider);
    if (now <= pool.state.recoveryTime) {
      throw new Error(`Too early: recovery opens ${new Date(pool.state.recoveryTime).toISOString()}`);
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: pool.utxo,
          script: { code: this.poolScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
        }),
        guard.pubKey({ keyHash: pool.state.locker }),
        validity({ from: now }),
        // The campaign token is burned (ClosePool) since the campaign is over.
        mint.plutus({
          script: { code: this.policyScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          assets: { [campaignId]: -1n },
        }),
      ],
      { payer: this.wallet },
    );
  };
}

