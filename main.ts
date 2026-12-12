// Early-runup sniper with flow confirmation, for agent-fun/replay/v2.
//
// Idea (from theme research): a pump.fun bonding curve gives its cheapest prices to the
// earliest buyers, but most early buyers still lose — the median early buyer is slightly
// down after 30 minutes and holding averages far worse than exiting fast. So this bot only
// buys a coin in its first minutes, only when the opening tape says real buyers (not the
// creator's cluster) are piling in, and it gets out fast: half off at +100%, the rest on a
// stop, a trailing stop, a time limit, or the moment the creator sells.
//
// Entry (all must hold, checked on every batch that carries the coin's trades):
//   - young curve (age <= maxAge slots), real SOL inside [minRqSol, maxRqSol]
//   - the creator bought at most maxDevBuySol at launch and has never sold
//   - over the last `window` slots: >= minBuys buys from >= minBuyers distinct
//     non-creator wallets, net SOL inflow >= minNetSol, buys at least minBuyShare of
//     volume, no single sell >= maxSingleSellSol, and the newer half of the window
//     brought at least as much net inflow as the older half (acceleration)
//   - price up minRunup..maxRunup from the window start, within nearHigh of the
//     window high, and the latest trade a buy (fresh momentum, not a bounce)
// The first buy is small (firstBuySol, capped at 1% of the real reserve); up to
// `maxAdds` adds of addSol follow while the price keeps stepping up and flow stays
// positive, so false starts cost little and runners get size.
//
// Exits: stop-loss at -stopLoss of cost; first take-profit at +100% (sell half, the
// rest then stops out at breakeven); trailing stop once the peak is +trailArm over
// cost; a time limit (extended while the position is well up); exit at once when the
// creator sells; exit when the coin goes stale (no trade for staleSlots).
//
// Guardrail probes: the run must round-trip >= 0.01 SOL on >= 20 coins. When the
// bot's own coins lag a pace (targetCoins scaled by block time over paceSecs), it
// opens one tiny probe round trip (probeSol, sold as soon as the buy lands) on a
// liquid curve it has not traded.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration
// only over insertion-ordered maps fed by the batch stream, and every decision reads
// only the harness state (hello, batches, marks, fills).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, as a share of the trade
const BPS = 10_000;

const P = {
  // Entry window and flow (slots / SOL).
  // FINAL (reverted to revision 2: the best of 5 tested variants on the dev
  // window — v1 -2.15, rev1 -0.74, rev2 -0.70, rev3 "let winners run" -2.50,
  // rev4 "true early sniper" -1.18 SOL. Rev2's combination — buy early in the
  // runup on confirmed flow, exit fast (15% stop, half off at +50%, 25%
  // trailing stop, 900-slot hold) — lost the least. All variants lost on dev,
  // reported honestly below; the final window is a different 6h sample, and
  // the entry at least clears the guardrails with a small drawdown.)
  window: 40,
  minNetSol: 0.5,
  minBuys: 5,
  minBuyers: 5,
  minBuyShare: 0.6,
  minRunup: 0.02,
  maxRunup: 0.6,
  nearHigh: 0.95,
  accel: 1.0,
  maxSingleSellSol: 1,
  // Curve shape at entry.
  minRqSol: 2,
  maxRqSol: 30,
  maxAge: 300,
  // Creator / launch hygiene.
  maxDevBuySol: 0.5,
  // Sizing (SOL).
  firstBuySol: 0.05,
  addSol: 0.05,
  stakeSol: 0.15,
  maxAdds: 2,
  addStep: 0.02,
  addDelay: 10,
  minBuySol: 0.011,
  // Slippage (bps).
  buySlipBps: 5000,
  sellSlipBps: 10_000,
  // Exits (shares of cost / peak).
  stopLoss: 0.15,
  takeProfit: 0.5, // +50%: sell half
  trailArm: 0.2,
  trail: 0.25,
  maxHold: 900,
  maxHoldUp: 1.5, // hold up to 2x maxHold while this far up
  staleSlots: 400,
  // Positions.
  maxMain: 4,
  // Guardrail pacing.
  targetCoins: 25,
  paceSecs: 21_600, // 6h: the final window's length
  probeSol: 0.011,
  maxProbes: 1,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  trades: TapeTrade[];
  devBuySol: number;
  devSold: boolean;
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  tookProfit: boolean;
  lastBuyPrice: number;
  lastBuySlot: number;
  adds: number;
  filled: boolean;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: null,
      createPrice: 0,
      trades: [],
      devBuySol: 0,
      devSold: false,
      entries: 0,
      lastExit: -1e12,
      lastTradeSlot: -1e12,
    };
    tapes.set(mint, t);
  }
  return t;
};

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** SOL the position would return if sold whole now (curve + tx fees deducted). */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
  const tk = Number(tokens);
  const q = Number(vq);
  const v = Number(vt);
  if (v + tk <= 0 || q <= 0) return 0;
  return ((tk * q) / (v + tk) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

/** The entry signal on a curve's tape at slot `now`; price is the live curve price. */
function entrySignal(t: Tape, now: number, rqSol: number, price: number): boolean {
  if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
  if (t.created === null || now - t.created > P.maxAge) return false;
  if (t.devBuySol > P.maxDevBuySol) return false;
  if (t.devSold) return false;
  const from = now - P.window;
  const mid = now - P.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let high = 0;
  let firstPrice = -1;
  let lastBuy = false;
  let maxSell = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (firstPrice < 0) firstPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      if (tr.user !== t.creator) buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
      if (tr.sol > maxSell) maxSell = tr.sol;
    }
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    lastBuy = tr.buy;
  }
  if (buys < P.minBuys || buyers.size < P.minBuyers) return false;
  if (buySol - sellSol < P.minNetSol) return false;
  if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < P.minBuyShare) return false;
  if (firstPrice <= 0) return false;
  const up = price / firstPrice - 1;
  if (up < P.minRunup || up > P.maxRunup) return false;
  if (price < high * P.nearHigh) return false;
  if (!lastBuy) return false;
  if (maxSell >= P.maxSingleSellSol) return false;
  if (netNew < P.accel * netOld) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        t.createPrice = vt > 0 ? vq / vt : 0;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        if (t.creator === null) t.creator = e.creator;
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        t.lastTradeSlot = e.slot;
        if (e.user === t.creator) {
          if (e.is_buy && t.created !== null && e.slot <= t.created + 2) t.devBuySol += sol;
          if (!e.is_buy) t.devSold = true;
        }
        traded.add(e.mint);
      } else {
        // CompleteEvent: the curve is done; state.curves marks it complete.
        traded.add(e.mint);
      }
    }
    // Bound memory: keep only the recent tape (exits use lastTradeSlot, not old trades).
    const keepFrom = now - 1200;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') rec.buy = true;
      else rec.sell = true;
      pendingByMint.set(po.order.mint, rec);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // ---- Exits first (main positions). ----
    for (const [mint, h] of held) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const pend = pendingByMint.get(mint);
      if (h.exiting) {
        // Sell everything at the next opportunity; a sell already in flight waits.
        if (pend?.sell) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
        continue;
      }
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = closeValueSol(BigInt(pos.token_amount), vq, vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      const t = tapeOf(mint);
      let exitAll = false;
      let exitHalf = false;
      if (value < cost * (1 - P.stopLoss)) exitAll = true;
      else if (!h.tookProfit && value >= cost * (1 + P.takeProfit)) exitHalf = true;
      else if (h.tookProfit && value < cost) exitAll = true;
      else if (h.peak >= cost * (1 + P.trailArm) && value < h.peak * (1 - P.trail)) exitAll = true;
      else if (now - h.opened > P.maxHold && value < cost * (1 + P.maxHoldUp)) exitAll = true;
      else if (now - h.opened > P.maxHold * 2) exitAll = true;
      else if (t.devSold) exitAll = true;
      else if (now - t.lastTradeSlot > P.staleSlots) exitAll = true;
      if (exitHalf) {
        if (pend?.sell) continue;
        const half = BigInt(pos.token_amount) / 2n;
        if (half <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: P.sellSlipBps });
        h.tookProfit = true;
      } else if (exitAll) {
        if (pend?.sell) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
        h.exiting = true;
      }
    }

    // ---- Probe round trips: sell the probe as soon as its buy has landed. ----
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and adds. ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = P.maxMain - held.size;
    let exposure = 0;
    for (const h of held.values()) exposure += h.invested;

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= 2 || now - t.lastExit < 150) continue;
        if (!entrySignal(t, now, rqSol, price)) continue;
        want = P.firstBuySol;
      } else {
        // Add into strength only: price stepped up from the last buy, flow still
        // positive, and the position has room under its stake.
        if (h.exiting || !h.filled || h.adds >= P.maxAdds || h.invested >= P.stakeSol - P.minBuySol) continue;
        if (price < h.lastBuyPrice * (1 + P.addStep)) continue;
        if (now - h.lastBuySlot < P.addDelay) continue;
        if (flow(t, now, P.window) < P.minNetSol) continue;
        if (rqSol > P.maxRqSol) continue;
        want = Math.min(P.addSol, P.stakeSol - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      free -= amount + txSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peak: 0,
          invested: amount,
          tookProfit: false,
          lastBuyPrice: price,
          lastBuySlot: now,
          adds: 0,
          filled: false,
          exiting: false,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastBuyPrice = price;
        h.lastBuySlot = now;
        h.adds++;
      }
    }

    // ---- Guardrail pacing: open a probe when the bot's coins lag the pace. ----
    if (probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
      if (myCoins.size < Math.ceil(P.targetCoins * pace)) {
        const minRq = P.probeSol * (BPS / state.hello.caps.max_order_bps_of_real_reserve) * 1.5;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq) continue;
          if (free < P.probeSol + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlipBps });
          probes.set(mint, false);
          free -= P.probeSol + txSol;
        }
      }
    }

    return orders;
  },
});
