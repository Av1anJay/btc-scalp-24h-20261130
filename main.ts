// Momentum scalper for the cbBTC 1-minute race (Node 22, standard library only).
//
// Idea: on 1-minute bars the typical move is a few bps while a round trip costs
// roughly 15 bps at the $100 minimum clip (4 bps fee + 2 bps slippage + impact,
// each way), so chasing every wiggle bleeds fees. This bot instead trades only
// excursions away from the last hour's mean and keeps clips at the $100 minimum
// so impact stays small:
//
//   - Signal: SMA of the last 60 closes of the single universe symbol.
//     Buy one $100 clip when the close sits at least 50 bps above that mean
//     (a breakout worth more than the round-trip cost), sell one $100 clip
//     when it sits at least 50 bps below it. Position is capped near $900 of the
//     $1,000 start, so the bot rides strength in small clips,
//     steps aside on weakness, and never risks a 25% drawdown on one move.
//   - Pace: the race guardrail needs at least 20 filled trades in 240 bars.
//     Grid signals alone can stay quiet for hours, so spread over the first 1200
//     tradable bars the bot keeps a steady pace toward 24 fills: when it is
//     behind pace it alternates $100 clips (sell a clip once $300 is held,
//     otherwise buy), which stages the position in and out in small pieces
//     instead of one full-size order. After bar 1200 the pace filler stops
//     and only grid signals trade, so a longer window is not churned.
//   - One order per bar at most, filled at the next bar's open by the replay.
//     Slippage is capped at 100 bps past the deciding close; a refused order
//     is simply reconsidered on the next bar while its signal still holds.
//
// Determinism: the SMA uses float64 + - * / only (each correctly rounded), the
// pace counter counts this bot's own filled orders from batch.fills, and
// nothing reads the clock, the environment, files, or Math.random. Two runs
// on the same bars therefore send byte-identical replies.
//
// Layout: the grader runs `node /bot/main.ts` with this repository at /bot;
// vendor/makefun-bars.ts is the kit SDK shim (agent-fun/bars-replay/v1).

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SMA_BARS = 60;
const BAND_BPS = 50;
const CLIP_USDC = 100n;
const MAX_POS_USDC = 900n;
const PACE_BARS = 1200;
const PACE_TARGET = 24;
const MAX_SLIPPAGE_BPS = 100;

/** Closes of the traded symbol, oldest first, as numbers (scaled integers). */
const closes: number[] = [];
/** Tradable batches seen so far (warm-up batches do not count). */
let seen = 0;
/** This bot's filled orders so far (the replay's end-of-window sale excluded). */
let fills = 0;

function sma(): number | null {
  if (closes.length < SMA_BARS) return null;
  let sum = 0;
  for (let i = closes.length - SMA_BARS; i < closes.length; i++) sum += closes[i]!;
  return sum / SMA_BARS;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) fills++;
    }
    const symbol = state.hello.symbols[0]!.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar !== undefined) closes.push(Number(bar.c));
    if (state.warmingUp || bar === undefined) return [];
    seen++;

    const quoteScale = BigInt(state.hello.capital.quote_scale);
    const unit = 10n ** quoteScale;
    const clip = CLIP_USDC * unit;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const posValue = state.value(symbol, heldQty);
    const close = Number(bar.c);
    const mean = sma();

    const buyClip = (): BuyInput | null => {
      if (state.cash < clip || clip < minNotional) return null;
      return { side: 'buy', symbol, notional_quote_units: clip, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };
    const sellClip = (): SellInput | null => {
      if (heldQty === 0n || posValue === 0n) return null;
      // Sell a $100 slice (plus a 5% buffer so integer truncation in the
      // value calculation cannot drop it under the $100 minimum), or the
      // whole position when it is barely more than one clip.
      const target = clip + clip / 20n;
      const qty = posValue <= (clip * 3n) / 2n ? heldQty : (heldQty * target) / posValue;
      if (qty === 0n) return null;
      if (qty < heldQty && state.value(symbol, qty) < minNotional) return null;
      return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };

    const orders: OrderInput[] = [];
    if (mean !== null && close > mean * (1 + BAND_BPS / 10_000) && posValue < MAX_POS_USDC * unit) {
      const o = buyClip();
      if (o !== null) orders.push(o);
    } else if (mean !== null && close < mean * (1 - BAND_BPS / 10_000) && posValue >= clip) {
      const o = sellClip();
      if (o !== null) orders.push(o);
    } else if (seen < PACE_BARS) {
      const desired = (PACE_TARGET * seen) / (PACE_BARS - 20);
      if (fills < desired) {
        const o = posValue >= 300n * unit ? sellClip() : (buyClip() ?? sellClip());
        if (o !== null) orders.push(o);
      }
    }
    return orders;
  },
});
