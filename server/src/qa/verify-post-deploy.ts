import { verifyInertPostDeploy, verifyPostDeploy } from './postDeployEvidence.js';

// Operational GET-only diagnostic. Supply the dedicated watchdog key privately;
// never pass it as argv or use an owner/session/venue credential. Status 2 means
// the sampled checks pass but deployment qualification remains blocked.
const [origin, expectedVersion, schema, ...rest] = process.argv.slice(2);
if (origin === '--inert' && expectedVersion && schema && rest.length === 0) {
  const result = await verifyInertPostDeploy(expectedVersion, schema);
  console.log(JSON.stringify(result));
  process.exitCode = result.sampledChecksPassed ? 2 : 1;
} else if (!origin || !expectedVersion || !schema || !/^[1-9][0-9]*$/.test(schema) || rest.length) {
  console.error('Usage: verify-post-deploy.ts HTTPS_ORIGIN EXPECTED_APP_VERSION EXPECTED_SCHEMA (MIA_WATCHDOG_KEY required) OR --inert HTTPS_ORIGIN EXPECTED_COMMIT');
  process.exitCode = 1;
} else {
  try {
    const result = await verifyPostDeploy({ origin, expectedVersion, expectedSchema: Number(schema),
      watchdogKey: process.env.MIA_WATCHDOG_KEY ?? '' });
    console.log(JSON.stringify(result));
    process.exitCode = result.sampledChecksPassed ? 2 : 1;
  } catch {
    console.error('Post-deploy evidence unavailable');
    process.exitCode = 1;
  }
}
