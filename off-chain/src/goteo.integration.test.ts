import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, pubKeyAddress, serializeAddressObj, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { GoteoContract, hasBundledBlueprint, treasuryAddress } from "./goteo.js";
import { faucetTopup, resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { GoteoPools } from "./pools.js";
import { chainTime, launchSettings, paymentKeyHash, ProtocolSettings } from "./settings.js";

// End-to-end test against a real local devnet (Yaci DevKit). The full life of
// a Goteo campaign, with real transactions and real script evaluation:
//
//   1. launch the protocol Settings (1% fee to a treasury key);
//   2. an UNDERPAID campaign is rejected by the on-chain policy;
//   3. a campaign for Alice (300 ADA) and Bob (200 ADA) is created: one tx
//      mints the campaign token, locks two vesting positions, pays 5 ADA fee;
//   4. Alice claims part-way through the schedule; Bob cannot claim hers;
//   5. after the end Alice claims the rest; the creator cannot recover early;
//   6. after the recovery time the creator recovers Bob's unclaimed reward;
//   7. the creator burns the campaign token.
//
// It runs ONLY when a devnet is available (INDEXER_URL, written to ../.env by
// `just -f devnet/Justfile dev`, or exported by the devnet's `just test`) and
// the on-chain blueprint has been built. Otherwise it skips, so `just test`
// stays green with no devnet. Files ending in `.test.ts` are excluded from the
// library build (tsconfig).

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// Set by the end-to-end CI smoke test: once a devnet is live, a skip is a failure.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Goteo on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;

async function signAndSubmit(provider: YaciProvider, built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

/** A fresh throwaway wallet; no seed phrase needed, the faucet funds it. */
async function newWallet(provider: YaciProvider): Promise<{ wallet: MeshWallet; address: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress() };
}

async function lovelaceAt(provider: YaciProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((sum, u) => {
    const ada = u.output.amount.find((a) => a.unit === "lovelace");
    return sum + BigInt(ada?.quantity ?? "0");
  }, 0n);
}

async function holds(provider: YaciProvider, address: string, unit: string): Promise<boolean> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.some((u) => u.output.amount.some((a) => a.unit === unit && a.quantity !== "0"));
}

(canRun ? describe : describe.skip)("Goteo on a Yaci devnet", () => {
  it("runs a campaign from creation to recovery", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const creator = await newWallet(provider);
    const alice = await newWallet(provider);
    const bob = await newWallet(provider);
    const treasury = await newWallet(provider); // receives fees; never signs

    // Fund: a small UTxO each for collateral, plus spending money. The faucet
    // helper retries while the devnet warms up (Yaci answers 500 meanwhile).
    // NOTE: Yaci's top-up amount is in ADA, not lovelace.
    for (const w of [creator, alice, bob]) await faucetTopup(provider, w.address, "10");
    await faucetTopup(provider, creator.address, "5000");
    await faucetTopup(provider, alice.address, "50");
    await faucetTopup(provider, bob.address, "50");

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    // 1. Settings: 1% fee (100 bps) paid to the treasury key.
    const treasuryKey = paymentKeyHash(treasury.address);
    const launch = await launchSettings({
      provider,
      wallet: creator.wallet,
      network,
      config: { paused: false, feeBps: 100, treasury: treasuryKey },
      applyDelay: 0,
    });
    await signAndSubmit(provider, launch.built);
    const settings = new ProtocolSettings({
      provider,
      wallet: creator.wallet,
      network,
      deployment: launch.deployment,
    });
    expect((await settings.read()).config).toEqual({
      paused: false,
      feeBps: 100,
      treasury: treasuryKey,
    });

    const asCreator = new GoteoContract({ provider, network, wallet: creator.wallet, settings: settings.ref });
    const asAlice = new GoteoContract({ provider, network, wallet: alice.wallet, settings: settings.ref });
    const asBob = new GoteoContract({ provider, network, wallet: bob.wallet, settings: settings.ref });

    const recipients = [
      { address: alice.address, reward: { lovelace: 300n * ADA } },
      { address: bob.address, reward: { lovelace: 200n * ADA } },
    ];
    const now = await chainTime(provider);
    const schedule = {
      startTime: now + 30_000,
      endTime: now + 90_000,
      recoveryTime: now + 110_000,
    };

    // 2. Underpaid: 4 ADA instead of 1% of 500 ADA = 5 ADA. The campaign
    //    policy fails script evaluation, so the build itself is refused.
    await expect(
      asCreator.createCampaign({ recipients, schedule, feeOverride: { lovelace: 4n * ADA } }),
    ).rejects.toThrow();

    // 3. The real campaign.
    const created = await asCreator.createCampaign({ recipients, schedule });
    expect(created.fee).toEqual({ lovelace: 5n * ADA });
    expect(created.budget).toEqual({ lovelace: 500n * ADA });
    const createTx = await signAndSubmit(provider, created.built);

    const positions = await asCreator.campaignPositions(createTx);
    expect(positions).toHaveLength(2);
    // The fee goes to the treasury key's enterprise address.
    expect(await lovelaceAt(provider, treasuryAddress(treasuryKey, 0))).toBe(5n * ADA);
    const campaignUnit = created.policyId + created.campaignId;
    expect(await holds(provider, creator.address, campaignUnit)).toBe(true);

    // 4. Half-way through the schedule Alice claims what has vested.
    await waitUntil(provider, schedule.startTime + 30_000);
    const [alicePosition] = await asAlice.positions({ beneficiary: alice.address });
    expect(alicePosition).toBeDefined();
    expect(alicePosition!.claimable.lovelace).toBeGreaterThan(0n);
    await signAndSubmit(provider, await asAlice.claim(alicePosition!.utxo));

    const [aliceLeft] = await asAlice.positions({ beneficiary: alice.address });
    expect(aliceLeft).toBeDefined();
    expect(aliceLeft!.remaining.lovelace).toBeLessThan(300n * ADA);
    expect(aliceLeft!.remaining.lovelace).toBeGreaterThan(0n);

    // Bob's wallet cannot claim Alice's position: the vesting script requires
    // Alice's signature, which only her wallet can provide.
    await expect(
      (async () => signAndSubmit(provider, await asBob.claim(aliceLeft!.utxo)))(),
    ).rejects.toThrow();

    // 5. After the end Alice takes the rest; her position is gone.
    await waitUntil(provider, schedule.endTime + 2_000);
    const [aliceFinal] = await asAlice.positions({ beneficiary: alice.address });
    await signAndSubmit(provider, await asAlice.claim(aliceFinal!.utxo));
    expect(await asAlice.positions({ beneficiary: alice.address })).toHaveLength(0);

    // The creator cannot take Bob's reward back before the recovery time.
    const [bobPosition] = await asCreator.positions({ beneficiary: bob.address });
    expect(bobPosition).toBeDefined();
    await expect(asCreator.recover(bobPosition!.utxo)).rejects.toThrow(/Too early/);

    // 6. Bob never claimed: after the recovery time the creator recovers it.
    await waitUntil(provider, schedule.recoveryTime + 2_000);
    await signAndSubmit(provider, await asCreator.recover(bobPosition!.utxo));
    expect(await asCreator.campaignPositions(createTx)).toHaveLength(0);

    // 7. Campaign over: the creator burns the campaign token.
    await signAndSubmit(provider, await asCreator.closeCampaign(created.campaignId));
    expect(await holds(provider, creator.address, campaignUnit)).toBe(false);
  }, 900_000);

  it("runs a pool campaign: Merkle self-claims into vesting positions", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const creator = await newWallet(provider);
    const alice = await newWallet(provider);
    const treasury = await newWallet(provider);
    for (const w of [creator, alice]) await faucetTopup(provider, w.address, "10");
    await faucetTopup(provider, creator.address, "5000");
    await faucetTopup(provider, alice.address, "50");
    const bob = await newWallet(provider); // never signs: Alice relays his claim

    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );
    const treasuryKey = paymentKeyHash(treasury.address);
    const launch = await launchSettings({
      provider,
      wallet: creator.wallet,
      network,
      config: { paused: false, feeBps: 100, treasury: treasuryKey },
    });
    await signAndSubmit(provider, launch.built);
    const settings = new ProtocolSettings({ provider, wallet: creator.wallet, network, deployment: launch.deployment });

    const asCreator = new GoteoPools({ provider, network, wallet: creator.wallet, settings: settings.ref });
    const asAlice = new GoteoPools({ provider, network, wallet: alice.wallet, settings: settings.ref });
    const vesting = new GoteoContract({ provider, network, wallet: alice.wallet, settings: settings.ref });

    // 8 recipients (6 of them addresses nobody here controls): one tx funds them all.
    const others = ["c1", "c2", "c3", "c4", "c5", "c6"].map((b) => ({
      address: serializeAddressObj(pubKeyAddress(b.repeat(28)), 0),
      amount: 50n * ADA,
    }));
    const recipients = [
      { address: alice.address, amount: 400n * ADA },
      { address: bob.address, amount: 250n * ADA },
      ...others,
    ];
    const budget = 950n * ADA;
    const now = await chainTime(provider);
    const schedule = { startTime: now + 20_000, endTime: now + 60_000, recoveryTime: now + 80_000 };

    // An underpaid pool is refused by the pool-campaign policy (fee due: 1% of 952 ADA).
    await expect(
      asCreator.createPool({ recipients, unit: "lovelace", schedule, feeOverride: { lovelace: 5n * ADA } }),
    ).rejects.toThrow();

    const created = await asCreator.createPool({ recipients, unit: "lovelace", schedule });
    expect(created.budget).toBe(budget);
    await signAndSubmit(provider, created.built);
    const campaignId = created.record.campaignId;

    let pool = await asCreator.pool(campaignId);
    expect(pool).toBeDefined();
    expect(pool!.state.size).toBe(8);
    expect(pool!.claimedCount).toBe(0);
    expect(pool!.remaining).toBe(budget);
    expect(await lovelaceAt(provider, treasuryAddress(treasuryKey, 0))).toBe(9_520_000n);

    // Alice claims her allocation (index 0) with a Merkle proof: it lands in
    // a contracts-library vesting position on the pool's schedule.
    await signAndSubmit(provider, await asAlice.claim(created.record, 0));
    pool = await asCreator.pool(campaignId);
    expect(pool!.claimedCount).toBe(1);
    expect(pool!.remaining).toBe(budget - 400n * ADA);
    const [alicePosition] = await vesting.positions({ beneficiary: alice.address });
    expect(alicePosition!.total).toEqual({ lovelace: 400n * ADA });
    expect(alicePosition!.datum.locker.hash).toBe(paymentKeyHash(creator.address));
    expect(alicePosition!.datum.endTime).toBe(schedule.endTime);

    // Claims are permissionless: Alice relays Bob's claim, the funds go to Bob's position.
    await signAndSubmit(provider, await asAlice.claim(created.record, 1));
    const [bobPosition] = await vesting.positions({ beneficiary: bob.address });
    expect(bobPosition!.total).toEqual({ lovelace: 250n * ADA });

    // No double claim, and a forged allocation list does not match the root.
    await expect(asAlice.claim(created.record, 0)).rejects.toThrow(/Already claimed/);
    const forged = {
      ...created.record,
      allocations: created.record.allocations.map((a) => (a.index === 2 ? { ...a, amount: "900000000" } : a)),
    };
    await expect(asAlice.claim(forged, 2)).rejects.toThrow(/Merkle root/);

    // The creator recovers the unclaimed 300 ADA only after the recovery time,
    // burning the campaign token.
    await expect(asCreator.recover(campaignId)).rejects.toThrow(/Too early/);
    await waitUntil(provider, schedule.recoveryTime + 2_000);
    await signAndSubmit(provider, await asCreator.recover(campaignId));
    expect(await asCreator.pool(campaignId)).toBeUndefined();
  }, 900_000);
});
