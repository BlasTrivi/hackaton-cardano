import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import { addWitnesses, type NetworkInput, type PayerSnapshotInput } from "@meshsdk/core";

import { type Amounts, GoteoContract, paymentCredential, type Position, type Recipient } from "./goteo.js";
import { isClaimed } from "./merkle.js";
import { GoteoPools, type PoolRecord } from "./pools.js";
import {
  type ChainProvider,
  createProvider,
  deploymentFile,
  type GoteoEnv,
  loadDeployment,
  loadEnv,
  loadPoolRecords,
  poolsDir,
  resolveNetwork,
  savePoolRecord,
} from "./node.js";
import { decodeSettings, findSettingsUtxo, type SettingsRef, settingsRefFor } from "./settings.js";

// The Goteo web app: `just frontend` from the project root.
//
// The page (../../frontend/public) talks to the user's CIP-30 wallet (Lace,
// Eternl, ...) and to this small server. The server builds every transaction
// with the same tested library the CLI and the devnet test use: the browser
// sends its wallet's change address and UTxOs (CIP-30 CBOR, as returned), gets
// back an UNSIGNED transaction, asks the wallet to sign it, and posts the
// witness set back to be added and submitted. Keys never leave the wallet.
//
// It runs against preprod by default, with the provider key of whoever runs it
// (see ../../frontend/.env.example): DEMETER_API_KEY or BLOCKFROST_PROJECT_ID.

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(here, "..", "..", "frontend", "public");
const FRONTEND_ENV = resolve(here, "..", "..", "frontend", ".env");

// frontend/.env first; it decides whether a local devnet may be used.
if (existsSync(FRONTEND_ENV)) loadDotenv({ path: FRONTEND_ENV, override: false });
if ((process.env.GOTEO_FRONTEND_DEVNET ?? "").trim() !== "1") {
  // A devnet started with `just dev` writes INDEXER_URL into ../.env; the web
  // app ignores it unless asked, so it always targets the public network.
  process.env.INDEXER_URL = "";
}
process.env.CARDANO_NETWORK ??= "preprod";

const PORT = Number(process.env.PORT ?? 3000);
const EXPLORERS: Record<string, string> = {
  preprod: "https://preprod.cardanoscan.io",
  preview: "https://preview.cardanoscan.io",
  mainnet: "https://cardanoscan.io",
};

type Ctx = {
  env: GoteoEnv;
  provider: ChainProvider;
  network: NetworkInput;
  settings: SettingsRef;
};

let ctx: Ctx | null = null;
let setupError: string | null = null;

async function setup(): Promise<void> {
  const result = loadEnv(["../.env", ".env.local", ".env"], { requireMnemonic: false });
  if (!result.ok) {
    setupError = `Missing configuration: ${result.missing.join(", ")}. Copy frontend/.env.example to frontend/.env and fill it in.`;
    return;
  }
  const env = result.env;
  const deployment = loadDeployment(deploymentFile(env));
  if (deployment === null) {
    setupError = `Goteo is not deployed on ${env.network} yet (${deploymentFile(env)} missing). Run: just -f off-chain/Justfile settings-init`;
    return;
  }
  const provider = createProvider(env.provider);
  ctx = {
    env,
    provider,
    network: await resolveNetwork(env, provider),
    settings: settingsRefFor(deployment, env.networkId),
  };
}

function contractFor(c: Ctx, wallet: PayerSnapshotInput | string): GoteoContract {
  return new GoteoContract({ provider: c.provider, network: c.network, wallet, settings: c.settings });
}

function poolsFor(c: Ctx, wallet: PayerSnapshotInput | string): GoteoPools {
  return new GoteoPools({ provider: c.provider, network: c.network, wallet, settings: c.settings });
}

function poolRecord(c: Ctx, campaignId: string): PoolRecord {
  const record = loadPoolRecords(poolsDir(c.env)).find((r) => r.campaignId === campaignId);
  if (!record) throw new Error(`No published allocation list for pool ${campaignId}`);
  return record;
}

// ------------------------------------------------------------------ JSON ---

const json = (value: unknown) =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(json(body));
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}") as T;
}

function positionJson(p: Position) {
  return {
    ref: `${p.utxo.input.txHash}#${p.utxo.input.outputIndex}`,
    beneficiary: p.datum.beneficiary.hash,
    locker: p.datum.locker.hash,
    total: p.total,
    remaining: p.remaining,
    claimable: p.claimable,
    progress: p.progress,
    startTime: p.datum.startTime,
    endTime: p.datum.endTime,
    recoveryTime: p.datum.recoveryTime,
    asOf: p.asOf,
  };
}

type WalletBody = { changeAddress: string; address?: string; utxos: string[] };

/**
 * The payer for a build. Browser wallets can lag behind the chain (right after
 * a transaction, Lace may still list a UTxO that was spent), and a build that
 * spends a stale UTxO is rejected at submission ("BadInputsUTxO"). So the
 * wallet's address is read from the chain provider — the source of truth —
 * and its own UTxO list is only a fallback.
 */
async function payerFor(c: Ctx, body: WalletBody): Promise<PayerSnapshotInput> {
  if (!body.changeAddress) throw new Error("Connect a wallet first.");
  if (body.address) {
    const live = await c.provider.fetchAddressUTxOs(body.address);
    if (live.length > 0) return { changeAddress: body.address, utxos: live };
  }
  if (!Array.isArray(body.utxos) || body.utxos.length === 0) {
    throw new Error("Your wallet has no funds on this network yet. Fund it and try again.");
  }
  return { changeAddress: body.changeAddress, utxos: body.utxos };
}

function parseRef(ref: string): [string, number] {
  const [txHash, index] = ref.split("#");
  if (!txHash || !/^[0-9a-f]{64}$/.test(txHash)) throw new Error(`Bad position reference: ${ref}`);
  return [txHash, Number(index ?? "0")];
}

const MINUTE = 60_000;

// ------------------------------------------------------------------ API ----

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (url.pathname === "/api/config") {
    if (ctx === null) return send(res, 200, { ready: false, error: setupError });
    const c = ctx;
    const scripts = GoteoContract.scripts(c.settings, c.env.networkId);
    const settingsUtxo = await findSettingsUtxo(c.provider, c.settings);
    const state = settingsUtxo ? decodeSettings(settingsUtxo.output.plutusData!).state : null;
    return send(res, 200, {
      ready: true,
      network: c.env.network,
      networkId: c.env.networkId,
      explorer: EXPLORERS[c.env.network] ?? EXPLORERS.preprod,
      policyId: scripts.policyId,
      poolPolicyId: GoteoPools.scripts(c.settings, c.env.networkId).policyId,
      poolAddress: GoteoPools.scripts(c.settings, c.env.networkId).poolAddress,
      vestingAddress: scripts.vestingAddress,
      vestingHash: scripts.vestingHash,
      settings: c.settings,
      config: state?.config ?? null,
      pending: state?.pending ?? null,
    });
  }

  if (ctx === null) return send(res, 503, { error: setupError });
  const c = ctx;

  if (req.method === "GET" && url.pathname === "/api/positions") {
    const address = url.searchParams.get("address") ?? "";
    const role = url.searchParams.get("role") === "creator" ? "locker" : "beneficiary";
    const positions = await contractFor(c, address).positions({ [role]: address });
    return send(res, 200, { positions: positions.map(positionJson) });
  }

  if (req.method === "GET" && url.pathname === "/api/campaign") {
    const tx = url.searchParams.get("tx") ?? "";
    const positions = await contractFor(c, "").campaignPositions(tx);
    return send(res, 200, { positions: positions.map(positionJson) });
  }

  if (req.method === "GET" && url.pathname === "/api/pools") {
    const address = url.searchParams.get("address") ?? "";
    const me = address ? paymentCredential(address).hash : null;
    const records = loadPoolRecords(poolsDir(c.env));
    const live = await poolsFor(c, address).pools();
    const now = Date.now();
    const pools = records
      .map((r) => ({ r, pool: live.find((p) => p.campaignId === r.campaignId) }))
      .filter((x) => x.pool !== undefined)
      .map(({ r, pool }) => ({
        campaignId: r.campaignId,
        createTx: r.createTx,
        unit: r.unit,
        schedule: r.schedule,
        size: pool!.state.size,
        claimedCount: pool!.claimedCount,
        remaining: pool!.remaining,
        mine: me !== null && pool!.state.locker === me,
        recoverable: now > pool!.state.recoveryTime,
        allocations: r.allocations
          .filter((a) => me !== null && a.beneficiary === me)
          .map((a) => ({ index: a.index, amount: a.amount, claimed: isClaimed(pool!.state.claimed, a.index) })),
      }));
    return send(res, 200, { pools });
  }

  if (req.method !== "POST") return send(res, 404, { error: "Not found" });
  const body = await readBody<Record<string, unknown>>(req);

  if (url.pathname === "/api/build/create") {
    const b = body as WalletBody & {
      recipients: { address: string; amount: string }[];
      unit?: string;
      startInMinutes: number;
      durationMinutes: number;
      recoveryAfterMinutes: number;
    };
    const unit = (b.unit ?? "lovelace").trim() || "lovelace";
    const recipients: Recipient[] = (b.recipients ?? []).map((r) => {
      const reward: Amounts = { [unit]: BigInt(r.amount) };
      return { address: r.address.trim(), reward };
    });
    const contract = contractFor(c, await payerFor(c, b));
    const now = await contract.now();
    const startTime = now + Math.max(0, Number(b.startInMinutes)) * MINUTE;
    const endTime = startTime + Math.max(1, Number(b.durationMinutes)) * MINUTE;
    const recoveryTime = endTime + Math.max(1, Number(b.recoveryAfterMinutes)) * MINUTE;
    const created = await contract.createCampaign({
      recipients,
      schedule: { startTime, endTime, recoveryTime },
    });
    return send(res, 200, {
      tx: created.built.tx,
      txHash: created.built.txHash,
      campaignId: created.campaignId,
      policyId: created.policyId,
      fee: created.fee,
      budget: created.budget,
      schedule: { startTime, endTime, recoveryTime },
    });
  }

  if (url.pathname === "/api/build/claim" || url.pathname === "/api/build/recover") {
    const b = body as WalletBody & { ref: string };
    const contract = contractFor(c, await payerFor(c, b));
    const [txHash, index] = parseRef(b.ref);
    const utxo = await contract.positionAt(txHash, index);
    if (!utxo) throw new Error("That position is gone (already claimed or recovered).");
    const built = url.pathname.endsWith("claim") ? await contract.claim(utxo) : await contract.recover(utxo);
    return send(res, 200, { tx: built.tx, txHash: built.txHash });
  }

  if (url.pathname === "/api/build/create-pool") {
    const b = body as WalletBody & {
      recipients: { address: string; amount: string }[];
      unit?: string;
      startInMinutes: number;
      durationMinutes: number;
      recoveryAfterMinutes: number;
    };
    const unit = (b.unit ?? "lovelace").trim() || "lovelace";
    const pools = poolsFor(c, await payerFor(c, b));
    const now = await contractFor(c, "").now();
    const startTime = now + Math.max(0, Number(b.startInMinutes)) * MINUTE;
    const endTime = startTime + Math.max(1, Number(b.durationMinutes)) * MINUTE;
    const recoveryTime = endTime + Math.max(1, Number(b.recoveryAfterMinutes)) * MINUTE;
    const created = await pools.createPool({
      recipients: (b.recipients ?? []).map((r) => ({ address: r.address.trim(), amount: BigInt(r.amount) })),
      unit,
      schedule: { startTime, endTime, recoveryTime },
    });
    // Publish the allocation list: recipients need it for their proofs.
    savePoolRecord(poolsDir(c.env), created.record);
    return send(res, 200, {
      tx: created.built.tx,
      txHash: created.built.txHash,
      campaignId: created.record.campaignId,
      fee: created.fee,
      budget: created.budget,
      size: created.tree.size,
    });
  }

  if (url.pathname === "/api/build/pool-claim") {
    const b = body as WalletBody & { campaignId: string; index: number };
    const built = await poolsFor(c, await payerFor(c, b)).claim(poolRecord(c, b.campaignId), Number(b.index));
    return send(res, 200, { tx: built.tx, txHash: built.txHash });
  }

  if (url.pathname === "/api/build/pool-recover") {
    const b = body as WalletBody & { campaignId: string };
    const built = await poolsFor(c, await payerFor(c, b)).recover(b.campaignId);
    return send(res, 200, { tx: built.tx, txHash: built.txHash });
  }

  if (url.pathname === "/api/submit") {
    const b = body as { tx: string; witness: string };
    const signed = await addWitnesses(b.tx, b.witness);
    const txHash = await c.provider.submitTx(signed);
    return send(res, 200, { txHash });
  }

  return send(res, 404, { error: "Not found" });
}

// --------------------------------------------------------------- static ----

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(res: ServerResponse, pathname: string): void {
  const relative = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^([/\\])+/, "");
  const file = join(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR) || !existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

// ----------------------------------------------------------------- main ----

await setup();

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (!url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
  api(req, res, url).catch((err) => {
    send(res, 400, { error: err instanceof Error ? err.message : String(err) });
  });
}).listen(PORT, () => {
  console.log(`Goteo is running at http://localhost:${PORT}`);
  if (ctx) {
    const scripts = GoteoContract.scripts(ctx.settings, ctx.env.networkId);
    console.log(`  network:         ${ctx.env.network}`);
    console.log(`  campaign policy: ${scripts.policyId}`);
  } else {
    console.log(`  ⚠ ${setupError}`);
  }
});
