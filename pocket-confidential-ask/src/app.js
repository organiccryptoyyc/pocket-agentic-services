// Pocket Confidential "scan and ask" page: question -> figures -> wallet -> one payment -> answer.
// Everything sensitive happens on this device: the figures are sealed here to the PROOF Liskov job's
// key, the payment is signed by the user's own wallet, and the answer is checked and opened here.
// The page's server only forwards the sealed request and the signed payment to the Agentic Portal
// (which does not accept calls from other websites) and hands out the job's public key.
import * as pc from "./pc.js";

const API = new URL("api/", location.href).href;
const CHAINS = ["ethereum", "base", "arbitrum", "optimism", "polygon"];
const BASE_CHAIN = { id: 8453, hex: "0x2105", network: "eip155:8453", name: "Base" };
// The portal cuts relays off before a long wait ends, so the paid submit does not wait (0); the
// answer is collected through /api/answer instead.
const WAIT_S = 0;
// A well-known public wallet for demos: anyone can check a public address's stablecoins (read only).
const EXAMPLE_WALLET = "0x94845333028B1204Fbe14E1278Fd4Adde46B22ce";
const $ = (s) => document.querySelector(s);
const state = { q: null, f: {}, address: null, eth: null, run: null, example: false };

const QUESTIONS = {
  pay: { title: "Is it safe to pay this vendor?", service: "payment-check", blurb: "Screens the vendor against sanctions lists and checks your wallets can cover it." },
  prove: { title: "Prove I hold at least $X", service: "reserve-proof", blurb: "A signed statement that YOUR connected wallet holds at least an amount, without showing the wallet or balance." },
  watch: { title: "Are my stablecoins above $X?", service: "covenant-monitor", blurb: "Checks your wallets against a minimum and keeps watching for the rest of the day." },
  stress: { title: "Does my treasury survive a bad month?", service: "treasury-stress", blurb: "Stress-tests your holdings against today's market and a bad month. No wallet needed." },
};

// ---- small helpers ------------------------------------------------------------------------
const usd = (v) => { const n = Number(String(v ?? "").replace(/[$,\s]/g, "")); return Number.isFinite(n) && n > 0 ? n : null; };
const fmt = (n) => "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
function show(id) {
  for (const s of document.querySelectorAll("section.step")) s.hidden = s.id !== id;
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function status(msg, kind = "") { const el = $("#status"); el.textContent = msg; el.className = "status " + kind; }

// ---- step 1: the question -----------------------------------------------------------------
function renderQuestions() {
  $("#questions").innerHTML = Object.entries(QUESTIONS).map(([k, q]) =>
    `<button class="choice" data-q="${k}"><b>${esc(q.title)}</b><span>${esc(q.blurb)}</span></button>`).join("");
  for (const b of document.querySelectorAll("#questions .choice")) b.onclick = () => { state.q = b.dataset.q; renderFigures(); show("s-figures"); };
}

// ---- step 2: figures ------------------------------------------------------------------------
const FIELDS = {
  pay: [
    ["vendor_name", "Vendor name", "Northwind Office Supplies", false],
    ["vendor_domain", "Vendor website (optional)", "northwind.example", false],
    ["vendor_wallet", "Vendor wallet address (optional)", "0x...", false],
    ["payment_usd", "How much are you paying? (USD)", "25000", true],
    ["reserve_usd", "How much must stay in your wallets afterwards? (USD)", "10000", true],
  ],
  prove: [
    ["reserve_usd", "Prove you hold at least (USD)", "50000", true],
    ["challenge", "Reference from whoever asked for the proof, e.g. their invoice number (optional: leave blank and we make one)", "INV-2026-0042", false],
  ],
  watch: [["reserve_usd", "Your stablecoins should stay above (USD)", "100000", true]],
  stress: [
    ["stable", "Stablecoins and cash (USD)", "2000000", false],
    ["major", "BTC and ETH (USD)", "4500000", false],
    ["own_token", "Your own token (USD)", "1500000", false],
    ["alt", "Other tokens (USD)", "0", false],
    ["floor", "Cash you must always keep (USD)", "3000000", true],
  ],
};
function renderFigures() {
  const q = QUESTIONS[state.q];
  $("#fig-title").textContent = q.title;
  $("#fields").innerHTML = FIELDS[state.q].map(([k, label, ph, req]) =>
    `<label>${esc(label)}${req ? " *" : ""}<input id="f-${k}" placeholder="${esc(ph)}" value="${esc(state.f[k] ?? "")}" autocomplete="off"></label>`).join("");
  $("#fig-error").textContent = "";
}
function readFigures() {
  const f = {};
  for (const [k, , , req] of FIELDS[state.q]) {
    f[k] = $(`#f-${k}`).value.trim();
    if (req && !f[k]) throw new Error("Please fill in the fields marked *.");
  }
  if (state.q === "pay") {
    if (!f.vendor_name && !f.vendor_domain && !f.vendor_wallet) throw new Error("Give the vendor's name, website or wallet.");
    if (f.vendor_wallet && !/^0x[0-9a-fA-F]{40}$/.test(f.vendor_wallet)) throw new Error("The vendor wallet must be a 0x address.");
    if (!usd(f.payment_usd)) throw new Error("The payment must be a dollar amount above zero.");
    if (!usd(f.reserve_usd)) throw new Error("The amount to keep must be above zero.");
  } else if (state.q === "stress") {
    for (const k of ["stable", "major", "own_token", "alt"]) if (f[k] && usd(f[k]) === null && Number(f[k]) !== 0) throw new Error("Amounts must be dollar figures.");
    if (!["stable", "major", "own_token", "alt"].some((k) => usd(f[k]))) throw new Error("Enter at least one holding.");
    if (!usd(f.floor)) throw new Error("The cash you must keep must be above zero.");
  } else if (!usd(f.reserve_usd)) throw new Error("The amount must be above zero.");
  if (f.challenge && (f.challenge.length > 120 || /[\r\n]/.test(f.challenge))) throw new Error("Keep the reference to one short line.");
  if (state.q === "prove" && /^0x[0-9a-fA-F]{40}$/.test(f.challenge || "")) throw new Error("That is a wallet address, not a reference. A proof covers the wallet you connect (it signs for it), so it can't prove someone else's wallet. To check another wallet, go back and pick \"Are my stablecoins above $X?\".");
  state.f = f;
}

// ---- step 3: wallet -------------------------------------------------------------------------
function wallets() {
  const found = [];
  window.addEventListener("eip6963:announceProvider", (e) => found.push(e.detail));
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return found;
}
async function connect(provider) {
  const accts = await provider.request({ method: "eth_requestAccounts" });
  state.eth = provider;
  state.address = accts[0];
  $("#addr").textContent = state.address;
  $("#wallet-done").hidden = false;
  $("#check-other").hidden = state.q === "prove";
  $("#example-box").hidden = state.q === "prove" || state.q === "stress";
}
// Deep links that open this page inside a wallet app's own browser (a phone camera opens it in the
// ordinary browser, which has no wallet). Only the page address travels: never the figures.
function walletLinks() {
  const here = location.origin + location.pathname;
  return `<a class="btn" href="https://metamask.app.link/dapp/${esc(here.replace(/^https?:\/\//, ""))}">Open in MetaMask</a>
    <a class="btn" href="https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(here)}">Open in Coinbase Wallet</a>
    <a class="btn" href="https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(here)}">Open in Trust Wallet</a>`;
}
function walletOptions(list) {
  return list.length ? list : (window.ethereum ? [{ info: { name: "Browser wallet", uuid: "injected" }, provider: window.ethereum }] : []);
}
function renderWallet() {
  const needsWallet = state.q !== "stress";
  $("#wallet-why").textContent = needsWallet
    ? "Connect the wallet you'll pay from. We'll also check its stablecoins on Ethereum, Base, Arbitrum, Optimism and Polygon."
    : "Connect the wallet you'll pay from ($0.025 in USDC on Base).";
  $("#check-other").hidden = true;
  $("#wallet-done").hidden = !state.address;
  const list = wallets();
  setTimeout(() => {
    const opts = walletOptions(list);
    if (!opts.length) {
      $("#wallet-buttons").innerHTML = `<p>No wallet in this browser. Open this page inside your wallet app (you'll start again there):</p>${walletLinks()}
        <p class="small">On a computer: install MetaMask, Rabby or Coinbase Wallet in this browser, then reload.</p>`;
      return;
    }
    $("#wallet-buttons").innerHTML = opts.map((o, i) => `<button class="btn" data-i="${i}">Connect ${esc(o.info.name)}</button>`).join("");
    for (const b of document.querySelectorAll("#wallet-buttons button")) b.onclick = async () => {
      try { await connect(opts[Number(b.dataset.i)].provider); } catch (e) { $("#wallet-error").textContent = "The wallet did not connect: " + (e.message || e); }
    };
    // Inside a wallet app there is one wallet: ask it straight away, so this step is just a confirmation.
    if (opts.length === 1 && !state.address) connect(opts[0].provider).catch(() => { /* the button stays */ });
  }, 150);
}
function walletsToCheck() {
  const extra = ($("#other-wallets").value || "").split(/[\s,]+/).filter(Boolean);
  for (const a of extra) if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`"${a}" is not a 0x wallet address.`);
  const list = [...new Set([state.example ? EXAMPLE_WALLET : state.address, ...extra].map((a) => a.toLowerCase()))].slice(0, 4);
  return list.flatMap((address) => CHAINS.map((chain) => ({ chain, address })));
}

// ---- step 4: review ----------------------------------------------------------------------------
function summary() {
  const f = state.f;
  if (state.q === "pay") return `Can I pay ${esc(f.vendor_name || f.vendor_domain || f.vendor_wallet)} ${fmt(usd(f.payment_usd))} and still keep ${fmt(usd(f.reserve_usd))} in my wallets?`;
  if (state.q === "prove") return `Prove I hold at least ${fmt(usd(f.reserve_usd))} in stablecoins, without showing my wallet.`;
  if (state.q === "watch") return `Are my stablecoins above ${fmt(usd(f.reserve_usd))}?`;
  return `Does my treasury keep ${fmt(usd(f.floor))} in cash through a bad month?`;
}

// ---- the run: key, seal, pay, answer -------------------------------------------------------
async function api(path, body, headers = {}) {
  const r = await fetch(API + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", accept: "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, headers: r.headers };
}
const unwrap = (j) => (j && j.data && typeof j.data === "object" ? j.data : j);

async function buildInput(run) {
  const f = state.f;
  if (state.q === "pay") {
    run.reply = pc.newReplyKey();
    const vendor = {};
    if (f.vendor_name) vendor.name = f.vendor_name;
    if (f.vendor_domain) vendor.domain = f.vendor_domain.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (f.vendor_wallet) { vendor.wallet = f.vendor_wallet.toLowerCase(); vendor.chain = "base"; }
    return { vendor, payment_usd: usd(f.payment_usd), wallets: run.wallets, reserve_usd: usd(f.reserve_usd), reply_key: run.reply.pubB64u };
  }
  if (state.q === "watch") return { wallets: run.wallets, reserve_usd: usd(f.reserve_usd) };
  if (state.q === "stress") {
    const positions = ["stable", "major", "own_token", "alt"].filter((k) => usd(f[k])).map((k) => ({ id: k, class: k, amount_usd: usd(f[k]), liquid: true }));
    return { positions, liquidity_floor_usd: usd(f.floor) };
  }
  // prove: the wallet signs a free message naming itself and the challenge (no gas, no payment).
  const challenge = f.challenge || `proof-${new Date().toISOString().slice(0, 10)}-${pc.hex(crypto.getRandomValues(new Uint8Array(4)))}`;
  status("Your wallet will ask you to sign a message proving you control it. This is free.");
  const signature = await state.eth.request({ method: "personal_sign", params: [utf8hex(pc.ownershipMessage(state.address, challenge)), state.address] });
  run.challenge = challenge;
  return { wallets: CHAINS.map((chain) => ({ chain, address: state.address.toLowerCase(), signature })), reserve_usd: usd(f.reserve_usd), challenge, salt: pc.hex(crypto.getRandomValues(new Uint8Array(16))) };
}
const utf8hex = (s) => "0x" + pc.hex(new TextEncoder().encode(s));

function b64json(o) { const b = new TextEncoder().encode(JSON.stringify(o)); let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); }
function unb64json(s) { const t = atob(s); return JSON.parse(new TextDecoder().decode(Uint8Array.from(t, (c) => c.charCodeAt(0)))); }

// x402 v2 "exact" on Base: the wallet signs a USDC TransferWithAuthorization for the quoted terms
// (the same payment the Agentic Portal's own Try it makes). Nothing moves until the portal settles.
async function pay(path, body) {
  const quote = await api(path, body);
  if (quote.status !== 402) return quote;
  const hdr = quote.headers.get("payment-required");
  const offer = hdr ? unb64json(hdr) : quote.json;
  const terms = (offer && offer.accepts || []).find((a) => a.scheme === "exact" && a.network === BASE_CHAIN.network);
  if (!terms) throw new Error("The portal did not offer a Base USDC payment.");
  if (BigInt(terms.amount) > 100000n) throw new Error(`Unexpected price: ${terms.amount} atomic units.`);
  const chain = await state.eth.request({ method: "eth_chainId" });
  if (Number(chain) !== BASE_CHAIN.id) {
    status("Your wallet will ask to switch to Base.");
    await state.eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN.hex }] });
  }
  // Check the USDC balance first (through the wallet's own connection): a payment the wallet cannot
  // cover is refused by the facilitator with no clear reason.
  let bal = null;
  try {
    const data = "0x70a08231" + state.address.toLowerCase().slice(2).padStart(64, "0");
    bal = BigInt(await state.eth.request({ method: "eth_call", params: [{ to: terms.asset, data }, "latest"] }));
  } catch { /* balance unreadable: let the facilitator decide */ }
  if (bal !== null && bal < BigInt(terms.amount)) {
    throw new Error(`This wallet has $${(Number(bal) / 1e6).toFixed(3)} USDC on Base; each answer costs $${(Number(terms.amount) / 1e6).toFixed(3)}. Add USDC on Base and try again. Nothing was paid.`);
  }
  const now = Math.floor(Date.now() / 1000);
  const auth = { from: state.address, to: terms.payTo, value: terms.amount, validAfter: String(now - 60), validBefore: String(now + Math.max(60, terms.maxTimeoutSeconds)),
    nonce: "0x" + pc.hex(crypto.getRandomValues(new Uint8Array(32))) };
  const typed = {
    types: {
      EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
      TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }],
    },
    domain: { name: terms.extra.name, version: terms.extra.version, chainId: BASE_CHAIN.id, verifyingContract: terms.asset },
    primaryType: "TransferWithAuthorization",
    message: auth,
  };
  status(`Confirm the payment of $${(Number(terms.amount) / 1e6).toFixed(3)} USDC in your wallet.`);
  const signature = await state.eth.request({ method: "eth_signTypedData_v4", params: [state.address, JSON.stringify(typed)] });
  const extra = {};
  if (offer.resource) extra.resource = offer.resource;
  if (offer.extensions) extra.extensions = offer.extensions;
  status("Paid. The confidential job is working on your answer (up to 30 seconds)...");
  const paid = await api(path, body, { "payment-signature": b64json({ x402Version: 2, ...extra, accepted: terms, payload: { signature, authorization: auth } }) });
  const settle = paid.headers.get("payment-response");
  try { paid.settlement = settle ? unb64json(settle) : null; } catch { paid.settlement = null; }
  return paid;
}

async function run() {
  $("#go").disabled = true;
  $("#answer").innerHTML = "";
  try {
    const r = { started: new Date().toISOString() };
    state.run = r;
    if (state.q !== "stress") r.wallets = walletsToCheck();
    status("Fetching the confidential job's public key...");
    const k = unwrap((await api("key")).json);
    const problems = pc.verifyAnnouncement(k);
    if (problems.length) throw new Error("The job's key did not check out (" + problems.join("; ") + "). Nothing was sent.");
    r.key = k.announcement;
    const input = await buildInput(r);
    status("Encrypting your question on this device...");
    const { request } = await pc.seal(QUESTIONS[state.q].service, input, r.key.encryption_public_key);
    r.request_id = request.request_id;
    r.commitment = request.input_commitment;
    let resp = await pay("submit", WAIT_S > 0 ? { request, wait: WAIT_S } : { request });
    r.settlement = resp.settlement;
    let body = unwrap(resp.json);
    if (resp.status >= 400 || !body) {
      const code = body && body.error && body.error.code;
      if (code === "PAYMENT_INVALID") throw new Error("Pocket's payment processor refused the payment, so nothing was charged. Check this wallet holds at least $0.025 USDC on Base, and that it is an ordinary wallet (some smart-contract wallets cannot sign this kind of payment).");
      throw new Error((body && body.error && body.error.message) || `The service answered ${resp.status}.`);
    }
    // The paid submit returns at once; collect the answer through this page's server (free: the
    // request is already paid for). Up to 90 s, then offer a paid check through the portal.
    for (let i = 0; i < 45 && (body.status === "queued" || body.status === "working"); i++) {
      status(`Paid. The confidential job is working on your answer (${i * 2} s)...`);
      await new Promise((ok) => setTimeout(ok, 2000));
      const a = await api("answer", { request_id: r.request_id });
      if (a.status === 200 && a.json) body = unwrap(a.json);
    }
    if (body.status === "queued" || body.status === "working") {
      showPending();
      return;
    }
    await showAnswer(body);
  } catch (e) {
    status(e.code === 4001 ? "You cancelled in your wallet. Nothing was paid." : String(e.message || e), "bad");
  } finally {
    $("#go").disabled = false;
  }
}
function showPending() {
  status("Your answer is still being worked on. Checking again costs another $0.025.", "warn");
  $("#answer").innerHTML = `<button class="btn primary" id="again">Check for my answer ($0.025)</button>`;
  $("#again").onclick = async () => {
    try {
      const resp = await pay("result", { request_id: state.run.request_id });
      const body = unwrap(resp.json);
      if (body && (body.status === "queued" || body.status === "working")) return showPending();
      await showAnswer(body);
    } catch (e) { status(String(e.message || e), "bad"); }
  };
}

// ---- step 5: the answer in plain words ---------------------------------------------------------
function plain(q, res, extra) {
  if (q === "pay") {
    const v = res.verdict === "clear_to_pay" ? "Clear to pay" : res.verdict === "review" ? "Check before paying" : "Could not fully check";
    const lines = (res.reasons || []).map((x) => `<li>${esc(x)}</li>`).join("");
    return `<h3 class="${res.verdict === "clear_to_pay" ? "good" : "warn"}">${v}</h3>${lines ? `<ul>${lines}</ul>` : ""}
      <p>Vendor screening: ${esc(res.screening?.summary ?? "not run")}.</p>
      ${res.affordability ? `<p>Your wallets after paying: ${res.affordability.reserve_holds_after_payment ? "still above what you need to keep" : esc(res.affordability.headroom_after_payment || "below what you need to keep")}.</p>` : ""}
      <p class="small">This is a lead for a person to review, never an instruction not to pay. Not advice.</p>`;
  }
  if (q === "prove") {
    return `<h3 class="${res.status === "covered" ? "good" : "warn"}">${res.status === "covered" ? "Proven" : "Not proven"}</h3>
      <p>"${esc(res.statement)}"</p><p class="small">Your connected wallet, checked on ${esc(res.wallets ? res.wallets.submitted : 5)} chains (Ethereum, Base, Arbitrum, Optimism, Polygon); stablecoins only.</p><p>Proof reference: <b class="wrap">${esc(extra.challenge)}</b>. Send the proof (the "Copy for my AI" text) to whoever asked: it names no wallet and no balance.</p>`;
  }
  if (q === "watch") {
    const latest = res.watch && (res.watch.alert || res.watch.latest);
    const st = latest && latest.result ? latest.result.status : res.status;
    return `<h3 class="${st === "within_limits" ? "good" : "warn"}">${st === "within_limits" ? "Above your minimum" : st === "limit_crossed" ? "Below your minimum" : esc(st)}</h3>
      <p>The watch keeps checking about every 30 minutes for the rest of the day; ask again to see later checks.</p>`;
  }
  const crossed = (res.scenarios || []).filter((s) => s.liquidity_floor_crossed).map((s) => s.scenario);
  return `<h3 class="${crossed.length ? "warn" : "good"}">${crossed.length ? "Your cash floor is at risk" : "Your cash floor holds"}</h3>
    <ul>${(res.scenarios || []).map((s) => `<li>${esc(s.scenario)} month: floor ${s.liquidity_floor_crossed ? "<b>crossed</b>" : "holds"} (${esc(s.headroom?.band ?? `${s.headroom?.pct}%`)})</li>`).join("")}</ul>
    ${(res.limit_checks || []).filter((c) => c.crossed).map((c) => `<p>Limit crossed: ${esc(c.limit)}</p>`).join("")}`;
}
async function showAnswer(body) {
  const r = state.run;
  let sealed = body.sealed;
  if (!sealed && body.watch) sealed = body.watch.alert || body.watch.latest;
  if (body.status === "error") throw new Error("The job could not answer: " + (body.error?.message || "error"));
  if (!sealed) throw new Error("The answer had no signed result.");
  const problems = pc.verifyResult(sealed, { input_commitment: r.commitment, job_key: r.key.job_ed25519_public_key });
  let res = sealed.result;
  if (res && res.status === "sealed_for_customer") res = await pc.openReply(res.reply, r.reply.priv);
  const ev = sealed.evidence;
  const checks = problems.length ? `<p class="bad">Signature check FAILED: ${esc(problems.join("; "))}. Don't rely on this answer.</p>`
    : `<p class="good small">Signed by PROOF Liskov job ${esc(ev.acurast_job_id)} on Acurast (release ${esc(String(ev.artifact_digest).slice(0, 19))}...). The signature, and that it answers exactly what this device sent, both check out. Pocket's servers only ever saw ciphertext.</p>`;
  const tx = r.settlement && r.settlement.transaction ? `<p class="small">Payment: <a href="https://basescan.org/tx/${esc(r.settlement.transaction)}" target="_blank" rel="noopener">view on Basescan</a></p>` : "";
  $("#answer").innerHTML = "";
  $("#answer-slot").innerHTML = `<div class="card">${plain(state.q, body.watch ? { ...body, ...res } : res, r)}${checks}${tx}
    <button class="btn" id="copy">Copy for my AI</button> <button class="btn" id="tech">Technical details</button>
    <pre id="raw" hidden>${esc(JSON.stringify({ question: summary(), answer: res, signed: sealed }, null, 2))}</pre></div>`;
  status("Done.", "good");
  $("#tech").onclick = () => { $("#raw").hidden = !$("#raw").hidden; };
  $("#copy").onclick = async () => {
    const text = `Pocket Confidential answer (signed by a PROOF Liskov job key on Acurast; verify: https://docs.proof.computer/liskov/operate/verify-job-keys).\nQuestion: ${summary().replace(/<[^>]+>/g, "")}\n` +
      `Answer: ${JSON.stringify(res)}\nSigned result (verify: Ed25519 over canonical {result, evidence} with evidence.job_ed25519_public_key; ` +
      `check the job key on chain: https://docs.proof.computer/liskov/operate/verify-job-keys):\n${JSON.stringify(sealed)}`;
    await navigator.clipboard.writeText(text);
    $("#copy").textContent = "Copied";
  };
  show("s-answer");
}

// ---- wiring ------------------------------------------------------------------------------------
renderQuestions();
$("#fig-next").onclick = () => {
  try { readFigures(); } catch (e) { $("#fig-error").textContent = e.message; return; }
  renderWallet();
  show("s-wallet");
};
$("#wallet-next").onclick = () => {
  try { if (state.q !== "stress") walletsToCheck(); } catch (e) { $("#wallet-error").textContent = e.message; return; }
  $("#review").innerHTML = `<p class="q">${summary()}</p>${state.example && state.q !== "stress" ? `<p>Checking the example wallet <b>${EXAMPLE_WALLET}</b> instead of yours.</p>` : ""}<p>Paying from <b>${esc(state.address)}</b>.</p>`;
  status("");
  show("s-review");
};
$("#go").onclick = run;
$("#use-example").onclick = () => {
  state.example = !state.example;
  $("#use-example").textContent = state.example ? "Check my own wallet instead" : "Demo: check the example wallet instead of mine";
  $("#example-note").hidden = !state.example;
};
for (const b of document.querySelectorAll("[data-back]")) b.onclick = () => show(b.dataset.back);
$("#again-start").onclick = () => { state.q = null; state.f = {}; state.run = null; state.example = false; show("s-question"); };
// Start: without a wallet in this browser (a phone camera opens the ordinary browser), send the
// user into their wallet app first, so the whole flow runs there and nothing has to be re-entered.
{
  const list = wallets();
  setTimeout(() => {
    if (walletOptions(list).length) return show("s-question");
    $("#open-links").innerHTML = walletLinks();
    show("s-open");
  }, 300);
}
$("#open-anyway").onclick = (e) => { e.preventDefault(); show("s-question"); };
