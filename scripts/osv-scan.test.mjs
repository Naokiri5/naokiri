import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, isBlocking, lockPackages } from './osv-scan.mjs';

test('lockPackages reads nested installs, dedupes, and skips workspace links', () => {
  const packages = lockPackages({ packages: {
    '': { name: 'mia' },
    server: { version: '4.1.0' },
    'node_modules/@mia/server': { link: true, resolved: 'server' },
    'node_modules/a': { version: '1.0.0' },
    'node_modules/@scope/b': { version: '2.0.0' },
    'node_modules/@scope/b/node_modules/a': { version: '0.9.0' },
    'web/node_modules/a': { version: '1.0.0' },
  } });
  assert.deepEqual(packages, [
    { name: '@scope/b', version: '2.0.0' },
    { name: 'a', version: '0.9.0' },
    { name: 'a', version: '1.0.0' },
  ]);
});

test('classify normalizes GitHub severity labels and flags malicious packages', () => {
  assert.equal(classify({ id: 'GHSA-x', database_specific: { severity: 'HIGH' } }), 'HIGH');
  assert.equal(classify({ id: 'GHSA-x', database_specific: { severity: 'MODERATE' } }), 'MEDIUM');
  assert.equal(classify({ id: 'GHSA-x' }), 'UNKNOWN');
  assert.equal(classify({ id: 'MAL-2026-1', database_specific: { severity: 'LOW' } }), 'MALICIOUS');
});

test('only high, critical and malicious findings block', () => {
  assert.deepEqual(['CRITICAL', 'HIGH', 'MALICIOUS', 'MEDIUM', 'LOW', 'UNKNOWN'].map(isBlocking), [true, true, true, false, false, false]);
});
