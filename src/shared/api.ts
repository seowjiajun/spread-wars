// ── Types ────────────────────────────────────────────────────────────
export type RoundStatus = "waiting" | "active" | "settling";
export type PlayerRole = "maker" | "taker";
export type TradeSide = "buy" | "sell";

export type Fill = {
  ts: number;
  maker: string;
  taker: string;
  side: TradeSide;
  price: number;
};

export type PlayerPublic = {
  username: string;
  role: PlayerRole;
  bid: number | null;
  ask: number | null;
  pnl: number;
  rating: number;
  fillCount: number;
};

export type PlayerPrivate = PlayerPublic & {
  position: number;
  cash: number;
  signal: number;
};

export type RoundPublic = {
  id: string;
  status: RoundStatus;
  startTs: number;
  endTs: number;
  waitUntil: number;
  currentMid: number;
  priceHistory: number[];
  informedFired: boolean;
  trueValue: number | null; // null unless settling
  recentFills: Fill[];
};

export type GameStateResponse = {
  round: RoundPublic;
  players: PlayerPublic[];
  you: PlayerPrivate | null;
  serverTs: number;
};

export type InitResponse = {
  type: "init";
  postId: string;
  username: string;
};

export type JoinRequest = { role: PlayerRole };
export type JoinResponse = {
  success: boolean;
  you: PlayerPrivate;
  round: RoundPublic;
};

export type QuoteRequest = { bid: number; ask: number };
export type QuoteResponse = {
  success: boolean;
  message: string;
  you: PlayerPrivate;
};

export type TradeRequest = { side: TradeSide };
export type TradeResponse = {
  success: boolean;
  message: string;
  fillPrice: number | null;
  you: PlayerPrivate;
};

// ── API endpoints ────────────────────────────────────────────────────
export const ApiEndpoint = {
  Init: "/api/init",
  State: "/api/state",
  Join: "/api/join",
  Quote: "/api/quote",
  Trade: "/api/trade",
  OnPostCreate: "/internal/menu/post-create",
  OnAppInstall: "/internal/on-app-install",
} as const;

export type ApiEndpoint = (typeof ApiEndpoint)[keyof typeof ApiEndpoint];

// ── Game constants ───────────────────────────────────────────────────
export const ROUND_MS = 90_000;
export const SETTLE_MS = 7_000;
export const INTER_ROUND_MS = 10_000;
export const TICK_MS = 1_000;
export const TRUE_VALUE_MIN = 80;
export const TRUE_VALUE_MAX = 120;
export const SIGNAL_NOISE_STD = 8;
export const PRICE_VOL = 1.4;
export const INFORMED_PULL = 0.28;
export const NOISE_PROB = 0.24;
export const FILL_QTY = 1;
export const INITIAL_RATING = 1000;
export const MAX_POSITION = 6;
export const MAX_HISTORY = 80;
export const MIN_BID = 50;
export const MAX_ASK = 150;
export const MIN_SPREAD = 0.5;
export const QUOTE_STEP = 0.5;
