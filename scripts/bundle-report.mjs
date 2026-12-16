#!/usr/bin/env node
/**
 * Bundle baseline for Project REFINEMENT (PR 01). Reads an existing `web/dist` build and reports, without
 * rebuilding, the JavaScript a browser must download before each shell can render:
 *   - landing: the index entry and its static imports
 *   - app shell: the lazily loaded ProtectedApp chunk and its static imports (excluding what landing already loaded)
 *   - default route: the page chunk for '/' (Autopilot, in the Trading module) when it is split from the shell
 * Dynamic imports are listed separately; they load only when a route or feature needs them.
 * Usage: npm --workspace web run build && node scripts/bundle-report.mjs [--json]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');
const assets = join(dist, 'assets');
const files = new Set(readdirSync(assets).filter((f) => f.endsWith('.js')));
const source = new Map();
const read = (f) => { if (!source.has(f)) source.set(f, readFileSync(join(assets, f), 'utf8')); return source.get(f); };
const size = (f) => statSync(join(assets, f)).size;
const gz = (f) => gzipSync(read(f)).length;
const staticImports = (f) => [...read(f).matchAll(/(?:^|[;}\s])(?:import|export)\s*(?:[\w${},*\s]*from\s*)?["'`]\.\/([^"'`]+\.js)["'`]/g)]
  .map((m) => m[1]).filter((x) => files.has(x));
const dynamicImports = (f) => [...read(f).matchAll(/import\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g)].map((m) => m[1]).filter((x) => files.has(x));

function closure(roots, exclude = new Set()) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || exclude.has(f)) continue;
    seen.add(f);
    stack.push(...staticImports(f));
  }
  return seen;
}
const total = (set) => [...set].reduce((a, f) => ({ raw: a.raw + size(f), gzip: a.gzip + gz(f) }), { raw: 0, gzip: 0 });

const html = readFileSync(join(dist, 'index.html'), 'utf8');
const entries = [...html.matchAll(/assets\/([^"']+\.js)/g)].map((m) => m[1]);
const landing = closure(entries);
const shellChunk = [...files].find((f) => /^ProtectedApp-/.test(f));
if (!shellChunk) throw new Error('ProtectedApp chunk not found; build web first');
const shell = closure([shellChunk], landing);
const routeChunks = [...new Set([...shell].flatMap(dynamicImports))].filter((f) => !shell.has(f) && !landing.has(f));

// The default authenticated route ('/') renders Autopilot from the Trading page module.
const defaultRouteChunk = [...files].find((f) => /^Trading-/.test(f));
const defaultRoute = defaultRouteChunk ? closure([defaultRouteChunk], new Set([...landing, ...shell])) : new Set();
const report = {
  landing: { chunks: landing.size, ...total(landing) },
  appShell: { chunks: shell.size, ...total(shell), largest: [...shell].sort((a, b) => size(b) - size(a)).slice(0, 5).map((f) => ({ file: f, raw: size(f) })) },
  defaultRoute: { chunks: defaultRoute.size, ...total(defaultRoute), split: Boolean(defaultRouteChunk) },
  firstAppRender: total(new Set([...landing, ...shell, ...defaultRoute])),
  lazyChunksFromShell: routeChunks.length,
};
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
  console.log(`landing         ${report.landing.chunks} chunks  ${kb(report.landing.raw)} (gzip ${kb(report.landing.gzip)})`);
  console.log(`app shell       ${report.appShell.chunks} chunks  ${kb(report.appShell.raw)} (gzip ${kb(report.appShell.gzip)})`);
  console.log(`default route   ${report.defaultRoute.chunks} chunks  ${kb(report.defaultRoute.raw)} (gzip ${kb(report.defaultRoute.gzip)})${report.defaultRoute.split ? '' : '  [bundled into the shell]'}`);
  console.log(`first app render         ${kb(report.firstAppRender.raw)} (gzip ${kb(report.firstAppRender.gzip)})`);
  console.log(`lazy chunks reachable from the shell: ${report.lazyChunksFromShell}`);
  for (const c of report.appShell.largest) console.log(`  ${kb(c.raw).padStart(11)}  ${c.file}`);
}
