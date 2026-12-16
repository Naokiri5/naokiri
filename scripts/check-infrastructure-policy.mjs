#!/usr/bin/env node
/** ADR-INFRA-001 — enforce the approved deployment target, not historical prose. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = 'scripts/check-infrastructure-policy.mjs';
const fixtures = 'scripts/check-infrastructure-policy.test.mjs';
const activeText = /(?:\.(?:[cm]?[jt]sx?|json|ya?ml|toml|ini|conf|sh|bash|ps1|py|html|css|txt|tf|lock)$|(?:^|\/)(?:Dockerfile(?:\..*)?|\.env(?:\..*)?|Procfile|Makefile|\.npmrc|\.gitmodules)$)/i;
const rules = [
  ['deployment environment variable', /\b(?:RAILWAY_[A-Z0-9_]+|DEPLOY_RAILWAY)\b/i],
  ['service endpoint', /(?:\b|\.)railway\.(?:app|internal)\b/i],
  ['deployment command', /\brailway\s+(?:up|deploy|login|link|run|variables|service|environment|redeploy|down|init|connect|status)\b/i],
  ['deployment dependency', /(?:@railway\/|\brailwayapp\/|\brailwayapp\.github\.io\b|["']railway(?:-cli)?["']\s*:)/i],
  ['configuration reference', /\brailway\.(?:json|toml|ya?ml)\b/i],
  ['deployment action', /\buses\s*:\s*[^\r\n]*railway/i],
];

export function inspectInfrastructureFile(path, content) {
  const normalized = path.replaceAll('\\', '/');
  if (normalized === self || normalized === fixtures) return [];
  if (/^\.?railway(?:\.|$)/i.test(basename(normalized)) || /(?:^|\/)\.railway(?:\/|$)/i.test(normalized))
    return [{ path: normalized, line: 1, rule: 'retired deployment configuration' }];
  // Markdown is historical documentation, except executable instructions in current guides.
  const docs = /^(?:README\.md|AGENTS\.md|CLAUDE\.md|GEMINI\.md|docs\/DEPLOYMENT_GUIDE\.md|docs\/operations\/[^/]+\.md)$/i.test(normalized);
  if (!activeText.test(normalized) && !docs) return [];
  const selected = docs ? rules.filter(([name]) => name === 'deployment command') : rules;
  return content.split(/\r?\n/).flatMap((line, index) => selected
    .filter(([, pattern]) => pattern.test(line))
    .map(([rule]) => ({ path: normalized, line: index + 1, rule })));
}

function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const paths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const hits = [];
  for (const path of paths) {
    // Don't read binary assets or historic docs unless their name itself violates policy.
    if (path !== self && path !== fixtures && (activeText.test(path) || /\.md$/i.test(path))) {
      hits.push(...inspectInfrastructureFile(path, readFileSync(resolve(root, path), 'utf8')));
    } else {
      hits.push(...inspectInfrastructureFile(path, ''));
    }
  }
  if (hits.length) {
    for (const hit of hits) console.error(`${hit.path}:${hit.line}: ${hit.rule} violates ADR-INFRA-001`);
    process.exitCode = 1;
  } else console.log('Infrastructure policy passed: no active retired-host dependency detected.');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
