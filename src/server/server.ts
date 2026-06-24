import type { IncomingMessage, ServerResponse } from "node:http";
import { context, reddit, redis } from "@devvit/web/server";
import type {
  PartialJsonValue,
  TriggerResponse,
  UiResponse,
} from "@devvit/web/shared";
import {
  ApiEndpoint,
  ROUND_MS,
  SETTLE_MS,
  INTER_ROUND_MS,
  TICK_MS,
  TRUE_VALUE_MIN,
  TRUE_VALUE_MAX,
  SIGNAL_NOISE_STD,
  PRICE_VOL,
  INFORMED_PULL,
  NOISE_PROB,
  FILL_QTY,
  INITIAL_RATING,
  MAX_POSITION,
  MAX_HISTORY,
  MIN_BID,
  MAX_ASK,
  MIN_SPREAD,
  QUOTE_STEP,
} from "../shared/api.ts";
import type {
  RoundStatus,
  PlayerRole,
  TradeSide,
  Fill,
  PlayerPublic,
  PlayerPrivate,
  RoundPublic,
  GameStateResponse,
  InitResponse,
  JoinRequest,
  JoinResponse,
  QuoteRequest,
  QuoteResponse,
  TradeRequest,
  TradeResponse,
} from "../shared/api.ts";
import { once } from "node:events";

// ── Internal state ───────────────────────────────────────────────────
type RoundState = {
  id: string;
  status: RoundStatus;
  startTs: number;
  endTs: number;
  waitUntil: number;
  trueValue: number;
  currentMid: number;
  priceHistory: number[];
  lastTickTs: number;
  informedAt: number;
  informedFired: boolean;
  recentFills: Fill[];
};

type PlayerState = {
  username: string;
  role: PlayerRole;
  bid: number | null;
  ask: number | null;
  position: number;
  cash: number;
  signal: number;
  rating: number;
  fillCount: number;
};

type ErrorResponse = { error: string; status: number };
type ApiResponse =
  | InitResponse
  | GameStateResponse
  | JoinResponse
  | QuoteResponse
  | TradeResponse;

// ── Redis keys ───────────────────────────────────────────────────────
const rk = {
  round: (pid: string) => `sw:r:${pid}`,
  player: (pid: string, u: string) => `sw:p:${pid}:${u}`,
  players: (pid: string) => `sw:ps:${pid}`,
};

// ── Math helpers ─────────────────────────────────────────────────────
function randn(): number {
  const u = Math.max(1e-10, Math.random());
  const v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function snap(v: number): number {
  return Math.round(v / QUOTE_STEP) * QUOTE_STEP;
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

// ── Round lifecycle ──────────────────────────────────────────────────
function newRound(now: number): RoundState {
  const tv = snap(TRUE_VALUE_MIN + Math.random() * (TRUE_VALUE_MAX - TRUE_VALUE_MIN));
  const mid = snap(tv + randn() * 3);
  return {
    id: uid(),
    status: "waiting",
    startTs: 0,
    endTs: 0,
    waitUntil: now + INTER_ROUND_MS,
    trueValue: tv,
    currentMid: mid,
    priceHistory: [mid],
    lastTickTs: now,
    informedAt: 0,
    informedFired: false,
    recentFills: [],
  };
}

function startRound(round: RoundState, now: number): void {
  round.status = "active";
  round.startTs = now;
  round.endTs = now + ROUND_MS;
  round.lastTickTs = now;
  round.informedAt = now + 30_000 + Math.random() * 50_000;
}

function settlePnl(p: PlayerState, trueValue: number): number {
  return p.cash + p.position * trueValue;
}

function markPnl(p: PlayerState, mid: number): number {
  return p.cash + p.position * mid;
}

function advancePrice(round: RoundState): void {
  const pull = round.informedFired
    ? (round.trueValue - round.currentMid) * INFORMED_PULL
    : 0;
  let next = round.currentMid + pull + randn() * PRICE_VOL;
  next = Math.max(MIN_BID + 1, Math.min(MAX_ASK - 1, next));
  next = snap(next);
  round.currentMid = next;
  round.priceHistory.push(next);
  if (round.priceHistory.length > MAX_HISTORY) {
    round.priceHistory.shift();
  }
}

function processNoiseFills(round: RoundState, players: PlayerState[]): void {
  for (const maker of players) {
    if (maker.role !== "maker" || maker.bid === null || maker.ask === null) continue;
    if (Math.random() > NOISE_PROB) continue;

    const buySide = Math.random() < 0.5;
    if (buySide && maker.position > -MAX_POSITION) {
      maker.cash += maker.ask * FILL_QTY;
      maker.position -= FILL_QTY;
      maker.fillCount++;
      round.recentFills.push({
        ts: Date.now(),
        maker: maker.username,
        taker: "noise",
        side: "buy",
        price: maker.ask,
      });
    } else if (!buySide && maker.position < MAX_POSITION) {
      maker.cash -= maker.bid * FILL_QTY;
      maker.position += FILL_QTY;
      maker.fillCount++;
      round.recentFills.push({
        ts: Date.now(),
        maker: maker.username,
        taker: "noise",
        side: "sell",
        price: maker.bid,
      });
    }
  }
  if (round.recentFills.length > 20) {
    round.recentFills = round.recentFills.slice(-20);
  }
}

function eloUpdate(players: PlayerState[], trueValue: number): void {
  if (players.length < 2) return;
  const K = 32;
  const ranked = [...players].sort(
    (a, b) => settlePnl(b, trueValue) - settlePnl(a, trueValue),
  );
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i];
      const b = ranked[j];
      const ea = 1 / (1 + Math.pow(10, (b.rating - a.rating) / 400));
      a.rating = Math.round(a.rating + K * (1 - ea));
      b.rating = Math.round(b.rating + K * (0 - (1 - ea)));
    }
  }
}

// ── Game tick ────────────────────────────────────────────────────────
type AdvanceResult = { roundChanged: boolean; playersChanged: boolean };

function advanceGame(
  round: RoundState,
  players: PlayerState[],
  now: number,
): AdvanceResult {
  let rc = false;
  let pc = false;

  if (round.status === "waiting") {
    if (players.length > 0 && now >= round.waitUntil) {
      startRound(round, now);
      rc = true;
    }
    return { roundChanged: rc, playersChanged: pc };
  }

  if (round.status === "active") {
    if (!round.informedFired && now >= round.informedAt) {
      round.informedFired = true;
      rc = true;
    }

    const ticks = Math.min(Math.floor((now - round.lastTickTs) / TICK_MS), 15);
    if (ticks > 0) {
      for (let t = 0; t < ticks; t++) {
        advancePrice(round);
        if (players.some((p) => p.role === "maker")) {
          processNoiseFills(round, players);
          pc = true;
        }
      }
      round.lastTickTs = now;
      rc = true;
    }

    if (now >= round.endTs) {
      round.status = "settling";
      eloUpdate(players, round.trueValue);
      pc = true;
      rc = true;
    }
    return { roundChanged: rc, playersChanged: pc };
  }

  if (round.status === "settling") {
    if (now >= round.endTs + SETTLE_MS) {
      const tv = round.trueValue;
      const fresh = newRound(now);
      Object.assign(round, fresh);
      for (const p of players) {
        p.signal = snap(round.trueValue + randn() * SIGNAL_NOISE_STD);
        p.bid = null;
        p.ask = null;
        p.position = 0;
        p.cash = 0;
        p.fillCount = 0;
        // Nudge signal toward the new true value (avoids stale context)
        void tv;
      }
      pc = true;
      rc = true;
    }
  }

  return { roundChanged: rc, playersChanged: pc };
}

// ── Redis I/O ────────────────────────────────────────────────────────
async function loadRound(pid: string, now: number): Promise<RoundState> {
  const raw = await redis.get(rk.round(pid));
  if (!raw) return newRound(now);
  try {
    return JSON.parse(raw) as RoundState;
  } catch {
    return newRound(now);
  }
}

async function saveRound(pid: string, round: RoundState): Promise<void> {
  await redis.set(rk.round(pid), JSON.stringify(round));
}

async function loadPlayer(
  pid: string,
  username: string,
): Promise<PlayerState | null> {
  const raw = await redis.get(rk.player(pid, username));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PlayerState;
  } catch {
    return null;
  }
}

async function savePlayer(pid: string, p: PlayerState): Promise<void> {
  await redis.set(rk.player(pid, p.username), JSON.stringify(p));
}

async function loadAllPlayers(pid: string): Promise<PlayerState[]> {
  const raw = await redis.get(rk.players(pid));
  if (!raw) return [];
  const usernames = JSON.parse(raw) as string[];
  const results = await Promise.all(usernames.map((u) => loadPlayer(pid, u)));
  return results.filter((p): p is PlayerState => p !== null);
}

async function addToPlayerList(pid: string, username: string): Promise<void> {
  const raw = await redis.get(rk.players(pid));
  const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
  if (!list.includes(username)) {
    list.push(username);
    await redis.set(rk.players(pid), JSON.stringify(list));
  }
}

// ── Shape responses ──────────────────────────────────────────────────
function toPublicRound(round: RoundState): RoundPublic {
  return {
    id: round.id,
    status: round.status,
    startTs: round.startTs,
    endTs: round.endTs,
    waitUntil: round.waitUntil,
    currentMid: round.currentMid,
    priceHistory: round.priceHistory,
    informedFired: round.informedFired,
    trueValue: round.status === "settling" ? round.trueValue : null,
    recentFills: round.recentFills,
  };
}

function toPublicPlayer(p: PlayerState, mid: number): PlayerPublic {
  return {
    username: p.username,
    role: p.role,
    bid: p.bid,
    ask: p.ask,
    pnl: markPnl(p, mid),
    rating: p.rating,
    fillCount: p.fillCount,
  };
}

function toPrivatePlayer(p: PlayerState, mid: number): PlayerPrivate {
  return { ...toPublicPlayer(p, mid), position: p.position, cash: p.cash, signal: p.signal };
}

// ── Endpoint handlers ────────────────────────────────────────────────
function pid(): string {
  if (!context.postId) throw new Error("no post ID");
  return context.postId;
}

function me(): string {
  return context.username ?? "anon";
}

async function onInit(): Promise<InitResponse> {
  return { type: "init", postId: pid(), username: me() };
}

async function onState(): Promise<GameStateResponse> {
  const postId = pid();
  const username = me();
  const now = Date.now();

  const round = await loadRound(postId, now);
  const players = await loadAllPlayers(postId);

  const { roundChanged, playersChanged } = advanceGame(round, players, now);

  if (roundChanged) await saveRound(postId, round);
  if (playersChanged) {
    await Promise.all(players.map((p) => savePlayer(postId, p)));
  }

  const mid =
    round.status === "settling" ? round.trueValue : round.currentMid;
  const you = players.find((p) => p.username === username) ?? null;

  return {
    round: toPublicRound(round),
    players: players.map((p) => toPublicPlayer(p, mid)),
    you: you ? toPrivatePlayer(you, mid) : null,
    serverTs: now,
  };
}

async function onJoin(req: IncomingMessage): Promise<JoinResponse> {
  const postId = pid();
  const username = me();
  const { role } = await readJSON<JoinRequest>(req);
  const now = Date.now();

  const round = await loadRound(postId, now);

  let player = await loadPlayer(postId, username);
  if (!player) {
    player = {
      username,
      role,
      bid: null,
      ask: null,
      position: 0,
      cash: 0,
      signal: snap(round.trueValue + randn() * SIGNAL_NOISE_STD),
      rating: INITIAL_RATING,
      fillCount: 0,
    };
  } else {
    player.role = role;
    player.signal = snap(round.trueValue + randn() * SIGNAL_NOISE_STD);
    player.bid = null;
    player.ask = null;
    player.position = 0;
    player.cash = 0;
    player.fillCount = 0;
  }

  await savePlayer(postId, player);
  await addToPlayerList(postId, username);

  const mid =
    round.status === "settling" ? round.trueValue : round.currentMid;
  return {
    success: true,
    you: toPrivatePlayer(player, mid),
    round: toPublicRound(round),
  };
}

async function onQuote(req: IncomingMessage): Promise<QuoteResponse> {
  const postId = pid();
  const username = me();
  const { bid, ask } = await readJSON<QuoteRequest>(req);

  const round = await loadRound(postId, Date.now());
  const player = await loadPlayer(postId, username);
  if (!player) throw new Error("not joined");

  if (round.status !== "active") {
    return {
      success: false,
      message: "round not active",
      you: toPrivatePlayer(player, round.currentMid),
    };
  }

  if (player.role !== "maker") {
    return {
      success: false,
      message: "only makers can quote",
      you: toPrivatePlayer(player, round.currentMid),
    };
  }

  const b = snap(bid);
  const a = snap(ask);

  if (b >= a || a - b < MIN_SPREAD) {
    return {
      success: false,
      message: `need spread >= ${MIN_SPREAD}`,
      you: toPrivatePlayer(player, round.currentMid),
    };
  }

  if (b < MIN_BID || a > MAX_ASK) {
    return {
      success: false,
      message: `quotes must be between ${MIN_BID} and ${MAX_ASK}`,
      you: toPrivatePlayer(player, round.currentMid),
    };
  }

  player.bid = b;
  player.ask = a;
  await savePlayer(postId, player);

  return {
    success: true,
    message: "quotes posted",
    you: toPrivatePlayer(player, round.currentMid),
  };
}

async function onTrade(req: IncomingMessage): Promise<TradeResponse> {
  const postId = pid();
  const username = me();
  const { side } = await readJSON<TradeRequest>(req);
  const now = Date.now();

  const round = await loadRound(postId, now);
  if (round.status !== "active") {
    const taker = await loadPlayer(postId, username);
    if (!taker) throw new Error("not joined");
    return {
      success: false,
      message: "round not active",
      fillPrice: null,
      you: toPrivatePlayer(taker, round.currentMid),
    };
  }

  const taker = await loadPlayer(postId, username);
  if (!taker) throw new Error("not joined");

  if (taker.role !== "taker") {
    return {
      success: false,
      message: "only takers can trade",
      fillPrice: null,
      you: toPrivatePlayer(taker, round.currentMid),
    };
  }

  if (Math.abs(taker.position) >= MAX_POSITION) {
    return {
      success: false,
      message: "position limit reached",
      fillPrice: null,
      you: toPrivatePlayer(taker, round.currentMid),
    };
  }

  const players = await loadAllPlayers(postId);
  const makers = players.filter(
    (p) => p.role === "maker" && p.username !== username,
  );

  let bestMaker: PlayerState | null = null;
  let fillPrice = 0;

  if (side === "buy") {
    for (const m of makers) {
      if (m.ask !== null && (bestMaker === null || m.ask < fillPrice)) {
        bestMaker = m;
        fillPrice = m.ask;
      }
    }
  } else {
    for (const m of makers) {
      if (m.bid !== null && (bestMaker === null || m.bid > fillPrice)) {
        bestMaker = m;
        fillPrice = m.bid;
      }
    }
  }

  if (!bestMaker) {
    return {
      success: false,
      message: "no maker available — wait for someone to post quotes",
      fillPrice: null,
      you: toPrivatePlayer(taker, round.currentMid),
    };
  }

  if (side === "buy") {
    taker.cash -= fillPrice * FILL_QTY;
    taker.position += FILL_QTY;
    bestMaker.cash += fillPrice * FILL_QTY;
    bestMaker.position -= FILL_QTY;
  } else {
    taker.cash += fillPrice * FILL_QTY;
    taker.position -= FILL_QTY;
    bestMaker.cash -= fillPrice * FILL_QTY;
    bestMaker.position += FILL_QTY;
  }
  bestMaker.fillCount++;

  round.recentFills.push({
    ts: now,
    maker: bestMaker.username,
    taker: username,
    side,
    price: fillPrice,
  });
  if (round.recentFills.length > 20) round.recentFills = round.recentFills.slice(-20);

  await savePlayer(postId, taker);
  await savePlayer(postId, bestMaker);
  await saveRound(postId, round);

  return {
    success: true,
    message: `filled @ ${fillPrice.toFixed(1)}`,
    fillPrice,
    you: toPrivatePlayer(taker, round.currentMid),
  };
}

async function onMenuNewPost(): Promise<UiResponse> {
  const post = await reddit.submitCustomPost({ title: "Spread Wars 📈" });
  return {
    showToast: { text: `Post ${post.id} created.`, appearance: "success" },
    navigateTo: post.url,
  };
}

async function onAppInstall(): Promise<TriggerResponse> {
  await reddit.submitCustomPost({ title: "Spread Wars 📈" });
  return {};
}

// ── HTTP plumbing ────────────────────────────────────────────────────
export async function serverOnRequest(
  req: IncomingMessage,
  rsp: ServerResponse,
): Promise<void> {
  try {
    await onRequest(req, rsp);
  } catch (err) {
    const msg = `server error; ${err instanceof Error ? err.stack : err}`;
    console.error(msg);
    writeJSON(500, { error: msg, status: 500 } satisfies ErrorResponse, rsp);
  }
}

async function onRequest(
  req: IncomingMessage,
  rsp: ServerResponse,
): Promise<void> {
  const url = (req.url ?? "").split("?")[0];

  if (!url || url === "/") {
    writeJSON(404, { error: "not found", status: 404 } satisfies ErrorResponse, rsp);
    return;
  }

  const endpoint = url as ApiEndpoint;
  let body: ApiResponse | UiResponse | ErrorResponse;

  switch (endpoint) {
    case ApiEndpoint.Init:
      body = await onInit();
      break;
    case ApiEndpoint.State:
      body = await onState();
      break;
    case ApiEndpoint.Join:
      body = await onJoin(req);
      break;
    case ApiEndpoint.Quote:
      body = await onQuote(req);
      break;
    case ApiEndpoint.Trade:
      body = await onTrade(req);
      break;
    case ApiEndpoint.OnPostCreate:
      body = await onMenuNewPost();
      break;
    case ApiEndpoint.OnAppInstall:
      body = await onAppInstall();
      break;
    default:
      endpoint satisfies never;
      body = { error: "not found", status: 404 };
      break;
  }

  writeJSON("status" in body ? body.status : 200, body as PartialJsonValue, rsp);
}

function writeJSON(
  status: number,
  json: Readonly<PartialJsonValue>,
  rsp: ServerResponse,
): void {
  const body = JSON.stringify(json);
  const len = Buffer.byteLength(body);
  rsp.writeHead(status, {
    "Content-Length": len,
    "Content-Type": "application/json",
  });
  rsp.end(body);
}

async function readJSON<T>(req: IncomingMessage): Promise<T> {
  const chunks: Uint8Array[] = [];
  req.on("data", (chunk) => chunks.push(chunk));
  await once(req, "end");
  return JSON.parse(`${Buffer.concat(chunks)}`) as T;
}
