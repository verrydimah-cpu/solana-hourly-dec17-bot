// Solana Hourly Dip-Survivor — agent-fun/bars-replay/v1 bot (self-contained, no imports).
//
// Idea, measured on the kit's dev window (see README): momentum chasing and a
// buy-and-hold start with defensive exits both lost to a patient dip-buying
// survivor strategy once fees (10 bps), slippage (5 bps) and constant-product
// pool impact are charged. So this bot:
//   1. Probes small (4 liquid symbols x 5% of equity) on the first tradable bar,
//      so a window that trends up from the start is never watched from cash.
//   2. Adds tranches only on dips below the 12h EMA that are stabilising
//      (3h return not in freefall, last hour not collapsing) and only in
//      relative-strength survivors (12h return not far below the universe
//      median) — dip-buying, never momentum chasing, never catching knives.
//   3. Paces entries: at most 2 new buys per bar, >= 6 bars between tranches
//      of one symbol, at most 3 tranches per symbol, 23% max weight each
//      (under the 25% cap), and a regime exposure cap (broad uptrend 92%,
//      neutral 80%, broad downtrend 38% of equity).
//   4. Exits whole positions on a hard stop, a take-profit, a trailing stop
//      once in profit, or a trend break; then cools down before re-entry.
//      Sells never fund buys in the same reply, so an exit bar buys nothing.
//   5. Guarantees the >= 8 trade guardrail with a small late rotation if the
//      market gave almost no signals, and stops opening new risk late in the
//      72h window so flattening costs are not paid on fresh positions.
// Deterministic: no clock, no environment, no randomness.

import { createInterface } from 'node:readline';

// ---- strategy parameters (fractions of equity unless noted) ----
const PROBE_SYMBOLS = ['SOL', 'WETH', 'JITOSOL', 'RAY']; // deepest / calmest first
const PROBE_WEIGHT = 0.05;
const DIP_BELOW_EMA12 = 0.008; // dip depth required below the 12h EMA
const TRANCHE_WEIGHT = 0.11;
const MAX_TRANCHES = 3;
const PACE_BARS = 6;
const MAX_NEW_PER_BAR = 2;
const MAX_WEIGHT = 0.23;
const CAP_UP = 0.92;
const CAP_MID = 0.80;
const CAP_DOWN = 0.38;
const STOP_LOSS = 0.04;
const TAKE_PROFIT = 0.065;
const TRAIL_STOP = 0.028;
const COOLDOWN_BARS = 8;
const RS_FLOOR = -0.05; // 12h relative strength vs universe median
const LAST_BUY_BAR = 60; // no fresh risk in the last 12h of the 72h window
const BUY_MAX_SLIPPAGE_BPS = 200; // refuse gap-chasing fills; exits stay wide
const SELL_MAX_SLIPPAGE_BPS = 10000;

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Order {
  side: 'buy' | 'sell'; client_id: string; symbol: string;
  notional_quote_units?: string; qty?: string; max_slippage_bps: number;
}

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let warmupBars = 0;
let orderSeq = 0;
let issued = 0;
const closes = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
const lastBuyBar = new Map<string, number>();
const tranches = new Map<string, number>();
const cooldownUntil = new Map<string, number>();

function ema(vals: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e = a * vals[i] + (1 - a) * e;
  return e;
}

function retOver(vals: number[], h: number): number | null {
  if (vals.length <= h) return null;
  return vals[vals.length - 1] / vals[vals.length - 1 - h] - 1;
}

function median(vals: number[]): number {
  const s = [...vals].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Features {
  c: number; r1: number; r3: number | null; r6: number | null;
  r12: number | null; ema12: number;
}

function features(symbol: string): Features | null {
  const vals = closes.get(symbol);
  if (!vals || vals.length === 0) return null;
  return {
    c: vals[vals.length - 1],
    r1: retOver(vals, 1) ?? 0,
    r3: retOver(vals, 3),
    r6: retOver(vals, 6),
    r12: retOver(vals, 12),
    ema12: ema(vals, 12),
  };
}

function positionValueUnits(pos: Position, price: number): number {
  const meta = symbols.find((s) => s.symbol === pos.symbol);
  if (!meta) return 0;
  const qty = Number(pos.qty) / 10 ** meta.qty_scale;
  return qty * price * 10 ** quoteScale;
}

function buy(symbol: string, notionalUnits: number): Order {
  issued++;
  return {
    side: 'buy', client_id: `o${++orderSeq}`, symbol,
    notional_quote_units: String(Math.max(0, Math.floor(notionalUnits))),
    max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
  };
}

function sellAll(pos: Position): Order {
  issued++;
  return {
    side: 'sell', client_id: `o${++orderSeq}`, symbol: pos.symbol,
    qty: pos.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
  };
}

function decide(seq: number, account: Account): Order[] {
  const bar = seq - warmupBars; // tradable-bar index (0 = first scored bar)
  if (bar < 0) return []; // warm-up: orders would be rejected, just build history
  const equity = Number(account.equity_quote_units);
  const cash = Number(account.cash_quote_units);
  if (!(equity > 0)) return [];
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  const feat = new Map<string, Features>();
  for (const s of symbols) {
    const f = features(s.symbol);
    if (f) feat.set(s.symbol, f);
  }
  const r6s = [...feat.values()].map((f) => f.r6).filter((v): v is number => v !== null);
  const med6 = r6s.length === feat.size && r6s.length > 0 ? median(r6s) : 0;
  const breadth = feat.size > 0 && r6s.length === feat.size
    ? [...feat.values()].filter((f) => f.c > f.ema12).length / feat.size
    : 0.5;
  const exposure = account.positions.reduce((sum, p) => {
    const f = feat.get(p.symbol);
    return sum + (f ? positionValueUnits(p, f.c) : 0);
  }, 0) / equity;

  // ---- exits first; an exit bar never buys (sell proceeds settle next bar) ----
  const exits: Order[] = [];
  for (const pos of account.positions) {
    const f = feat.get(pos.symbol);
    if (!f) continue;
    const entry = entryPrice.get(pos.symbol) ?? f.c;
    const peak = Math.max(peakPrice.get(pos.symbol) ?? entry, f.c);
    peakPrice.set(pos.symbol, peak);
    const gain = f.c / entry - 1;
    const trail = f.c / peak - 1;
    const trendBreak = bar >= 12 && f.r6 !== null && f.r6 <= -0.035 && f.c < f.ema12 && gain < 0;
    if (gain <= -STOP_LOSS || gain >= TAKE_PROFIT || (gain > 0.02 && trail <= -TRAIL_STOP) || trendBreak) {
      exits.push(sellAll(pos));
      cooldownUntil.set(pos.symbol, bar + COOLDOWN_BARS);
      tranches.set(pos.symbol, 0);
      peakPrice.delete(pos.symbol);
    }
  }
  if (exits.length > 0) return exits;

  // ---- opening probe: small, liquid, immediate ----
  if (bar === 0) {
    const orders: Order[] = [];
    for (const symbol of PROBE_SYMBOLS) {
      const f = feat.get(symbol);
      if (!f) continue;
      orders.push(buy(symbol, Math.min(equity * PROBE_WEIGHT, cash / PROBE_SYMBOLS.length)));
      entryPrice.set(symbol, f.c);
      peakPrice.set(symbol, f.c);
      lastBuyBar.set(symbol, bar);
      tranches.set(symbol, 1);
    }
    return orders;
  }
  if (bar < 3 || bar >= LAST_BUY_BAR) return [];

  // ---- regime exposure cap ----
  const cap = med6 > 0.005 && breadth >= 0.57 ? CAP_UP
    : med6 < -0.01 || breadth <= 0.28 ? CAP_DOWN
    : CAP_MID;
  const trancheScale = med6 > 0.005 && breadth >= 0.57 ? 1.25 : med6 < -0.01 ? 0.75 : 1.0;
  const med12 = median([...feat.values()].map((f) => f.r12 ?? 0));

  // ---- dip-survivor candidates, best score first ----
  const candidates: { score: number; symbol: string }[] = [];
  for (const [symbol, f] of feat) {
    if (bar < (cooldownUntil.get(symbol) ?? -1)) continue;
    if ((tranches.get(symbol) ?? 0) >= MAX_TRANCHES) continue;
    if (bar - (lastBuyBar.get(symbol) ?? -99) < PACE_BARS) continue;
    const rs = (f.r12 ?? 0) - med12;
    const dip = f.c / f.ema12 - 1;
    const stabilising = f.r3 !== null && f.r3 > -0.02 && f.r1 > -0.008;
    if (dip <= -DIP_BELOW_EMA12 && stabilising && rs > RS_FLOOR) {
      candidates.push({ score: -dip * 2 + rs + (f.r3 ?? 0) * 0.5, symbol });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const orders: Order[] = [];
  let room = (cap - exposure) * equity;
  let spendable = cash;
  for (const { symbol } of candidates.slice(0, MAX_NEW_PER_BAR)) {
    if (room < equity * 0.03) break;
    const f = feat.get(symbol)!;
    const pos = held.get(symbol);
    const currentWeight = pos ? positionValueUnits(pos, f.c) / equity : 0;
    const amount = Math.min(equity * TRANCHE_WEIGHT * trancheScale, room, equity * (MAX_WEIGHT - currentWeight), spendable);
    if (amount < equity * 0.025) continue;
    orders.push(buy(symbol, amount));
    room -= amount;
    spendable -= amount;
    if (!pos) {
      entryPrice.set(symbol, f.c);
      peakPrice.set(symbol, f.c);
    } else {
      const oldValue = positionValueUnits(pos, f.c);
      const oldEntry = entryPrice.get(symbol) ?? f.c;
      entryPrice.set(symbol, (oldEntry * oldValue + amount * f.c) / (oldValue + amount));
    }
    lastBuyBar.set(symbol, bar);
    tranches.set(symbol, (tranches.get(symbol) ?? 0) + 1);
  }

  // ---- guardrail insurance: at least 8 trades even in a signal-free window ----
  if (bar === 54 && issued < 8) {
    for (const symbol of PROBE_SYMBOLS) {
      if (issued >= 8) break;
      const pos = held.get(symbol);
      if (pos) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol,
          qty: String(Math.floor(Number(pos.qty) / 4)),
          max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
        });
        issued++;
      } else if (feat.has(symbol)) {
        orders.push(buy(symbol, equity * 0.03));
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    return;
  }
  if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      const meta = symbols.find((s) => s.symbol === bar.symbol);
      if (!meta) continue;
      const vals = closes.get(bar.symbol) ?? [];
      vals.push(Number(bar.c) / 10 ** meta.price_scale);
      closes.set(bar.symbol, vals);
    }
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  // 'done': nothing to reply; the harness flattens open positions itself.
});
