// Goteo web app. No build step, no dependencies: the page talks to a CIP-30
// wallet in the browser and to the Goteo server (off-chain/src/server.ts),
// which builds every transaction with the tested off-chain library. The
// wallet signs; keys never leave it.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  config: null,
  walletKey: null,
  api: null,
  addressHex: null,
  address: null,
  /** Read-only: an address typed in "Explore" (no wallet needed). */
  viewAddress: null,
};

/** The address whose rewards and campaigns are shown: the wallet's, or a looked-up one. */
function owner() {
  return state.address ?? state.viewAddress;
}

// ------------------------------------------------------------- bech32 ----
// Cardano addresses are bech32 (BIP-173 checksum, no length limit). CIP-30
// wallets return them as hex bytes.

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk;
}
function hrpExpand(hrp) {
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
}
function convertBits(bytes, from, to) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const max = (1 << to) - 1;
  for (const b of bytes) {
    acc = ((acc << from) | b) & 0xffffff;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (bits > 0) out.push((acc << (to - bits)) & max);
  return out;
}
export function bech32(hrp, hex) {
  const bytes = hex.match(/../g).map((h) => parseInt(h, 16));
  const data = convertBits(bytes, 8, 5);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((p) => (mod >>> (5 * (5 - p))) & 31);
  return `${hrp}1${[...data, ...checksum].map((d) => CHARSET[d]).join("")}`;
}

// ------------------------------------------------------------- format ----

const ADA = 1_000_000n;
function isLovelace(unit) {
  return unit === "lovelace";
}
function fmtAda(lovelace) {
  const v = BigInt(lovelace);
  const whole = v / ADA;
  const frac = (v % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? "." + frac : ""} ₳`;
}
function fmtAmounts(amounts) {
  const entries = Object.entries(amounts ?? {});
  if (entries.length === 0) return "—";
  return entries
    .map(([unit, q]) => (isLovelace(unit) ? fmtAda(q) : `${BigInt(q).toLocaleString("en-US")} ${shortUnit(unit)}`))
    .join(" + ");
}
function shortUnit(unit) {
  const name = unit.slice(56);
  try {
    const text = decodeURIComponent(name.replace(/(..)/g, "%$1"));
    if (/^[\x20-\x7e]+$/.test(text)) return text;
  } catch {}
  return `${unit.slice(0, 6)}…${name.slice(0, 8)}`;
}
function short(s, n = 8) {
  return s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s;
}
function when(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
function relative(ms) {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const units = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]];
  for (const [name, size] of units) {
    if (abs >= size) {
      const n = Math.round(abs / size);
      const label = `${n} ${name}${n === 1 ? "" : "s"}`;
      return diff > 0 ? `in ${label}` : `${label} ago`;
    }
  }
  return diff > 0 ? "in less than a minute" : "just now";
}
function adaToLovelace(text) {
  const t = String(text).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error(`"${text}" is not a valid ADA amount`);
  const [whole, frac = ""] = t.split(".");
  return (BigInt(whole) * ADA + BigInt(frac.padEnd(6, "0"))).toString();
}
function txLink(hash) {
  return `<a href="${state.config.explorer}/transaction/${hash}" target="_blank" rel="noopener">${short(hash, 10)}</a>`;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// -------------------------------------------------------------- toasts ---

function toast(html, kind = "", ms = 7000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = html;
  $("#toasts").append(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

// ----------------------------------------------------------------- API ---

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function walletPayload() {
  if (!state.api) throw new Error("Connect a wallet first.");
  // The server reads the wallet's UTxOs from the chain (wallets can lag after a
  // transaction); the wallet's own list is a fallback.
  const utxos = (await state.api.getUtxos()) ?? [];
  return { changeAddress: state.addressHex, address: state.address, utxos };
}

/** Build on the server, sign in the wallet, submit through the server. */
async function signAndSubmit(path, body, label) {
  const pending = toast(`${label}: building the transaction…`, "", 0);
  try {
    const built = await api(path, { ...(await walletPayload()), ...body });
    pending.innerHTML = `${label}: please sign in your wallet…`;
    const witness = await state.api.signTx(built.tx, true);
    pending.innerHTML = `${label}: submitting…`;
    const { txHash } = await api("/api/submit", { tx: built.tx, witness });
    pending.remove();
    toast(`<b>${label} submitted.</b><br/>Tx ${txLink(txHash)} — it shows up after the next block (~20 s).`, "ok", 15000);
    setTimeout(refresh, 25_000);
    return { ...built, txHash };
  } catch (err) {
    pending.remove();
    const message = err?.info ?? err?.message ?? String(err);
    toast(`<b>${label} failed.</b><br/>${escapeHtml(message)}`, "error", 12000);
    throw err;
  }
}

// -------------------------------------------------------------- wallet ---

function wallets() {
  const c = window.cardano ?? {};
  return Object.keys(c)
    .filter((k) => typeof c[k]?.enable === "function" && c[k]?.name)
    .map((k) => ({ key: k, name: c[k].name, icon: c[k].icon }));
}

function showWalletMenu() {
  $(".wallet-menu")?.remove();
  const list = wallets();
  const menu = document.createElement("div");
  menu.className = "wallet-menu";
  menu.innerHTML = list.length
    ? list.map((w) => `<button class="btn" data-key="${w.key}"><img src="${w.icon}" alt="" width="18" height="18"/> ${escapeHtml(w.name)}</button>`).join("")
    : `<p class="hint" style="padding:8px">No Cardano wallet found. Install Lace or Eternl and switch it to <b>preprod</b>.</p>`;
  document.body.append(menu);
  menu.addEventListener("click", async (e) => {
    const key = e.target.closest("button")?.dataset.key;
    if (!key) return;
    menu.remove();
    await connect(key).catch((err) => toast(`Could not connect: ${escapeHtml(err?.info ?? err?.message ?? err)}`, "error"));
  });
  setTimeout(() => document.addEventListener("click", function close(ev) {
    if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener("click", close); }
  }), 0);
}

async function connect(key) {
  const api = await window.cardano[key].enable();
  const networkId = await api.getNetworkId();
  if (state.config && networkId !== state.config.networkId) {
    throw new Error(`Your wallet is on ${networkId === 1 ? "mainnet" : "a test network"} but Goteo runs on ${state.config.network}. Switch the wallet's network.`);
  }
  state.api = api;
  state.walletKey = key;
  state.addressHex = await api.getChangeAddress();
  state.address = bech32(networkId === 1 ? "addr" : "addr_test", state.addressHex);
  localStorage.setItem("goteo:wallet", key);
  const w = window.cardano[key];
  $("#wallet").innerHTML = `<img src="${w.icon}" alt=""/> <span class="addr" title="${state.address}">${short(state.address, 10)}</span>
    <button class="btn btn-ghost btn-small" id="disconnect">Disconnect</button>`;
  $("#disconnect").onclick = () => {
    localStorage.removeItem("goteo:wallet");
    location.reload();
  };
  state.viewAddress = null;
  if ($(".tab.active")?.dataset.tab === "explore") showTab("rewards");
  await refresh();
}

// ------------------------------------------------------------ positions ---

function positionCard(p, role) {
  const unit = Object.keys(p.total)[0] ?? "lovelace";
  const now = Date.now();
  const claimable = BigInt(p.claimable[unit] ?? 0);
  const total = BigInt(p.total[unit] ?? 0);
  const remaining = BigInt(p.remaining[unit] ?? 0);
  const claimed = total - remaining;
  const vestedPct = Math.round(p.progress * 100);
  const claimedPct = total > 0n ? Number((claimed * 1000n) / total) / 10 : 0;
  const status =
    now < p.startTime ? `Starts ${relative(p.startTime)}`
    : now < p.endTime ? `Vesting · ends ${relative(p.endTime)}`
    : now < p.recoveryTime ? "Fully vested"
    : "Recoverable by the creator";
  const fmt = (q) => (isLovelace(unit) ? fmtAda(q) : `${q.toLocaleString("en-US")} ${shortUnit(unit)}`);
  const action =
    role === "beneficiary"
      ? `<button class="btn btn-primary btn-block" data-claim="${p.ref}" ${claimable > 0n ? "" : "disabled"}>Claim ${fmt(claimable)}</button>`
      : now > p.recoveryTime
        ? `<button class="btn btn-block" data-recover="${p.ref}">Recover ${fmt(remaining)}</button>`
        : `<button class="btn btn-block" disabled>Recoverable ${relative(p.recoveryTime)}</button>`;
  const who = role === "beneficiary"
    ? `from <span class="mono">${short(p.locker, 6)}</span>`
    : `to <span class="mono">${short(p.beneficiary, 6)}</span>`;
  return `<article class="card position">
    <div class="meta"><span>${status}</span><span>${who}</span></div>
    <div class="amount">${fmt(total)}</div>
    <div class="bar" title="${vestedPct}% vested · ${claimedPct}% claimed"><span style="width:${vestedPct}%"></span><i style="width:${claimedPct}%"></i></div>
    <div class="meta"><span>${vestedPct}% vested</span><span>${when(p.startTime)} → ${when(p.endTime)}</span></div>
    <dl class="figures">
      <div class="claimable"><dt>Claimable now</dt><dd>${fmt(claimable)}</dd></div>
      <div><dt>In this position</dt><dd>${fmt(remaining)}</dd></div>
    </dl>
    ${action}
  </article>`;
}

async function loadPositions(role, target) {
  const el = $(target);
  if (!owner()) {
    el.innerHTML = `<div class="empty">Connect your wallet to see ${role === "beneficiary" ? "your rewards" : "the campaigns you funded"}
      — or look up any address in <a href="#" data-goto="explore">Explore</a>.</div>`;
    return;
  }
  el.innerHTML = `<div class="empty">Loading…</div>`;
  try {
    const q = new URLSearchParams({ address: owner(), role: role === "beneficiary" ? "beneficiary" : "creator" });
    const { positions } = await api(`/api/positions?${q}`);
    el.innerHTML = positions.length
      ? positions.map((p) => positionCard(p, role)).join("")
      : `<div class="empty">${role === "beneficiary" ? "No rewards for this address yet." : "No campaigns funded by this address yet."}</div>`;
    lockActions(el);
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

// ---------------------------------------------------------------- pools ---

function fmtUnit(unit, q) {
  return isLovelace(unit) ? fmtAda(q) : `${BigInt(q).toLocaleString("en-US")} ${shortUnit(unit)}`;
}

function poolRewardCard(pool, a) {
  const s = pool.schedule;
  return `<article class="card position pool-card">
    <div class="meta"><span class="tag">Pool reward</span><span>campaign <span class="mono">${short(pool.campaignId, 5)}</span></span></div>
    <div class="amount">${fmtUnit(pool.unit, a.amount)}</div>
    <p class="hint">Waiting in a Merkle pool. Claim it into your own vesting position: it vests ${when(s.startTime)} → ${when(s.endTime)}.</p>
    <button class="btn btn-primary btn-block" data-pool-claim="${pool.campaignId}:${a.index}">Claim into vesting</button>
  </article>`;
}

function poolCampaignCard(pool) {
  const pct = Math.round((pool.claimedCount / pool.size) * 100);
  const action = pool.recoverable
    ? `<button class="btn btn-block" data-pool-recover="${pool.campaignId}">Recover ${fmtUnit(pool.unit, pool.remaining)}</button>`
    : `<button class="btn btn-block" disabled>Recoverable ${relative(pool.schedule.recoveryTime)}</button>`;
  return `<article class="card position pool-card">
    <div class="meta"><span class="tag">Pool · Merkle</span><span>tx ${txLink(pool.createTx)}</span></div>
    <div class="amount">${pool.claimedCount} / ${pool.size} claimed</div>
    <div class="bar"><span style="width:${pct}%"></span></div>
    <div class="meta"><span>${pct}% of recipients</span><span>${when(pool.schedule.startTime)} → ${when(pool.schedule.endTime)}</span></div>
    <dl class="figures">
      <div><dt>Left in pool</dt><dd>${fmtUnit(pool.unit, pool.remaining)}</dd></div>
      <div><dt>Campaign</dt><dd class="mono">${short(pool.campaignId, 5)}</dd></div>
    </dl>
    ${action}
  </article>`;
}

async function loadPools() {
  if (!owner()) {
    $("#pool-rewards").innerHTML = "";
    $("#pool-campaigns").innerHTML = "";
    return;
  }
  try {
    const { pools } = await api(`/api/pools?${new URLSearchParams({ address: owner() })}`);
    $("#pool-rewards").innerHTML = pools
      .flatMap((p) => p.allocations.filter((a) => !a.claimed).map((a) => poolRewardCard(p, a)))
      .join("");
    $("#pool-campaigns").innerHTML = pools.filter((p) => p.mine).map(poolCampaignCard).join("");
    lockActions($("#pool-rewards"));
    lockActions($("#pool-campaigns"));
  } catch (err) {
    $("#pool-rewards").innerHTML = "";
    toast(`Could not load pools: ${escapeHtml(err.message)}`, "error");
  }
}

async function refresh() {
  renderViewing();
  await Promise.all([
    loadPositions("beneficiary", "#rewards"),
    loadPositions("creator", "#campaigns"),
    loadPools(),
    loadLivePools(),
  ]);
}

/** Looking at someone else's address: actions need that address's wallet. */
function lockActions(el) {
  if (state.api) return;
  el.querySelectorAll("[data-claim],[data-recover],[data-pool-claim],[data-pool-recover]").forEach((b) => {
    b.disabled = true;
    b.title = "Connect the wallet of this address to sign";
  });
}

function renderViewing() {
  $$("[data-viewing]").forEach((el) => {
    el.hidden = !(state.viewAddress && !state.address);
    el.innerHTML = el.hidden ? "" : `Viewing <span class="mono">${short(state.viewAddress, 14)}</span> · read-only
      <button class="btn btn-ghost btn-small" data-clear-view>Clear</button>`;
  });
}

// -------------------------------------------------------------- explore ---

function livePoolCard(pool) {
  const pct = Math.round((pool.claimedCount / pool.size) * 100);
  return `<article class="card position pool-card">
    <div class="meta"><span class="tag">Pool · Merkle</span><a href="${state.config.explorer}/transaction/${pool.createTx}" target="_blank" rel="noopener">creation tx ↗</a></div>
    <div class="amount">${pool.claimedCount} / ${pool.size} claimed</div>
    <div class="bar"><span style="width:${pct}%"></span></div>
    <div class="meta"><span>${pct}% of recipients</span><span>vests ${when(pool.schedule.startTime)} → ${when(pool.schedule.endTime)}</span></div>
    <dl class="figures">
      <div><dt>Left in pool</dt><dd>${fmtUnit(pool.unit, pool.remaining)}</dd></div>
      <div><dt>Recovery</dt><dd>${relative(pool.schedule.recoveryTime)}</dd></div>
    </dl>
  </article>`;
}

async function loadLivePools() {
  const el = $("#live-pools");
  try {
    const { pools } = await api("/api/pools");
    el.innerHTML = pools.length
      ? pools.map(livePoolCard).join("")
      : `<div class="empty">No pool is open right now. Connect a wallet and create one in <a href="#" data-goto="create">Create campaign</a> (mode: Pool · Merkle).</div>`;
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

// Runs of both modes on preprod (see the README). Shown only on preprod.
const PROOFS = [
  {
    title: "Direct campaign",
    lead: "50 ₳ + 30 ₳ to two recipients, vesting over 10 minutes. Created and claimed from this web app with Lace.",
    steps: [
      ["Create: mint the campaign token, lock 2 vesting positions, pay the 1% fee — one tx", "0f28bef4fe7a674ca958dea324b19e36b5cfd6435ed3c317554d76b7d7bb6c41"],
      ["Claim the vested share, mid-schedule", "f798dd61817773d75708371b79389e90d69eb1a370e8d85ff805061faefdaf16"],
      ["Claim again later", "eeee3d2590667b7975869623c4b6fc1a5cffc581c3261af9769abfb4a25ff428"],
      ["Claim the rest once fully vested", "e035f77c7819c8aa4aeb86e780dec45d2aa0bd9f558ae4cf75fece78899c2ff1"],
      ["Creator recovers the 30 ₳ nobody claimed", "06c65c6362791049a9503324e9b1b246ed51966b1d751b702382feb2a2c1014d"],
    ],
  },
  {
    title: "Pool · Merkle campaign",
    lead: "100 ₳ for 4 recipients in one pool UTxO. Each claim carries a Merkle proof and lands in the recipient's own vesting position.",
    steps: [
      ["Create the pool: budget + campaign token + Merkle root + 1% fee — one tx", "c781d82cd69a0f17275c392b6ecd292bca29f71ebca82797ef366015c322964f"],
      ["Recipient #1 claims 25 ₳ from the command line", "33287710170d1a1ee9026cc37f67eb860144bf4e46a5a70a859b06185ef10b31"],
      ["Recipient #0 claims 40 ₳ from this web app with Lace", "55df4005f1437a1bb1051925a5e73548760b3a9b79942828da9392e501a2fb3f"],
      ["Creator recovers the 35 ₳ left and burns the token", "d936f7caa134f04cf0494845e5cfb6fe37b449c629d9af70f490f831b1ecf449"],
    ],
  },
];

function renderProofs(c) {
  const el = $("#proofs");
  if (c.network !== "preprod") {
    el.innerHTML = `<div class="empty">The recorded runs are on preprod; this server runs on ${escapeHtml(c.network)}.</div>`;
    return;
  }
  el.innerHTML = PROOFS.map((p) => `<article class="card proof">
    <h3>${p.title}</h3>
    <p class="hint">${p.lead}</p>
    <ol>${p.steps.map(([label, hash]) => `<li><a href="${c.explorer}/transaction/${hash}" target="_blank" rel="noopener">${label}</a>
      <span class="mono">${short(hash, 6)}</span></li>`).join("")}</ol>
  </article>`).join("");
}

$("#lookup").onsubmit = async (e) => {
  e.preventDefault();
  const address = $("#lookup-address").value.trim();
  if (!/^addr(_test)?1[02-9ac-hj-np-z]{20,}$/.test(address)) {
    toast("That does not look like a Cardano address (addr_test1…).", "error");
    return;
  }
  if (state.address) {
    toast("Disconnect your wallet to look at another address.", "error");
    return;
  }
  state.viewAddress = address;
  showTab("rewards");
  await refresh();
};

document.addEventListener("click", async (e) => {
  const poolClaim = e.target.closest("[data-pool-claim]");
  const poolRecover = e.target.closest("[data-pool-recover]");
  if (poolClaim || poolRecover) {
    const btn = poolClaim ?? poolRecover;
    btn.disabled = true;
    try {
      if (poolClaim) {
        const [campaignId, index] = poolClaim.dataset.poolClaim.split(":");
        await signAndSubmit("/api/build/pool-claim", { campaignId, index: Number(index) }, "Pool claim");
      } else {
        await signAndSubmit("/api/build/pool-recover", { campaignId: poolRecover.dataset.poolRecover }, "Pool recovery");
      }
    } catch {
      btn.disabled = false;
    }
    return;
  }
  const claim = e.target.closest("[data-claim]");
  const recover = e.target.closest("[data-recover]");
  const btn = claim ?? recover;
  if (!btn) return;
  btn.disabled = true;
  try {
    if (claim) await signAndSubmit("/api/build/claim", { ref: claim.dataset.claim }, "Claim");
    else await signAndSubmit("/api/build/recover", { ref: recover.dataset.recover }, "Recovery");
  } catch {
    btn.disabled = false;
  }
});

// --------------------------------------------------------------- create ---

function addRow(address = "", amount = "") {
  const row = document.createElement("div");
  row.className = "recipient";
  row.innerHTML = `<input placeholder="addr_test1…" value="${escapeHtml(address)}" spellcheck="false" aria-label="Recipient address"/>
    <input placeholder="Amount" value="${escapeHtml(amount)}" inputmode="decimal" aria-label="Amount"/>
    <button type="button" class="btn btn-ghost" title="Remove">✕</button>`;
  row.querySelector("button").onclick = () => { row.remove(); updateSummary(); };
  row.addEventListener("input", updateSummary);
  $("#rows").append(row);
}

function readRecipients() {
  const token = $("#asset-kind").value === "token";
  return $$("#rows .recipient")
    .map((row) => {
      const [address, amount] = [...row.querySelectorAll("input")].map((i) => i.value.trim());
      return { address, amount };
    })
    .filter((r) => r.address || r.amount)
    .map((r) => {
      if (!/^addr(_test)?1[0-9a-z]+$/.test(r.address)) throw new Error(`Invalid address: ${r.address || "(empty)"}`);
      const amount = token ? (/^\d+$/.test(r.amount) ? r.amount : (() => { throw new Error(`Token amounts are whole numbers: ${r.amount}`); })()) : adaToLovelace(r.amount);
      if (BigInt(amount) <= 0n) throw new Error("Amounts must be positive");
      return { address: r.address, amount };
    });
}

function scheduleMinutes() {
  const v = (id) => Number($(`#${id}`).value) * Number($(`#${id}-unit`).value);
  return { startInMinutes: v("start-in"), durationMinutes: v("duration"), recoveryAfterMinutes: v("recovery") };
}

function mode() {
  return document.querySelector('input[name="mode"]:checked')?.value ?? "direct";
}

function updateSummary() {
  $("#mode-hint").textContent = mode() === "pool"
    ? "Any number of recipients: paste a CSV. Everyone gets the same asset; each claims their own allocation."
    : "One vesting position per recipient (up to 30 per campaign).";
  const s = scheduleMinutes();
  const start = Date.now() + s.startInMinutes * 60_000;
  const end = start + s.durationMinutes * 60_000;
  const recovery = end + s.recoveryAfterMinutes * 60_000;
  $("#timeline").innerHTML = `<div>Starts <b>${when(start)}</b></div><div>Fully vested <b>${when(end)}</b></div><div>You can recover leftovers from <b>${when(recovery)}</b></div>`;
  const token = $("#asset-kind").value === "token";
  const unit = token ? $("#unit").value.trim() : "lovelace";
  const fmt = (q) => (token ? `${q.toLocaleString("en-US")} ${unit ? shortUnit(unit) : "tokens"}` : fmtAda(q));
  try {
    const recipients = readRecipients();
    const budget = recipients.reduce((sum, r) => sum + BigInt(r.amount), 0n);
    const feeBps = BigInt(state.config?.config?.feeBps ?? 0);
    // A pool also holds 2 ₳ of min-ada (returned at recovery); for ADA pools
    // the fee is charged on everything the pool holds.
    const poolMin = mode() === "pool" ? 2_000_000n : 0n;
    const fee = ((budget + (token ? 0n : poolMin)) * feeBps) / 10_000n;
    // Every output needs min-ada: the treasury output carries at least 1.5 ₳
    // (2 ₳ when the fee is in tokens), so small campaigns pay that floor.
    const floor = fee > 0n ? (token ? 2_000_000n : 1_500_000n) : 0n;
    const adaFee = token ? floor : fee > floor ? fee : floor;
    $("#sum-count").textContent = recipients.length;
    $("#sum-budget").textContent = fmt(budget);
    $("#sum-fee").textContent = token
      ? `${fmt(fee)} + ${fmtAda(adaFee)} (${Number(feeBps) / 100}%)`
      : `${fmtAda(adaFee)} (${Number(feeBps) / 100}%${adaFee > fee ? ", min 1.5 ₳" : ""})`;
    $("#sum-total").textContent = token
      ? `${fmt(budget + fee)} + ${fmtAda(adaFee + poolMin)}`
      : fmtAda(budget + adaFee + poolMin);
  } catch {
    $("#sum-total").textContent = "—";
  }
}

$("#add-row").onclick = () => addRow();
$("#add-me").onclick = () => {
  if (!state.address) return toast("Connect your wallet first.", "error");
  const empty = $$("#rows .recipient").find((r) => !r.querySelector("input").value.trim());
  if (empty) empty.querySelector("input").value = state.address;
  else addRow(state.address, "");
  updateSummary();
};
$("#toggle-csv").onclick = () => { $("#csv-wrap").hidden = !$("#csv-wrap").hidden; };
$("#load-csv").onclick = () => {
  const lines = $("#csv").value.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  $("#rows").innerHTML = "";
  for (const line of lines) {
    const [address, amount] = line.split(/[,;\t ]+/);
    addRow(address ?? "", amount ?? "");
  }
  $("#csv-wrap").hidden = true;
  updateSummary();
};
$("#asset-kind").onchange = () => { $("#unit-wrap").hidden = $("#asset-kind").value !== "token"; updateSummary(); };
$("#create-form").addEventListener("input", updateSummary);
$("#create-form").addEventListener("change", updateSummary);

$("#create-form").onsubmit = async (e) => {
  e.preventDefault();
  let recipients;
  try {
    recipients = readRecipients();
    if (recipients.length === 0) throw new Error("Add at least one recipient.");
  } catch (err) {
    toast(escapeHtml(err.message), "error");
    return;
  }
  const token = $("#asset-kind").value === "token";
  const unit = token ? $("#unit").value.trim() : "lovelace";
  if (token && !/^[0-9a-f]{56}([0-9a-f]{2}){0,32}$/.test(unit)) {
    toast("Enter the token unit: policy id (56 hex) + asset name in hex.", "error");
    return;
  }
  const btn = $("#create-btn");
  btn.disabled = true;
  try {
    const pool = mode() === "pool";
    if (!pool && recipients.length > 30) throw Object.assign(new Error("Direct campaigns take up to 30 recipients: switch to Pool mode."), { shown: false });
    const created = await signAndSubmit(pool ? "/api/build/create-pool" : "/api/build/create", { recipients, unit, ...scheduleMinutes() }, pool ? "Pool" : "Campaign");
    toast(`${pool ? "Pool" : "Campaign"} id <span class="mono">${short(created.campaignId, 10)}</span> · fee ${fmtAmounts(created.fee)}${pool ? ` · ${created.size} recipients can now claim` : ""}`, "ok", 20000);
    $("#rows").innerHTML = "";
    addRow();
    updateSummary();
  } catch (err) {
    if (err?.shown === false) toast(escapeHtml(err.message), "error");
  } finally {
    btn.disabled = false;
  }
};

// ---------------------------------------------------------------- tabs ----

function showTab(name) {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  $$(".panel").forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
  if (name === "create") updateSummary();
}
$$(".tab").forEach((tab) => {
  tab.onclick = () => showTab(tab.dataset.tab);
});
$$("[data-refresh]").forEach((b) => { b.onclick = refresh; });
document.addEventListener("click", (e) => {
  const go = e.target.closest("[data-goto]");
  if (go) {
    e.preventDefault();
    showTab(go.dataset.goto);
  }
  if (e.target.closest("[data-clear-view]")) {
    state.viewAddress = null;
    refresh();
  }
});

// ---------------------------------------------------------------- boot ----

function renderProtocol(c) {
  const link = (path, text) => `<a href="${c.explorer}/${path}" target="_blank" rel="noopener" class="mono">${text}</a>`;
  const cfg = c.config;
  $("#protocol").innerHTML = `
    <dt>Network</dt><dd>${c.network}</dd>
    <dt>Direct campaign policy id</dt><dd>${link(`tokenPolicy/${c.policyId}`, c.policyId)}</dd>
    <dt>Pool campaign policy id</dt><dd>${link(`tokenPolicy/${c.poolPolicyId}`, c.poolPolicyId)}</dd>
    <dt>Pools (Merkle) script</dt><dd>${link(`address/${c.poolAddress}`, c.poolAddress)}</dd>
    <dt>Positions (vesting script)</dt><dd>${link(`address/${c.vestingAddress}`, c.vestingAddress)}</dd>
    <dt>Settings NFT</dt><dd class="mono">${c.settings.policyId}.${c.settings.tokenName}</dd>
    <dt>Settings address</dt><dd>${link(`address/${c.settings.address}`, c.settings.address)}</dd>
    <dt>Fee</dt><dd>${cfg ? `${cfg.feeBps / 100}% of every campaign budget` : "—"}</dd>
    <dt>Treasury key</dt><dd class="mono">${cfg?.treasury ?? "—"}</dd>
    <dt>Status</dt><dd>${cfg ? (cfg.paused ? "Paused — no new campaigns" : "Live") : "—"}</dd>
    ${c.pending ? `<dt>Pending change</dt><dd>fee ${c.pending.config.feeBps / 100}%${c.pending.config.paused ? ", paused" : ""} — applies after ${when(c.pending.applyAfter)}</dd>` : ""}`;
}

async function boot() {
  addRow();
  $("#connect").onclick = (e) => { e.stopPropagation(); showWalletMenu(); };
  let config;
  try {
    config = await api("/api/config");
  } catch (err) {
    $("#banner").hidden = false;
    $("#banner").textContent = `Cannot reach the Goteo server: ${err.message}`;
    return;
  }
  if (!config.ready) {
    $("#banner").hidden = false;
    $("#banner").textContent = config.error;
    $("#network").textContent = "not configured";
    return;
  }
  state.config = config;
  $("#network").textContent = config.network;
  $("#network").classList.add("live");
  $("#stat-fee").textContent = config.config ? `${config.config.feeBps / 100}%` : "—";
  $("#stat-status").textContent = config.config ? (config.config.paused ? "Paused" : "Live") : "Not found";
  renderProtocol(config);
  renderProofs(config);
  updateSummary();
  const saved = localStorage.getItem("goteo:wallet");
  if (saved && window.cardano?.[saved]) await connect(saved).catch(() => localStorage.removeItem("goteo:wallet"));
  else refresh();
}

// Wallet extensions inject window.cardano shortly after load.
window.addEventListener("load", () => setTimeout(boot, 300));
