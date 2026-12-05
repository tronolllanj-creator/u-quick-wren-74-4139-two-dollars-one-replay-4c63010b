import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';
// Tuned on the kit dev window: net -0.3475 SOL / 24h, 357 coins, dd 4.0%.

export interface Params {
  minAge: number;
  maxAge: number;
  stakeLamports: number;
  minBuyLamports: number;
  minRealSol: number;
  maxRealSol: number;
  minDevBuy: number;
  maxDevBuy: number;
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  minRunupBps: number;
  maxRunupBps: number;
  buySlippageBps: number;
  tpBps: number;
  slBps: number;
  maxHold: number;
  skipDevSold: boolean;
  exitOnDevSell: boolean;
  cashReserveSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 10,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  minRealSol: 300000000,
  maxRealSol: 30000000000,
  minDevBuy: 0,
  maxDevBuy: 2500000000,
  minTrades: 0,
  minBuyers: 0,
  maxBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  minRunupBps: 0,
  maxRunupBps: 1000000,
  buySlippageBps: 10000,
  tpBps: 1500,
  slBps: 2000,
  maxHold: 50,
  skipDevSold: true,
  exitOnDevSell: true,
  cashReserveSol: 0.02,
};

interface MintStats {
  creator: string;
  createSlot: bigint;
  createPrice: bigint;
  devBuy: bigint;
  tradeCount: number;
  buyers: Set<string>;
  solBought: bigint;
  solSold: bigint;
  maxBigSellBpsObs: bigint;
  devSold: boolean;
  lastTradeSlot: bigint;
  done: boolean;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const statsMap = new Map<string, MintStats>();

  function calcSellQuote(tokenAmount: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
    if (tokenAmount <= 0n || virtualToken <= 0n || virtualQuote <= 0n) return 0n;
    const numerator = tokenAmount * virtualQuote;
    const denominator = virtualToken + tokenAmount;
    const quoteAmount = numerator / denominator;
    const fee = (quoteAmount * 125n) / 10000n;
    return quoteAmount - fee;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const currentSlot = state.slot;
      const cashReserveLamports = BigInt(Math.floor(params.cashReserveSol * 1e9));

      // Process events
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const vq = BigInt(ev.virtual_quote_reserves);
          const vt = BigInt(ev.virtual_token_reserves);
          const createPrice = vt > 0n ? (vq * 1000000n) / vt : 0n;
          statsMap.set(ev.mint, {
            creator: ev.creator,
            createSlot: currentSlot,
            createPrice,
            devBuy: 0n,
            tradeCount: 0,
            buyers: new Set<string>(),
            solBought: 0n,
            solSold: 0n,
            maxBigSellBpsObs: 0n,
            devSold: false,
            lastTradeSlot: currentSlot,
            done: false,
          });
        } else if (ev.event === 'TradeEvent') {
          let st = statsMap.get(ev.mint);
          if (!st) {
            st = {
              creator: ev.creator,
              createSlot: currentSlot,
              createPrice: 1n,
              devBuy: 0n,
              tradeCount: 0,
              buyers: new Set<string>(),
              solBought: 0n,
              solSold: 0n,
              maxBigSellBpsObs: 0n,
              devSold: false,
              lastTradeSlot: currentSlot,
              done: false,
            };
            statsMap.set(ev.mint, st);
          }
          st.tradeCount++;
          st.lastTradeSlot = currentSlot;

          const solAmt = BigInt(ev.sol_amount);
          const isDev = ev.user === st.creator;

          if (ev.is_buy) {
            st.solBought += solAmt;
            if (isDev && st.tradeCount <= 2) {
              st.devBuy += solAmt;
            } else if (!isDev) {
              st.buyers.add(ev.user);
            }
          } else {
            st.solSold += solAmt;
            if (isDev) {
              st.devSold = true;
            } else if (!isDev) {
              const realQuote = BigInt(ev.real_quote_reserves || 0n);
              if (realQuote > 0n) {
                const bps = (solAmt * 10000n) / realQuote;
                if (bps > st.maxBigSellBpsObs) {
                  st.maxBigSellBpsObs = bps;
                }
              }
            }
          }
        } else if (ev.event === 'CompleteEvent') {
          const st = statsMap.get(ev.mint);
          if (st) st.done = true;
        }
      }

      const orders: OrderInput[] = [];
      const heldMints = new Set(state.positions.keys());

      // Check pending or harness-closed fills to update done status
      for (const [mint, st] of statsMap.entries()) {
        if (!heldMints.has(mint) && !state.pending.has(mint)) {
          // Check if curve complete or inactive
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) {
            st.done = true;
          }
        }
      }

      // EXITS
      for (const [mint, pos] of state.positions.entries()) {
        const curve = state.curves.get(mint);
        const st = statsMap.get(mint);

        if (!curve || curve.complete) {
          continue;
        }

        if (params.exitOnDevSell && st && st.devSold) {
          if (orders.length < 16) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: 10000,
            });
          }
          continue;
        }

        const holdSlots = currentSlot - (st ? st.createSlot : currentSlot);
        const val = calcSellQuote(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const txFee = state.txFeeLamports();
        const basis = pos.cost_lamports + txFee;

        const takeProfitLimit = basis + (basis * BigInt(params.tpBps)) / 10000n;
        const stopLossLimit = basis - (basis * BigInt(params.slBps)) / 10000n;

        const shouldExit = val >= takeProfitLimit || val <= stopLossLimit || holdSlots >= BigInt(params.maxHold);

        if (shouldExit && orders.length < 16) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000,
          });
        }
      }

      // ENTRIES
      if (state.committedPositionCount() < 5) {
        for (const [mint, st] of statsMap.entries()) {
          if (orders.length >= 16) break;
          if (st.done || heldMints.has(mint) || state.pending.has(mint)) continue;

          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;

          const age = currentSlot - st.createSlot;
          if (age < BigInt(params.minAge) || age > BigInt(params.maxAge)) continue;

          const realSol = curve.real_quote_reserves;
          if (realSol < BigInt(params.minRealSol) || realSol > BigInt(params.maxRealSol)) continue;

          if (st.devBuy < BigInt(params.minDevBuy) || st.devBuy > BigInt(params.maxDevBuy)) continue;
          if (st.tradeCount < params.minTrades) continue;
          if (st.buyers.size < params.minBuyers || st.buyers.size > params.maxBuyers) continue;
          if (st.solSold > st.solBought) continue;
          if (st.maxBigSellBpsObs > BigInt(params.maxBigSellBps)) continue;

          if (params.skipDevSold && st.devSold) continue;

          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const curPrice = vt > 0n ? (vq * 1000000n) / vt : 0n;
          const runupBps = st.createPrice > 0n ? ((curPrice - st.createPrice) * 10000n) / st.createPrice : 0n;
          if (runupBps < BigInt(params.minRunupBps) || runupBps > BigInt(params.maxRunupBps)) continue;

          const maxBuy = state.maxBuyLamports(mint);
          let buyAmt = BigInt(params.stakeLamports);
          if (buyAmt > maxBuy) buyAmt = maxBuy;
          if (buyAmt < BigInt(params.minBuyLamports)) continue;

          const txFee = state.txFeeLamports();
          const requiredCash = buyAmt + txFee * 6n + cashReserveLamports;
          if (state.freeCashLamports() < requiredCash) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: buyAmt,
            max_slippage_bps: params.buySlippageBps,
          });
        }
      }

      return orders;
    },
  };
}
