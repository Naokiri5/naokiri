# Project REFINEMENT + PHOTON: status

Source: owner blueprint "MIA ATELIER - Project REFINEMENT & PHOTON". This is an engineering refinement of the
existing frontend, not a redesign. PHOTON is a frontend-only performance runtime. It never makes trading
decisions and never changes what BrainOS, the risk gate, OMS or ledger report. PAPER stays the default and
LIVE stays locked.

Work continues `docs/REFACTORING_BACKLOG.md`; it does not replace it.

## Delivery sequence

| PR | Scope | Status |
|---|---|---|
| 01 Foundation of interface truth | Reproducible bundle baseline | Started in this increment (`scripts/bundle-report.mjs`). Render-profile, Core Web Vitals and low-end-device FPS baselines are not measured yet. |
| 02 Design system | `ui.tsx` button states, tokens, modals, accessibility | Not started |
| 03 PHOTON runtime | Frame scheduler, quality governor, visibility manager, telemetry | Not started. `web/src/runtime/photon/` exists for its modules. |
| 04 Financial data rendering | SSE coalescing, request dedup, chart updates, freshness | Started: PH-05 bounded SSE refresh coalescing |
| 05 Frontend repository refactor | Feature-owned components (Trading.tsx first) | Not started |
| 06 Backend domain organization | Route modules, worker catalog by evidence domain | Not started |
| 07 BrainOS interface integration | Authoritative engine/session/protection views | Not started |
| 08 Release qualification | Security, responsiveness, performance, a11y, e2e | Not started |

## This increment

### PH-03 route-level code splitting
- Problem: `ProtectedApp` imported the eager `pages` barrel, so every page module (about 467 KiB) shipped in
  the app-shell chunk before any route rendered.
- Change: `web/src/pages/lazy.ts` wraps each page export in `React.lazy`. Pages from one module share a chunk.
  Routes and the Trader Joe drawer render inside the new `LazyView` boundary in `ui.tsx`. It shows a status
  line while a chunk loads. If a chunk fails to load, for example after a deploy replaced it, it shows a reload
  action instead of a blank screen. It resets on navigation and never remounts a healthy route.
- Reused: existing `pages/*` modules, routes and props unchanged; `pages/index.ts` kept as the eager barrel.

### PH-05 bounded SSE refresh coalescing
- Problem: `useApi` used a trailing 600 ms debounce that restarted on every matching stream event. Sustained
  traffic, such as ticker events more often than every 600 ms, could postpone a view's authoritative refetch
  indefinitely and leave stale state on screen.
- Change: `web/src/runtime/photon/eventCoalescer.ts`. A burst still becomes one refetch after 600 ms of quiet,
  but never later than 2 s after the burst's first event. It is cancelled on unmount or path change. The
  existing request sequencing, aborts and serial mode in `useApi` are unchanged.

### Measurements (`npm run build -w web && npm run report:bundle`)

| Bundle | Before | After | Change |
|---|---|---|---|
| Landing (`/`, public) | 285.3 KiB (89.6 gzip) | 285.4 KiB (89.6 gzip) | none |
| Authenticated app shell | 1796.7 KiB (528.6 gzip) | 1379.5 KiB (414.6 gzip) | -23.2% (-21.6% gzip) |
| Default route `/` (Autopilot, Trading module) | in shell | 310.3 KiB (92.4 gzip) | now separate |
| First authenticated render of `/` | 2082.0 KiB (618.2 gzip) | 1975.1 KiB (596.6 gzip) | -5.1% (-3.5% gzip) |

Every other route now loads only its own page module after the shell. The blueprint target of a 25% smaller
initial bundle is not yet met:
- The Trading page module (308 KiB) is the PR 05 split target.
- Most of the remaining shell is the Privy SDK (`esm`, `use-headless-crypto-deposit`, wallet connectors). Any
  deferral there needs a wallet-flow review first.

### Verification
- `npm run typecheck`: passed.
- `npm test -w web`: 94 passed. This includes 5 new coalescer tests: burst merging, bounded wait under
  sustained traffic, a new window after each flush, cancel, and a maxWait shorter than the quiet period.
- `npm run test:e2e`: 78 passed.

### Safety and trading-integrity impact
None to authority. No server code, API contract, risk, OMS or ledger change. Stream-triggered refetches can only
become more timely. No event or authoritative read is dropped.

### Rollback
Revert the increment's commit. The eager barrel `pages/index.ts` is untouched, so restoring `import * as P from
'./pages'` in `ProtectedApp.tsx` alone also undoes PH-03.

### Remaining limitations
- No Core Web Vitals (LCP, INP, CLS) or FPS measurement yet.
- No cross-hook request deduplication (PH-04) yet.
- The chunk-failure path is covered by type and render review only; there is no automated test that forces a
  chunk to fail to load.
