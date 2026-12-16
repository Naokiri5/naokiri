import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDb } from './helpers.js';
import { closeDb, getDb } from '../src/db/db.js';
import { acquireOrRenewLease, LeaseLostError } from '../src/ops/lease.js';
import { BRAINOS_LANES, claimLaneCheckpoint, finishLaneCheckpoint, laneCheckpoint } from '../src/ops/laneCheckpoint.js';
const base = 1_800_000_000_000;
describe('canonical bounded lane checkpoints',()=>{
  beforeEach(()=>{freshDb(false);vi.useFakeTimers();vi.setSystemTime(base);});
  afterEach(()=>{vi.useRealTimers();closeDb();});
  it('persists fenced claims, coalesces duplicates and accepts completion exactly once',()=>{
    const fence=acquireOrRenewLease('engine','leader',1000)!;
    const claim=claimLaneCheckpoint('scan',fence)!;
    expect(claimLaneCheckpoint('scan',fence)).toBeNull();
    expect(laneCheckpoint('scan')).toMatchObject({attempt:1,state:'RUNNING',lease_epoch:fence.epoch});
    vi.setSystemTime(base+10);
    expect(finishLaneCheckpoint(claim,'COMPLETED')).toBe(true);
    expect(finishLaneCheckpoint(claim,'COMPLETED')).toBe(false);
    expect(claimLaneCheckpoint('scan',fence,1)).toBeNull();
    const next=claimLaneCheckpoint('scan',fence)!;
    expect(next.attempt).toBe(2);
    expect(finishLaneCheckpoint(claim,'FAILED')).toBe(false);
    expect(finishLaneCheckpoint(next,'FAILED')).toBe(true);
  });
  it('does not replay ambiguous work on takeover or let the stale owner finish successor work',()=>{
    const old=acquireOrRenewLease('engine','first',1000)!;
    const interrupted=claimLaneCheckpoint('protection',old)!;
    vi.setSystemTime(base+1001);
    const newer=acquireOrRenewLease('engine','second',1000)!;
    const attempt=claimLaneCheckpoint('protection',newer)!;
    expect(laneCheckpoint('protection')).toMatchObject({attempt:2,state:'RUNNING',interrupted_attempts:1,lease_epoch:newer.epoch});
    expect(()=>finishLaneCheckpoint(interrupted,'COMPLETED')).toThrow(LeaseLostError);
    expect(finishLaneCheckpoint(attempt,'COMPLETED')).toBe(true);
    expect(laneCheckpoint('protection')?.interrupted_attempts).toBe(1);
  });
  it('uses the existing engine lease and bounded six-row storage',()=>{
    const wrong=acquireOrRenewLease('research','leader',1000)!;
    expect(()=>claimLaneCheckpoint('scan',wrong)).toThrow(LeaseLostError);
    const fence=acquireOrRenewLease('engine','leader',1000)!;
    for(let i=0;i<10;i++) for(const lane of BRAINOS_LANES) {
      const c=claimLaneCheckpoint(lane,fence)!;
      expect(finishLaneCheckpoint(c,'COMPLETED')).toBe(true);
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM brainos_lane_checkpoints').get()).toEqual({n:6});
  });
});
