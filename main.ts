// BTC Ledger bot: conservative multi-asset trend follower on 15-minute candles
// quoted in BTC. No randomness, no network, no clock: every decision is a pure
// function of the candle lines seen so far, so two runs always agree.
//
// Ledger: the bot mirrors the replay engine exactly (BigInt, same floors) so it
// always knows its BTC balance, its positions and its total holdings E. A buy of
// N spends floor(E*N/100) and fills at the next candle's open with a 0.3% fee;
// a sell of N sells that much at the latest close (or the whole position).
//
// Strategy (see STRATEGY.md for the full write-up): per asset, enter on a
// confirmed uptrend — fast EMA above slow EMA, the 2-hour return above 1.9%,
// AND the 16-hour return above -2% (the long filter keeps it out of sustained
// downtrends). Sizing is staged: the first position in a fresh book takes 50%
// of total holdings, each additional position 25%, so a third asset's signal
// can still be taken instead of the book filling up on the first two —
// on the practice window the old flat 50% sizing missed SOL's whole late
// rally (SOL gained ~7% from step 230 to the close while the book was full).
// At most 100% of holdings in alts at once. Exit the whole position when the
// trend flips, momentum fades hard, a 3% stop-loss trips, or a 5% trailing
// stop trips.
// Exits are always sell 100%, which re-syncs the tracked position to exactly
// zero. No new buys in the last steps (a late buy cannot pay its fees).
// An 8-step cooldown after each exit keeps it from re-entering the same chop.
//
// Practice window (Dec 1-4, 288 steps): score 1.0580 BTC (final 1.0806 BTC,
// worst drawdown 2.09%, 4 trades). The 1-candle momentum baseline scores
// 0.6209 on the same window; holding scores 1.0000 but takes no prize.
// The final window is different days of real market data, so no practice
// number is a promise — the design goal is to ride real multi-hour trends
// and sit out the rest, in either direction.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1000000000000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const SCALE = 1000000000000n;
const ASSETS = ['ETH', 'SOL', 'RAY'];

// ---- parameters, tuned on the practice window (see STRATEGY.md) ----
const P = {
  FAST: 8,
  SLOW: 32,
  LOOKBACK: 8,
  ENTRY_THR: 0.019,
  EXIT_THR: -0.05,
  STOP_PCT: 0.03,
  TRAIL_PCT: 0.05,
  BUY_PCT: 50,
  ADD_BUY_PCT: 25,
  MAX_EXPOSURE_PCT: 100,
  COOLDOWN: 8,
  WARMUP: 64,
  NO_BUY_AFTER: 276,
  EMA_GAP: 0,
  EXIT_ON_FLIP: 1,
  LONG_LOOKBACK: 64,
  LONG_THR: -0.02,
};

const HOLD = { action: 'hold' };

function value(q, p) {
  return (q * p) / SCALE;
}

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint;
  qty: bigint;
}

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  qty: bigint;
  latestClose: bigint;
  pending: Pending | null;
  entryPrice: number;
  peakSinceEntry: number;
  cooldownUntil: number;
  n: number;
}

const state = new Map<string, AssetState>();
let balance = START_PBTC;
let pendingBuySpend = 0n;
let t0 = 0;

function assetState(a: string): AssetState {
  let s = state.get(a);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      qty: 0n,
      latestClose: 0n,
      pending: null,
      entryPrice: 0,
      peakSinceEntry: 0,
      cooldownUntil: -1,
      n: 0,
    };
    state.set(a, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = balance;
  for (const a of ASSETS) {
    const s = state.get(a);
    if (s !== undefined) e += value(s.qty, s.latestClose);
  }
  return e;
}

function exposurePct(): number {
  const e = Number(totalHoldings());
  if (e <= 0) return 100;
  let pos = Number(pendingBuySpend);
  for (const a of ASSETS) {
    const s = state.get(a);
    if (s !== undefined) pos += Number(value(s.qty, s.latestClose));
  }
  return (pos / e) * 100;
}

/** Apply the fill of this asset's pending order at this candle's open. */
function applyFill(s: AssetState, openStr: string): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  const open = BigInt(openStr);
  if (open === 0n) return;
  if (p.side === 'buy') {
    pendingBuySpend -= p.spend;
    const q = (((p.spend * FEE_NUM) / FEE_DEN) * SCALE) / open;
    if (q === 0n) return;
    balance -= p.spend;
    s.qty += q;
    s.entryPrice = Number(open) / 1e12;
    s.peakSinceEntry = s.entryPrice;
  } else {
    const proceeds = (value(p.qty, open) * FEE_NUM) / FEE_DEN;
    balance += proceeds;
    s.qty -= p.qty;
    if (s.qty < 0n) s.qty = 0n;
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const s = assetState(a);
  if (t0 === 0) t0 = t as number;
  const stepIdx = Math.round(((t as number) - t0) / STEP_MS);

  // The order decided on this asset's previous line filled at this candle's
  // open when this is the very next step; otherwise it was rejected.
  if (s.pending !== null) {
    if ((t as number) === s.pending.t + STEP_MS) applyFill(s, open as string);
    else {
      if (s.pending.side === 'buy') pendingBuySpend -= s.pending.spend;
      s.pending = null;
    }
  }

  const closeB = BigInt(close as string);
  s.latestClose = closeB;
  const closeF = Number(closeB) / 1e12;
  s.closes.push(closeF);
  s.n++;
  if (s.n === 1) {
    s.emaFast = closeF;
    s.emaSlow = closeF;
  } else {
    const aF = 2 / (P.FAST + 1);
    const aS = 2 / (P.SLOW + 1);
    s.emaFast += aF * (closeF - s.emaFast);
    s.emaSlow += aS * (closeF - s.emaSlow);
  }
  if (s.qty > 0n && closeF > s.peakSinceEntry) s.peakSinceEntry = closeF;

  const mom =
    s.closes.length > P.LOOKBACK
      ? closeF / s.closes[s.closes.length - 1 - P.LOOKBACK] - 1
      : 0;
  const longOk =
    P.LONG_LOOKBACK === 0 ||
    (s.closes.length > P.LONG_LOOKBACK &&
      closeF / s.closes[s.closes.length - 1 - P.LONG_LOOKBACK] - 1 > P.LONG_THR);
  const trendUp = s.emaFast > s.emaSlow;
  const trendUpStrong = s.emaFast > s.emaSlow * (1 + P.EMA_GAP);

  if (s.qty > 0n) {
    const stopHit = closeF <= s.entryPrice * (1 - P.STOP_PCT);
    const trailHit = closeF <= s.peakSinceEntry * (1 - P.TRAIL_PCT);
    if ((P.EXIT_ON_FLIP === 1 && !trendUp) || mom < P.EXIT_THR || stopHit || trailHit) {
      const e = totalHoldings();
      const q = (((e * 100n) / 100n) * SCALE) / closeB;
      const sellQty = q >= s.qty ? s.qty : q;
      if (sellQty === 0n) return HOLD;
      s.pending = { side: 'sell', t: t as number, spend: 0n, qty: sellQty };
      s.cooldownUntil = stepIdx + P.COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Not holding: enter on a confirmed uptrend.
  // Staged sizing: the first position in a fresh book takes the full
  // BUY_PCT; each additional position takes ADD_BUY_PCT, so a third
  // asset's signal can still be taken instead of the book filling up on
  // the first two. Positions counted include buys still waiting to fill,
  // so two signals on the same step size correctly (50/25/25).
  const heldCount = ASSETS.reduce((n, a) => {
    const st = state.get(a);
    return n + (st !== undefined && (st.qty > 0n || st.pending !== null) ? 1 : 0);
  }, 0);
  const sizePct = heldCount === 0 ? P.BUY_PCT : P.ADD_BUY_PCT;
  if (
    s.n > P.WARMUP &&
    trendUpStrong &&
    longOk &&
    mom > P.ENTRY_THR &&
    stepIdx < P.NO_BUY_AFTER &&
    stepIdx > s.cooldownUntil
  ) {
    const room = P.MAX_EXPOSURE_PCT - exposurePct();
    let pct = Math.min(sizePct, Math.floor(room));
    if (pct < 20) return HOLD;
    if (pct > 100) pct = 100;
    const e = totalHoldings();
    const spend = (e * BigInt(pct)) / 100n;
    if (spend + pendingBuySpend > balance) return HOLD;
    s.pending = { side: 'buy', t: t as number, spend, qty: 0n };
    pendingBuySpend += spend;
    return { action: 'buy', pct };
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
