/**
 * S51 order-flow and SMC structure research boundary.
 *
 * S51 samples are research evidence only: they always abstain and carry no financial authority. This test keeps
 * the decision, risk, execution, portfolio and QCI modules from reaching the S51 projection, bounded sampler, or
 * SMC structure projection through any relative runtime import chain. Neither a 3-second stream sample nor a
 * closed-candle pattern can authorize a trade. Type-only imports are ignored and remain allowed.
 */
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { importClosure, scanTree } from './ast-scan.js';

const SERVER = fileURLToPath(new URL('../src/', import.meta.url));
const AUTHORITY = /^(qci|decision|risk|exec|portfolio)\//;
const RESEARCH_ONLY = ['market/orderFlowEvidence.ts', 'market/orderFlow.ts', 'providers/binanceFuturesMarketTruth.ts',
  'chart/smcStructure.ts'];

describe('S51 and SMC research boundary', () => {
  it('keeps authority modules from importing S51 or SMC research at runtime', () => {
    const scans = scanTree(SERVER);
    for (const file of RESEARCH_ONLY) expect(scans.has(file), file).toBe(true);
    const authority = [...scans.keys()].filter((file) => AUTHORITY.test(file));
    expect(authority.length).toBeGreaterThan(10);
    const violations = authority.flatMap((file) => {
      const closure = importClosure(scans, file);
      return RESEARCH_ONLY.filter((target) => closure.has(target)).map((target) => `${file} -> ${target}`);
    });
    expect(violations).toEqual([]);
  });
});
