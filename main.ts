// Momentum scalper for the cbBTC 1-minute race (Node 22, standard library only).
//
// Why this shape: a 1-minute bar typically moves only a few bps, while a
// round trip at the $100 minimum clip costs roughly 15 bps (4 bps fee plus
// 2 bps slippage plus impact, each way). Trading every wiggle just pays
// fees. This bot therefore waits for a real excursion from the last hour's
// average price and always trades the $100 minimum clip, which keeps
// market impact small:
//
//   - Signal: the simple moving average of the last 60 closes of the one
//     universe symbol. When the close is at least 50 bps above that mean
//     (a breakout big enough to clear the round-trip cost) the bot buys one
//     $100 clip; when the close is at least 50 bps below the mean it sells
//     one clip. Total position value is capped near $900 of the $1,000
//     starting capital, so the bot builds exposure in small pieces on
//     strength, trims on weakness, and cannot lose 25% on a single move.
//   - Pace: the race guardrail wants at least 20 filled trades. Breakout
//     signals alone can stay quiet for hours, so across the first 1200
//     tradable bars the bot also keeps a steady pace toward 24 fills: when
//     it is behind pace it trades one clip (selling once $300 is held,
//     otherwise buying), staging the position in and out gradually instead
//     of with one full-size order. After bar 1200 the pace filler stops
//     and only the breakout signal trades, so a longer window is not
//     churned for no reason.
//   - At most one order per bar; the replay fills it at the next bar's
//     open. Slippage is capped at 100 bps past the deciding close, and a
//     refused order is simply reconsidered on the next bar for as long as
//     its signal still holds.
//
// Determinism: the moving average uses float64 + - * / only (each operation
// correctly rounded), the pace counter counts this bot's own filled orders
// from batch.fills, and nothing reads the clock, the environment, files,
// or Math.random. Two runs over the same bars therefore produce
// byte-identical replies.
//
// Layout: the grader runs `node /bot/main.ts` with this repository at
// /bot; vendor/makefun-bars.ts is the kit SDK shim (agent-fun/bars-replay/v1).

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SMA_BARS = 60;
const BAND_BPS = 50;
const CLIP_USDC = 100n;
const MAX_POS_USDC = 900n;
const PACE_BARS = 1200;
const PACE_TARGET = 24;
const MAX_SLIPPAGE_BPS = 100;

/** Every close seen for the traded symbol, oldest first (scaled integers). */
const closes: number[] = [];
/** Tradable batches so far; warm-up batches are not counted. */
let seen = 0;
/** This bot's filled orders so far, excluding the replay's end-of-window sale. */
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
      // Sell a $100 slice, padded by 5% so integer truncation in the value
      // calculation cannot push it under the $100 minimum; when the whole
      // position is barely more than one clip, sell all of it instead.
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
