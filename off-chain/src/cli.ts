import { appendFileSync, existsSync, readFileSync } from "node:fs";

import { MeshWallet, output, TxBuilder, type UTxO } from "@meshsdk/core";

import {
  type Amounts,
  getCampaignValidator,
  GoteoContract,
  hasBundledBlueprint,
  type Position,
  type Recipient,
} from "./goteo.js";
import {
  createGoteoFromEnv,
  createWalletFromEnv,
  deploymentFile,
  type GoteoEnv,
  loadDeployment,
  loadEnv,
  loadPoolRecords,
  poolsDir,
  resolveNetwork,
  saveDeployment,
  savePoolRecord,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { GoteoPools } from "./pools.js";
import { type GoteoConfig, launchSettings, paymentKeyHash } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Goteo commands
// (see ../Justfile). Submits real transactions when the blueprint is bundled
// and the required environment variables are present.
//
//   npx tsx src/cli.ts                                   # status
//   npx tsx src/cli.ts new-wallet                        # throwaway wallet in .env.local
//   npx tsx src/cli.ts send <address> <ada>              # pay test ADA to another wallet
//   npx tsx src/cli.ts settings-init <feeBps> [treasuryKeyHash] [applyDelayMs]
//   npx tsx src/cli.ts set-fee <feeBps> | set-treasury <keyHash> | pause | unpause
//   npx tsx src/cli.ts create <recipients.json> [startInMin] [durationMin] [recoveryAfterMin]
//   npx tsx src/cli.ts positions [address]               # what an address can claim
//   npx tsx src/cli.ts campaign <createTxHash>           # positions of a campaign
//   npx tsx src/cli.ts claim <txHash#index>              # as the beneficiary
//   npx tsx src/cli.ts recover <txHash#index>            # as the creator, after recovery
//   npx tsx src/cli.ts create-pool <recipients.json> [startInMin] [durationMin] [recoveryAfterMin]
//   npx tsx src/cli.ts pools                             # live pools + their claim progress
//   npx tsx src/cli.ts pool-claim <campaignId> <index>   # claim (or relay) one allocation
//   npx tsx src/cli.ts pool-recover <campaignId>         # as the creator, after recovery

const MINUTE = 60_000;

function fmt(amounts: Amounts): string {
  const parts = Object.entries(amounts).map(([unit, q]) =>
    unit === "lovelace" ? `${Number(q) / 1e6} ADA` : `${q} ${unit.slice(0, 8)}…${unit.slice(56)}`,
  );
  return parts.length ? parts.join(" + ") : "nothing";
}

function requireEnv(): GoteoEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment(deploymentFile(env));
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${deploymentFile(env)} missing). Launch one first: ` +
        "just -f off-chain/Justfile settings-init <feeBps>",
    );
  }
  return createGoteoFromEnv({ env, deployment });
}

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first:");
    console.log("  just -f ../on-chain/Justfile build");
    return;
  }
  console.log(`Bundled campaign policy: ${getCampaignValidator().length} hex chars`);

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const deployment = loadDeployment(deploymentFile(env.env));
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  just -f off-chain/Justfile settings-init <feeBps>");
    return;
  }
  const { contract, settings, wallet } = await createGoteoFromEnv({ env: env.env, deployment });
  console.log(`Network:          ${env.env.network}${env.env.provider.kind === "yaci" ? " (local devnet)" : ""}`);
  console.log(`Wallet:           ${await wallet.getChangeAddress()}`);
  console.log(`Campaign policy:  ${contract.policyId}`);
  console.log(`Vesting address:  ${contract.vestingAddress}`);
  console.log(`Settings NFT:     ${settings.ref.policyId}.${settings.ref.tokenName}`);
  const poolScripts = GoteoPools.scripts(settings.ref, env.env.network === "mainnet" ? 1 : 0);
  console.log(`Pool policy:      ${poolScripts.policyId}`);
  console.log(`Pool address:     ${poolScripts.poolAddress}`);
  try {
    const state = await settings.read();
    const c = state.config;
    console.log(`Config:           fee ${c.feeBps / 100}% → ${c.treasury}${c.paused ? " · PAUSED" : ""}`);
    if (state.pending) {
      const p = state.pending.config;
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending:        fee ${p.feeBps / 100}% → ${p.treasury}${p.paused ? " · PAUSED" : ""} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

async function settingsInit(feeBps: number, treasury: string | undefined, applyDelay: number) {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const config: GoteoConfig = {
    paused: false,
    feeBps,
    treasury: treasury ?? paymentKeyHash(address),
  };
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    config,
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment, deploymentFile(env));
  console.log(`Settings launched: fee ${feeBps / 100}% → treasury ${config.treasury}.`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${deploymentFile(env)}; campaigns are bound to it.`);
}

/** Propose a new configuration and apply it once the delay has passed. */
async function changeConfig(change: (c: GoteoConfig) => GoteoConfig): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const next = change(state.config);
  if (JSON.stringify(next) === JSON.stringify(state.config) && state.pending === null) {
    console.log("The configuration already has that value; nothing to do.");
    return;
  }
  let applyAfter: number;
  if (state.pending && JSON.stringify(state.pending.config) === JSON.stringify(next)) {
    applyAfter = state.pending.applyAfter;
    console.log("That change is already proposed; applying it.");
  } else {
    const proposal = await settings.propose(next);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed: ${JSON.stringify(next)}`);
    console.log(`  tx: ${proposal.built.txHash}`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log("Applied.");
  console.log(`  tx: ${apply.txHash}`);
}

/** recipients.json: [{ "address": "addr_test1…", "lovelace": "100000000" }]
 *  or [{ "address": "addr_test1…", "reward": { "<policy+name>": "1000" } }] */
function readRecipients(path: string): Recipient[] {
  const raw = JSON.parse(readFileSync(path, "utf-8")) as {
    address: string;
    lovelace?: string | number;
    reward?: Record<string, string | number>;
  }[];
  return raw.map((r) => {
    const reward: Amounts = {};
    if (r.lovelace !== undefined) reward.lovelace = BigInt(r.lovelace);
    for (const [unit, q] of Object.entries(r.reward ?? {})) reward[unit] = BigInt(q);
    return { address: r.address, reward };
  });
}

async function create(file: string, startIn: number, duration: number, recoveryAfter: number) {
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const now = await contract.now();
  const startTime = now + startIn * MINUTE;
  const endTime = startTime + duration * MINUTE;
  const schedule = { startTime, endTime, recoveryTime: endTime + recoveryAfter * MINUTE };
  const recipients = readRecipients(file);
  const created = await contract.createCampaign({ recipients, schedule });
  await created.built.sign();
  await created.built.submit();
  await waitForTx(provider, created.built.txHash, address);
  console.log(`Campaign ${created.campaignId} created for ${recipients.length} recipient(s).`);
  console.log(`  budget: ${fmt(created.budget)}`);
  console.log(`  fee:    ${fmt(created.fee)}`);
  console.log(`  vests:  ${new Date(startTime).toISOString()} → ${new Date(endTime).toISOString()}`);
  console.log(`  tx:     ${created.built.txHash}`);
  console.log("See its positions with:");
  console.log(`  just -f off-chain/Justfile campaign ${created.built.txHash}`);
}

function printPositions(positions: Position[]): void {
  if (positions.length === 0) {
    console.log("No positions found.");
    return;
  }
  for (const p of positions) {
    const ref = `${p.utxo.input.txHash}#${p.utxo.input.outputIndex}`;
    console.log(`${ref}`);
    console.log(`  beneficiary: ${p.datum.beneficiary.hash}`);
    console.log(`  reward:      ${fmt(p.total)} · ${(p.progress * 100).toFixed(1)}% vested`);
    console.log(`  remaining:   ${fmt(p.remaining)}`);
    console.log(`  claimable:   ${fmt(p.claimable)}`);
  }
}

async function findPosition(contract: GoteoContract, ref: string): Promise<UTxO> {
  const [txHash, index] = ref.split("#");
  const utxo = await contract.positionAt(txHash!, Number(index ?? "0"));
  if (!utxo) throw new Error(`No live position at ${ref} (already claimed or recovered?)`);
  return utxo;
}

async function claimOrRecover(ref: string, action: "claim" | "recover"): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const utxo = await findPosition(contract, ref);
  const built = action === "claim" ? await contract.claim(utxo) : await contract.recover(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(action === "claim" ? "Claimed what had vested." : "Recovered the unclaimed remainder.");
  console.log(`  tx: ${built.txHash}`);
}

/** Create a throwaway wallet and store its mnemonic in .env.local (gitignored). */
async function newWallet(): Promise<void> {
  const current = loadEnv(undefined, { requireMnemonic: false });
  if (current.ok && current.env.mnemonic.length > 0) {
    throw new Error("MNEMONIC is already set (.env.local); remove it first to create a new wallet.");
  }
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const networkId = current.ok ? current.env.networkId : 0;
  const wallet = new MeshWallet({ networkId, key: { type: "mnemonic", words } });
  await wallet.init();
  const prefix = existsSync(".env.local") ? "\n" : "";
  appendFileSync(".env.local", `${prefix}MNEMONIC=${words.join(" ")}\n`);
  console.log("New wallet saved to off-chain/.env.local (gitignored — never commit it).");
  console.log(`Address: ${await wallet.getChangeAddress()}`);
  console.log("Fund it from the testnet faucet: https://docs.cardano.org/cardano-testnets/tools/faucet");
}

/** Pay `ada` (decimal) from the CLI wallet to `address`, e.g. to fund a browser wallet. */
async function send(address: string, ada: string): Promise<void> {
  if (!/^\d+(\.\d{1,6})?$/.test(ada)) throw new Error(`Invalid ADA amount: ${ada}`);
  const [whole, frac = ""] = ada.split(".");
  const lovelace = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  const built = await builder.build([output({ address, value: { lovelace } })], { payer: wallet });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log(`Sent ${ada} ADA to ${address}.`);
  console.log(`  tx: ${built.txHash}`);
}

async function poolsContext() {
  const ctx = await connect();
  const env = requireEnv();
  const pools = new GoteoPools({
    provider: ctx.provider,
    network: await resolveNetwork(env, ctx.provider),
    wallet: ctx.wallet,
    settings: ctx.settings.ref,
  });
  return { ...ctx, env, pools, dir: poolsDir(env) };
}

async function createPool(file: string, startIn: number, duration: number, recoveryAfter: number) {
  const { contract, pools, wallet, provider, dir } = await poolsContext();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) console.log("Funded the wallet from the devnet faucet.");
  const recipients = readRecipients(file).map((r) => {
    const entries = Object.entries(r.reward);
    if (entries.length !== 1) throw new Error("Pools pay ONE asset: give each recipient a single amount");
    return { address: r.address, unit: entries[0]![0], amount: entries[0]![1] };
  });
  const unit = recipients[0]!.unit;
  if (recipients.some((r) => r.unit !== unit)) throw new Error("All recipients of a pool get the same asset");
  const now = await contract.now();
  const startTime = now + startIn * MINUTE;
  const endTime = startTime + duration * MINUTE;
  const created = await pools.createPool({
    recipients,
    unit,
    schedule: { startTime, endTime, recoveryTime: endTime + recoveryAfter * MINUTE },
  });
  await created.built.sign();
  await created.built.submit();
  await waitForTx(provider, created.built.txHash, address);
  const path = savePoolRecord(dir, created.record);
  console.log(`Pool ${created.record.campaignId} created for ${created.tree.size} recipient(s).`);
  console.log(`  budget: ${fmt({ [unit]: created.budget })}`);
  console.log(`  fee:    ${fmt(created.fee)}`);
  console.log(`  root:   ${created.tree.root}`);
  console.log(`  tx:     ${created.built.txHash}`);
  console.log(`  allocation list published to off-chain/${path}`);
}

async function listPools() {
  const { pools, dir } = await poolsContext();
  const records = loadPoolRecords(dir);
  const live = await pools.pools();
  if (live.length === 0) return console.log("No live pools.");
  for (const p of live) {
    const record = records.find((r) => r.campaignId === p.campaignId);
    console.log(`${p.campaignId}`);
    console.log(`  claimed:   ${p.claimedCount}/${p.state.size} · left ${fmt({ [p.state.unit]: p.remaining })}`);
    console.log(`  vests:     ${new Date(p.state.startTime).toISOString()} → ${new Date(p.state.endTime).toISOString()}`);
    console.log(`  list:      ${record ? `published (${record.allocations.length} allocations)` : "NOT FOUND locally"}`);
  }
}

async function poolClaim(campaignId: string, index: number) {
  const { pools, provider, wallet, dir } = await poolsContext();
  const record = loadPoolRecords(dir).find((r) => r.campaignId === campaignId);
  if (!record) throw new Error(`No allocation list for ${campaignId} in off-chain/${dir}`);
  const built = await pools.claim(record, index);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`Allocation ${index} claimed into a vesting position for ${record.allocations[index]!.address}.`);
  console.log(`  tx: ${built.txHash}`);
}

async function poolRecover(campaignId: string) {
  const { pools, provider, wallet } = await poolsContext();
  const built = await pools.recover(campaignId);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log("Recovered the unclaimed remainder; campaign token burned.");
  console.log(`  tx: ${built.txHash}`);
}

function int(value: string | undefined, fallback: number, name: string): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "new-wallet":
      await newWallet();
      break;
    case "send":
      if (!args[0] || !args[1]) throw new Error("usage: send <address> <ada>");
      await send(args[0], args[1]);
      break;
    case "settings-init":
      if (args[0] === undefined) throw new Error("usage: settings-init <feeBps> [treasuryKeyHash] [applyDelayMs]");
      await settingsInit(
        int(args[0], 0, "feeBps"),
        args[1] && args[1] !== "-" ? args[1] : undefined,
        int(args[2], 0, "applyDelayMs"),
      );
      break;
    case "set-fee": {
      const feeBps = int(args[0], NaN, "feeBps");
      await changeConfig((c) => ({ ...c, feeBps }));
      break;
    }
    case "set-treasury":
      if (!args[0]) throw new Error("usage: set-treasury <keyHash>");
      await changeConfig((c) => ({ ...c, treasury: args[0]! }));
      break;
    case "pause":
      await changeConfig((c) => ({ ...c, paused: true }));
      break;
    case "unpause":
      await changeConfig((c) => ({ ...c, paused: false }));
      break;
    case "create":
      if (!args[0]) throw new Error("usage: create <recipients.json> [startInMin] [durationMin] [recoveryAfterMin]");
      await create(args[0], int(args[1], 1, "startInMin"), int(args[2], 60, "durationMin"), int(args[3], 60, "recoveryAfterMin"));
      break;
    case "positions": {
      const { contract, wallet } = await connect();
      printPositions(await contract.positions({ beneficiary: args[0] ?? (await wallet.getChangeAddress()) }));
      break;
    }
    case "campaign": {
      if (!args[0]) throw new Error("usage: campaign <createTxHash>");
      const { contract } = await connect();
      printPositions(await contract.campaignPositions(args[0]));
      break;
    }
    case "create-pool":
      if (!args[0]) throw new Error("usage: create-pool <recipients.json> [startInMin] [durationMin] [recoveryAfterMin]");
      await createPool(args[0], int(args[1], 1, "startInMin"), int(args[2], 60, "durationMin"), int(args[3], 60, "recoveryAfterMin"));
      break;
    case "pools":
      await listPools();
      break;
    case "pool-claim":
      if (!args[0] || args[1] === undefined) throw new Error("usage: pool-claim <campaignId> <index>");
      await poolClaim(args[0], int(args[1], 0, "index"));
      break;
    case "pool-recover":
      if (!args[0]) throw new Error("usage: pool-recover <campaignId>");
      await poolRecover(args[0]);
      break;
    case "claim":
    case "recover":
      if (!args[0]) throw new Error(`usage: ${command} <txHash#index>`);
      await claimOrRecover(args[0], command);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | new-wallet | send | settings-init | set-fee | set-treasury | ` +
          "pause | unpause | create | positions | campaign | claim | recover | create-pool | pools | pool-claim | pool-recover",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
