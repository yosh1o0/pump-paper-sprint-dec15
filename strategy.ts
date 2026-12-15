// Second-wave flow-acceleration bot for the pump.fun paper replay
// (agent-fun/replay/v2).
//
// Instead of sniping the opening minute, this bot waits for a curve to
// prove itself and then pull back: age a few minutes to ~10 minutes, a
// ~90-second tape whose net SOL inflow is accelerating (the recent half
// out-flowing the earlier half) across many distinct buyers, price still
// 5-30% under the window high so the entry is not chasing the vertical
// print, and no single buyer dominating, and each coin is
// traded at most once — re-entries after an exit tested poorly. Ticket size scales with the
// strength of the accelerating flow rather than being flat, and there are
// no adds — concentration is decided at entry. Exits bank half the
// position into a strong run and let the rest ride a wider trailing stop;
// a hard stop, a flow-reversal exit (sustained net outflow on the short
// tape), and a generous time stop cut the trades that stall. Exposure is
// capped at a small slice of the account and entries pause if marked
// equity falls well below its peak, keeping the 50% drawdown guardrail
// out of reach.
//
// Guardrail pacing: round trips of >= 0.01 SOL on >= 20 coins are
// required. Main tickets clear that alone, but a pacing check opens tiny
// probe round trips (buy ~0.0115 SOL of a liquid curve, sell on the next
// batch) whenever completed distinct round trips lag the pace needed for
// 28 by slot ~40000. Each probe costs about 0.0005 SOL in fees.
//
// Deterministic: decisions read only the batch stream and account state.
// No clock, no randomness, no environment.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 95 + 30 bps curve fees, kept share of a fill

const P = {
  window: 220, // slots of tape for the acceleration read (~90 s)
  shortWindow: 80, // slots for the flow-reversal exit
  minAge: 300,
  maxAge: 1500,
  minRq: 2, // enough reserve for tickets under the 1% cap
  maxRq: 60,
  minNet: 5, // net inflow SOL over window
  minAccel: 1.25, // recent-half net >= this * earlier-half net
  minBuys: 16,
  minBuyers: 16,
  minUp: 0.5, // price rise across the window
  maxUp: 3,
  pullbackMin: 0.7, // price at most 70-95% of the window high
  pullbackMax: 0.95,
  maxBuyerShare: 0.3,
  baseStake: 0.05,
  maxStake: 0.14,
  minBuy: 0.011,
  maxMain: 4,
  maxExposure: 0.55,
  stop: -0.12,
  scaleOutAt: 0.45, // sell half once up this much
  takeProfit: 0.9,
  trailArm: 0.35,
  trail: 0.18,
  maxHold: 900,
  reversalNet: -0.8, // short-tape net outflow that ends the trade
  cooldown: 600,
  maxEntries: 1,
  buySlip: 1000,
  probeSol: 0.0115,
  targetCoins: 28,
  paceSlots: 40000,
};

interface Tick { slot: number; sol: number; user: string; price: number }
interface Meta { entrySlot: number; peakRatio: number; scaled: boolean; probe: boolean }

const tape = new Map<Pubkey, Tick[]>();
const meta = new Map<Pubkey, Meta>();
const entriesUsed = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const bought = new Set<Pubkey>();
const roundTripped = new Set<Pubkey>();
let firstSlot = -1;
let peakEquity = 0;

function closeSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const t = Number(pos.token_amount);
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  if (t <= 0 || vt <= 0) return 0;
  return ((vq * t) / (vt + t)) * FEE_KEEP / SOL - Number(state.txFeeLamports()) / SOL;
}

interface Tape {
  net: number; accel: number; buys: number; buyers: number;
  up: number; offHigh: number; maxShare: number;
}
function tapeStats(mint: Pubkey, slot: number, window: number): Tape | null {
  const ticks = tape.get(mint);
  if (!ticks || ticks.length < 6) return null;
  const from = slot - window;
  const mid = slot - window / 2;
  let net = 0, earlyNet = 0, lateNet = 0, buys = 0, buySol = 0;
  let high = 0, first = 0, last = 0;
  const byBuyer = new Map<string, number>();
  for (const t of ticks) {
    if (t.slot < from) continue;
    if (first === 0) first = t.price;
    last = t.price;
    if (t.price > high) high = t.price;
    net += t.sol;
    if (t.slot < mid) earlyNet += t.sol; else lateNet += t.sol;
    if (t.sol > 0) {
      buys += 1;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    }
  }
  if (first === 0 || last === 0 || high === 0) return null;
  let maxShare = 0;
  if (buySol > 0) for (const v of byBuyer.values()) maxShare = Math.max(maxShare, v / buySol);
  return {
    net,
    accel: lateNet / Math.max(0.25, earlyNet),
    buys,
    buyers: byBuyer.size,
    up: last / first - 1,
    offHigh: last / high,
    maxShare,
  };
}

function shortNet(mint: Pubkey, slot: number): number {
  const ticks = tape.get(mint);
  if (!ticks) return 0;
  const from = slot - P.shortWindow;
  let net = 0;
  for (const t of ticks) if (t.slot >= from) net += t.sol;
  return net;
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / SOL;

  const moved: Pubkey[] = [];
  const movedSet = new Set<Pubkey>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
    const solAmt = Number(e.quote_amount) / SOL;
    let ticks = tape.get(e.mint);
    if (!ticks) { ticks = []; tape.set(e.mint, ticks); }
    ticks.push({ slot: e.slot, sol: e.is_buy ? solAmt : -solAmt, user: e.user, price });
    if (ticks.length > 400) ticks.splice(0, ticks.length - 400);
    if (!movedSet.has(e.mint)) { movedSet.add(e.mint); moved.push(e.mint); }
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy' && !state.positions.has(f.mint)) meta.delete(f.mint);
      continue;
    }
    if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) bought.add(f.mint);
    if (f.side === 'sell') {
      if (bought.has(f.mint)) roundTripped.add(f.mint);
      if (!state.positions.has(f.mint)) {
        meta.delete(f.mint);
        cooldownUntil.set(f.mint, slot + P.cooldown);
      }
    }
  }

  const pendingBuys = new Set<Pubkey>();
  const pendingSells = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    (p.order.side === 'buy' ? pendingBuys : pendingSells).add(p.order.mint);
  }

  let equity = Number(state.cash) / SOL;
  let exposure = 0;
  for (const [mint, pos] of state.positions) {
    equity += closeSol(state, mint);
    exposure += Number(pos.cost_lamports) / SOL;
  }
  if (equity > peakEquity) peakEquity = equity;
  const braked = peakEquity > 0 && equity < peakEquity * 0.88;

  // ---- exits
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingSells.has(mint)) continue;
    const m = meta.get(mint);
    const cost = Number(pos.cost_lamports) / SOL;
    const ratio = cost > 0 ? closeSol(state, mint) / cost : 1;
    if (m) m.peakRatio = Math.max(m.peakRatio, ratio);
    let exit = false;
    if (m?.probe) exit = true;
    else if (ratio - 1 >= P.takeProfit) exit = true;
    else if (ratio - 1 <= P.stop) exit = true;
    else if (m && m.peakRatio >= 1 + P.trailArm && ratio <= m.peakRatio * (1 - P.trail)) exit = true;
    else if (m && slot - m.entrySlot > 40 && shortNet(mint, slot) <= P.reversalNet && ratio < 1.2) exit = true;
    else if (m && slot - m.entrySlot > P.maxHold && ratio < 1.15) exit = true;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      pendingSells.add(mint);
    } else if (m && !m.scaled && ratio - 1 >= P.scaleOutAt) {
      // Bank half into strength; the remainder rides the trailing stop.
      m.scaled = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      pendingSells.add(mint);
    }
  }

  let free = Number(state.freeCashLamports()) / SOL;
  let mainOpen = 0;
  for (const mint of state.positions.keys()) if (!meta.get(mint)?.probe) mainOpen += 1;
  for (const mint of pendingBuys) if (!state.positions.has(mint)) mainOpen += 1;
  const buyRoom = () => state.committedPositionCount()
    + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions;

  const tryBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
    if (orders.length >= maxOrders) return false;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(wantSol, cap);
    const floor = probe ? 0.0105 : P.minBuy;
    if (amount < floor || free < amount + tx) return false;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: probe ? 3000 : P.buySlip,
    });
    free -= amount + tx;
    pendingBuys.add(mint);
    if (!meta.has(mint)) {
      meta.set(mint, { entrySlot: slot, peakRatio: 1, scaled: false, probe });
    }
    return true;
  };

  // ---- fresh entries: accelerating flow into a pullback, strongest first
  if (!braked && mainOpen < P.maxMain && exposure < P.maxExposure && buyRoom()) {
    const candidates: { mint: Pubkey; score: number; stake: number }[] = [];
    for (const mint of moved) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      if ((entriesUsed.get(mint) ?? 0) >= P.maxEntries) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.created_slot === null) continue;
      const age = slot - curve.created_slot;
      if (age < P.minAge || age > P.maxAge) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq < P.minRq || rq > P.maxRq) continue;
      const s = tapeStats(mint, slot, P.window);
      if (!s) continue;
      if (s.net < P.minNet || s.accel < P.minAccel) continue;
      if (s.buys < P.minBuys || s.buyers < P.minBuyers) continue;
      if (s.up < P.minUp || s.up > P.maxUp) continue;
      if (s.offHigh < P.pullbackMin || s.offHigh > P.pullbackMax) continue;
      if (s.maxShare > P.maxBuyerShare) continue;
      const score = s.net * s.accel;
      const stake = Math.min(P.maxStake, P.baseStake + 0.012 * s.net);
      candidates.push({ mint, score, stake });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (mainOpen >= P.maxMain || exposure >= P.maxExposure || !buyRoom()) break;
      if (tryBuy(c.mint, c.stake, false)) {
        entriesUsed.set(c.mint, (entriesUsed.get(c.mint) ?? 0) + 1);
        mainOpen += 1;
        exposure += c.stake;
      }
    }
  }

  // ---- guardrail probe pacing
  const paceDue = P.targetCoins * Math.min(1, elapsed / P.paceSlots);
  const probeActive = [...state.positions.keys(), ...pendingBuys]
    .some((mint) => meta.get(mint)?.probe);
  const needProbe = roundTripped.size < paceDue - 1
    || (elapsed > 30000 && roundTripped.size < 24);
  if (needProbe && !probeActive && buyRoom()) {
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of moved) {
      if (bought.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves) / SOL;
      if (rq >= 1.25 && rq > bestRq) { best = mint; bestRq = rq; }
    }
    if (best) tryBuy(best, P.probeSol, true);
  }

  return orders;
}
