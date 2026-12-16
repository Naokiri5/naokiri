# Integrations and licensing register

Checked against the code (`server/src/providers/`) and the Vercel project `mia-a3d2/miaai` on 2026-12-16.
Values of secrets were not read; only variable names and targets.

## 1. Why none of these run on www.miaai.trade today

Every integration below runs inside the MIA backend. On Vercel that backend deliberately refuses to start
(`server/src/config.ts`, ADR-INFRA-001): `/api/*` is rewritten to `/api/runtime-gate`, which answers 503
`runtime_not_certified`. Adding API keys to Vercel does not change that. The integrations start working on the
site only after the PostgreSQL cutover and durable-runtime work in `docs/engineering/PROJECT_ONE_UNIFIED_MIGRATION.md`.
Only the Privy wallet identity routes (`MIA_WALLET_PRODUCTION`) are served in production today. PR #179 (not merged or
configured yet) adds a research-only BrainOS snapshot: a Vercel Schedule calls `/api/research-tick` every 15 minutes (DEX Screener and
`fapi.binance.com`, no keys) and `/api/research/latest` returns the latest snapshot to the owner. It has no trading
authority. See `docs/DEPLOYMENT_GUIDE.md` (research mode).

## 2. Market data (built, no keys needed)

| Provider | Host | Used for | Status in code | Action needed |
|---|---|---|---|---|
| Binance spot public mirror | data-api.binance.vision | tickers, klines, depth, trades | LIVE | None |
| Binance USD-M futures | fapi.binance.com | order-flow research, futures truth (research only) | LIVE | **Region:** Binance refuses US connections. `web/vercel.json` sets no function region, so Vercel's default US region would be blocked. Pick a non-US region at cutover, and confirm Binance's terms allow it |
| Coinbase Exchange | api.exchange.coinbase.com | cross-venue price check | LIVE | None |
| Kraken | api.kraken.com | cross-venue price check | LIVE | None |
| CoinGecko | api.coingecko.com | market cap, rank | LIVE (public tier) | Commercial use needs a paid plan |
| DEX Screener | api.dexscreener.com | Solana token pairs and liquidity | LIVE | 60 requests/min limit |
| Jupiter | developers.jup.ag (quote API) | Solana quote evidence; swaps stay locked | LIVE (quotes only) | Check current free-tier limits before production load |
| Raydium | transaction-v1.raydium.io | Solana quote evidence | LIVE (quotes only) | None |
| Solana public RPC | api.mainnet-beta.solana.com | mint and freeze-authority checks | LIVE, best effort | **Recommended:** a dedicated RPC (Helius, QuickNode or Triton) via `MIA_SOLANA_RPC_URL`. The public endpoint is shared and often rate-limits cloud servers |
| Frankfurter (ECB) | api.frankfurter.dev | FX reference rate, display only | LIVE | Daily fixing; not tradeable |
| Google News RSS | news.google.com | headlines | LIVE | **Personal, non-commercial use only.** Replace before any commercial launch |

## 3. Needs your account or key

Set these in Vercel only after the backend is certified (section 1). They are server-side secrets and must never be
`VITE_`/public variables.

| Integration | Variable(s) | Why | Priority |
|---|---|---|---|
| Anthropic Claude (Trader Joe chat) | `ANTHROPIC_API_KEY` (optional `MIA_JOE_MODEL`, `MIA_ANTHROPIC_DAILY_REQUEST_LIMIT`) | Conversational Trader Joe. Without the key, or with the daily limit at its default of 0, Joe makes no paid calls and uses deterministic commands | High |
| BrainOS research snapshot (PR #179, not yet configured) | `CRON_SECRET` (16+ characters), `MIA_RESEARCH_DATABASE_URL` (Neon, role `mia_research` only), Production scope only | Scheduled research-only FAST/DEEP snapshot on the dashboard | Medium |
| Telegram alerts | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Owner notifications (protection failures, session events) | High for unattended running |
| Dedicated Solana RPC | `MIA_SOLANA_RPC_URL` (https only; may contain the API key, never logged) | Reliable FAST token safety checks | Medium |
| Solana wallet history | provider with transaction-history access | Wallet discovery and whale tracking research | Low |
| EVM RPC and explorer | Alchemy/Infura + Etherscan keys | Contract checks, holder maps (EVM tokens) | Low |
| Equities (Alpaca, Polygon) | broker/data key + exchange data licence | Stocks and ETFs. No stock lane exists yet | Later |
| Forex (OANDA) | account + key | Tradeable FX prices. Frankfurter is reference only | Later |
| Commodities (CME via vendor) | vendor licence | Futures data | Later |
| X (Twitter) API | OAuth 2.0 app, paid read tier | Social signals | Later |

## 4. Platform integrations already in Vercel

| Integration | State found | Note |
|---|---|---|
| Privy (identity and wallets) | Production variables set: `MIA_PRIVY_APP_ID`, `MIA_PRIVY_OWNER_ID`, `MIA_PRIVY_LOGIN_METHODS`, `MIA_PRIVY_EMBEDDED_WALLETS` | Working for owner sign-in |
| Neon PostgreSQL (Marketplace, Free plan) | Installed for the team but **linked to no project**. `MIA_CUTOVER_NEON_*` variables exist for **Development only**; `MIA_WALLET_DATABASE_URL` (restricted role) exists for Production | Intentional: the trading database is still a rehearsal. Linking it to Production is part of the approved cutover, not a separate fix |
| Migration backup store | `MIA_MIGRATION_BACKUP_STORE_ID` and webhook public key, Development only | For the Railway data backup before cutover |

## 5. Locked

| Integration | State |
|---|---|
| Live exchange execution (trading keys, signer) | **LOCKED by release gate.** No live venue adapter or signer exists. Requires QA certification, an isolated signer and explicit owner authorization. Trading keys must never have withdrawal permission |
