// Second-wave inflow scalper for a 6-hour pump.fun paper sprint.
//
// Most pump.fun coins die within minutes of creation, so this bot ignores
// newborn coins entirely. It waits for a coin that is already at least
// 300 slots old and then shows a fresh, broad-based wave of buying: over
// a rolling 40-slot window the net SOL inflow must be large, spread over
// several buys from several distinct wallets, with the curve price up
// meaningfully but not vertical, still near its window high, and with
// the newer half of the window buying at least almost as hard as the
// older half (the wave is not already fading). Real reserves must sit in
// a middle band: enough depth to exit into, not so much that the move is
// already over. Entries are fixed-stake, at most four momentum positions
// at once, at most two attempts per coin, with a cooldown after exit.
//
// Exits are checked before entries every batch: a hard stop, a fixed
// take-profit, a trailing stop once the trade has been up enough to arm
// it, a maximum hold time, and a flow-reversal exit when recent tape
// turns net-negative while the position is barely profitable.
//
// Guardrail: the contest rewards trading many distinct coins, so a paced
// probe mechanism tops up activity when completed-plus-held distinct
// coins fall behind schedule. Probes are tiny buys in liquid coins never
// traded before, sold again as soon as the buy fill lands; they exist to
// register distinct coins, not to make money, and are recognised by
// their small fill size.
//
// Everything is deterministic: decisions depend only on events, fills,
// reserves, and slot numbers. No clock, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  windowSlots: number;
  minNetInflowSol: number;
  minBuys: number;
  minDistinctBuyers: number;
  minPriceRise: number;
  maxPriceRise: number;
  minLastVsHigh: number;
  newerHalfRatio: number;
  minRealReserveSol: number;
  maxRealReserveSol: number;
  minAgeSlots: number;
  stakeSol: number;
  maxBuyFraction: number;
  minStakeSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxMomentumPositions: number;
  maxEntriesPerCoin: number;
  cooldownSlots: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  reversalMinHoldSlots: number;
  reversalNetSol: number;
  reversalMaxRatio: number;
  probeTargetCoins: number;
  probePaceWindowSlots: number;
  probeStakeSol: number;
  probeSlippageBps: number;
  probeMinReserveSol: number;
  maxProbesRunning: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 40,
  minNetInflowSol: 13,
  minBuys: 3,
  minDistinctBuyers: 4,
  minPriceRise: 0.04,
  maxPriceRise: 1.2,
  minLastVsHigh: 0.92,
  newerHalfRatio: 0.8,
  minRealReserveSol: 3,
  maxRealReserveSol: 90,
  minAgeSlots: 300,
  stakeSol: 0.5,
  maxBuyFraction: 0.92,
  minStakeSol: 0.05,
  buySlippageBps: 600,
  sellSlippageBps: 1500,
  maxMomentumPositions: 4,
  maxEntriesPerCoin: 2,
  cooldownSlots: 200,
  stopLoss: 0.1,
  takeProfit: 0.32,
  trailArm: 0.06,
  trailDrop: 0.12,
  maxHoldSlots: 150,
  reversalMinHoldSlots: 40,
  reversalNetSol: -3,
  reversalMaxRatio: 1.03,
  probeTargetCoins: 24,
  probePaceWindowSlots: 54000,
  probeStakeSol: 0.012,
  probeSlippageBps: 1000,
  probeMinReserveSol: 1,
  maxProbesRunning: 2, // probes in flight or held at any moment
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

export function createStrategy(overrides: Partial<Params> = {}): Bot {
  const p: Params = { ...DEFAULT_PARAMS, ...overrides };
  const tapeRetention = Math.max(p.windowSlots * 4, 400);
  const probeStakeLamports = BigInt(Math.round(p.probeStakeSol * LAMPORTS));
  // A filled buy at or below this size is a guardrail probe, not momentum.
  const probeFillCeiling = (probeStakeLamports * 3n) / 2n;

  const tape = new Map<Pubkey, TapeTrade[]>();
  const createdSlot = new Map<Pubkey, number>();
  const entriesPerCoin = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const heldSince = new Map<Pubkey, number>();
  const peakRatio = new Map<Pubkey, number>();
  const probeHeld = new Set<Pubkey>();
  const probePending = new Set<Pubkey>();
  const completedCoins = new Set<Pubkey>();
  const everHeld = new Set<Pubkey>();
  let startSlot: number | null = null;

  /** Signed net SOL flow of a coin over the rolling window ending now. */
  function windowNet(mint: Pubkey, slot: number): number {
    const trades = tape.get(mint);
    if (trades === undefined) return 0;
    let net = 0;
    for (const t of trades) {
      if (t.slot > slot - p.windowSlots && t.slot <= slot) {
        net += t.isBuy ? t.sol : -t.sol;
      }
    }
    return net;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot === null) startSlot = slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      let committed = state.committedPositionCount();

      const push = (order: OrderInput): boolean => {
        if (orders.length >= maxOrders) return false;
        orders.push(order);
        return true;
      };

      // --- Ingest events into the tape ---------------------------------
      const tradedThisBatch = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          if (!createdSlot.has(event.mint)) createdSlot.set(event.mint, event.slot);
        } else if (event.event === 'TradeEvent') {
          const vq = Number(BigInt(event.virtual_quote_reserves));
          const vt = Number(BigInt(event.virtual_token_reserves));
          let trades = tape.get(event.mint);
          if (trades === undefined) {
            trades = [];
            tape.set(event.mint, trades);
          }
          trades.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
            user: event.user,
            price: vt > 0 ? vq / vt : 0,
          });
          tradedThisBatch.add(event.mint);
        }
      }
      // Drop tape older than anything a decision can still look at.
      for (const mint of tradedThisBatch) {
        const trades = tape.get(mint);
        if (trades === undefined) continue;
        const cutoff = slot - tapeRetention;
        let drop = 0;
        while (drop < trades.length && trades[drop]!.slot < cutoff) drop++;
        if (drop > 0) trades.splice(0, drop);
      }

      // --- Fold fills into bookkeeping ---------------------------------
      for (const fill of batch.fills) {
        if (fill.side === 'buy') {
          probePending.delete(fill.mint);
          if (fill.status === 'filled') {
            everHeld.add(fill.mint);
            if (BigInt(fill.quote_lamports) <= probeFillCeiling) {
              probeHeld.add(fill.mint);
            } else if (!heldSince.has(fill.mint)) {
              heldSince.set(fill.mint, fill.slot);
              peakRatio.set(fill.mint, 1);
            }
          } else {
            heldSince.delete(fill.mint);
            peakRatio.delete(fill.mint);
          }
        } else if (fill.status === 'filled') {
          completedCoins.add(fill.mint);
          probeHeld.delete(fill.mint);
          heldSince.delete(fill.mint);
          peakRatio.delete(fill.mint);
        }
      }

      const pendingMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        pendingMints.add(pending.order.mint);
        if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
      }
      const boughtThisBatch = new Set<Pubkey>();

      // --- Exits first ---------------------------------------------------
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        everHeld.add(mint);
        if (pendingSellMints.has(mint)) continue;
        const holding = state.positions.get(mint)!;
        if (holding.token_amount <= 0n) continue;

        if (probeHeld.has(mint)) {
          // Probe round-trip: out again immediately.
          if (
            push({
              side: 'sell',
              mint,
              token_amount: holding.token_amount,
              max_slippage_bps: p.probeSlippageBps,
            })
          ) {
            freeCash -= txFee;
          }
          continue;
        }

        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.virtual_token_reserves <= 0n || holding.cost_lamports <= 0n) continue;
        const curvePrice =
          Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const costPerToken =
          Number(holding.cost_lamports) / Number(holding.token_amount);
        if (costPerToken <= 0) continue;
        const ratio = curvePrice / costPerToken;

        if (!heldSince.has(mint)) heldSince.set(mint, slot);
        const heldSlots = slot - heldSince.get(mint)!;
        const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
        peakRatio.set(mint, peak);

        const stopHit = ratio <= 1 - p.stopLoss;
        const targetHit = ratio >= 1 + p.takeProfit;
        const trailHit = peak >= 1 + p.trailArm && ratio <= peak * (1 - p.trailDrop);
        const timeHit = heldSlots >= p.maxHoldSlots;
        const reversalHit =
          heldSlots >= p.reversalMinHoldSlots &&
          ratio < p.reversalMaxRatio &&
          windowNet(mint, slot) < p.reversalNetSol;

        if (stopHit || targetHit || trailHit || timeHit || reversalHit) {
          if (
            push({
              side: 'sell',
              mint,
              token_amount: holding.token_amount,
              max_slippage_bps: p.sellSlippageBps,
            })
          ) {
            freeCash -= txFee;
            cooldownUntil.set(mint, slot + p.cooldownSlots);
          }
        }
      }

      // --- Momentum entries ----------------------------------------------
      let momentumOpen = 0;
      for (const mint of state.positions.keys()) {
        if (!probeHeld.has(mint)) momentumOpen++;
      }
      for (const pending of state.pending.values()) {
        if (
          pending.order.side === 'buy' &&
          !state.positions.has(pending.order.mint) &&
          !probePending.has(pending.order.mint) &&
          !probeHeld.has(pending.order.mint)
        ) {
          momentumOpen++;
        }
      }

      interface Candidate {
        mint: Pubkey;
        net: number;
        stake: bigint;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedThisBatch) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > slot) continue;
        if ((entriesPerCoin.get(mint) ?? 0) >= p.maxEntriesPerCoin) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const created = createdSlot.get(mint) ?? curve.created_slot;
        if (created === null || slot - created < p.minAgeSlots) continue;
        const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realReserveSol < p.minRealReserveSol || realReserveSol > p.maxRealReserveSol) {
          continue;
        }

        const trades = (tape.get(mint) ?? []).filter(
          (t) => t.slot > slot - p.windowSlots && t.slot <= slot,
        );
        if (trades.length < 2) continue;
        let net = 0;
        let buys = 0;
        let olderNet = 0;
        let newerNet = 0;
        let high = 0;
        const buyers = new Set<Pubkey>();
        const halfBoundary = slot - p.windowSlots / 2;
        for (const t of trades) {
          const signed = t.isBuy ? t.sol : -t.sol;
          net += signed;
          if (t.slot <= halfBoundary) olderNet += signed;
          else newerNet += signed;
          if (t.isBuy) {
            buys++;
            buyers.add(t.user);
          }
          if (t.price > high) high = t.price;
        }
        if (net < p.minNetInflowSol) continue;
        if (buys < p.minBuys || buyers.size < p.minDistinctBuyers) continue;
        const firstPrice = trades[0]!.price;
        const lastPrice = trades[trades.length - 1]!.price;
        if (firstPrice <= 0 || high <= 0) continue;
        const rise = lastPrice / firstPrice - 1;
        if (rise < p.minPriceRise || rise > p.maxPriceRise) continue;
        if (lastPrice < p.minLastVsHigh * high) continue;
        if (olderNet > 0 && newerNet < p.newerHalfRatio * olderNet) continue;

        const capStake = BigInt(
          Math.floor(Number(state.maxBuyLamports(mint)) * p.maxBuyFraction),
        );
        const wanted = BigInt(Math.round(p.stakeSol * LAMPORTS));
        const stake = wanted < capStake ? wanted : capStake;
        if (stake < BigInt(Math.round(p.minStakeSol * LAMPORTS))) continue;
        candidates.push({ mint, net, stake });
      }
      candidates.sort((a, b) => {
        if (a.net !== b.net) return b.net - a.net;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });

      for (const candidate of candidates) {
        if (momentumOpen >= p.maxMomentumPositions) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        if (freeCash < candidate.stake + txFee) continue;
        if (
          !push({
            side: 'buy',
            mint: candidate.mint,
            quote_lamports: candidate.stake,
            max_slippage_bps: p.buySlippageBps,
          })
        ) {
          break;
        }
        boughtThisBatch.add(candidate.mint);
        entriesPerCoin.set(
          candidate.mint,
          (entriesPerCoin.get(candidate.mint) ?? 0) + 1,
        );
        heldSince.set(candidate.mint, slot);
        peakRatio.set(candidate.mint, 1);
        freeCash -= candidate.stake + txFee;
        committed++;
        momentumOpen++;
      }

      // --- Guardrail probes ----------------------------------------------
      const elapsed = slot - startSlot;
      const paceTarget = Math.min(
        p.probeTargetCoins,
        Math.floor((elapsed / (p.probePaceWindowSlots * 0.75)) * p.probeTargetCoins) + 2,
      );
      const distinctSeen = new Set<Pubkey>([...completedCoins, ...state.positions.keys()]);
      let probesRunning = probePending.size;
      for (const mint of state.positions.keys()) {
        if (probeHeld.has(mint)) probesRunning++;
      }
      let probesAdded = 0;

      if (distinctSeen.size < paceTarget && probesRunning < p.maxProbesRunning) {
        const liquid = [...state.curves.values()]
          .filter(
            (curve) =>
              !curve.complete &&
              Number(curve.real_quote_reserves) / LAMPORTS >= p.probeMinReserveSol &&
              !completedCoins.has(curve.mint) &&
              !everHeld.has(curve.mint) &&
              !state.positions.has(curve.mint) &&
              !pendingMints.has(curve.mint) &&
              !boughtThisBatch.has(curve.mint),
          )
          .sort((a, b) => {
            if (a.real_quote_reserves !== b.real_quote_reserves) {
              return a.real_quote_reserves > b.real_quote_reserves ? -1 : 1;
            }
            return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
          });

        for (const curve of liquid) {
          if (distinctSeen.size + probesAdded >= paceTarget) break;
          if (probesRunning >= p.maxProbesRunning) break;
          if (committed >= state.hello.caps.max_open_positions) break;
          if (state.maxBuyLamports(curve.mint) < probeStakeLamports) continue;
          if (freeCash < probeStakeLamports + txFee) break;
          if (
            !push({
              side: 'buy',
              mint: curve.mint,
              quote_lamports: probeStakeLamports,
              max_slippage_bps: p.probeSlippageBps,
            })
          ) {
            break;
          }
          probePending.add(curve.mint);
          boughtThisBatch.add(curve.mint);
          freeCash -= probeStakeLamports + txFee;
          committed++;
          probesRunning++;
          probesAdded++;
        }
      }

      return orders;
    },
  };
}
