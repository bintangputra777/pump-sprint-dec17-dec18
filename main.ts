// Second-Wave Reserve Bot: buy proven-inflow pump.fun curves on a pullback,
// probe small and rarely, exit tight. Fees punish churn, so selectivity is
// the edge. Paper trading only; scored on net PnL after every fee.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const PROBE_SOL = 0.06;          // capped probe size per entry
const MIN_BUY_SOL = 0.012;        // above the 0.01 SOL round-trip bar
const MAX_POSITIONS = 4;          // one slot kept free under the cap of 5
const TAKE_PROFIT = 1.22;         // sell when value reaches +18% of cost
const STOP_LOSS = 0.90;           // sell when value falls to -12% of cost
const TRAIL_ARM = 1.25;           // trailing exit arms after +25%
const TRAIL_FLOOR = 1.08;         // ...and fires if value slips back to +8%
const TIME_STOP_SLOTS = 2400;     // ~11 minutes at 0.4s per slot
const FEE_KEEP = 0.9875;          // protocol+creator fees kept on a sell

interface MintStats {
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  netInflowSol: number;
  peakPrice: number;
  peakReserveSol: number;
  firstSlot: number;
  lastSlot: number;
  recentBuys: number;
  recentSells: number;
}

interface OpenTrade {
  entrySlot: number;
  peakValueRatio: number;
}

const stats = new Map<string, MintStats>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();
let firstBatchSlot = -1;
let entriesMade = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Approximate SOL a full sell returns right now, curve fees included.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  return (vq * t) / (vt + t) / LAMPORTS * FEE_KEEP;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    let s = stats.get(e.mint);
    if (!s) {
      s = {
        trades: 0, buys: 0, sells: 0, buyers: new Set(), netInflowSol: 0,
        peakPrice: 0, peakReserveSol: 0, firstSlot: e.slot, lastSlot: e.slot,
        recentBuys: 0, recentSells: 0,
      };
      stats.set(e.mint, s);
    }
    const sol = Number(e.sol_amount) / LAMPORTS;
    s.trades += 1;
    s.lastSlot = e.slot;
    if (e.is_buy) {
      s.buys += 1;
      s.recentBuys += 1;
      s.buyers.add(e.user);
      s.netInflowSol += sol;
    } else {
      s.sells += 1;
      s.recentSells += 1;
      s.netInflowSol -= sol;
    }
    const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (p > s.peakPrice) s.peakPrice = p;
    const reserve = Number(e.real_quote_reserves) / LAMPORTS;
    if (reserve > s.peakReserveSol) s.peakReserveSol = reserve;
  }
}

// Decay the recent-flow counters so they describe roughly the last minutes.
function decayRecent(): void {
  for (const s of stats.values()) {
    s.recentBuys *= 0.995;
    s.recentSells *= 0.995;
  }
}

interface Candidate {
  mint: string;
  score: number;
  reserveSol: number;
}

function findCandidates(state: BotState, relaxed: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, s] of stats) {
    if (tradedMints.has(mint) || openTrades.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    // Reserve strength: real money in, but not so late the curve is exhausted.
    const minReserve = relaxed ? 6 : 15;
    if (reserveSol < minReserve || reserveSol > 65) continue;
    if (s.trades < (relaxed ? 20 : 40)) continue;
    if (s.buyers.size < (relaxed ? 12 : 22)) continue;
    if (s.netInflowSol < reserveSol * 0.5) continue;
    // Recent flow still buy-led: the second wave is alive, not distribution.
    const recentTotal = s.recentBuys + s.recentSells;
    if (recentTotal < 3) continue;
    if (s.recentBuys / recentTotal < (relaxed ? 0.6 : 0.68)) continue;
    // Pullback: price off its peak while the reserve mostly held.
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (s.peakPrice <= 0 || p <= 0) continue;
    const pullback = 1 - p / s.peakPrice;
    if (pullback < 0.08 || pullback > 0.28) continue;
    if (reserveSol < s.peakReserveSol * 0.65) continue;
    // Fresh enough that momentum can still run, old enough to be proven.
    const age = state.slot - s.firstSlot;
    if (age < 200 || age > 30000) continue;
    if (state.slot - s.lastSlot > 400) continue; // still trading now
    const score =
      s.netInflowSol * 2 +
      s.buyers.size * 0.15 +
      (s.recentBuys / recentTotal) * 6 -
      pullback * 4;
    out.push({ mint, score, reserveSol });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const trade = openTrades.get(mint);
    if (!trade) {
      openTrades.set(mint, { entrySlot: state.slot, peakValueRatio: 1 });
      continue;
    }
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const ratio = sellValueSol(state, mint, holding.token_amount) / costSol;
    if (ratio > trade.peakValueRatio) trade.peakValueRatio = ratio;
    const held = state.slot - trade.entrySlot;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (trade.peakValueRatio >= TRAIL_ARM && ratio <= TRAIL_FLOOR) ||
      held >= TIME_STOP_SLOTS;
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 800,
      });
      openTrades.delete(mint);
    }
  }
  return orders;
}

function entryOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const committed = state.committedPositionCount();
  const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - committed;
  if (room <= 0) return orders;
  // Quota pressure: the guardrail wants 20 distinct round trips, so relax
  // the filters as the window ages if entries are behind schedule.
  const elapsed = firstBatchSlot < 0 ? 0 : state.slot - firstBatchSlot;
  const relaxed = elapsed > 12000 && entriesMade < 20;
  const candidates = findCandidates(state, relaxed);
  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  for (const c of candidates) {
    if (orders.length >= room) break;
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    const size = Math.min(PROBE_SOL, capSol * 0.92, freeCash * 0.2);
    if (size < MIN_BUY_SOL) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
      max_slippage_bps: 600,
    });
    tradedMints.add(c.mint);
    openTrades.set(c.mint, { entrySlot: state.slot, peakValueRatio: 1 });
    entriesMade += 1;
    freeCash -= size;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    trackEvents(batch);
    decayRecent();
    const exits = exitOrders(state);
    const entries = entryOrders(state);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
