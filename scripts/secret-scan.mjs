#!/usr/bin/env node
// Scan tracked source by default, or the generated web and server output with --artifacts.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
const PATTERNS = [
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{20,}/], ['OpenAI-style key', /\bsk-(?:[A-Za-z0-9]{32,}\b|(?:proj|svcacct)-[A-Za-z0-9_-]{32,})/], ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/], ['Slack token', /\bxox[abpr]-[A-Za-z0-9-]{10,}/], ['Telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/], ['Hex private key assignment', /(?:private[_-]?key|secret)\s*[:=]\s*['"]?(?:0x)?[0-9a-fA-F]{64}\b/i],
];
const ARTIFACT_PATTERNS = [...PATTERNS,
  ['Database URL with password', /\b(?:postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?):\/\/[^:@/\s"']+:[^@/\s"']+@/i],
];
const OUTPUT_ROOTS = ['web/dist', 'server/dist'];
const SENSITIVE_ARTIFACT = /^(?:\.env(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)$)|\.(?:key|p12|pfx|jks|keystore)$/i;
const safePath = (file) => file.replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);

function outputFiles(root) {
  if (!lstatSync(root).isDirectory()) throw new Error(`Expected a build output directory at ${root}`);
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() && !entry.isDirectory())) throw new Error(`Unexpected non-regular entry in ${root}`);
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  if (!files.length) throw new Error(`No artifacts to scan in ${root}`);
  return files;
}

function scan(artifacts) {
  const files = artifacts ? OUTPUT_ROOTS.flatMap(outputFiles) : execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0').filter((f) => f && !/(^|\/)(package-lock\.json|.*\.(png|jpg|ico|woff2?))$/.test(f) && f !== 'scripts/secret-scan.mjs');
  const patterns = artifacts ? ARTIFACT_PATTERNS : PATTERNS;
  const hits = [];
  for (const file of files) {
    if (artifacts && SENSITIVE_ARTIFACT.test(basename(file))) {
      hits.push(`${safePath(file)}  Sensitive artifact filename`);
      continue;
    }
    let text;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      if (artifacts) throw new Error(`Cannot read build artifact ${safePath(file)} (${error.code ?? 'read failed'})`);
      continue;
    }
    text.split('\n').forEach((line, index) => {
      for (const [name, pattern] of patterns) if (pattern.test(line)) hits.push(`${safePath(file)}:${index + 1}  ${name}`);
    });
  }
  if (hits.length) {
    console.error(`Possible secrets found:\n${hits.join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`Secret scan clean (${files.length} ${artifacts ? 'build artifacts' : 'tracked files'})`);
  }
}

const args = process.argv.slice(2);
try {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--artifacts')) throw new Error('Usage: secret-scan.mjs [--artifacts]');
  scan(args[0] === '--artifacts');
} catch (error) {
  console.error(`Secret scan could not complete: ${safePath(error.message)}`);
  process.exitCode = 1;
}
