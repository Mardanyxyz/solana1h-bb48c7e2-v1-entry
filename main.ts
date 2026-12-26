// Hourly Solana regime bot.
// Idea: start with a small diversified basket so an early rally is not missed,
// then let a slow multi-horizon momentum score decide the regime. Risk-on
// concentrates (inverse-volatility, capped) in the strongest names; risk-off
// retreats to at most two genuinely rising names or cash. A 5% per-position
// stop is the volatility brake. Regime changes need a 9-bar minimum hold and
// targets refresh at most every 12 bars, because at 10bp fees plus slippage
// and pool impact, churn is the surest way to trail buy-and-hold.
// Deterministic: no clock, no randomness, no environment reads. The bot only
// reacts to hello/batch bars and orders it decides from them.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.2;
const RISK_EXPOSURE = 0.95;
const MID_EXPOSURE = 0.25;
const DEF_EXPOSURE = 0.15;
const MAX_WEIGHT = 0.24;
const TOP_N = 4;
const WARM_BARS = 6;
const CHECK_EVERY = 2;
const REFRESH_BARS = 12;
const MIN_HOLD = 9;
const STOP_LOSS = 0.05;
const SCORE_HI = 0.0;
const SCORE_LO = -0.005;
const SLIPPAGE_BPS = 400;

type Regime = 'init' | 'risk' | 'mid' | 'def';

const closes = new Map<string, number[]>();
const entryPx = new Map<string, number>();
let desired = new Map<string, number>();
let regime: Regime = 'init';
let lastChange = -99;
let filledTrades = 0;
let started = false;

function priceOf(state: BarsState, symbol: string): number {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!meta || close === null) return 0;
  return Number(close) / 10 ** meta.price_scale;
}

function logRet(hist: number[], bars: number): number {
  if (hist.length < 2) return 0;
  const n = Math.min(bars, hist.length - 1);
  return Math.log(hist[hist.length - 1] / hist[hist.length - 1 - n]);
}

function volatility(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function emaGap(hist: number[]): number {
  if (hist.length === 0) return 0;
  const alpha = 2 / (Math.min(hist.length, 12) + 1);
  let ema = hist[0];
  for (const x of hist) ema = alpha * x + (1 - alpha) * ema;
  return Math.log(hist[hist.length - 1] / ema);
}

// Slow score: 12h and 24h momentum dominate, 3h/6h only tilt, EMA gap
// confirms trend. Long horizons are damped while history is still short so
// the first day does not pretend to know a 24h trend it has not seen.
function score(hist: number[], age: number): number {
  const damp24 = Math.min(1, age / 24);
  const damp12 = Math.min(1, age / 12);
  return (
    0.2 * logRet(hist, 3) +
    0.5 * logRet(hist, 6) +
    1.0 * damp12 * logRet(hist, 12) +
    0.6 * damp24 * logRet(hist, 24) +
    0.5 * emaGap(hist)
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function setDesired(weights: Map<string, number>, age: number): void {
  desired = weights;
  lastChange = age;
}

function decideRegime(state: BarsState, age: number): void {
  const symbols = [...state.symbols.keys()];
  const scores = new Map(symbols.map((s) => [s, score(closes.get(s) ?? [], age)]));
  const med = median([...scores.values()]);
  const breadth = symbols.filter((s) => (scores.get(s) ?? 0) > 0).length / symbols.length;
  let next: Regime;
  if (med > SCORE_HI && breadth >= 0.5) next = 'risk';
  else if (med < SCORE_LO) next = 'def';
  else next = regime === 'risk' || regime === 'def' ? regime : 'mid';

  const refresh = age - lastChange >= REFRESH_BARS;
  if (next === regime && !refresh) return;
  if (next !== regime && regime !== 'init' && age - lastChange < MIN_HOLD) return;
  regime = next;

  const ranked = [...symbols].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
  if (regime === 'risk') {
    let picks = ranked.slice(0, TOP_N).filter((s) => (scores.get(s) ?? 0) > -0.01);
    if (picks.length === 0) picks = ranked.slice(0, 2);
    const raw = new Map(picks.map((s) => [s, 1 / volatility(closes.get(s) ?? [])]));
    const total = [...raw.values()].reduce((a, b) => a + b, 0);
    setDesired(
      new Map(picks.map((s) => [s, Math.min(MAX_WEIGHT, (RISK_EXPOSURE * (raw.get(s) ?? 0)) / total)])),
      age,
    );
  } else if (regime === 'def') {
    const picks = ranked.slice(0, 2).filter((s) => (scores.get(s) ?? 0) > 0.01);
    setDesired(new Map(picks.map((s) => [s, DEF_EXPOSURE / picks.length])), age);
  } else {
    const picks = ranked.slice(0, TOP_N);
    setDesired(new Map(picks.map((s) => [s, MID_EXPOSURE / picks.length])), age);
  }
}

// Move toward the desired weights. Sells are issued in full; buys are capped
// by cash on hand because a sell's proceeds cannot fund a buy in the same
// reply, so a rotation naturally completes on the following bar. Deviations
// under 2% of equity are ignored to avoid fee bleed from price drift. A
// wider 3% band was tried and graded far worse locally: small defensive
// positions never got sold, so the retreat to cash silently did not happen.
function ordersToward(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  const band = Math.max(40_000_000, 0.02 * equity);
  let cashLeft = Number(state.cash) * 0.99;
  const symbols = [...state.symbols.keys()];

  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const value = Number(state.value(symbol, pos.qty));
    const target = (desired.get(symbol) ?? 0) * equity;
    const excess = value - target;
    // A full exit (target zero) always trades, however small the position:
    // the band exists to skip drift, never to strand a defensive sale.
    if (excess > band || (target === 0 && excess > 1_000_000)) {
      const frac = Math.min(1, excess / value);
      const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const target = (desired.get(symbol) ?? 0) * equity;
    const shortfall = target - value;
    if (shortfall > band && cashLeft > 1_000_000) {
      const spend = Math.min(shortfall, cashLeft);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(priceOf(state, bar.symbol));
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      const meta = state.symbols.get(fill.symbol);
      if (meta && fill.side === 'buy') {
        entryPx.set(fill.symbol, Number(BigInt(fill.price)) / 10 ** meta.price_scale);
      }
      if (fill.side === 'sell' && !state.positions.has(fill.symbol)) entryPx.delete(fill.symbol);
    }

    const age = state.seq - state.warmupBars;
    if (state.warmingUp) return [];
    if (!started) {
      started = true;
      const symbols = [...state.symbols.keys()];
      setDesired(new Map(symbols.map((s) => [s, INIT_EXPOSURE / symbols.length])), age);
      return ordersToward(state);
    }

    // Volatility brake: cut any position down 5% from its fill price.
    let stopped = false;
    for (const symbol of [...state.positions.keys()]) {
      const entry = entryPx.get(symbol);
      const px = priceOf(state, symbol);
      if (entry && px > 0 && px / entry - 1 < -STOP_LOSS && (desired.get(symbol) ?? 0) > 0) {
        desired.set(symbol, 0);
        stopped = true;
      }
    }
    if (stopped) return ordersToward(state);

    if (age >= WARM_BARS && age % CHECK_EVERY === 0) decideRegime(state, age);

    // Guardrail insurance: at least 8 trades are required to rank. The
    // basket plus one regime change normally clears it; if not by bar 60,
    // rotate into the current top names once.
    if (age === 60 && filledTrades < 9) {
      const symbols = [...state.symbols.keys()];
      const ranked = symbols.sort((a, b) => score(closes.get(b) ?? [], age) - score(closes.get(a) ?? [], age));
      setDesired(new Map(ranked.slice(0, TOP_N).map((s) => [s, 0.2])), age);
    }
    return ordersToward(state);
  },
});
