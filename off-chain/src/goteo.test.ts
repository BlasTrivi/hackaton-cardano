import { serializeData, type UTxO } from "@meshsdk/core";
import { vestingDatumToData, type VestingDatum, vestingScriptAddress } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  campaignFee,
  decodeVestingDatum,
  describePosition,
  getCampaignValidator,
  GoteoContract,
  hasBundledBlueprint,
  requiredFee,
  rewardToBundle,
  sumAmounts,
} from "./goteo.js";
import { settingsRefFor, type SettingsDeployment } from "./settings.js";

// Pure logic: fee arithmetic, bundles, datum decoding and script derivation.
// The script tests run only once the on-chain component has been built (the
// npm "pretest" hook bundles ../blueprint/plutus.json).
const bundled = hasBundledBlueprint();

const TOKEN = "88888888888888888888888888888888888888888888888888888888" + "474f54454f"; // GOTEO

function deployment(outputIndex: number): SettingsDeployment {
  return {
    seedUtxo: {
      txHash: "0000000000000000000000000000000000000000000000000000000000000000",
      outputIndex,
    },
    authKeyHash: "00000000000000000000000000000000000000000000000000000000",
    applyDelay: 0,
  };
}

const DATUM: VestingDatum = {
  beneficiary: { kind: "key", hash: "66666666666666666666666666666666666666666666666666666666" },
  locker: { kind: "key", hash: "55555555555555555555555555555555555555555555555555555555" },
  vesting: [
    { policyId: "", assetName: "", total: 100_000_000n },
    { policyId: TOKEN.slice(0, 56), assetName: TOKEN.slice(56), total: 1_000n },
  ],
  startTime: 1_000_000,
  endTime: 2_000_000,
  recoveryTime: 3_000_000,
};

function utxoWith(datum: VestingDatum, lovelace: bigint, tokens: bigint): UTxO {
  return {
    input: { txHash: "ab".repeat(32), outputIndex: 0 },
    output: {
      address: vestingScriptAddress(0),
      amount: [
        { unit: "lovelace", quantity: lovelace.toString() },
        ...(tokens > 0n ? [{ unit: TOKEN, quantity: tokens.toString() }] : []),
      ],
      plutusData: serializeData(vestingDatumToData(datum), "Mesh"),
    },
  } as UTxO;
}

describe("fees", () => {
  it("rounds down exactly like the on-chain policy", () => {
    expect(requiredFee(150_000_000n, 100)).toBe(1_500_000n);
    expect(requiredFee(99n, 100)).toBe(0n);
    expect(requiredFee(10_000n, 1)).toBe(1n);
    expect(requiredFee(1_000n, 0)).toBe(0n);
    expect(requiredFee(1_000n, 10_000)).toBe(1_000n);
  });

  it("charges every asset of the budget and omits zero fees", () => {
    const budget = sumAmounts([
      { lovelace: 100_000_000n, [TOKEN]: 1_000_000n },
      { lovelace: 50_000_000n, [TOKEN]: 50n },
    ]);
    expect(budget).toEqual({ lovelace: 150_000_000n, [TOKEN]: 1_000_050n });
    expect(campaignFee(budget, 200)).toEqual({ lovelace: 3_000_000n, [TOKEN]: 20_001n });
    expect(campaignFee({ [TOKEN]: 10n }, 100)).toEqual({});
  });
});

describe("reward bundles", () => {
  it("sorts ada first, then by policy and name", () => {
    const bundle = rewardToBundle({ [TOKEN]: 5n, lovelace: 2_000_000n });
    expect(bundle.map((a) => a.policyId)).toEqual(["", TOKEN.slice(0, 56)]);
    expect(bundle[1]!.assetName).toBe("474f54454f");
  });

  it("refuses empty, zero, negative and malformed rewards", () => {
    expect(() => rewardToBundle({})).toThrow();
    expect(() => rewardToBundle({ lovelace: 0n })).toThrow();
    expect(() => rewardToBundle({ lovelace: -1n })).toThrow();
    expect(() => rewardToBundle({ notAUnit: 1n })).toThrow();
  });
});

describe("positions", () => {
  it("decodes the vesting datum the library encodes", () => {
    const cbor = serializeData(vestingDatumToData(DATUM), "Mesh");
    expect(decodeVestingDatum(cbor)).toEqual(DATUM);
  });

  it("reports nothing claimable before the start", () => {
    const p = describePosition(utxoWith(DATUM, 100_000_000n, 1_000n), 500_000)!;
    expect(p.claimable).toEqual({ lovelace: 0n, [TOKEN]: 0n });
    expect(p.progress).toBe(0);
  });

  it("reports the vested share half-way", () => {
    const p = describePosition(utxoWith(DATUM, 100_000_000n, 1_000n), 1_500_000)!;
    expect(p.claimable).toEqual({ lovelace: 50_000_000n, [TOKEN]: 500n });
    expect(p.progress).toBe(0.5);
  });

  it("accounts for what was already claimed", () => {
    // 30% vested and already claimed; at 50% another 20% is claimable.
    const p = describePosition(utxoWith(DATUM, 70_000_000n, 700n), 1_500_000)!;
    expect(p.remaining).toEqual({ lovelace: 70_000_000n, [TOKEN]: 700n });
    expect(p.claimable).toEqual({ lovelace: 20_000_000n, [TOKEN]: 200n });
  });

  it("does not count min-ada above the schedule as claimable", () => {
    const tokensOnly: VestingDatum = { ...DATUM, vesting: [DATUM.vesting[1]!] };
    const p = describePosition(utxoWith(tokensOnly, 1_500_000n, 1_000n), 2_500_000)!;
    expect(p.claimable).toEqual({ [TOKEN]: 1_000n });
  });

  it("ignores UTxOs that are not vesting positions", () => {
    const utxo = { ...utxoWith(DATUM, 1n, 0n) };
    utxo.output = { ...utxo.output, plutusData: undefined };
    expect(describePosition(utxo, 0)).toBeNull();
  });
});

describe.runIf(bundled)("campaign policy", () => {
  it("is bundled from the blueprint", () => {
    expect(getCampaignValidator().length).toBeGreaterThan(0);
  });

  it("derives one policy per Settings deployment", () => {
    const a = GoteoContract.scripts(settingsRefFor(deployment(0), 0), 0);
    const b = GoteoContract.scripts(settingsRefFor(deployment(1), 0), 0);
    expect(a.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(a.vestingHash).toMatch(/^[0-9a-f]{56}$/);
    expect(a.vestingAddress.startsWith("addr_test")).toBe(true);
    expect(b.policyId).not.toBe(a.policyId);
    // Positions always live at the library's vesting script.
    expect(b.vestingAddress).toBe(a.vestingAddress);
  });
});
