import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  type GoteoConfig,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const TREASURY = "44444444444444444444444444444444444444444444444444444444";
const LIVE: GoteoConfig = { paused: false, feeBps: 100, treasury: TREASURY };
const PAUSED: GoteoConfig = { paused: true, feeBps: 250, treasury: TREASURY };

function encode(current: GoteoConfig, next: GoteoConfig | null, nextApply: number | null) {
  return serializeData(
    settingsDatumToData({
      current: protocolSettingsData(current),
      next: next ? protocolSettingsData(next) : null,
      nextApply,
    }),
    "Mesh",
  );
}

describe("Goteo ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });

  it.each([
    [LIVE, PAUSED],
    [PAUSED, LIVE],
  ])("round-trips a config and a pending proposal through the datum", (current, next) => {
    expect(decodeSettings(encode(current, next, 1_700_000_000_000)).state).toEqual({
      config: current,
      pending: { config: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    expect(decodeSettings(encode(LIVE, null, null)).state).toEqual({ config: LIVE, pending: null });
  });

  it("re-encodes the datum it decoded", () => {
    const cbor = encode(LIVE, PAUSED, 42);
    const { datum } = decodeSettings(cbor);
    expect(serializeData(settingsDatumToData(datum), "Mesh")).toBe(cbor);
  });

  it("rejects a value that is not a Goteo ProtocolSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor)).toThrow(/not a Goteo ProtocolSettings record/);
  });

  it.each([
    { ...LIVE, feeBps: -1 },
    { ...LIVE, feeBps: 10_001 },
    { ...LIVE, feeBps: 1.5 },
    { ...LIVE, treasury: "abc" },
  ])("refuses an inadmissible config %o", (config) => {
    expect(() => protocolSettingsData(config)).toThrow();
  });
});
