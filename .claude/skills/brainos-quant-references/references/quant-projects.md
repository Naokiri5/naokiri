# BrainOS quant project catalog

Use the entries relevant to the question at hand. Each source link pins the revision reviewed for this catalog.

## Research and evidence evaluation

| Project | BrainOS application |
| --- | --- |
| TradingAgents | Compare its specialist research, thesis challenge and risk review with the [QCI challenge panel](../../../../server/src/qci/challenge.ts). Use opposing scenarios to test whether evidence and vetoes survive aggregation. [Source](https://github.com/TauricResearch/TradingAgents/tree/647ae8b7dde9571767a466cae08fe4290ef58f22) |
| ai-hedge-fund | Study specialist assessments and explicit portfolio limits when extending [QCI](../../../../server/src/qci/coordinator.ts) or reviewing the [risk gate](../../../../server/src/risk/gate.ts). Keep the risk check independent of analyst agreement. [Source](https://github.com/virattt/ai-hedge-fund/tree/5c553b5222044f6a5527bd377b4104c50ee0ad28) |
| Vibe-Trading | Draw on its research recipes for data selection, backtesting and committee review. Route comparisons through [lab backtests](../../../../server/src/lab/backtest.ts) and QCI. Verify historical universe membership for each test window. [Source](https://github.com/HKUDS/Vibe-Trading/tree/d7a4ad6f36c0d99f430f4a4af1bce84ef5b4be44) |
| RD-Agent | Compare its factor proposal and experiment loop with [BrainOS research experiments](../../../../server/src/knowledge/research.ts). Evaluate each candidate against a fixed baseline before sending evidence to qualification. [Source](https://github.com/microsoft/RD-Agent/tree/484776c211e4fbbeef03e0ec00d6bbee7362a4f4) |

## Engineering and data lineage

| Project | BrainOS application |
| --- | --- |
| Jane Street agent_skills | Use the public skill collection as a reference for concise repository workflows. Tie review instructions to local commands, ownership and concrete failure conditions. [Source](https://github.com/janestreet/agent_skills/tree/45a7e47ad18b692e0df94df5619bc38b482f3d51) |
| GS Quant | Use its instrument and scenario-risk examples to review unit, date and exposure assumptions in [BrainOS exposure accounting](../../../../server/src/risk/exposure.ts) and the [portfolio calendar](../../../../server/src/portfolio/calendar.ts). [Source and overview skill](https://github.com/goldmansachs/gs-quant/tree/0e3cc8e894ce1cc9574db9de03da2a31d07f1978/gs_quant/skills/gs-quant-overview) |
| ArcticDB | Apply its versioned time-series and as-of query concepts when reviewing [DITAS snapshots](../../../../server/src/ditas/memory.ts). Bind recall and replay to the data revision available at the original decision clock. [Source](https://github.com/man-group/ArcticDB/tree/b1c488f90ce17e5d6141599ec2207037b8e6fb6a) |
| IMC Prosperity 3 team write-up | Use the public strategy write-up to identify simulation assumptions about matching, inventory and fills. Model those assumptions explicitly in [lab replay](../../../../server/src/lab/eventReplay.ts) fixtures for BrainOS. [Source](https://github.com/TimoDiehm/imc-prosperity-3/tree/6bbc3abfb1f81cb1c8710fdb0b291079ce943202) |

## Market data and forecast benchmarks

| Project | BrainOS application |
| --- | --- |
| OpenBB | Compare its provider interface and normalized outputs with [BrainOS providers](../../../../server/src/providers). Preserve provider identity, timestamps and units through [market quality checks](../../../../server/src/market/quality.ts). [Source](https://github.com/openbq-org/OpenBB/tree/97d575ea360144bafb71e986040f27f9df5d6cef) |
| yfinance | Use adjustment and corporate-action handling as an offline research reference where the data terms permit. Record which price series and adjustment policy a [research experiment](../../../../server/src/knowledge/research.ts) uses. [Source](https://github.com/ranaroussi/yfinance/tree/8bbe0698f6894af24caec2f06606b42bbb55b7c4) |
| CCXT | Study venue symbol, lot, precision and rate-limit normalization when reviewing [provider requests](../../../../server/src/providers/http.ts) or [quantity validation](../../../../server/src/risk/quantity.ts). Test against the target exchange's documented constraints. [Source](https://github.com/ccxt/ccxt/tree/c8ac0b4547f98559a626166f50b9fe24c0e18ad9) |
| Kronos | Consider its candle forecasts as a research benchmark for [DITAS forecasts](../../../../server/src/ditas/directionForecast.ts) and [calibration](../../../../server/src/ditas/calibration.ts). Pin weights, align forecast horizons and check the training cutoff before measuring held-out skill. [Source](https://github.com/shiyu-coder/Kronos/tree/67b630e67f6a18c9e9be918d9b4337c960db1e9a) |

## Backtesting and replay

| Project | BrainOS application |
| --- | --- |
| Qlib | Compare its dataset and factor workflows with [BrainOS research experiments](../../../../server/src/knowledge/research.ts) and [qualification](../../../../server/src/lab/qualification.ts). Pin the data revision and keep training, calibration and evaluation windows disjoint. [Source](https://github.com/microsoft/qlib/tree/54355232463878d2eebb91fe0ee5fa7fa1f5976c) |
| vectorbt | Borrow experiment design for parameter sweeps. Record the full search space and assess selection bias with [BrainOS overfitting checks](../../../../server/src/lab/overfitting.ts) before evaluating finalists on held-out data. [Source](https://github.com/polakowo/vectorbt/tree/16eae937db92ce990db544af5ac9434b1b1f4226) |
| NautilusTrader | Study event-driven simulation and execution state transitions when extending [NEXUS contracts](../../../../server/src/fabric/contracts.ts) or [replay](../../../../server/src/lab/eventReplay.ts). Use the existing event sequence and PAPER settlement semantics for comparisons. [Source](https://github.com/nautechsystems/nautilus_trader/tree/b680983957e3c5ebf6d395dde531977fc1bcacf9) |
| QuantConnect LEAN | Compare warm-up, event order and time handling with [session simulation](../../../../server/src/lab/sessionSimulation.ts) and [closed-bar handling](../../../../server/src/market/tradeBars.ts). Test decisions at the first instant the complete input was available. [Source](https://github.com/QuantConnect/Lean/tree/5871a1d2832b2e604d65060abce3ecd5d9a14c6a) |

## PAPER execution and protection review

| Project | BrainOS application |
| --- | --- |
| Freqtrade | Adapt look-ahead analysis and dry-run test scenarios to [BrainOS backtests](../../../../server/src/lab/backtest.ts) and [PAPER orders](../../../../server/src/exec/paperOrders.ts). Check that future candles cannot change prior signals. [Source](https://github.com/freqtrade/freqtrade/tree/fffb57865e6030b7f5154dbea1f35ac2d2d23b98) |
| Hummingbot | Use connector and order-state patterns to test stale quotes, partial fills and uncertain cancels through the [OMS](../../../../server/src/exec/oms.ts) and [exit protection](../../../../server/src/risk/exitProtection.ts). [Source](https://github.com/hummingbot/hummingbot/tree/3351adad0a09f6a57a202219d3e52fe794672421) |
| Alpaca MCP server | Review its broker tool surfaces to identify permissions and environment separation that [BrainOS execution authorization](../../../../server/src/exec/authorization.ts) should cover in tests. Use the existing PAPER interfaces for order scenarios. [Source](https://github.com/alpacahq/alpaca-mcp-server/tree/9daa38cc41d2327467b8dd83cceb06b457074cbc) |
| Jesse | Compare its multi-timeframe backtests and research workflow with [BrainOS backtests](../../../../server/src/lab/backtest.ts). Verify closed-bar availability and realistic fill costs before submitting evidence to [qualification](../../../../server/src/lab/qualification.ts). [Source](https://github.com/jesse-ai/jesse/tree/58ff14ff58ba691b0733601f26a9b0e1f4f0e7d8) |
