import { pollWatchdog } from '../ops/watchdogProtocol.js';

// Explicit operator-run external probe. No DB, deployment, order, alert send, or
// credential access outside the dedicated secret supplied by the operator.
const result = await pollWatchdog(process.argv[2] ?? '', process.env.MIA_WATCHDOG_KEY ?? '');
console.log(JSON.stringify(result));
if (result.status !== 'HEALTHY' || result.qualificationBreaches.length) process.exitCode = 1;
