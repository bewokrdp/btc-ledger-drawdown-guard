// BTC Ledger bot: exact-ledger mirror + portfolio drawdown guard.
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - The bot mirrors the ledger exactly in integers (BigInt): its BTC balance,
//     each position's quantity, pending fills and latest closes. Total holdings
//     E is the BTC balance plus every position at its latest close. A running
//     peak of E is kept per excursion; the peak resets while flat in cash.
//   - Entry: buy 25% of total holdings in each asset on its first line, and
//     re-enter an asset after a stop-out when its fast EMA (6 closes) is above
//     its slow EMA (24 closes), after a 4-step cooldown. A buy is placed only
//     when the mirror says the spend fits in the BTC balance less waiting buys.
//   - Exit: when E falls 2.5% below its excursion peak at two consecutive
//     step-ends, sell 100% of every held asset (fills at the next opens).
//   - Nothing is fitted to the practice window's prices: no price level, no
//     asset-specific threshold, no time-of-day rule. The only numbers are the
//     25% size, the 2.5% guard, the 2-step confirmation and the 6/24 EMAs,
//     chosen for robustness across rally, selloff, choppy and V-shaped regimes.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...",
//     "close":"...","volume":"0"}; prices are decimal integer strings in pBTC
//     per whole unit; one line per asset per step, in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line: {"action":"hold"} |
//     {"action":"buy","pct":N} | {"action":"sell","pct":N} (N a whole number
//     20 to 100). Anything else counts as a hold.
//   - Read lines until end of input, then exit. Every line is answered, an
//     empty one or one it cannot read with a hold. Nothing is written to
//     stderr. No network, no randomness, no clock: two runs on the same
//     candles give the same answers.
//
// Laid out like the kit's baselines: one file, no import, erasable TypeScript
// (node 22 runs it as it is). Lines are split on "\n" alone.

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const BPS = 10_000n;
const FEE_BPS = 30n;

const BUY_PCT = 25; // percent of total holdings per buy
const STOP_NUM = 975n; // stop when E * 1000 < peak * 975 (2.5% below peak)
const STOP_DEN = 1000n;
const CONFIRM = 2; // consecutive step-ends below the guard before selling
const FAST_SPAN = 6; // re-entry trend: fast EMA span (closes)
const SLOW_SPAN = 24; // re-entry trend: slow EMA span (closes)
const COOLDOWN = 4; // steps to wait after a stop-out before re-entering
const FIT_NUM = 99n; // buy only when spend * 100 <= (btc - waiting) * 99
const FIT_DEN = 100n;

const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof UNIVERSE)[number];

const HOLD = '{"action":"hold"}\n';

/** value(q, p) = floor(q * p / 10^12): the pBTC q units are worth at price p. */
const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
/** afterFee(x) = floor(x * 9970 / 10000): x less the 0.3% fee. */
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

/** EMA of integer closes, recomputed from the first close (alpha = 2/(span+1)). */
function ema(closes: readonly bigint[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = Number(closes[0]);
  for (let i = 1; i < closes.length; i++) e = alpha * Number(closes[i]) + (1 - alpha) * e;
  return e;
}

interface Pending {
  asset: Asset;
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
  amount: bigint;
  /** The step's close time (ms) the order was decided on. */
  t: number;
}

interface AssetState {
  closes: bigint[];
  held: boolean;
  entry: bigint | null;
}

// ---- mirror of the ledger (exact integers) ----
let btc = PBTC_PER_BTC;
const qty = new Map<Asset, bigint>(UNIVERSE.map((a) => [a, 0n]));
const latest = new Map<Asset, bigint>();
const pending: Pending[] = [];
const views = new Map<Asset, AssetState>(
  UNIVERSE.map((a) => [a, { closes: [], held: false, entry: null }]),
);
let peakE = PBTC_PER_BTC;
let stoppedStep = -1_000_000_000;
let breach = 0;
let prevT: number | null = null;
let stepIdx = -1;

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of UNIVERSE) {
    const q = qty.get(a)!;
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

function anyPosition(): boolean {
  for (const a of UNIVERSE) if (qty.get(a)! > 0n) return true;
  return pending.some((p) => p.side === 'buy');
}

/**
 * The decision for one candle line. A line it cannot read (not JSON, a price
 * that is not a U64 decimal of at most 20 digits, an unknown asset) is
 * answered hold, so the bot stays in lockstep whatever comes.
 */
function decide(line: string): string {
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
    !(UNIVERSE as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const tt = t as number;
  const o = BigInt(open);
  const cl = BigInt(close);
  const v = views.get(a)!;

  if (prevT === null || tt !== prevT) {
    stepIdx += 1;
    prevT = tt;
  }
  const k = stepIdx;

  // This asset's pending order fills at this candle's open when this is the
  // very next step after it was decided. A pending order whose fill step
  // never arrived (a gap: this line is later than t + 15 minutes) was
  // rejected (no_candle): drop it so it cannot block a re-entry.
  const still: Pending[] = [];
  for (const p of pending) {
    if (p.asset === a && tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / o;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(a, qty.get(a)! + q);
          v.held = true;
          if (v.entry === null) v.entry = o;
        } else {
          v.held = false;
        }
      } else {
        btc += afterFee(value(p.amount, o));
        qty.set(a, qty.get(a)! - p.amount);
        v.held = false;
        v.entry = null;
      }
    } else if (!(p.asset === a && tt > p.t + STEP_MS)) {
      still.push(p);
    }
  }
  pending.length = 0;
  pending.push(...still);

  latest.set(a, cl);
  v.closes.push(cl);
  const E = equity();

  // End-of-step bookkeeping on the last line of the step (RAY): the peak
  // resets while flat in cash, so each excursion gets its own peak and a
  // stop-out cannot lock the bot out; otherwise the peak only rises, and a
  // step-end below the guard counts toward the confirmation.
  let stopNow = false;
  if (a === 'RAY') {
    if (!anyPosition()) {
      peakE = E;
      breach = 0;
    } else if (E > peakE) {
      peakE = E;
      breach = 0;
    } else if (E * STOP_DEN < peakE * STOP_NUM) {
      breach += 1;
      if (breach >= CONFIRM) stopNow = true;
    } else {
      breach = 0;
    }
  }

  // The guard: sell everything held once the breach is confirmed.
  if (stopNow || (a !== 'RAY' && breach >= CONFIRM && E * STOP_DEN < peakE * STOP_NUM)) {
    if (v.held) {
      const selling = pending.reduce(
        (s, p) => (p.side === 'sell' && p.asset === a ? s + p.amount : s),
        0n,
      );
      const left = qty.get(a)! - selling;
      if (left > 0n) {
        const q = (E * QTY_PER_UNIT) / cl; // sell 100%: the whole position
        const amt = q >= left ? left : q;
        if (amt > 0n) {
          pending.push({ asset: a, side: 'sell', amount: amt, t: tt });
          stoppedStep = k;
          return '{"action":"sell","pct":100}\n';
        }
      }
    }
    return HOLD;
  }

  // Entries: buy 25% on the asset's first line, and re-enter after a
  // stop-out when its fast EMA is above its slow EMA, past the cooldown.
  // A buy is placed only when the mirror says the spend fits in the BTC
  // balance less the buys still waiting to fill.
  if (!v.held && !pending.some((p) => p.asset === a)) {
    if (k - stoppedStep < COOLDOWN) return HOLD;
    let doBuy = v.closes.length <= 1;
    if (!doBuy && v.closes.length > SLOW_SPAN) {
      doBuy = ema(v.closes, FAST_SPAN) > ema(v.closes, SLOW_SPAN);
    }
    if (doBuy) {
      const spend = (E * BigInt(BUY_PCT)) / 100n;
      const waiting = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
      if (spend * FIT_DEN <= (btc - waiting) * FIT_NUM) {
        pending.push({ asset: a, side: 'buy', amount: spend, t: tt });
        return `{"action":"buy","pct":${BUY_PCT}}\n`;
      }
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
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
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
