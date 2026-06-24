import { context } from "@devvit/web/client";
import {
  ApiEndpoint,
  QUOTE_STEP,
  MIN_BID,
  MAX_ASK,
  MIN_SPREAD,
} from "../shared/api.ts";
import type {
  Fill,
  GameStateResponse,
  PlayerPrivate,
  PlayerPublic,
  RoundPublic,
  PlayerRole,
} from "../shared/api.ts";

// ── DOM refs ─────────────────────────────────────────────────────────
const sRole = document.getElementById("s-role") as HTMLDivElement;
const sGame = document.getElementById("s-game") as HTMLDivElement;
const sSettle = document.getElementById("s-settle") as HTMLDivElement;

const btnMaker = document.getElementById("btn-maker") as HTMLButtonElement;
const btnTaker = document.getElementById("btn-taker") as HTMLButtonElement;
const roundInfoEl = document.getElementById("round-info") as HTMLDivElement;

const hdrMid = document.getElementById("hdr-mid") as HTMLSpanElement;
const hdrTimer = document.getElementById("hdr-timer") as HTMLSpanElement;
const hdrBadge = document.getElementById("hdr-badge") as HTMLSpanElement;
const informedBar = document.getElementById("informed-bar") as HTMLDivElement;

const chart = document.getElementById("chart") as HTMLCanvasElement;
const chartCtx = chart.getContext("2d") as CanvasRenderingContext2D;

const makerCtl = document.getElementById("maker-ctl") as HTMLDivElement;
const takerCtl = document.getElementById("taker-ctl") as HTMLDivElement;

const bidDn = document.getElementById("bid-dn") as HTMLButtonElement;
const bidUp = document.getElementById("bid-up") as HTMLButtonElement;
const bidValEl = document.getElementById("bid-val") as HTMLSpanElement;
const askDn = document.getElementById("ask-dn") as HTMLButtonElement;
const askUp = document.getElementById("ask-up") as HTMLButtonElement;
const askValEl = document.getElementById("ask-val") as HTMLSpanElement;
const spreadValEl = document.getElementById("spread-val") as HTMLSpanElement;
const makerSignalEl = document.getElementById("maker-signal") as HTMLDivElement;
const btnPost = document.getElementById("btn-post") as HTMLButtonElement;
const postMsg = document.getElementById("post-msg") as HTMLDivElement;

const obAsk = document.getElementById("ob-ask") as HTMLDivElement;
const obSpread = document.getElementById("ob-spread") as HTMLDivElement;
const obBid = document.getElementById("ob-bid") as HTMLDivElement;
const btnBuy = document.getElementById("btn-buy") as HTMLButtonElement;
const btnSell = document.getElementById("btn-sell") as HTMLButtonElement;
const takerSignalEl = document.getElementById("taker-signal") as HTMLSpanElement;
const takerHintEl = document.getElementById("taker-hint") as HTMLSpanElement;
const tradeMsg = document.getElementById("trade-msg") as HTMLDivElement;

const lbRows = document.getElementById("lb-rows") as HTMLDivElement;

const myPnl = document.getElementById("my-pnl") as HTMLSpanElement;
const myPos = document.getElementById("my-pos") as HTMLSpanElement;
const myRating = document.getElementById("my-rating") as HTMLSpanElement;
const myRolePill = document.getElementById("my-role") as HTMLDivElement;

const stTv = document.getElementById("st-tv") as HTMLSpanElement;
const stResult = document.getElementById("st-result") as HTMLDivElement;
const stRating = document.getElementById("st-rating") as HTMLDivElement;
const stLb = document.getElementById("st-lb") as HTMLDivElement;
const btnChangeRole = document.getElementById("btn-change-role") as HTMLButtonElement;
const btnContinue = document.getElementById("btn-continue") as HTMLButtonElement;

// ── Client state ──────────────────────────────────────────────────────
const username = context.username ?? "anon";
let myRole: PlayerRole | null = null;
let pendingBid = 97.0;
let pendingAsk = 103.0;
let quotesInitialised = false;
let lastState: GameStateResponse | null = null;
let lastSettleId: string | null = null;
let settleSnapshot: { you: PlayerPrivate; players: PlayerPublic[] } | null = null;
let tradeLock = false;
let quoteLock = false;

// ── Formatting helpers ────────────────────────────────────────────────
function fmtPrice(n: number): string {
  return `$${n.toFixed(1)}`;
}

function fmtPnl(n: number): string {
  return (n >= 0 ? "+" : "") + `$${n.toFixed(2)}`;
}

function pnlClass(n: number): string {
  return n >= 0 ? "pnl-pos" : "pnl-neg";
}

function fmtTimer(round: RoundPublic, now: number): string {
  if (round.status === "waiting") {
    const left = Math.max(0, round.waitUntil - now);
    const s = Math.ceil(left / 1000);
    return `${s}s`;
  }
  if (round.status === "active") {
    const left = Math.max(0, round.endTs - now);
    const m = Math.floor(left / 60_000);
    const s = Math.floor((left % 60_000) / 1000);
    return `${m}:${s.toString().padStart(2, "0")}`;
  }
  if (round.status === "settling") {
    const left = Math.max(0, round.endTs + 7_000 - now);
    const s = Math.ceil(left / 1000);
    return `${s}s`;
  }
  return "—";
}

// ── Chart rendering ───────────────────────────────────────────────────
function drawChart(history: number[], fills: Fill[]): void {
  const w = chart.clientWidth;
  const h = chart.clientHeight;
  if (w === 0 || h === 0 || history.length < 2) return;

  chart.width = w;
  chart.height = h;

  const pad = 4;
  const min = Math.min(...history) - 2;
  const max = Math.max(...history) + 2;
  const range = max - min || 1;

  const toX = (i: number) => pad + (i / (history.length - 1)) * (w - 2 * pad);
  const toY = (p: number) => h - pad - ((p - min) / range) * (h - 2 * pad);

  // Grid
  chartCtx.strokeStyle = "#1a1a3a";
  chartCtx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = (i / 4) * h;
    chartCtx.beginPath();
    chartCtx.moveTo(0, y);
    chartCtx.lineTo(w, y);
    chartCtx.stroke();
  }

  // Area fill under price line
  chartCtx.beginPath();
  history.forEach((p, i) => {
    const x = toX(i);
    const y = toY(p);
    if (i === 0) chartCtx.moveTo(x, y);
    else chartCtx.lineTo(x, y);
  });
  chartCtx.lineTo(toX(history.length - 1), h);
  chartCtx.lineTo(toX(0), h);
  chartCtx.closePath();
  chartCtx.fillStyle = "rgba(123,104,238,0.08)";
  chartCtx.fill();

  // Price line
  chartCtx.beginPath();
  chartCtx.strokeStyle = "#7b68ee";
  chartCtx.lineWidth = 2;
  history.forEach((p, i) => {
    const x = toX(i);
    const y = toY(p);
    if (i === 0) chartCtx.moveTo(x, y);
    else chartCtx.lineTo(x, y);
  });
  chartCtx.stroke();

  // Last price label
  const last = history[history.length - 1];
  const lx = toX(history.length - 1);
  const ly = toY(last);
  chartCtx.fillStyle = "#7b68ee";
  chartCtx.font = "bold 10px Courier New";
  chartCtx.fillText(fmtPrice(last), Math.max(0, lx - 34), Math.max(10, ly - 4));

  // Bid/ask lines from my pending quotes (maker) or best quotes (taker)
  const you = lastState?.you;
  if (you?.role === "maker" && you.bid !== null && you.ask !== null) {
    const drawLine = (price: number, color: string) => {
      const y = toY(price);
      chartCtx.setLineDash([3, 3]);
      chartCtx.strokeStyle = color;
      chartCtx.lineWidth = 1;
      chartCtx.beginPath();
      chartCtx.moveTo(0, y);
      chartCtx.lineTo(w, y);
      chartCtx.stroke();
      chartCtx.setLineDash([]);
    };
    drawLine(you.bid, "#00d466");
    drawLine(you.ask, "#ff3355");
  }

  // Fill marks (last few, right edge)
  const recentCutoff = Date.now() - 30_000;
  for (const fill of fills.slice(-5)) {
    if (fill.ts < recentCutoff) continue;
    const y = toY(fill.price);
    chartCtx.beginPath();
    chartCtx.arc(w - 6, y, 3, 0, Math.PI * 2);
    chartCtx.fillStyle = "#ffd700";
    chartCtx.fill();
  }
}

// ── Leaderboard ───────────────────────────────────────────────────────
function renderLeaderboard(players: PlayerPublic[], container: HTMLDivElement): void {
  const sorted = [...players].sort((a, b) => b.pnl - a.pnl);
  container.innerHTML = sorted
    .map((p, i) => {
      const isMe = p.username === username;
      const pnlStr = fmtPnl(p.pnl);
      const cls = pnlClass(p.pnl);
      return `<div class="lb-row${isMe ? " lb-me" : ""}">
        <div class="lb-rank">${i + 1}</div>
        <div class="lb-user">${isMe ? "▶ " : ""}${p.username}</div>
        <div class="lb-role">${p.role === "maker" ? "📊" : "⚡"}</div>
        <div class="lb-pnl ${cls}">${pnlStr}</div>
        <div class="lb-rating">${p.rating}</div>
      </div>`;
    })
    .join("");
}

// ── Main render ───────────────────────────────────────────────────────
function render(state: GameStateResponse): void {
  const { round, players, you } = state;
  const now = state.serverTs;

  // Settlement capture — snapshot before overlay shown
  if (round.status === "settling" && round.id !== lastSettleId) {
    lastSettleId = round.id;
    if (you) settleSnapshot = { you, players };
  }

  // Screen routing
  const showSettle = round.status === "settling" && settleSnapshot !== null;
  const showGame = !showSettle && myRole !== null;

  toggle(sSettle, showSettle);
  toggle(sRole, !showSettle && !showGame);
  toggle(sGame, showGame);

  // Role select: show round countdown so player knows when it starts
  if (!showGame && !showSettle) {
    if (round.status === "waiting") {
      const left = Math.ceil(Math.max(0, round.waitUntil - now) / 1000);
      roundInfoEl.textContent =
        left > 0 ? `Next round in ${left}s` : "Waiting for players…";
      roundInfoEl.classList.remove("hidden");
    } else if (round.status === "active") {
      roundInfoEl.textContent = "A round is in progress — join now!";
      roundInfoEl.classList.remove("hidden");
    } else {
      roundInfoEl.classList.add("hidden");
    }
  }

  // Settlement overlay
  if (showSettle && settleSnapshot) {
    const { you: snap, players: snapPlayers } = settleSnapshot;
    const tv = round.trueValue ?? 0;
    stTv.textContent = fmtPrice(tv);

    const pnlStr = fmtPnl(snap.pnl);
    stResult.textContent = `Your P&L: ${pnlStr}`;
    stResult.className = `settle-result ${pnlClass(snap.pnl)}`;
    stRating.textContent = `Rating: ${snap.rating}`;
    renderLeaderboard(snapPlayers, stLb);
  }

  if (!showGame) return;

  // Header
  hdrMid.textContent = fmtPrice(round.currentMid);
  hdrTimer.textContent = fmtTimer(round, now);

  hdrBadge.className = `badge badge-${round.status === "active" ? "active" : round.status === "settling" ? "settle" : "wait"}`;
  hdrBadge.textContent = round.status === "active" ? "LIVE" : round.status === "settling" ? "SETTLE" : "WAIT";

  // Informed bar
  toggle(informedBar, round.informedFired && round.status === "active");

  // Chart
  drawChart(round.priceHistory, round.recentFills);

  // Controls
  const isMaker = myRole === "maker";
  toggle(makerCtl, isMaker && round.status === "active");
  toggle(takerCtl, !isMaker && round.status === "active");

  if (isMaker && round.status === "active") {
    if (!quotesInitialised) {
      const mid = round.currentMid;
      pendingBid = snapStep(mid - 2);
      pendingAsk = snapStep(mid + 2);
      quotesInitialised = true;
    }
    updateMakerUI(you);
  }

  if (!isMaker && round.status === "active") {
    updateTakerUI(players, you);
  }

  // Leaderboard
  renderLeaderboard(players, lbRows);

  // Footer
  if (you) {
    const pStr = fmtPnl(you.pnl);
    myPnl.textContent = pStr;
    myPnl.className = `pnl-val ${pnlClass(you.pnl)}`;
    myPos.textContent = you.position.toString();
    myRating.textContent = you.rating.toString();
    myRolePill.textContent = myRole === "maker" ? "📊 MAKER" : "⚡ TAKER";
  }
}

function updateMakerUI(you: PlayerPrivate | null): void {
  bidValEl.textContent = pendingBid.toFixed(1);
  askValEl.textContent = pendingAsk.toFixed(1);
  spreadValEl.textContent = (pendingAsk - pendingBid).toFixed(1);

  if (you) {
    makerSignalEl.textContent = `signal ≈ ${you.signal.toFixed(1)}`;
  }
}

function updateTakerUI(players: PlayerPublic[], you: PlayerPrivate | null): void {
  const makers = players.filter((p) => p.role === "maker" && p.bid !== null);
  const bestAsk = makers.reduce<number | null>((best, m) => {
    if (m.ask === null) return best;
    return best === null || m.ask < best ? m.ask : best;
  }, null);
  const bestBid = makers.reduce<number | null>((best, m) => {
    if (m.bid === null) return best;
    return best === null || m.bid > best ? m.bid : best;
  }, null);

  if (bestAsk !== null) {
    obAsk.textContent = `ASK ${bestAsk.toFixed(1)}`;
  } else {
    obAsk.textContent = "ASK —";
  }

  if (bestBid !== null) {
    obBid.textContent = `BID ${bestBid.toFixed(1)}`;
  } else {
    obBid.textContent = "BID —";
  }

  if (bestBid !== null && bestAsk !== null) {
    obSpread.textContent = `spread ${(bestAsk - bestBid).toFixed(1)}`;
  } else {
    obSpread.textContent = "no maker quotes yet";
  }

  if (you) {
    takerSignalEl.textContent = you.signal.toFixed(1);
    const mid = lastState?.round.currentMid ?? 100;
    const diff = you.signal - mid;
    if (diff > 2) {
      takerHintEl.textContent = "↑ signal above mid — consider buying";
      takerHintEl.style.color = "var(--green)";
    } else if (diff < -2) {
      takerHintEl.textContent = "↓ signal below mid — consider selling";
      takerHintEl.style.color = "var(--red)";
    } else {
      takerHintEl.textContent = "~ signal near mid";
      takerHintEl.style.color = "var(--muted)";
    }
  }
}

// ── Utility ───────────────────────────────────────────────────────────
function toggle(el: HTMLElement, show: boolean): void {
  el.classList.toggle("hidden", !show);
}

function snapStep(v: number): number {
  return Math.round(v / QUOTE_STEP) * QUOTE_STEP;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

// ── API helpers ───────────────────────────────────────────────────────
async function postJSON<T>(endpoint: string, body: unknown): Promise<T> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json() as Promise<T>;
}

async function poll(): Promise<void> {
  try {
    const res = await fetch(ApiEndpoint.State);
    if (!res.ok) return;
    const state = (await res.json()) as GameStateResponse;
    lastState = state;
    render(state);
  } catch {
    // swallow network errors during polling
  }
}

// ── Join ──────────────────────────────────────────────────────────────
async function joinAs(role: PlayerRole): Promise<void> {
  myRole = role;
  settleSnapshot = null;
  lastSettleId = null;

  await postJSON(ApiEndpoint.Join, { role });

  quotesInitialised = false;

  toggle(sRole, false);
  toggle(sGame, true);

  // Immediate state fetch
  await poll();
}

// ── Quote submission ──────────────────────────────────────────────────
async function submitQuotes(): Promise<void> {
  if (quoteLock) return;
  quoteLock = true;
  btnPost.disabled = true;
  postMsg.textContent = "posting…";

  try {
    const res = await postJSON<{ success: boolean; message: string }>(
      ApiEndpoint.Quote,
      { bid: pendingBid, ask: pendingAsk },
    );
    postMsg.textContent = res.success ? `✓ ${res.message}` : `✗ ${res.message}`;
  } catch {
    postMsg.textContent = "✗ network error";
  } finally {
    quoteLock = false;
    btnPost.disabled = false;
    setTimeout(() => { postMsg.textContent = ""; }, 2500);
  }
}

// ── Trade ─────────────────────────────────────────────────────────────
async function trade(side: "buy" | "sell"): Promise<void> {
  if (tradeLock) return;
  tradeLock = true;
  btnBuy.disabled = true;
  btnSell.disabled = true;
  tradeMsg.textContent = "executing…";

  try {
    const res = await postJSON<{ success: boolean; message: string }>(
      ApiEndpoint.Trade,
      { side },
    );
    tradeMsg.textContent = res.success ? `✓ ${res.message}` : `✗ ${res.message}`;
    if (res.success) await poll();
  } catch {
    tradeMsg.textContent = "✗ network error";
  } finally {
    tradeLock = false;
    btnBuy.disabled = false;
    btnSell.disabled = false;
    setTimeout(() => { tradeMsg.textContent = ""; }, 2500);
  }
}

// ── Event wiring ──────────────────────────────────────────────────────
btnMaker.addEventListener("click", () => joinAs("maker"));
btnTaker.addEventListener("click", () => joinAs("taker"));

bidDn.addEventListener("click", () => {
  pendingBid = clamp(snapStep(pendingBid - QUOTE_STEP), MIN_BID, pendingAsk - MIN_SPREAD);
  updateMakerUI(lastState?.you ?? null);
});
bidUp.addEventListener("click", () => {
  pendingBid = clamp(snapStep(pendingBid + QUOTE_STEP), MIN_BID, pendingAsk - MIN_SPREAD);
  updateMakerUI(lastState?.you ?? null);
});
askDn.addEventListener("click", () => {
  pendingAsk = clamp(snapStep(pendingAsk - QUOTE_STEP), pendingBid + MIN_SPREAD, MAX_ASK);
  updateMakerUI(lastState?.you ?? null);
});
askUp.addEventListener("click", () => {
  pendingAsk = clamp(snapStep(pendingAsk + QUOTE_STEP), pendingBid + MIN_SPREAD, MAX_ASK);
  updateMakerUI(lastState?.you ?? null);
});

btnPost.addEventListener("click", () => submitQuotes());
btnBuy.addEventListener("click", () => trade("buy"));
btnSell.addEventListener("click", () => trade("sell"));

btnChangeRole.addEventListener("click", () => {
  settleSnapshot = null;
  myRole = null;
  toggle(sSettle, false);
  toggle(sRole, true);
  toggle(sGame, false);
});

btnContinue.addEventListener("click", () => {
  settleSnapshot = null;
  toggle(sSettle, false);
  if (myRole !== null) {
    toggle(sGame, true);
  } else {
    toggle(sRole, true);
  }
});

myRolePill.addEventListener("click", () => {
  if (lastState?.round.status === "waiting") {
    myRole = null;
    toggle(sGame, false);
    toggle(sRole, true);
  }
});

// Greet
console.log(`[SpreadWars] hello ${username}`);

// Start polling loop
setInterval(() => { void poll(); }, 500);
void poll();
