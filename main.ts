// Stock Race dip-buy bot — make.fun stocks-race-24h-20261202-0400.
//
// Strategy (mean-reversion dip-buy, staged entries, tight risk):
// The four tokenized stocks move slowly — 1-minute noise is 1-9 bps and the
// real moves are multi-hour swings (NVDAX swung 580 bps across the dev
// window). A 1-minute scalp cannot pay the ~33 bps round-trip cost
// (10 bps fee + 5 bps slippage each way, plus pool impact), so this bot
// buys genuine dips against a slow reference and lets winners run:
//   * Entry: a symbol's close falls below its 120-bar simple average by
//     more than a per-symbol dip threshold (scaled to that symbol's
//     volatility: NVDAX 80 bps, TSLAX 60, QQQX 35, SPYX 20).
//   * Staged buys: up to 3 tranches of $100 per symbol, each new tranche
//     only when the price has fallen a further 20 bps below the last buy.
//   * Exit: a trailing stop 60 bps below the highest close since entry,
//     taken only while the position is in profit, so a dip-buy rides the
//     recovery instead of being capped at the average; a hard stop-loss
//     300 bps below average cost caps the downside of a dip that keeps
//     falling. Positions never exceed $300 per symbol (30% of equity),
//     far under the 50% cap, so maximum drawdown stays small.
//   * No trend chasing, no all-ins, no leverage, no shorts.
// Deterministic: every decision is a pure function of the bars, fills and
// account the harness sends. All money math is exact BigInt integer math.
// No network, no wall clock, no environment, no files.

type HelloMsg = {
  type: string;
  seed?: string;
  symbols: Array<{ symbol: string; mint: string; price_scale: number; qty_scale: number }>;
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval?: string;
  first_close_ms?: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars?: number;
  warmup_bars?: number;
};

type BarMsg = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};

type FillMsg = {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
};

type PositionMsg = { symbol: string; qty: string; cost_quote_units: string };

type BatchMsg = {
  type: string;
  seq: number;
  t: number;
  bars: BarMsg[];
  fills: FillMsg[];
  account: { cash_quote_units: string; positions: PositionMsg[]; equity_quote_units: string };
};

type OrderMsg = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

// ---- Tuned parameters (fit on the frozen dev window; see README) ----
const MA_N = 120; // bars in the slow reference average
const DIP_BPS: Record<string, number> = { NVDAX: 80, QQQX: 35, SPYX: 20, TSLAX: 60 };
const TRANCHE_USDC = 100; // dollars per buy tranche
const MAX_TRANCHES = 3; // tranches per symbol per dip episode
const STEP_BPS = 20; // extra fall below last buy before the next tranche
const TRAIL_BPS = 60; // trailing stop below the peak close since entry
const STOP_BPS = 300; // hard stop-loss below average cost
const BUY_SLIP_BPS = 100; // max slippage allowed on a buy vs latest close
const SELL_SLIP_BPS = 500; // max slippage allowed on a sell vs latest close
const DEFAULT_DIP_BPS = 50; // fallback for an unexpected symbol

// ---- Runtime state, filled in from hello ----
const symOrder: string[] = [];
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
let quoteScale = 6;
let maxWeightBps = 5000;
let minNotional = 1000000n;
let warmupBars = 0;
let trancheQuote = 100000000n; // $100 in quote units, set from hello

type SymState = {
  closes: bigint[];
  tranches: number;
  lastBuyPx: bigint;
  peakPx: bigint;
};
const state = new Map<string, SymState>();
const position = new Map<string, { qty: bigint; cost: bigint }>();
let cashQuote = 0n;
let equityQuote = 0n;
let batchesSeen = 0;
let orderCounter = 0;

function symState(sym: string): SymState {
  let s = state.get(sym);
  if (s === undefined) {
    s = { closes: [], tranches: 0, lastBuyPx: 0n, peakPx: 0n };
    state.set(sym, s);
  }
  return s;
}

function pow10(n: number): bigint {
  let r = 1n;
  for (let i = 0; i < n; i++) r *= 10n;
  return r;
}

// Value of a position in quote units at a given close price.
function positionValue(sym: string, qty: bigint, closePx: bigint): bigint {
  const ps = priceScale.get(sym) ?? 7;
  const qs = qtyScale.get(sym) ?? 8;
  const div = pow10(qs + ps - quoteScale);
  return (qty * closePx) / div;
}

// Average cost of a position as a price, as a comparison only:
// close > avg cost  <=>  close * qty > cost.
function inProfit(sym: string, closePx: bigint): boolean {
  const p = position.get(sym);
  if (p === undefined || p.qty === 0n) return false;
  return closePx * p.qty > p.cost;
}

function applyHello(msg: HelloMsg): void {
  quoteScale = msg.capital.quote_scale;
  maxWeightBps = msg.caps.max_weight_bps;
  minNotional = BigInt(msg.fees.min_notional_quote_units);
  warmupBars = msg.warmup_bars ?? 0;
  trancheQuote = BigInt(TRANCHE_USDC) * pow10(quoteScale);
  for (const s of msg.symbols) {
    symOrder.push(s.symbol);
    priceScale.set(s.symbol, s.price_scale);
    qtyScale.set(s.symbol, s.qty_scale);
    symState(s.symbol);
  }
}

// Record fills of our own orders so tranche counts and entry prices stay
// exact. Client ids we send start with "b-" (buy) or "s-" (sell).
function applyFills(fills: FillMsg[]): void {
  for (const f of fills) {
    if (f.status !== "filled") continue;
    if (f.client_id.startsWith("b-")) {
      const s = symState(f.symbol);
      s.tranches += 1;
      const px = BigInt(f.price);
      s.lastBuyPx = px;
      if (px > s.peakPx) s.peakPx = px;
    }
  }
}

// Sync positions from the account the harness reports. A symbol with no
// position has no trade state; a held symbol with no local state (should
// not happen) gets a safe fallback so it can still be exited.
function syncAccount(account: BatchMsg["account"], latestClose: Map<string, bigint>): void {
  cashQuote = BigInt(account.cash_quote_units);
  equityQuote = BigInt(account.equity_quote_units);
  const next = new Map<string, { qty: bigint; cost: bigint }>();
  for (const p of account.positions) {
    next.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }
  position.clear();
  for (const [sym, p] of next) position.set(sym, p);
  for (const sym of symOrder) {
    const s = symState(sym);
    const p = next.get(sym);
    if (p === undefined || p.qty === 0n) {
      s.tranches = 0;
      s.lastBuyPx = 0n;
      s.peakPx = 0n;
    } else if (s.tranches === 0) {
      s.tranches = 1;
      const c = latestClose.get(sym) ?? 0n;
      s.lastBuyPx = c;
      s.peakPx = c;
    }
  }
}

// ---- Decisions: one reply per batch ----
function decide(batch: BatchMsg): OrderMsg[] {
  const orders: OrderMsg[] = [];
  if (batchesSeen < warmupBars) return orders;
  let cashAvail = cashQuote;
  const latestClose = new Map<string, bigint>();
  for (const b of batch.bars) latestClose.set(b.symbol, BigInt(b.c));

  for (const sym of symOrder) {
    const closePx = latestClose.get(sym);
    if (closePx === undefined) continue;
    const s = symState(sym);
    const held = position.get(sym);
    const qty = held !== undefined ? held.qty : 0n;

    // Track the peak close while holding, for the trailing stop.
    if (qty > 0n && closePx > s.peakPx) s.peakPx = closePx;

    if (qty > 0n) {
      // --- SELL: trailing stop (only in profit) or hard stop-loss. ---
      const trailHit = closePx * 10000n < s.peakPx * BigInt(10000 - TRAIL_BPS);
      const stopHit = closePx * qty * 10000n <= (held as { qty: bigint; cost: bigint }).cost * BigInt(10000 - STOP_BPS);
      if ((trailHit && inProfit(sym, closePx)) || stopHit) {
        orderCounter += 1;
        orders.push({
          side: "sell",
          client_id: `s-${sym}-${orderCounter}`,
          symbol: sym,
          qty: qty.toString(),
          max_slippage_bps: SELL_SLIP_BPS,
        });
        continue;
      }
      // --- ADD A TRANCHE: still dipping, and lower than the last buy. ---
      if (s.tranches < MAX_TRANCHES && s.closes.length >= MA_N) {
        let sum = 0n;
        const closes = s.closes;
        for (let i = closes.length - MA_N; i < closes.length; i++) sum += closes[i];
        const dipBps = DIP_BPS[sym] ?? DEFAULT_DIP_BPS;
        const belowAvg = closePx * BigInt(MA_N) * 10000n < sum * BigInt(10000 - dipBps);
        const belowLast = closePx * 10000n < s.lastBuyPx * BigInt(10000 - STEP_BPS);
        if (belowAvg && belowLast) {
          const notional = sizeBuy(sym, closePx, qty, cashAvail);
          if (notional !== null) {
            cashAvail -= notional;
            orderCounter += 1;
            orders.push({
              side: "buy",
              client_id: `b-${sym}-${orderCounter}`,
              symbol: sym,
              notional_quote_units: notional.toString(),
              max_slippage_bps: BUY_SLIP_BPS,
            });
          }
        }
      }
    } else if (s.closes.length >= MA_N) {
      // --- FIRST TRANCHE: close below the slow average by the dip. ---
      let sum = 0n;
      const closes = s.closes;
      for (let i = closes.length - MA_N; i < closes.length; i++) sum += closes[i];
      const dipBps = DIP_BPS[sym] ?? DEFAULT_DIP_BPS;
      if (closePx * BigInt(MA_N) * 10000n < sum * BigInt(10000 - dipBps)) {
        const notional = sizeBuy(sym, closePx, 0n, cashAvail);
        if (notional !== null) {
          cashAvail -= notional;
          orderCounter += 1;
          orders.push({
            side: "buy",
            client_id: `b-${sym}-${orderCounter}`,
            symbol: sym,
            notional_quote_units: notional.toString(),
            max_slippage_bps: BUY_SLIP_BPS,
          });
        }
      }
    }
    if (orders.length >= 16) break;
  }
  return orders;
}

// Size a buy: one tranche, limited by cash on hand and by the position cap
// (a buy may take a position to at most max_weight_bps of equity, valued at
// the latest close). Returns null when even the minimum cannot be bought.
function sizeBuy(sym: string, closePx: bigint, qty: bigint, cashAvail: bigint): bigint | null {
  let notional = trancheQuote;
  if (notional > cashAvail) notional = cashAvail;
  if (notional < minNotional) return null;
  if (equityQuote > 0n) {
    const capValue = (equityQuote * BigInt(maxWeightBps)) / 10000n;
    const curValue = positionValue(sym, qty, closePx);
    if (curValue >= capValue) return null;
    const room = capValue - curValue;
    if (notional > room) notional = room;
  }
  if (notional < minNotional) return null;
  return notional;
}

// ---- Protocol loop: newline-delimited JSON on stdin/stdout ----
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line.length > 0) handleLine(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line.length > 0) handleLine(line);
  process.exit(0);
});

function handleLine(line: string): void {
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: string; seq: number };
  if (msg.type === "hello") {
    applyHello(msg as HelloMsg);
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as BatchMsg;
    batchesSeen += 1;
    for (const b of batch.bars) symState(b.symbol).closes.push(BigInt(b.c));
    applyFills(batch.fills);
    const latestClose = new Map<string, bigint>();
    for (const b of batch.bars) latestClose.set(b.symbol, BigInt(b.c));
    syncAccount(batch.account, latestClose);
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
}
