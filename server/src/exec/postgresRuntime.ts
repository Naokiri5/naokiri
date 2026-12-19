/**
 * BrainOS G3: what the composition root would start when PostgreSQL is the financial writer. It joins the PostgreSQL
 * engine (exec/postgresEngine.ts) to the PostgreSQL scan loop (decision/postgresScan.ts) and runs it on a timer, one
 * bounded tick at a time, as bot.ts startBot/drainBot do for SQLite.
 *
 * Not reachable from the server: ops/financialWriter.ts still refuses MIA_FINANCIAL_WRITER=postgres, so main.ts
 * starts the SQLite engine only. Selecting this runtime also needs the HTTP API's reads on PostgreSQL (routes still
 * read SQLite), the hosted database, a rehearsed cutover, and the owner's switch decision (docs/brainos/CUTOVER_RUNBOOK.md).
 */
import type { DecisionReport } from '../decision/engine.js';
import { PostgresScanner } from '../decision/postgresScan.js';
import type { PostgresRehearsalSession } from '../ops/postgresRehearsalSession.js';
import { PostgresEngine, type PostgresEngineHost, type PostgresEngineTickReport } from './postgresEngine.js';

export interface PostgresRuntimeHost extends Omit<PostgresEngineHost, 'scan'> {
  /** Time between ticks; a tick still running when the next is due is skipped, never overlapped. */
  tickIntervalMs: number;
  /** Each tick's budget, as bot.ts runBoundedTick. */
  tickBudgetMs: number;
  onTick?: (report: PostgresEngineTickReport) => void;
  onError?: (error: unknown) => void;
}

export class PostgresRuntime {
  readonly scanner: PostgresScanner;
  readonly engine: PostgresEngine;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<PostgresEngineTickReport | null> | null = null;
  private stopping = false;

  constructor(session: PostgresRehearsalSession, private readonly host: PostgresRuntimeHost) {
    this.scanner = new PostgresScanner(session, host.riskGate);
    // The scan finishes before its decisions reach the entry lane, one at a time and in scan order (the engine's rule).
    const scan = async (onReport: (report: DecisionReport) => Promise<void>) => {
      const reports: DecisionReport[] = [];
      await this.scanner.scanOnce(report => { reports.push(report); });
      for (const report of reports) await onReport(report);
    };
    this.engine = new PostgresEngine(session, { ...host, scan });
  }

  /** One tick, or null when a tick is already running or the runtime is stopping. */
  tickOnce(): Promise<PostgresEngineTickReport | null> {
    if (this.inFlight || this.stopping) return Promise.resolve(null);
    const run = (async () => {
      try {
        const report = await this.engine.tick(this.host.tickBudgetMs);
        this.host.onTick?.(report);
        return report;
      } catch (error) {
        this.host.onError?.(error);
        return null;
      } finally {
        this.inFlight = null;
      }
    })();
    this.inFlight = run;
    return run;
  }

  start() {
    if (this.timer || this.stopping) return;
    this.timer = setInterval(() => { void this.tickOnce(); }, this.host.tickIntervalMs);
  }

  get running() { return this.timer !== null; }

  /**
   * Stop ticking, wait for a running tick, then release the engine lease so a successor can take over at once.
   * Returns false when the tick did not finish in time: the lease is then kept and simply expires.
   */
  async drain(timeoutMs = 20_000): Promise<boolean> {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const pending = this.inFlight;
    if (pending) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([pending.then(() => true),
        new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), timeoutMs); })]);
      clearTimeout(timeout);
      if (!finished) return false;
    }
    return this.engine.release();
  }
}
