# Position-history audit (r225)

Evidence = file/function read in the repo. "Confirmed" = read in code; "Suspected" = needs live data to prove.

## Where things come from today
| Question | Answer |
|---|---|
| Open/closed positions | Browser only: `trader159.js` `model()` over `SOC.pf[w].trades`. No server record, no database table. |
| Buy/sell history | Browser pages `getSignaturesForAddress` (40/page) then `getTransaction`, parses with `parseTradeFromTx` (base code). Auto-depth `AUTO=240` txs, hard `CAP=1500`. Plus the server's in-memory stream record (`tok-live.js` `REC`, only wallets seen live, lost on restart). |
| Token balances | `socHoldings` (RPC `getParsedTokenAccountsByOwner`), cached 45 s per wallet. |
| Trade counts | `agg()` counts every parsed row per mint (`r.n++`). |
| Realized / unrealized PnL | `agg()` keeps one running total per mint (`eT,eS,sT,sS`) = average-cost over the mint's whole life. No FIFO, no lifecycle. |
| External (non-Saturn) history | Only what the 240–1500 tx window happens to contain. No indexer (no Helius/other key configured anywhere: `grep -ri helius` = none). |
| Backfill | None server-side. Nothing resumable, no cursor, runs only while the page is open. |
| Perps history | `hl-exec.js` records only requests/funding audit (`perps_hl_*`). HL fills are never stored. |
| Predictions | `pm-data.js` returns Polymarket *current* positions only (`/v2/positions`). No trade/settlement ledger. |
| Database | Migrations 001–006 contain market candles, exec idempotency, HL audit and funding. **No trade, position, cost-basis or sync-cursor table.** |

## Confirmed problems
1. **Re-opened positions merge into one.** `agg()` keys by mint only: sell everything, buy again later -> one row with blended cost, so closed-then-reopened shows wrong entry, wrong PnL and a wrong open/closed state.
2. **No FIFO / documented cost basis.** Average cost over the whole history; partial sells realize against the blended average.
3. **History is truncated by design** (240 auto / 1500 cap) and lives in the browser, so older buys are missing: sells then have no cost (shown as profit or skipped).
4. **Transfers, airdrops and liquidity moves are not first-class.** r220 `satMove` filters the worst cases but the model only knows buy/sell, so a received token has no representation (unknown cost cannot be labelled).
5. **Trade counts are rows, not trades**: duplicates or multi-leg txs inflate counts (shown 97 -> 243 earlier).
6. **ATA rent is counted as swap cost/proceeds.** The wallet's lamport delta includes the ~0.00204 SOL rent for creating/closing the token account, so first buys look 0.002 SOL more expensive and closing sells 0.002 SOL richer.
7. **No server source of truth**, so Pulse, Positions, Portfolio and the PnL card can each compute their own numbers.

## Suspected (need live data)
- R18 profile data is scoped by auth user, not wallet, for some fields.
- Token-to-token swaps (two non-SOL legs) are mis-priced by the parser.
- Polymarket funding uses the largest USDC account.
- Pump.fun bonding-curve sells that go through the creator-fee account may under-report proceeds.

## Identity
Caches in the page are keyed by wallet (fixed in r220). The new ledger keys every event and position by `chain|wallet|asset`.

## What r225 adds (backend, additive; nothing deployed)
- `src/ledger.js` pure engine: transaction classifier (buy / sell / receive / send / other; fee and token-account rent excluded; WSOL legs; versioned txs), FIFO positions with lifecycle cycles, perps ledger (Hyperliquid fills + funding + liquidation), prediction ledger (trades + redemption). Counters come from `counts()` of the ledger itself.
- `src/ledger-sync.js` resumable idempotent backfill (head / retry / backward-to-exhaustion, checkpoint every page) + Postgres and in-memory stores.
- `src/ledger-rpc.js` read-only JSON-RPC client (URL from server env `LEDGER_RPC_URL`, https only). **Disabled unless that env var is set.**
- `migrations/007_ledger.sql` additive tables `ledger_events`, `ledger_sync`. Applied automatically by the existing migrator at the next deploy.
- `GET /v1/ledger/wallet?w=` returns the wallet's rebuilt positions + sync status. Keyed by wallet: another trader's address never returns your history.

## Before / after (same trades)
Trades: buy 100 for 10 SOL, sell all 100 for 20 SOL, later buy 100 for 50 SOL.
- OLD `agg()`: one row for the mint: bought 200 for 60 SOL (avg 0.30), sold 100, 3 trades; the closed +10 SOL win and the new open position are blended.
- NEW ledger: position #1 closed, entry 0.10, realized +10 SOL; position #2 open, entry 0.50, realized 0.
- Airdropped 40 tokens sold for 12 SOL: old model had no concept of it; new ledger reports realized 0, `incomplete`, 40 tokens of unknown cost (no fabricated profit).

## Status of each claim
| Item | Implemented | Mocked tests | Real historical txs | Live accounts |
|---|---|---|---|---|
| classifier, FIFO, perps, predictions | yes | yes (30 tests) | **no** | **no** |
| backfill, checkpoints, retries | yes | yes (fake provider) | **no** | **no** |
| Postgres store + migration | yes | SQL shape only (mock db) | **no** | **no** |
| Pump.fun / PumpSwap / Jupiter / Raydium / Orca | wallet-balance based, so DEX-agnostic by design | synthetic tx layouts only | **no** | **no** |
| Frontend (Positions, Pulse, PnL card, Portfolio) reading the ledger | **not done** | - | - | - |
