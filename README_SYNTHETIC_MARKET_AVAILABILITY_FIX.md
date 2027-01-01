# Bot Interno Deriv AI — Synthetic Market Availability Fix

## What changed

- Synthetic indices (`market: synthetic_index`, plus known synthetic subgroup labels) are treated as continuous markets for coordinator eligibility, unless the symbol is explicitly marked as trading suspended.
- Ordinary exchange-hours markets still respect `exchange_is_open`.
- Tick subscription batches are now recursively split when the Deriv API returns `MarketIsClosed`. This isolates closed FX/stock/index symbols instead of aborting the entire mixed batch and losing open synthetic-index subscriptions.
- A closed singleton is reported as a per-symbol rejection; it no longer aborts all scanner streams.
- The market coordinator receives the market category so a `MarketIsClosed` proposal error can be described as a per-symbol API rejection, not as proof that all synthetic indices are closed.
- Singleton tick subscriptions inject the known symbol when the API omits the optional `tick.symbol` field.

## Safety and trading behavior

The scanner still requires a live tick before a market can become an eligible candidate. A synthetic market is not purchased merely because it is designated 24/7. The executor still requires a fresh proposal accepted by Deriv and still blocks duplicate/ambiguous buys. If the API itself rejects a particular proposal with `MarketIsClosed`, no buy is sent.

## Installation

Stop the Next.js dev server with Ctrl+C, extract this archive into `~`, then run:

```bash
cd ~/bot-interno-deriv
rm -rf .next
npm run build
```

If the build succeeds:

```bash
npm run dev
```
