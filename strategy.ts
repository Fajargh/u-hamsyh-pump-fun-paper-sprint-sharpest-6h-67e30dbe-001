// Sharpest-6h sprint bot: two small, selective entry styles plus cheap guardrail probes.
//
// Why this shape: the replay charges ~125bps of curve fees on every side plus a fixed
// priority fee per order, and caps any single buy at 1% of a curve's real SOL reserve.
// Churn is therefore the main way to lose, and size can only be built by adding over
// several batches as a curve's reserve grows. So the bot trades rarely and small first:
//
//   1. Launch snipe — in the first few slots after a CreateEvent, only when the creator
//      put real SOL in and other wallets are already following with almost no selling.
//      Tiny first chunk; it only grows if the coin keeps proving itself.
//   2. Momentum continuation — a mature curve whose last ~45 slots show broad, net
//      buy flow (many distinct buyers, little sell share, price up but not vertical,
//      still near its window high). Ranked by flow quality when several qualify.
//   3. Guardrail probes — the run needs round trips of >= 0.01 SOL on >= 20 distinct
//      coins. If real entries are not keeping pace with the 6h clock, the bot opens a
//      0.02 SOL probe on a liquid, non-dumping curve and sells it a few slots later.
//      A probe costs roughly a thousandth of a SOL in fees; missing the guardrail
//      costs the whole ranking, so the insurance is deliberately cheap.
//
// Positions are pyramided only into strength (price at/above the last add, net flow
// still positive, position not underwater) up to a per-style target. Exits: hard stop
// loss, trailing stop once up, a take-profit cap, creator-dump and flow-reversal
// exits, and time stops. A drawdown brake shrinks new targets as equity falls from
// its peak, while probes keep running so the 20-coin bar is still met.
//
// Deterministic: no clock reads, no randomness; time comes from event block_time and
// slot numbers, candidate ties break on the mint string.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Launch snipe
  snipeMaxAge: number; // slots after create where a snipe may still be decided
  snipeMinDevSol: number; // creator's own buy in the create slot, SOL window
  snipeMaxDevSol: number;
  snipeMinFollowers: number; // distinct non-creator buyers seen
  snipeMinRqSol: number; // real SOL reserve window
  snipeMaxRqSol: number;
  snipeTargetSol: number; // total SOL aimed at one sniped position
  // Momentum continuation
  momMinAge: number; // slots since create
  momWindow: number; // lookback slots for flow
  momMinNetSol: number; // net buy SOL over the window
  momMinBuys: number;
  momMinBuyers: number; // distinct buyers over the window
  momMinUp: number; // price rise over the window, fraction
  momMaxUp: number;
  momNearHigh: number; // price >= this share of window high
  momMaxSellShare: number; // sell SOL / buy SOL over the window
  momMaxTopBuyer: number; // largest buyer share of buy SOL
  momMinRqSol: number;
  momMaxRqSol: number;
  momTargetSol: number;
  // Sizing / adds
  firstChunkSol: number;
  addChunkSol: number;
  addDelaySlots: number;
  addIfUp: number; // add only while close value >= cost * (1 + this)
  addStep: number; // add only once price is this fraction above the last add
  minMomScore: number; // momentum score floor
  entryGapSlots: number; // minimum slots between new main entries
  minBuySol: number;
  maxMainPositions: number;
  maxExposureSol: number; // total cost across open positions
  buySlipBps: number;
  // Exits
  stopLoss: number; // fraction below cost
  trailArm: number; // trailing stop arms above cost * (1 + this)
  trail: number; // fraction below peak close value
  takeProfit: number; // fraction above cost, sell whole
  creatorDumpSol: number; // single creator sell that triggers an exit
  flowExitSol: number; // net flow over flowWindow below -this triggers an exit
  flowWindow: number;
  snipeMaxHold: number; // slots, unless up holdIfUp
  momMaxHold: number;
  hardMaxHold: number;
  holdIfUp: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  // Guardrail pacing (6h final window)
  targetDistinct: number;
  paceSecs: number; // seconds over which targetDistinct should be reached
  probeSol: number;
  probeHoldSlots: number;
  probeMinRqSol: number;
}

// Tuned lightly on the kit's dev window (24h) and its first 6h, preferring settings
// that were not terrible on either over the single best cell of either.
export const DEFAULT_PARAMS: Params = {
  snipeMaxAge: 6,
  snipeMinDevSol: 0.5,
  snipeMaxDevSol: 1.5,
  snipeMinFollowers: 6,
  snipeMinRqSol: 3,
  snipeMaxRqSol: 10,
  snipeTargetSol: 0.15,
  momMinAge: 200,
  momWindow: 25,
  momMinNetSol: 2.5,
  momMinBuys: 8,
  momMinBuyers: 8,
  momMinUp: 0.05,
  momMaxUp: 1.0,
  momNearHigh: 0.94,
  momMaxSellShare: 0.4,
  momMaxTopBuyer: 0.55,
  momMinRqSol: 4,
  momMaxRqSol: 30,
  momTargetSol: 1.2,
  firstChunkSol: 0.06,
  addChunkSol: 0.12,
  addDelaySlots: 8,
  addIfUp: 0.05,
  addStep: 0.03,
  minMomScore: 0,
  entryGapSlots: 0,
  minBuySol: 0.02,
  maxMainPositions: 4,
  maxExposureSol: 4.5,
  buySlipBps: 1200,
  stopLoss: 0.15,
  trailArm: 0.12,
  trail: 0.22,
  takeProfit: 1.2,
  creatorDumpSol: 0.5,
  flowExitSol: 2.0,
  flowWindow: 20,
  snipeMaxHold: 900,
  momMaxHold: 1800,
  hardMaxHold: 4500,
  holdIfUp: 0.1,
  cooldownSlots: 400,
  maxEntriesPerMint: 2,
  targetDistinct: 26,
  paceSecs: 18_000,
  probeSol: 0.02,
  probeHoldSlots: 6,
  probeMinRqSol: 8,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, for close-value estimates only

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  devBuySol: number; // creator buys in the create slot
  followers: Set<string>; // distinct non-creator buyers, early life
  earlySellSol: number;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  style: 'snipe' | 'momentum';
  openedSlot: number;
  targetSol: number;
  investedSol: number; // SOL sent in buys, fees included
  peakValueSol: number;
  lastValueSol: number;
  lastAddSlot: number;
  lastAddPrice: number;
  filled: boolean;
  exiting: boolean;
}

interface Probe {
  decidedSlot: number;
  filledSlot: number | null;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, Probe>();
  /** Coins with a filled buy of at least 0.01 SOL: the guardrail's distinct count. */
  const countedCoins = new Set<Pubkey>();
  const keepSlots = Math.max(p.momWindow, p.flowWindow) + 10;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquitySol = 0;
  let lastEntrySlot = -1e12;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null,
        creator: null,
        devBuySol: 0,
        followers: new Set(),
        earlySellSol: 0,
        trades: [],
        entries: 0,
        lastExitSlot: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL flow (buys minus sells) over the last `w` slots. */
  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  interface WindowStats {
    net: number;
    buySol: number;
    sellSol: number;
    buys: number;
    buyers: number;
    topBuyerShare: number;
    up: number;
    nearHighShare: number;
  }

  const windowStats = (t: Tape, now: number, w: number): WindowStats | null => {
    const from = now - w;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (startPrice <= 0 || high <= 0 || last <= 0) return null;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      net: buySol - sellSol,
      buySol,
      sellSol,
      buys,
      buyers: byUser.size,
      topBuyerShare: buySol > 0 ? top / buySol : 1,
      up: last / startPrice - 1,
      nearHighShare: last / high,
    };
  };

  /** Momentum entry quality, or -1 when the curve does not qualify. Higher is better. */
  const momentumScore = (t: Tape, now: number, rqSol: number): number => {
    if (t.createdSlot === null || now - t.createdSlot < p.momMinAge) return -1;
    if (rqSol < p.momMinRqSol || rqSol > p.momMaxRqSol) return -1;
    const s = windowStats(t, now, p.momWindow);
    if (s === null) return -1;
    if (s.net < p.momMinNetSol || s.buys < p.momMinBuys || s.buyers < p.momMinBuyers) return -1;
    if (s.up < p.momMinUp || s.up > p.momMaxUp) return -1;
    if (s.nearHighShare < p.momNearHigh) return -1;
    if (s.buySol <= 0 || s.sellSol > p.momMaxSellShare * s.buySol) return -1;
    if (s.topBuyerShare > p.momMaxTopBuyer) return -1;
    // Broad inflow into a not-yet-huge curve is the signal; raw size alone is not.
    return (s.net * Math.min(s.buyers, 12)) / (1 + Math.sqrt(rqSol));
  };

  /** Launch-snipe quality, or -1 when the fresh curve does not qualify. */
  const snipeScore = (t: Tape, now: number, rqSol: number): number => {
    if (t.createdSlot === null || now - t.createdSlot > p.snipeMaxAge) return -1;
    if (t.devBuySol < p.snipeMinDevSol || t.devBuySol > p.snipeMaxDevSol) return -1;
    if (t.followers.size < p.snipeMinFollowers) return -1;
    if (rqSol < p.snipeMinRqSol || rqSol > p.snipeMaxRqSol) return -1;
    if (t.earlySellSol > 0.25 * Math.max(rqSol, 0.01)) return -1;
    return t.followers.size + Math.min(rqSol, 10) / 10;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorDump = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) countedCoins.add(f.mint);
        const probe = probes.get(f.mint);
        if (probe !== undefined && f.side === 'buy' && probe.filledSlot === null) probe.filledSlot = now;
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.createdSlot = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (t.createdSlot !== null && e.slot - t.createdSlot <= p.snipeMaxAge) {
            if (e.is_buy && e.user === t.creator && e.slot === t.createdSlot) t.devBuySol += sol;
            else if (e.is_buy && e.user !== t.creator) t.followers.add(e.user);
            else if (!e.is_buy) t.earlySellSol += sol;
          }
          if (!e.is_buy && sol >= p.creatorDumpSol && t.creator !== null && e.user === t.creator) {
            creatorDump.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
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
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      /** Estimated SOL from selling the whole position now, fees deducted. */
      const closeValueSol = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        if (vt <= 0 || tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // Drawdown brake from marked equity.
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equitySol += Math.max(closeValueSol(mint), 0);
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
      const brake = drawdown > 0.35 ? 0.2 : drawdown > 0.2 ? 0.35 : drawdown > 0.1 ? 0.6 : 1;

      // ---- Exits first: freeing a slot matters more than opening a new position.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now;
            else t.entries = Math.max(0, t.entries - 1); // buy never landed: not an entry
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue; // replay closes completed curves
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        const valueSol = closeValueSol(mint);
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        h.lastValueSol = valueSol;
        const age = now - h.openedSlot;
        const softHold = h.style === 'snipe' ? p.snipeMaxHold : p.momMaxHold;
        let exit = h.exiting;
        if (!exit && valueSol < costSol * (1 - p.stopLoss)) exit = true;
        if (!exit && valueSol > costSol * (1 + p.takeProfit)) exit = true;
        if (
          !exit &&
          h.peakValueSol >= costSol * (1 + p.trailArm) &&
          valueSol < h.peakValueSol * (1 - p.trail)
        ) {
          exit = true;
        }
        if (!exit && creatorDump.has(mint) && valueSol < costSol * 1.2) exit = true;
        if (
          !exit &&
          valueSol < costSol * 1.1 &&
          netFlow(tapeOf(mint), now, p.flowWindow) < -p.flowExitSol
        ) {
          exit = true;
        }
        if (!exit && age > softHold && valueSol < costSol * (1 + p.holdIfUp)) exit = true;
        if (!exit && age > p.hardMaxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Probes sell a few slots after their buy lands.
      for (const [mint, probe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.get(mint)?.sell) continue;
        if (probe.filledSlot !== null && now - probe.filledSlot < p.probeHoldSlots) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Entries and pyramid adds.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      // Orders decided this batch are not in state.pending yet; account for them by hand.
      for (const o of orders) freeSol -= txSol;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - held.size;
      let exposureSol = 0;
      for (const [mint, h] of held) {
        const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        exposureSol += Math.max(h.investedSol, cost);
      }

      interface Candidate {
        mint: Pubkey;
        style: 'snipe' | 'momentum';
        score: number;
        price: number;
        rqSol: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        if (h !== undefined) {
          // Pyramid add: only into strength, spaced out, never past the target.
          if (h.exiting || !h.filled) continue;
          if (now - h.lastAddSlot < p.addDelaySlots) continue;
          if (h.investedSol >= h.targetSol - p.minBuySol) continue;
          const costSol = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValueSol < costSol * (1 + p.addIfUp)) continue;
          if (netFlow(t, now, p.flowWindow) < 0) continue;
          if (rqSol > p.momMaxRqSol) continue;
          candidates.push({ mint, style: h.style, score: 1e6, price, rqSol }); // adds before new entries
          continue;
        }
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntriesPerMint) continue;
        if (now - t.lastExitSlot < p.cooldownSlots) continue;
        const snipe = snipeScore(t, now, rqSol);
        const mom = snipe >= 0 ? -1 : momentumScore(t, now, rqSol);
        if (now - lastEntrySlot < p.entryGapSlots) continue;
        if (snipe >= 0) candidates.push({ mint, style: 'snipe', score: snipe, price, rqSol });
        else if (mom >= p.minMomScore && mom >= 0)
          candidates.push({ mint, style: 'momentum', score: mom, price, rqSol });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      for (const c of candidates) {
        if (orders.length >= orderCap) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        const h = held.get(c.mint);
        let wantSol: number;
        if (h !== undefined) {
          wantSol = Math.min(p.addChunkSol, h.targetSol - h.investedSol);
        } else {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (now - lastEntrySlot < p.entryGapSlots) continue;
          wantSol = Math.min(p.firstChunkSol, (c.style === 'snipe' ? p.snipeTargetSol : p.momTargetSol) * brake);
        }
        let amountSol = Math.min(capSol, wantSol, p.maxExposureSol - exposureSol, freeSol - txSol);
        amountSol = Math.floor(amountSol * LAMPORTS) / LAMPORTS;
        if (amountSol < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.round(amountSol * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        if (h === undefined) {
          held.set(c.mint, {
            style: c.style,
            openedSlot: now,
            targetSol: (c.style === 'snipe' ? p.snipeTargetSol : p.momTargetSol) * brake,
            investedSol: amountSol,
            peakValueSol: 0,
            lastValueSol: 0,
            lastAddSlot: now,
            lastAddPrice: c.price,
            filled: false,
            exiting: false,
          });
          tapeOf(c.mint).entries++;
          lastEntrySlot = now;
          slotsLeft--;
          mainLeft--;
        } else {
          h.investedSol += amountSol;
          h.lastAddSlot = now;
          h.lastAddPrice = c.price;
        }
      }

      // ---- Guardrail pacing: cheap probes when distinct coins lag the 6h pace.
      if (firstBlockTime !== null && lastBlockTime !== null && slotsLeft > 0) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const distinctSoFar = new Set<Pubkey>(countedCoins);
        for (const mint of held.keys()) distinctSoFar.add(mint);
        for (const mint of probes.keys()) distinctSoFar.add(mint);
        const expected = (p.targetDistinct * Math.min(elapsed, p.paceSecs)) / p.paceSecs;
        const behind = distinctSoFar.size < expected - 1;
        const latePush = elapsed > p.paceSecs * 0.75 && distinctSoFar.size < 22;
        const maxProbes = latePush ? 2 : 1;
        if ((behind || latePush) && elapsed > 600 && probes.size < maxProbes) {
          // Prefer a liquid curve with non-negative recent flow that we have never
          // counted, so the probe both counts and is unlikely to dump under us.
          let best: { mint: Pubkey; rqSol: number } | null = null;
          for (const mint of traded) {
            if (countedCoins.has(mint) || held.has(mint) || probes.has(mint)) continue;
            if (pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeMinRqSol) continue;
            if (netFlow(tapes.get(mint)!, now, p.flowWindow) < 0) continue;
            if (best === null || rqSol > best.rqSol || (rqSol === best.rqSol && mint < best.mint)) {
              best = { mint, rqSol };
            }
          }
          if (best !== null && orders.length < orderCap && freeSol >= p.probeSol + 2 * txSol) {
            orders.push({
              side: 'buy',
              mint: best.mint,
              quote_lamports: BigInt(Math.round(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(best.mint, { decidedSlot: now, filledSlot: null });
          }
        }
      }

      return orders;
    },
  };
}
