import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { payloadHash } from '../src/core/canonicalJson.js';
import { MATH50_CATALOG, MATH50_FORMULAS, math50Formula } from '../src/knowledge/cognitive/formulaCatalog.js';
import { BRAIN_SKILLS_BY_ID, brainRegistryOverview } from '../src/knowledge/cognitive/registry.js';
import { WORKERS } from '../src/workers/registry.js';

const root = new URL('../../', import.meta.url);

describe('Math50 definition catalogue', () => {
  it('projects exactly 50 versioned definitions through the existing cognitive registry', () => {
    expect(brainRegistryOverview()).toMatchObject({
      registeredWorkers: WORKERS.length, roles: WORKERS.length, skills: 51, tradingAuthority: false,
    });
    expect(brainRegistryOverview().formulaCatalog).toBe(MATH50_CATALOG);
    expect(MATH50_CATALOG).toMatchObject({
      schemaVersion: 'brain.formula.catalog.v1', use: 'DEFINITION_METADATA_ONLY', financialAuthority: false,
      count: 50, implementationCounts: { REUSE: 32, EXTEND: 6, NEW_IN_OWNER: 2, INPUT_BLOCKED: 10 },
    });
    expect(MATH50_FORMULAS.map(formula => formula.formulaId)).toEqual(
      Array.from({ length: 50 }, (_, index) => `F${String(index + 1).padStart(2, '0')}`),
    );
    expect(math50Formula('F51')).toBeUndefined();
  });

  it('links existing skills and source owners and separates the proposed decoder', () => {
    for (const formula of MATH50_FORMULAS) {
      expect(formula.skillIds.length, formula.formulaId).toBeGreaterThan(0);
      for (const skillId of formula.skillIds) expect(BRAIN_SKILLS_BY_ID[skillId]).toBeDefined();
      expect(formula.ownerPaths.length, formula.formulaId).toBeGreaterThan(0);
      for (const path of formula.ownerPaths) expect(existsSync(new URL(path, root)), path).toBe(true);
      expect(formula.unit.length, formula.formulaId).toBeGreaterThan(0);
      expect(formula.requiredInputs.length, formula.formulaId).toBeGreaterThan(0);
      expect(formula.financialAuthority).toBe(false);
    }
    expect(MATH50_FORMULAS.filter(formula => formula.proposedOwnerPaths)).toEqual([math50Formula('F42')]);
    const liquidityWithdrawal = math50Formula('F42');
    const proposedDecoder = 'server/src/providers/solanaPoolLiquidity.ts';
    expect(liquidityWithdrawal?.implementationStatus).toBe('INPUT_BLOCKED');
    expect(liquidityWithdrawal?.proposedOwnerPaths).toEqual([proposedDecoder]);
    expect(liquidityWithdrawal?.ownerPaths).not.toContain(proposedDecoder);
  });

  it('resolves prerequisite chains without self references or cycles', () => {
    const seen = new Set<string>();
    for (const formula of MATH50_FORMULAS) {
      for (const id of formula.prerequisiteFormulaIds) expect(seen.has(id), `${formula.formulaId} -> ${id}`).toBe(true);
      seen.add(formula.formulaId);
    }
    expect(math50Formula('F09')?.prerequisiteFormulaIds).toEqual(['F02']);
    expect(math50Formula('F39')?.prerequisiteFormulaIds).toEqual(['F38']);
  });

  it('binds immutable definition metadata and preserves the F02 FeatureEngine convention', () => {
    expect(Object.isFrozen(MATH50_FORMULAS)).toBe(true);
    expect(MATH50_CATALOG.catalogHash).toBe(payloadHash(MATH50_FORMULAS));
    for (const formula of MATH50_FORMULAS) {
      const { definitionHash, ...metadata } = formula;
      expect(definitionHash).toMatch(/^[a-f0-9]{64}$/);
      expect(definitionHash).toBe(payloadHash(metadata));
      expect(Object.isFrozen(formula)).toBe(true);
      expect(Object.values(formula).filter(Array.isArray).every(Object.isFrozen)).toBe(true);
    }
    expect(math50Formula('F02')).toMatchObject({
      formulaId: 'F02', formulaVersion: '1', implementationStatus: 'REUSE',
      skillIds: ['S02', 'S05'], ownerPaths: ['server/src/features/indicators.ts'], unit: 'quote per base',
      requiredInputs: ['Closed contiguous closes', 'Period n and original SMA seed'], financialAuthority: false,
    });
    expect(math50Formula('F31')).toMatchObject({ implementationStatus: 'REUSE',
      ownerPaths: ['server/src/providers/binanceFuturesResearch.ts'] });
    expect(math50Formula('F18')).toMatchObject({ implementationStatus: 'REUSE',
      ownerPaths: expect.arrayContaining(['server/src/features/indicators.ts']) });
    expect(math50Formula('F48')).toMatchObject({ implementationStatus: 'REUSE', ownerPaths: ['server/src/knowledge/research.ts'] });
    expect(math50Formula('F49')).toMatchObject({ implementationStatus: 'REUSE',
      ownerPaths: expect.arrayContaining(['server/src/ditas/service.ts']) });
  });
});
