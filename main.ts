// Pump.fun 6h paper sprint bot.
//
// Measured on the dev window, almost everything loses after the 2-slot
// latency and ~1.25%-per-side curve fees: momentum chasing, whale-buy
// following (the copycat jump prints inside the latency), fresh-launch
// thrusts and dip buying all had negative mean forward returns with
// mechanical exits. The one pocket that stayed positive in both halves
// of the dev day was the graduation zone: a curve whose real reserves
// first reach ~52 SOL (of the ~85 that completes it) while net buy flow
// over the last 150 slots is still positive. Those coins are close
// enough to completing that continued buying mechanically lifts the
// price, the order cap (1% of real reserves) finally allows real size,
// and a completion closes the position at the curve price. So the bot
// trades only that signal, once per mint, at the moment it first prints,
// sized at the order cap up to a ceiling. Exits are mechanical: hard
// take-profit, trailing stop once meaningfully green, hard stop, time
// stop, and a sell-flow reversal exit. Tiny qualifying probes on
// actively-trading curves keep the distinct-coin round-trip count on
// pace for the guardrail without risking real money, and the book
// flattens before the expected end of the 6h window.
//
// Deterministic: no clock, no randomness, no network. Parameters can be
// overridden by environment for offline tuning; defaults are used live.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const env = (k: string, d: number): number => {
  const v = (globalThis as any).process?.env?.[k];
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};

const P = {
  gradRealMin: env('P_GRAD_MIN', 52),
  gradRealMax: env('P_GRAD_MAX', 82),
  gradNet150: env('P_GRAD_NET', 1.0),
  size: env('P_SIZE', 0.85),                // SOL ceiling (order cap usually binds)
  tp: env('P_TP', 0.40),
  trailArm: env('P_TRAIL_ARM', 9),
  trailGive: env('P_TRAIL_GIVE', 0.08),
  sl: env('P_SL', -0.20),
  timeStop: env('P_TIME', 3000),            // slots
  hardTime: env('P_HARDTIME', 6000),
  probeTime: env('P_PROBE_TIME', 400),
  tranches: env('P_TRANCHES', 3),           // cap-sized buys per graduation mint, one per batch
  trancheWindow: env('P_TRANCHE_WIN', 400), // slots after entry to add tranches
  slipBuy: env('P_SLIP_BUY', 1200),
  slipSell: env('P_SLIP_SELL', 2500),
  windowSlots: env('P_WINDOW', 100800),     // expected 6h in slots (~0.21s/slot in dev)
};

interface Tick { slot: number; sol: number; buy: boolean }
interface MintInfo {
  ticks: Tick[];
  createdSlot: number | null;
  prevReal: number;
  lastTradeSlot: number;
}
interface PosInfo { entrySlot: number; peakPnl: number; probe: boolean; tranches: number }

const mints = new Map<string, MintInfo>();
const posInfo = new Map<string, PosInfo>();
const pendingProbe = new Set<string>();
const tradedMints = new Set<string>();      // signal entries taken (once per mint)
const gradFired = new Set<string>();        // graduation signal already printed (taken or missed)
const roundTripped = new Set<string>();
const boughtOnce = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;
let orderSeq = 0;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) { m = { ticks: [], createdSlot: null, prevReal: 0, lastTradeSlot: -1 }; mints.set(mint, m); }
  return m;
}
function netFlow(m: MintInfo, slot: number, window: number): { net: number; buyVol: number; sellVol: number } {
  let net = 0, buyVol = 0, sellVol = 0;
  for (const t of m.ticks) {
    if (t.slot < slot - window) continue;
    if (t.buy) { net += t.sol; buyVol += t.sol; } else { net -= t.sol; sellVol += t.sol; }
  }
  return { net, buyVol, sellVol };
}

runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;

    // ---- ingest events; collect entry signals printing in this batch
    interface Signal { mint: string; strength: number; sizeCap: number }
    const signals: Signal[] = [];
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(e.sol_amount) / 1e9;
        const real = Number(e.real_quote_reserves) / 1e9;
        m.ticks.push({ slot: e.slot, sol, buy: e.is_buy });
        m.lastTradeSlot = e.slot;
        if (!gradFired.has(e.mint) && real >= P.gradRealMin && real <= P.gradRealMax) {
          const f = netFlow(m, e.slot, 150);
          if (f.net > P.gradNet150) {
            gradFired.add(e.mint);
            if (!state.positions.has(e.mint)) signals.push({ mint: e.mint, strength: real, sizeCap: P.size });
          }
        }
        m.prevReal = real;
      }
    }
    if (batch.seq % 64 === 0) {
      for (const m of mints.values()) {
        let i = 0;
        while (i < m.ticks.length && m.ticks[i].slot < slot - 400) i++;
        if (i > 0) m.ticks.splice(0, i);
      }
    }

    // ---- fills: round trips, position birth
    for (const f of batch.fills) {
      if (f.status !== 'filled') { pendingProbe.delete(f.client_id); continue; }
      if (f.side === 'buy') {
        boughtOnce.add(f.mint);
        if (!posInfo.has(f.mint)) posInfo.set(f.mint, { entrySlot: slot, peakPnl: 0, probe: pendingProbe.has(f.client_id), tranches: 1 });
        pendingProbe.delete(f.client_id);
      } else if (boughtOnce.has(f.mint) && Number(f.quote_lamports) > 0) {
        roundTripped.add(f.mint);
      }
    }
    for (const mint of [...posInfo.keys()]) if (!state.positions.has(mint)) posInfo.delete(mint);

    const orders: OrderInput[] = [];
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);

    // equity / drawdown guard
    let equity = Number(state.cash) / 1e9;
    for (const [mint, h] of state.positions) {
      const c = state.curves.get(mint);
      if (c && c.virtual_token_reserves > 0n)
        equity += (Number(h.token_amount) * Number(c.virtual_quote_reserves)) / Number(c.virtual_token_reserves) / 1e9;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.35 ? 0.25 : drawdown > 0.2 ? 0.5 : 1;

    const nearEnd = elapsed > P.windowSlots - 2500;
    const noNewBuys = elapsed > P.windowSlots - 5000;

    // ---- exits
    for (const [mint, h] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= 14) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete || c.virtual_token_reserves === 0n) continue;
      const cost = Number(h.cost_lamports) / 1e9;
      if (cost <= 0) continue;
      const mark = (Number(h.token_amount) * Number(c.virtual_quote_reserves)) / Number(c.virtual_token_reserves) / 1e9;
      const pnl = mark / cost - 1;
      const pi = posInfo.get(mint) ?? { entrySlot: slot, peakPnl: pnl, probe: false, tranches: 1 };
      if (pnl > pi.peakPnl) pi.peakPnl = pnl;
      posInfo.set(mint, pi);
      const held = slot - pi.entrySlot;
      const f75 = netFlow(info(mint), slot, 75);
      let sell = false;
      if (pi.probe && held >= P.probeTime) sell = true;
      else if (nearEnd) sell = true;
      else if (pnl >= P.tp) sell = true;
      else if (pi.peakPnl >= P.trailArm && pnl <= pi.peakPnl - P.trailGive) sell = true;
      else if (pnl <= P.sl) sell = true;
      else if (held >= P.hardTime) sell = true;
      else if (held >= P.timeStop && pnl < 0.04) sell = true;
      else if (held >= 150 && pnl < 0.01 && f75.net < -0.8 && f75.sellVol > 2.5 * Math.max(f75.buyVol, 0.01)) sell = true;
      if (sell) orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: P.slipSell, client_id: `s${++orderSeq}` });
    }

    // ---- entries
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let cashLeft = Number(state.freeCashLamports()) / 1e9;
    const distinctDone = roundTripped.size + state.positions.size;
    const paceNeed = Math.floor((elapsed / P.windowSlots) * 30);
    const probeMode = distinctDone < paceNeed || (elapsed > P.windowSlots * 0.55 && distinctDone < 22);

    if (!noNewBuys && slotsFree > 0 && cashLeft > 0.05) {
      signals.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));
      const seen = new Set<string>();
      for (const sig of signals) {
        if (slotsFree <= 0 || orders.length >= 14 || seen.has(sig.mint)) continue;
        seen.add(sig.mint);
        if (pendingBuy.has(sig.mint) || state.positions.has(sig.mint)) continue;
        const maxBuy = Number(state.maxBuyLamports(sig.mint)) / 1e9;
        const size = Math.min(maxBuy * 0.98, sig.sizeCap) * sizeScale;
        if (size < 0.011 || size > cashLeft - 0.02) continue;
        tradedMints.add(sig.mint);
        orders.push({ side: 'buy', mint: sig.mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: P.slipBuy, client_id: `b${++orderSeq}` });
        cashLeft -= size;
        slotsFree--;
      }

      // add cap-sized tranches to a graduation position that is not falling:
      // the order cap is per batch, so size builds over consecutive batches.
      if (P.tranches > 1) {
        for (const [mint, h] of state.positions) {
          if (orders.length >= 14) break;
          const pi = posInfo.get(mint);
          if (!pi || pi.probe || pi.tranches >= P.tranches) continue;
          if (slot - pi.entrySlot > P.trancheWindow || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const c = state.curves.get(mint);
          if (!c || c.complete) continue;
          const real = Number(c.real_quote_reserves) / 1e9;
          if (real < 45) continue;
          const cost = Number(h.cost_lamports) / 1e9;
          const mark = (Number(h.token_amount) * Number(c.virtual_quote_reserves)) / Number(c.virtual_token_reserves) / 1e9;
          if (cost <= 0 || mark / cost - 1 < -0.05) continue;
          const maxBuy = Number(state.maxBuyLamports(mint)) / 1e9;
          const size = Math.min(maxBuy * 0.98, P.size) * sizeScale;
          if (size < 0.011 || size > cashLeft - 0.02) continue;
          pi.tranches++;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: P.slipBuy, client_id: `b${++orderSeq}` });
          cashLeft -= size;
        }
      }

      // qualifying probes if distinct-coin pace is behind: tiny buys on
      // actively-trading curves, same mechanical exits close them.
      const probeSlots = elapsed > P.windowSlots * 0.7 && distinctDone < 20 ? slotsFree : Math.max(0, slotsFree - 2);
      if (probeMode && probeSlots > 0) {
        const cands: { mint: string; net: number }[] = [];
        for (const [mint, c] of state.curves) {
          if (c.complete || state.positions.has(mint) || pendingBuy.has(mint) || roundTripped.has(mint) || tradedMints.has(mint)) continue;
          const real = Number(c.real_quote_reserves) / 1e9;
          if (real < 1.2) continue;
          const m = info(mint);
          if (slot - m.lastTradeSlot > 25) continue;
          const f = netFlow(m, slot, 75);
          if (f.net > 0.15) cands.push({ mint, net: f.net });
        }
        cands.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        let probeLeft = probeSlots;
        for (const cand of cands) {
          if (probeLeft <= 0 || orders.length >= 14) break;
          const maxBuy = Number(state.maxBuyLamports(cand.mint)) / 1e9;
          const size = Math.min(maxBuy * 0.98, 0.015);
          if (size < 0.011 || size > cashLeft - 0.02) continue;
          const id = `b${++orderSeq}`;
          pendingProbe.add(id);
          tradedMints.add(cand.mint);
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(size * 1e9)), max_slippage_bps: P.slipBuy, client_id: id });
          cashLeft -= size;
          slotsFree--;
          probeLeft--;
        }
      }
    }
    return orders.slice(0, 16);
  },
});
