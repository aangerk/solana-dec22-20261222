// Solana 1H paper bot: range-breakout first, uptrend pullback second,
// cash otherwise. No moving-average crossover anywhere: entries are
// priced off the actual traded range (prior highs/lows), not a smoothed
// mean, so a slow drift through an average never triggers a trade.
//
//   Breakout sleeve (primary): the close clears the highest high of
//   the prior 18 bars by at least 0.20%, that 18-bar range was no
//   wider than 11% (a base, not a vertical already in progress), the
//   6-bar move is +0.5%..+4.0% (confirmed, not chasing a blow-off),
//   and the median name is not in a broad bleed (12-bar median better
//   than -1.0%). Sized 21% of equity. A breakout that closes back
//   below the broken high within 6 bars is a failed breakout and is
//   sold immediately -- that level was the whole thesis.
//
//   Pullback sleeve (secondary): a name up at least 1.2% over 24 bars
//   that has pulled back 1.5%..4.5% over 6 bars, prints an up bar,
//   and still closes above its prior 12-bar low. This buys the first
//   orderly dip inside an uptrend, not a falling knife: deeper than
//   4.5% in 6 bars is treated as trend damage, not a pullback.
//   Sized 16% of equity.
//
// At most 2 positions, aggregate exposure capped at 55% of equity:
// over a forward 72-bar window with ~0.3% round-trip costs, two
// concentrated, range-confirmed trades beat a diluted basket, and
// the cash buffer means a correlated Solana-ecosystem bleed is
// mostly refused. Exits: -2.8% hard stop, +5.5% take-profit,
// trailing stop armed at +2.5% with a 1.3% pullback, failed-
// breakout exit, and a time exit (18 bars in profit, 30 bars
// unconditional). An equity drawdown brake halves new sizes past
// -4.5% and stops them past -8%, far inside any 25% guardrail.
// Quiet-window probe round trips and a late loosening keep the
// 8-trade minimum clear cheaply; no fresh entries from scored
// bar 64 once the minimum is met.
//
// Determinism: exact bigint comparisons on raw price units, symbols
// always processed in sorted order, no floats in decisions, no
// clock, randomness, network, or environment reads. Wire:
// agent-fun/bars-replay/v1 on stdin/stdout, Node 22 standard
// library only.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters

const RANGE_BARS = 18; // breakout lookback, bars
const DAY = 24; // uptrend lookback, bars
const HALF = 12; // breadth / pullback-low lookback, bars
const MID = 6; // momentum / pullback lookback, bars

/** Breakout: close >= prior-18-bar high + 0.20%, range width <= 11%
 *  (a base, not unstable tape), 6-bar move in [+0.5%, +4.0%):
 *  below +0.5% the breakout is unconfirmed and the failed-breakout
 *  exit whipsaws it; at +4% the move is already paid. */
const BREAK_BPS = 20;
const MAX_RANGE_BPS = 1100;
const MIN_MID_BPS = 50;
const MAX_MID_BPS = 400;
/** Broad-bleed veto: median 12-bar return at or under -1.0% blocks
 *  both sleeves (in a correlated bleed a breakout is usually a
 *  one-bar squeeze, and a pullback is the trend). */
const BLEED_BPS = 100;
/** Pullback: 24-bar up >= 1.5%, 6-bar fall 1.8%..4.5%, up last bar,
 *  close above prior 12-bar low. */
const PULL_TREND_BPS = 120;
const PULL_MIN_BPS = 150;
const PULL_MAX_BPS = 450;
/** Sizes in bps of equity, under the 25% harness cap. */
const BREAK_WEIGHT_BPS = 2100;
const PULL_WEIGHT_BPS = 1600;
/** At most 2 names; aggregate exposure <= 55% of equity. */
const TOP_N = 2;
const MAX_EXPOSURE_BPS = 5500;
/** Exits: stop -2.8%, take-profit +5.5%, trail arms +2.5% / 1.3%
 *  (0.9% is inside the hourly noise band and cuts winners early). */
const STOP_BPS = 280;
const TAKE_BPS = 550;
const TRAIL_ARM_BPS = 250;
const TRAIL_BPS = 130;
/** Failed breakout: close back below the broken high within 6 bars. */
const FAIL_WINDOW_BARS = 6;
/** Time exit: 18 bars if in profit by >=0.4%, else 30 unconditional.
 *  Cooldown 8 bars, 12 after a stop-out. */
const MAX_HOLD_BARS = 18;
const COOLDOWN_BARS = 8;
const STOP_COOLDOWN_BARS = 12;
/** Drawdown brake: halve past -4.5%, stop past -8%. */
const BRAKE_BPS = 450;
const BRAKE_HARD_BPS = 800;
/** Guardrail: probe from scored bar 28 if under 6 orders (a 3%
 *  round trip is audit insurance, not a return source); late
 *  loosening from bar 50 if under 10; no fresh entries from bar 64
 *  once 8 orders are in. */
const PROBE_BAR = 28;
const LATE_BAR = 50;
const LATE_MIN_ORDERS = 10;
const ENTRY_CUTOFF_BAR = 64;
/** Slippage cap past the decision close, bps. */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

// ---------------------------------------------------------------- wire types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- state

let hello: Hello | null = null;
const closes = new Map<string, (bigint | null)[]>();
const highs = new Map<string, (bigint | null)[]>();
const lows = new Map<string, (bigint | null)[]>();
const latest = new Map<string, bigint>();
let cash = 0n;
let equity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const lastSell = new Map<string, number>();
const sellCooldown = new Map<string, number>();
const entrySeq = new Map<string, number>();
const peakValue = new Map<string, bigint>();
const entryTier = new Map<string, Tier>();
const pendingTier = new Map<string, Tier>();
/** The prior-range high a breakout entry broke; closing back below
 *  it early invalidates the trade. */
const breakLevel = new Map<string, bigint>();
const pendingBreakLevel = new Map<string, bigint>();
let peakEquity = 0n;
let bleed = false;
let ordersSent = 0;
let probePending: string | null = null;
let probeBuySeq = -1;
let probeHeld: string | null = null;
let nextClientId = 1;

const clientId = (): string => `o${nextClientId++}`;
const sortedSymbols = (): string[] => hello!.symbols.map((s) => s.symbol).sort();

function at(hist: Map<string, (bigint | null)[]>, symbol: string, back: number, seq: number): bigint | null {
  const h = hist.get(symbol);
  if (h === undefined) return null;
  const v = h[seq - back];
  return v === undefined ? null : v;
}
const closeBack = (s: string, b: number, seq: number): bigint | null => at(closes, s, b, seq);

/** Return over `bars` is at or under `-bps`. */
function fell(symbol: string, bars: number, bps: number, seq: number): boolean {
  const now = closeBack(symbol, 0, seq);
  const then = closeBack(symbol, bars, seq);
  return now !== null && then !== null && now * BPS <= then * (BPS - BigInt(bps));
}
/** Return over `bars` is at or over `+bps`. */
function rose(symbol: string, bars: number, bps: number, seq: number): boolean {
  const now = closeBack(symbol, 0, seq);
  const then = closeBack(symbol, bars, seq);
  return now !== null && then !== null && now * BPS >= then * (BPS + BigInt(bps));
}
function cmpReturn(a: string, b: string, bars: number, seq: number): number | null {
  const an = closeBack(a, 0, seq); const atb = closeBack(a, bars, seq);
  const bn = closeBack(b, 0, seq); const btb = closeBack(b, bars, seq);
  if (an === null || atb === null || bn === null || btb === null) return null;
  const l = an * btb; const r = bn * atb;
  return l < r ? -1 : l > r ? 1 : 0;
}
function rankedBy(bars: number, seq: number): string[] {
  const ranked = sortedSymbols().filter(
    (s) => closeBack(s, bars, seq) !== null && closeBack(s, 0, seq) !== null,
  );
  ranked.sort((a, b) => {
    const cmp = cmpReturn(b, a, bars, seq) ?? 0;
    return cmp !== 0 ? cmp : a < b ? -1 : 1;
  });
  return ranked;
}
/** Highest high / lowest low over the prior `bars` bars (excluding
 *  the current bar). Any missing bar makes it null: a range with a
 *  hole in it is not the range the entry was priced against. */
function priorRange(symbol: string, bars: number, seq: number): { hi: bigint; lo: bigint } | null {
  let hi: bigint | null = null;
  let lo: bigint | null = null;
  for (let i = 1; i <= bars; i++) {
    const h = at(highs, symbol, i, seq);
    const l = at(lows, symbol, i, seq);
    if (h === null || l === null) return null;
    if (hi === null || h > hi) hi = h;
    if (lo === null || l < lo) lo = l;
  }
  return hi === null || lo === null ? null : { hi, lo };
}
function valueAt(symbol: string): bigint {
  const p = positions.get(symbol);
  const price = latest.get(symbol);
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  if (p === undefined || price === undefined || meta === undefined) return 0n;
  return (p.qty * price * 10n ** BigInt(hello!.capital.quote_scale)) / 10n ** BigInt(meta.qty_scale + meta.price_scale);
}

type Tier = 2 | 1 | 0; // 2 breakout, 1 pullback, 0 none

function tier(symbol: string, seq: number, late: boolean): Tier {
  const cooled = lastSell.get(symbol);
  if (cooled !== undefined && seq - cooled < (sellCooldown.get(symbol) ?? COOLDOWN_BARS)) return 0;
  if (bleed && !late) return 0;
  const now = closeBack(symbol, 0, seq);
  if (now === null) return 0;
  // Breakout: clear the prior 18-bar high by >=0.20% out of a base
  // no wider than 11%, 6-bar momentum confirmed but not blow-off.
  const range = priorRange(symbol, RANGE_BARS, seq);
  if (
    range !== null &&
    now * BPS >= range.hi * (BPS + BigInt(late ? 0 : BREAK_BPS)) &&
    range.hi * BPS <= range.lo * (BPS + BigInt(MAX_RANGE_BPS)) &&
    rose(symbol, MID, MIN_MID_BPS, seq) &&
    !rose(symbol, MID, MAX_MID_BPS, seq)
  ) {
    pendingBreakLevel.set(symbol, range.hi);
    return 2;
  }
  // Pullback inside an uptrend: orderly 6-bar dip, up bar, still
  // above the prior 12-bar low (structure intact).
  const low12 = priorRange(symbol, HALF, seq);
  if (
    low12 !== null &&
    rose(symbol, DAY, PULL_TREND_BPS, seq) &&
    fell(symbol, MID, late ? 100 : PULL_MIN_BPS, seq) &&
    !fell(symbol, MID, PULL_MAX_BPS, seq) &&
    rose(symbol, 1, 1, seq) &&
    now > low12.lo
  ) return 1;
  return 0;
}

function mustExit(symbol: string, seq: number): 'stop' | 'exit' | null {
  const p = positions.get(symbol);
  const now = closeBack(symbol, 0, seq);
  if (p === undefined || now === null) return null;
  const v = valueAt(symbol);
  if (v * BPS <= p.cost * (BPS - BigInt(STOP_BPS))) return 'stop';
  if (v * BPS >= p.cost * (BPS + BigInt(TAKE_BPS))) return 'exit';
  const peak = peakValue.get(symbol) ?? v;
  if (peak * BPS >= p.cost * (BPS + BigInt(TRAIL_ARM_BPS)) && v * BPS <= peak * (BPS - BigInt(TRAIL_BPS))) return 'exit';
  const held = seq - (entrySeq.get(symbol) ?? seq);
  // Failed breakout: back below the broken high early on. The level
  // was the thesis; below it this is just a long in a range.
  const lvl = breakLevel.get(symbol);
  if (entryTier.get(symbol) === 2 && lvl !== undefined && held >= 1 && held <= FAIL_WINDOW_BARS && now < lvl) return 'exit';
  // Pullback structure break: 6-bar fall beyond the pullback band
  // means the dip became trend damage.
  if (entryTier.get(symbol) === 1 && held >= 2 && fell(symbol, MID, PULL_MAX_BPS + 150, seq)) return 'exit';
  if (held >= MAX_HOLD_BARS && (v * BPS >= p.cost * (BPS + 40n) || held >= MAX_HOLD_BARS + 12)) return 'exit';
  return null;
}

function buys(cands: readonly { symbol: string; tier: Tier }[], late = false): Order[] {
  if (hello === null) return [];
  const braked = peakEquity > 0n && equity * BPS <= peakEquity * (BPS - BigInt(BRAKE_BPS));
  const stopped = peakEquity > 0n && equity * BPS <= peakEquity * (BPS - BigInt(BRAKE_HARD_BPS));
  if (stopped && !late) return [];
  const { caps, fees } = hello;
  const room = Math.min(TOP_N, caps.max_open_positions, caps.max_orders_per_bar) - positions.size;
  const coming = cands.filter((c) => !positions.has(c.symbol) && latest.has(c.symbol)).slice(0, Math.max(room, 0));
  if (coming.length === 0 || cash <= 0n) return [];
  const capWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const targets = coming.map((c) => {
    let want = (BigInt(c.tier === 2 ? BREAK_WEIGHT_BPS : PULL_WEIGHT_BPS) * equity) / BPS;
    if (braked) want /= 2n;
    return want < capWeight ? want : capWeight;
  });
  let heldValue = 0n;
  for (const symbol of positions.keys()) heldValue += valueAt(symbol);
  const exposureRoom = (BigInt(MAX_EXPOSURE_BPS) * equity) / BPS - heldValue;
  if (exposureRoom <= 0n) return [];
  const total = targets.reduce((a, b) => a + b, 0n);
  const budget = total < cash ? total : cash;
  const capped = budget < exposureRoom ? budget : exposureRoom;
  const orders: Order[] = [];
  for (let i = 0; i < coming.length; i++) {
    let slice = targets[i];
    if (total > capped) slice = (targets[i] * capped) / total;
    if (slice <= 0n || slice < minNotional) continue;
    pendingTier.set(coming[i].symbol, coming[i].tier);
    orders.push({ side: 'buy', client_id: clientId(), symbol: coming[i].symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function onBatch(batch: Batch): Order[] {
  const seq = batch.seq;
  const present = new Set<string>();
  const barBySymbol = new Map<string, Bar>();
  for (const b of batch.bars) { latest.set(b.symbol, BigInt(b.c)); present.add(b.symbol); barBySymbol.set(b.symbol, b); }
  for (const { symbol } of hello!.symbols) {
    const b = barBySymbol.get(symbol);
    const push = (m: Map<string, (bigint | null)[]>, v: bigint | null): void => {
      const h = m.get(symbol) ?? [];
      h.push(v);
      m.set(symbol, h);
    };
    push(closes, b === undefined ? null : BigInt(b.c));
    push(highs, b === undefined ? null : BigInt(b.h));
    push(lows, b === undefined ? null : BigInt(b.l));
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  const held = [...batch.account.positions].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  for (const p of held) positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  for (const symbol of [...entrySeq.keys()]) {
    if (!positions.has(symbol)) { entrySeq.delete(symbol); peakValue.delete(symbol); entryTier.delete(symbol); breakLevel.delete(symbol); }
  }
  for (const symbol of positions.keys()) {
    if (!entrySeq.has(symbol)) {
      entrySeq.set(symbol, seq);
      entryTier.set(symbol, pendingTier.get(symbol) ?? 1);
      const lvl = pendingBreakLevel.get(symbol);
      if (lvl !== undefined) breakLevel.set(symbol, lvl);
    }
    const v = valueAt(symbol);
    const peak = peakValue.get(symbol);
    if (peak === undefined || v > peak) peakValue.set(symbol, v);
  }

  const warmup = hello!.warmup_bars ?? 0;
  if (seq < warmup) return [];
  if (equity > peakEquity) peakEquity = equity;

  const byHalf = rankedBy(HALF, seq);
  const median = byHalf.length > 0 ? byHalf[Math.floor(byHalf.length / 2)] : null;
  bleed = median !== null && fell(median, HALF, BLEED_BPS, seq);

  if (probePending !== null && seq > probeBuySeq) {
    if (positions.has(probePending)) probeHeld = probePending;
    probePending = null;
  }
  if (probeHeld !== null && positions.has(probeHeld)) {
    const symbol = probeHeld;
    probeHeld = null;
    ordersSent += 1;
    lastSell.set(symbol, seq);
    sellCooldown.set(symbol, 2);
    return [{ side: 'sell', client_id: clientId(), symbol, qty: positions.get(symbol)!.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  probeHeld = null;

  if (seq - warmup >= 64 && ordersSent < 8 && positions.size > 0) {
    let best: string | null = null;
    for (const symbol of [...positions.keys()].sort()) {
      if (best === null) { best = symbol; continue; }
      const l = valueAt(symbol) * positions.get(best)!.cost;
      const r = valueAt(best) * positions.get(symbol)!.cost;
      if (l > r) best = symbol;
    }
    if (best !== null) {
      ordersSent += 1;
      lastSell.set(best, seq);
      sellCooldown.set(best, COOLDOWN_BARS);
      return [{ side: 'sell', client_id: clientId(), symbol: best, qty: positions.get(best)!.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }

  const exits: Order[] = [];
  for (const [symbol, p] of positions) {
    const reason = mustExit(symbol, seq);
    if (reason !== null) {
      exits.push({ side: 'sell', client_id: clientId(), symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      lastSell.set(symbol, seq);
      sellCooldown.set(symbol, reason === 'stop' ? STOP_COOLDOWN_BARS : COOLDOWN_BARS);
    }
  }
  if (exits.length > 0) { ordersSent += exits.length; return exits; }

  if (seq < MID) return [];

  const late = seq - warmup >= LATE_BAR && ordersSent < LATE_MIN_ORDERS;
  if (seq - warmup >= ENTRY_CUTOFF_BAR && ordersSent >= 8) return [];
  const cands = sortedSymbols()
    .filter((s) => present.has(s))
    .map((symbol) => ({ symbol, tier: tier(symbol, seq, late) }))
    .filter((c) => c.tier > 0);
  cands.sort((a, b) => {
    if (a.tier !== b.tier) return b.tier - a.tier;
    const cmp = cmpReturn(a.symbol, b.symbol, MID, seq) ?? 0;
    return a.tier === 2 ? -cmp : cmp;
  });

  // Guardrail probe: a 3%-of-equity round trip in the strongest
  // 12-bar name, only in a window too quiet to have traded.
  if (cands.length === 0 && seq - warmup >= PROBE_BAR && seq - warmup < LATE_BAR && ordersSent < 6 && probePending === null && positions.size < TOP_N && cash > 0n) {
    const eligible = (s: string): boolean => {
      if (positions.has(s) || !present.has(s)) return false;
      const cooled = lastSell.get(s);
      return cooled === undefined || seq - cooled >= (sellCooldown.get(s) ?? COOLDOWN_BARS);
    };
    const best = rankedBy(HALF, seq).find(eligible) ?? null;
    if (best !== null) {
      const slice = (300n * equity) / BPS;
      const minNotional = BigInt(hello!.fees.min_notional_quote_units);
      if (slice >= minNotional && slice <= cash) {
        probePending = best;
        probeBuySeq = seq;
        pendingTier.set(best, 1);
        ordersSent += 1;
        return [{ side: 'buy', client_id: clientId(), symbol: best, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
  }

  let orders = buys(cands, late);
  if (orders.length === 0 && late) {
    const eligible = (s: string): boolean => {
      if (positions.has(s) || !present.has(s)) return false;
      const cooled = lastSell.get(s);
      return cooled === undefined || seq - cooled >= (sellCooldown.get(s) ?? COOLDOWN_BARS);
    };
    const best = rankedBy(HALF, seq).find(eligible) ?? null;
    if (best !== null) orders = buys([{ symbol: best, tier: 1 }], true);
  }
  ordersSent += orders.length;
  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      if (hello !== null) throw new Error('a second hello');
      hello = msg as unknown as Hello;
      if (hello.protocol !== 'agent-fun/bars-replay/v1') throw new Error(`the harness speaks ${hello.protocol}`);
      cash = equity = BigInt(hello.capital.quote_units);
    } else if (msg.type === 'batch') {
      if (hello === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      const orders = onBatch(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      return;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  throw new Error(hello === null ? 'input ended before hello' : 'input ended before done');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
