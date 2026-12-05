// PressureTrend: a flow-pressure trend bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea. A bonding curve worth riding shows one-sided flow: over a short lookback most of the SOL
// volume is buys, the net inflow is meaningfully positive, several distinct wallets are buying,
// and the price is pressing against the top of its recent range rather than bouncing inside it.
// That mix is what I measure. Raw price momentum alone buys every rug's last green candle, so the
// entry gate is mostly about *who* is trading and *which side* the SOL is moving on, with the
// price move only a confirmation.
//
// Shape of a trade. The first order is a feeler, well under half the position's budget. Size is
// added only after the market agrees: the price steps up from the last fill's decision price and
// the flow stays one-sided. Positions leave whole, on the first of a hard stop against cost, a
// trailing stop once a profit cushion exists, a take-profit at a double, a flow flip (sellers take
// over the tape), or a time limit. A global exposure cap and a per-position budget keep any single
// bad hour from deciding the run; the score that matters is net PnL after fees, so the bot would
// rather miss a runner than bleed fees on churn.
//
// Coverage. The guardrails ask for round trips of at least 0.01 SOL on at least 20 coins and a
// drawdown under 50%. Main trades cover some of that; the rest is made up with tiny probe round
// trips (buy, then sell as soon as the buy lands) on liquid curves, paced by block time so the
// coverage is finished early instead of in a panic at the end.
//
// Deterministic: no clock, no randomness; state lives in insertion-ordered maps fed by the batch
// stream, so two executions of the same window produce the same orders byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback for the flow/price measurements, in slots. */
  lookback: number;
  /** Slots after the CreateEvent before a curve may be entered. */
  minAgeSlots: number;
  /** Real SOL reserve bounds for an entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Trades inside the lookback. */
  minTrades: number;
  /** Distinct buying wallets inside the lookback. */
  minBuyers: number;
  /** Buy SOL / total SOL volume inside the lookback. */
  minPressure: number;
  /** Net SOL inflow (buys minus sells) inside the lookback. */
  minNetFlowSol: number;
  /** Price change across the lookback: entry band, as fractions. */
  minGain: number;
  maxGain: number;
  /** Price must sit at least this close to the lookback high (fraction of it). */
  highBand: number;
  /** Total budget for one position, SOL. */
  positionBudgetSol: number;
  /** First order of a position, SOL. */
  firstOrderSol: number;
  /** Each add-on order, SOL. */
  addOrderSol: number;
  /** Price must rise this fraction above the last add's price before adding again. */
  addStepUp: number;
  /** Flow pressure must stay at or above this to add. */
  addMinPressure: number;
  /** Smallest order worth its transaction fee, SOL. */
  minOrderSol: number;
  /** Slippage tolerance on buys, bps (sells always use 10000). */
  buySlipBps: number;
  /** Exit: value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit: value reaches cost * takeProfitMultiple. */
  takeProfitMultiple: number;
  /** Trailing stop arms at cost * (1 + trailArm); exit at peak * (1 - trailDrop). */
  trailArm: number;
  trailDrop: number;
  /** Exit: lookback pressure falls below this while net flow is negative. */
  flipPressure: number;
  /** Exit: held longer than this many slots (waived while up by timeWaiveGain or more). */
  maxHoldSlots: number;
  timeWaiveGain: number;
  /** Slots before the same curve can be entered again after an exit. */
  cooldownSlots: number;
  /** Most separate entries into one curve over the whole run. */
  maxEntriesPerCurve: number;
  /** Most main (non-probe) positions open at once. */
  maxMainPositions: number;
  /** Most SOL of cost open across all main positions at once. */
  maxExposureSol: number;
  /** Coverage pacing: distinct coins that must end with a >= 0.01 SOL round trip. */
  coverCoins: number;
  /** Block-time horizon the coverage pace is spread over, seconds. */
  paceHorizonSecs: number;
  /** Probe order size, SOL (above the 0.01 SOL round-trip bar, with room for fees). */
  probeSol: number;
  /** A probe curve needs at least this much real SOL reserve. */
  probeMinReserveSol: number;
}

export const DEFAULT_PARAMS: Params = {
  lookback: 36,
  minAgeSlots: 400,
  minReserveSol: 2.5,
  maxReserveSol: 80,
  minTrades: 10,
  minBuyers: 6,
  minPressure: 0.7,
  minNetFlowSol: 2.5,
  minGain: 0.06,
  maxGain: 0.7,
  highBand: 0.92,
  positionBudgetSol: 0.3,
  firstOrderSol: 0.1,
  addOrderSol: 0.12,
  addStepUp: 0.06,
  addMinPressure: 0.58,
  minOrderSol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.12,
  takeProfitMultiple: 2.2,
  trailArm: 0.1,
  trailDrop: 0.22,
  flipPressure: 0.4,
  maxHoldSlots: 800,
  timeWaiveGain: 0.25,
  cooldownSlots: 200,
  maxEntriesPerCurve: 2,
  maxMainPositions: 4,
  maxExposureSol: 2.5,
  coverCoins: 26,
  paceHorizonSecs: 14_400,
  probeSol: 0.015,
  probeMinReserveSol: 3,
};

const LAMPORTS = 1e9;
/** Protocol + creator fee share the curve keeps on a sale; used only to value positions. */
const SELL_FEE_SHARE = 0.0125;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Position {
  openedSlot: number;
  /** SOL actually spent on buys, fees included. */
  spent: number;
  peakValue: number;
  lastDecisionPrice: number;
  anyFill: boolean;
  exitSent: boolean;
}

interface FlowStats {
  trades: number;
  buyers: number;
  pressure: number;
  netFlow: number;
  gain: number;
  nearHigh: boolean;
}

/** Summarise one curve's tape over the lookback ending at `now`. */
function summarise(t: Tape, now: number, lookback: number, highBand: number): FlowStats {
  const from = now - lookback;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let firstPrice = -1;
  let lastPrice = 0;
  let high = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    trades++;
    if (firstPrice < 0) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.isBuy) {
      buySol += tr.sol;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
  }
  const volume = buySol + sellSol;
  return {
    trades,
    buyers: buyers.size,
    pressure: volume > 0 ? buySol / volume : 0,
    netFlow: buySol - sellSol,
    gain: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 && lastPrice >= high * highBand,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, Position>();
  /** Probe round trips in flight: mint -> true once the exit sell has been sent. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints where a round trip with a buy of at least 0.01 SOL has completed (sold after buying). */
  const covered = new Set<Pubkey>();
  /** Mints with a live or filled buy not yet matched by a sell, with the buy size in SOL. */
  const openTrips = new Map<Pubkey, number>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = p.lookback + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<Pubkey>();

      // Learn from my own fills: which buys landed (and how big), and which sells closed a trip.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          const sol = Number(f.quote_lamports) / LAMPORTS;
          if (sol > (openTrips.get(f.mint) ?? 0)) openTrips.set(f.mint, sol);
          const pos = positions.get(f.mint);
          if (pos !== undefined) pos.anyFill = true;
        } else if (f.side === 'sell') {
          const bought = openTrips.get(f.mint);
          if (bought !== undefined && bought >= 0.01) covered.add(f.mint);
          if (!state.positions.has(f.mint)) openTrips.delete(f.mint);
        }
      }

      // Record the chain tape.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          touched.add(e.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSells = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSells.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of the position in `mint`, net of the curve's sell fee and one tx fee. */
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - SELL_FEE_SHARE) - txFeeSol;
      };

      // 1) Exits for main positions, before anything else spends the batch's order slots.
      for (const [mint, pos] of positions) {
        const held = state.positions.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            positions.delete(mint);
            const t = tapeOf(mint);
            if (pos.anyFill) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        pos.anyFill = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        if (value > pos.peakValue) pos.peakValue = value;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        const stats = summarise(tapeOf(mint), now, p.lookback, p.highBand);
        let exit = pos.exitSent;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * p.takeProfitMultiple) exit = true;
        if (!exit && pos.peakValue >= cost * (1 + p.trailArm) && value <= pos.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && stats.netFlow < 0 && stats.pressure < p.flipPressure) exit = true;
        if (!exit && now - pos.openedSlot > p.maxHoldSlots && value < cost * (1 + p.timeWaiveGain)) exit = true;
        if (!exit) continue;
        pos.exitSent = true;
        if (pendingSells.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // 2) Probe exits: sell the whole probe as soon as its buy has landed.
      for (const [mint, sellSent] of probes) {
        const held = state.positions.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        if (!sellSent) probes.set(mint, true);
      }

      // 3) Entries and adds on curves that traded in this batch.
      let cash = Number(state.freeCashLamports()) / LAMPORTS;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, pos] of positions) {
        exposure += Math.max(pos.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of touched) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const held = positions.get(mint);
        let want: number;
        if (held === undefined) {
          if (freeSlots <= 0 || positions.size >= p.maxMainPositions) continue;
          if (t.createdSlot === null || now - t.createdSlot < p.minAgeSlots) continue;
          if (t.entries >= p.maxEntriesPerCurve || now - t.lastExitSlot < p.cooldownSlots) continue;
          if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
          const s = summarise(t, now, p.lookback, p.highBand);
          if (s.trades < p.minTrades || s.buyers < p.minBuyers) continue;
          if (s.pressure < p.minPressure || s.netFlow < p.minNetFlowSol) continue;
          if (s.gain < p.minGain || s.gain > p.maxGain || !s.nearHigh) continue;
          want = p.firstOrderSol;
        } else {
          if (held.exitSent || !held.anyFill || held.spent >= p.positionBudgetSol - p.minOrderSol) continue;
          if (price < held.lastDecisionPrice * (1 + p.addStepUp)) continue;
          const s = summarise(t, now, p.lookback, p.highBand);
          if (s.pressure < p.addMinPressure || s.netFlow <= 0) continue;
          if (reserveSol > p.maxReserveSol) continue;
          want = Math.min(p.addOrderSol, p.positionBudgetSol - held.spent);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > cash - txFeeSol) amount = cash - txFeeSol;
        if (amount < p.minOrderSol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        cash -= amount + txFeeSol;
        exposure += amount;
        if (held === undefined) {
          positions.set(mint, { openedSlot: now, spent: amount, peakValue: 0, lastDecisionPrice: price, anyFill: false, exitSent: false });
          t.entries++;
          freeSlots--;
        } else {
          held.spent += amount;
          held.lastDecisionPrice = price;
        }
      }

      // 4) Coverage probes: when the coins carrying a finished round trip lag the pace set by
      // block time, open one tiny probe on a liquid curve that traded in this batch. The probe is
      // sold whole by step 2 as soon as the buy lands, which completes its round trip.
      if (
        probes.size === 0 &&
        freeSlots > 0 &&
        positions.size + probes.size < state.hello.caps.max_open_positions &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        covered.size < p.coverCoins
      ) {
        const elapsed = lastBlockTime - firstBlockTime;
        const pace = Math.min(1, elapsed / p.paceHorizonSecs);
        const due = Math.ceil(p.coverCoins * pace);
        if (covered.size + openTrips.size < due) {
          for (const mint of touched) {
            if (orders.length >= orderCap) break;
            if (positions.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (covered.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinReserveSol) continue;
            const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
            if (capSol < p.probeSol) continue;
            if (cash < p.probeSol + 2 * txFeeSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            cash -= p.probeSol + txFeeSol;
            break;
          }
        }
      }
      return orders;
    },
  };
}
