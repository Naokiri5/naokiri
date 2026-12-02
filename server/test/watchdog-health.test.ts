import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDb, seedProtectionCheckpoint } from './helpers.js';
import { config } from '../src/config.js';
import { all, closeDb, isDbOpen, run } from '../src/db/db.js';
import { updateControl } from '../src/core/mode.js';
import { acquireOrRenewLease, currentLease, releaseLease } from '../src/ops/lease.js';
import { storeIntegrityResult } from '../src/ops/runtimeIntegrity.js';
import { observeWatchdogHealth } from '../src/ops/watchdogHealth.js';
import { authorizeWatchdogRequest, pollWatchdog, signWatchdogHealth, verifyWatchdogHealth, watchdogRequestCredentials,
  watchdogRequestProof, WATCHDOG_NONCE_HEADER, WATCHDOG_PATH, WATCHDOG_SCHEMA, type WatchdogHealth } from '../src/ops/watchdogProtocol.js';
import { buildApp } from '../src/index.js';

const T = 1_800_000_000_000, key = 'ab'.repeat(32), nonce = 'cd'.repeat(32);
const url = 'https://monitor.example' + WATCHDOG_PATH;
const health = (patch: Partial<WatchdogHealth> = {}): WatchdogHealth => ({
  schema:WATCHDOG_SCHEMA, nonce, generatedAt:T-100, role:'LEADER', ready:true, paperControl:true,
  protectionAt:T-200, integrityAt:T-1_000, ...patch,
});
const engine = { running:true, role:'LEADER' as const, instanceId:'leader-a', startedAt:T-3_600_000,
  lastTickerAt:T-1_000, lastScanAt:T-1_000, lastMonitorAt:T-1_000, monitorFailing:false };

describe('independent watchdog protocol', () => {
  it('rejects replay, tampering, stale or future evidence and unknown fields', async () => {
    const signed = await signWatchdogHealth(key, health());
    expect(await verifyWatchdogHealth(key,nonce,signed,T)).toEqual(health());
    expect(await verifyWatchdogHealth(key,'ee'.repeat(32),signed,T)).toBeNull();
    expect(await verifyWatchdogHealth(key,nonce,{...signed,health:{...signed.health,ready:false}},T)).toBeNull();
    expect(await verifyWatchdogHealth(key,nonce,{...signed,extra:true},T)).toBeNull();
    for (const h of [
      health({generatedAt:T+1}), health({generatedAt:T-30_001,protectionAt:null,integrityAt:null,ready:false}),
      health({protectionAt:T}), health({role:'STANDBY'}), health({paperControl:false}),
    ]) expect(await verifyWatchdogHealth(key,nonce,await signWatchdogHealth(key,h),T)).toBeNull();
    expect(await authorizeWatchdogRequest(key,nonce,'Bearer '+signed.signature)).toBe(false);
  });
  it('extracts exactly one credential pair from the exact signed GET path, with no alias normalization', async () => {
    const authorization = 'Bearer ' + await watchdogRequestProof(key, nonce);
    const headers = ['Authorization', authorization, 'X-Mia-Watchdog-Nonce', nonce];
    expect(watchdogRequestCredentials('GET', WATCHDOG_PATH, headers)).toEqual({ nonce, authorization });
    for (const path of [WATCHDOG_PATH + '?foo=bar', WATCHDOG_PATH + '?', WATCHDOG_PATH + '/',
      WATCHDOG_PATH.replace('/ops/', '//ops/'), WATCHDOG_PATH.replace('/ops/', '/%6fps/'),
      'https://monitor.example' + WATCHDOG_PATH, undefined]) {
      expect(watchdogRequestCredentials('GET', path, headers)).toBeNull();
    }
    for (const method of ['POST', 'OPTIONS', 'HEAD', 'get']) {
      expect(watchdogRequestCredentials(method, WATCHDOG_PATH, headers)).toBeNull();
    }
    for (const malformed of [
      [...headers, 'authorization', authorization],
      [...headers, WATCHDOG_NONCE_HEADER, nonce],
      ['Authorization', authorization],
      ['Authorization', authorization, WATCHDOG_NONCE_HEADER, nonce + ', ' + nonce],
      [...headers, 'odd-header'],
    ]) expect(watchdogRequestCredentials('GET', WATCHDOG_PATH, malformed)).toBeNull();
  });
  it('authenticates a unique HTTPS challenge and separates sampled SLA breaches from readiness', async () => {
    const seen = new Set<string>();
    const fetcher: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers), n = headers.get(WATCHDOG_NONCE_HEADER)!;
      expect(init?.redirect).toBe('error');
      expect(init?.credentials).toBe('omit');
      expect(await authorizeWatchdogRequest(key,n,headers.get('authorization'))).toBe(true);
      expect(seen.has(n)).toBe(false); seen.add(n);
      return Response.json(await signWatchdogHealth(key,health({nonce:n,protectionAt:T-15_001,integrityAt:T-120_001})));
    };
    for (let i=0;i<2;i++) expect(await pollWatchdog(url,key,fetcher,()=>T)).toMatchObject({
      status:'HEALTHY', tradingAuthority:false, qualificationBreaches:['PROTECTION_15S_UNVERIFIED','INTEGRITY_120S_UNVERIFIED'],
    });
    expect(seen.size).toBe(2);
  });
  it('fails unknown on transport or unverified response and recognizes signed unhealthy evidence', async () => {
    const response = (status:number, ready:boolean): typeof fetch => async (_input,init) => Response.json(
      await signWatchdogHealth(key,health({nonce:new Headers(init?.headers).get(WATCHDOG_NONCE_HEADER)!,ready})),{status});
    expect(await pollWatchdog(url,key,response(503,false),()=>T)).toMatchObject({status:'UNHEALTHY',tradingAuthority:false});
    for (const fetcher of [response(200,false),response(503,true),async()=>Response.json({healthy:true}),
      async()=>Response.json('x'.repeat(5000)),async()=>new Response('not JSON'),async()=>Response.redirect(url),
      async()=>{throw new Error('network unavailable');}])
      expect(await pollWatchdog(url,key,fetcher,()=>T)).toMatchObject({status:'UNKNOWN',tradingAuthority:false});
    const never = vi.fn<typeof fetch>();
    for (const target of [url.replace('https:','http:'),url+'?x=1',url.replace('monitor.example','user:pass@monitor.example'),url+'/other'])
      expect(await pollWatchdog(target,key,never,()=>T)).toMatchObject({reason:'INVALID_CONFIG'});
    expect(never).not.toHaveBeenCalled();
  });
  it('releases untrusted response bodies for errors without parsing them', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 429 });
    expect(await pollWatchdog(url, key, async () => response, () => T))
      .toMatchObject({ status: 'UNKNOWN', reason: 'UNVERIFIED_RESPONSE', tradingAuthority: false });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('canonical watchdog health', () => {
  const wasOffline = config.offline;
  beforeEach(() => {
    freshDb(); config.offline=false;
    vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(T-1_000);
    const fence=acquireOrRenewLease('engine','leader-a',7_200_000,T-2_000)!;
    seedProtectionCheckpoint(fence);
    storeIntegrityResult({ok:true,checks:[]},'runtime',Date.now(),fence);
    updateControl('owner',{mode:'PAPER'});
    vi.setSystemTime(T);
  });
  afterEach(() => {config.offline=wasOffline; vi.useRealTimers(); vi.unstubAllEnvs(); closeDb();});
  it('observes only current-generation PAPER evidence without financial or audit writes', () => {
    const before = [all('SELECT * FROM ledger_entries'),all('SELECT * FROM audit_log'),all('SELECT * FROM orders')];
    expect(observeWatchdogHealth(engine,nonce,T)).toMatchObject({ready:true,paperControl:true,protectionAt:T-1_000,integrityAt:T-1_000});
    expect([all('SELECT * FROM ledger_entries'),all('SELECT * FROM audit_log'),all('SELECT * FROM orders')]).toEqual(before);
    run("UPDATE brainos_lane_checkpoints SET lease_epoch=lease_epoch+1 WHERE lane='protection'");
    expect(observeWatchdogHealth(engine,nonce,T)).toMatchObject({ready:false,protectionAt:null});
    const lease=currentLease('engine')!;
    releaseLease(lease.name,lease.holder,lease.acquired_at,lease.epoch);
    expect(observeWatchdogHealth(engine,nonce,T)).toMatchObject({ready:false,protectionAt:null,integrityAt:null});
    closeDb();
    expect(observeWatchdogHealth(engine,nonce,T).ready).toBe(false);
    expect(isDbOpen()).toBe(false);
  });
  it('requires machine proof on the exact GET route and never grants owner access', async () => {
    config.offline=true;
    vi.stubEnv('MIA_WATCHDOG_KEY','');
    const app=await buildApp();
    try {
      expect((await app.inject({method:'GET',url:WATCHDOG_PATH})).statusCode).toBe(404);
      vi.stubEnv('MIA_WATCHDOG_KEY',key);
      expect((await app.inject({method:'GET',url:WATCHDOG_PATH})).statusCode).toBe(401);
      const headers={authorization:'Bearer '+await watchdogRequestProof(key,nonce),[WATCHDOG_NONCE_HEADER]:nonce};
      const res=await app.inject({method:'GET',url:WATCHDOG_PATH,headers});
      expect(res.statusCode).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await verifyWatchdogHealth(key,nonce,res.json(),T)).toMatchObject({role:'OFFLINE',ready:false});
      expect((await app.inject({method:'GET',url:'/api/orders',headers})).statusCode).toBe(401);
      expect((await app.inject({method:'GET',url:'/api/session/paper-soak',headers})).statusCode).toBe(401);
      expect((await app.inject({method:'HEAD',url:WATCHDOG_PATH,headers})).statusCode).not.toBe(200);
      for (const url of [WATCHDOG_PATH + '?probe=1', WATCHDOG_PATH + '/']) {
        const rejected = await app.inject({ method: 'GET', url, headers });
        expect(rejected.statusCode).toBeGreaterThanOrEqual(400);
        expect(rejected.body).not.toContain('signature');
      }
      for (const duplicate of [
        // Light-my-request's typed Authorization is a string. Wire-level duplicate
        // pairs are exercised above; this also rejects a proxy-combined value.
        { ...headers, authorization: headers.authorization + ', Bearer ignored' },
        { ...headers, [WATCHDOG_NONCE_HEADER]: [nonce, nonce] },
      ]) {
        const rejected = await app.inject({method:'GET',url:WATCHDOG_PATH,headers:duplicate,remoteAddress:'127.0.0.2'});
        expect(rejected.statusCode).toBe(401);
        expect(rejected.body).not.toContain('signature');
      }
    } finally {await app.close();}
  });
});
