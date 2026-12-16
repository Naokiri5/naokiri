/**
 * Process-wide flags that provider transport must read without loading the persistent engine's config
 * (which creates storage and refuses serverless runtimes). `config.offline` delegates here.
 */
export const runtimeFlags = { offline: process.env.MIA_OFFLINE === '1' };
