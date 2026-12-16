import { describe, expect, it, vi } from 'vitest';
import { createRenderLifecycle } from './renderLifecycle';

function setup(initial = { visible: true, onScreen: true, reducedMotion: false }, draw = vi.fn<(time: number, animate: boolean) => void>()) {
  let next = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  const requestFrame = vi.fn((cb: FrameRequestCallback) => { callbacks.set(next, cb); return next++; });
  const cancelFrame = vi.fn((id: number) => { callbacks.delete(id); });
  const onError = vi.fn();
  const lifecycle = createRenderLifecycle({ initial, requestFrame, cancelFrame, draw, onError });
  function step(time = 100) {
    const batch = [...callbacks];
    callbacks.clear();
    for (const [,cb] of batch) cb(time);
  }
  return { lifecycle, callbacks, draw, requestFrame, cancelFrame, onError, step };
}

describe('Trader Joe render lifecycle', () => {
  it('keeps one active frame while visible and on-screen, even on repeated invalidation', () => {
    const s = setup();
    for (let i = 0; i < 20; i++) s.lifecycle.invalidate();
    expect(s.callbacks.size).toBe(1);
    s.step();
    expect(s.draw).toHaveBeenCalledExactlyOnceWith(100, true);
    expect(s.callbacks.size).toBe(1);
  });
  it.each([{ visible: false }, { onScreen: false }])('cancels a frame when suspended: %j', patch => {
    const s = setup();
    const stale = s.callbacks.get(0)!;
    s.lifecycle.update(patch);
    expect(s.cancelFrame).toHaveBeenCalledWith(0);
    s.lifecycle.invalidate();
    stale(10);
    s.step();
    expect(s.draw).not.toHaveBeenCalled();
    s.lifecycle.update({ visible: true, onScreen: true });
    s.step();
    expect(s.draw).toHaveBeenCalledExactlyOnceWith(100, true);
  });
  it('does not request an initial frame while hidden', () => {
    const s = setup({ visible: false, onScreen: true, reducedMotion: false });
    expect(s.requestFrame).not.toHaveBeenCalled();
    s.lifecycle.invalidate();
    expect(s.requestFrame).not.toHaveBeenCalled();
  });
  it('renders one still frame for reduced-motion changes, and cancels the old animation', () => {
    const s = setup();
    s.lifecycle.update({ reducedMotion: true });
    expect(s.cancelFrame).toHaveBeenCalledWith(0);
    s.step();
    expect(s.draw).toHaveBeenCalledExactlyOnceWith(100, false);
    expect(s.callbacks.size).toBe(0);
    s.lifecycle.invalidate();
    s.lifecycle.invalidate();
    expect(s.callbacks.size).toBe(1);
    s.step(200);
    expect(s.draw).toHaveBeenLastCalledWith(200, false);
    expect(s.callbacks.size).toBe(0);
    s.lifecycle.update({ reducedMotion: false });
    s.step(300);
    expect(s.draw).toHaveBeenLastCalledWith(300, true);
    expect(s.callbacks.size).toBe(1);
  });
  it('catches up one still frame after hidden state changes', () => {
    const s = setup({ visible: true, onScreen: true, reducedMotion: true });
    s.step();
    s.lifecycle.update({ onScreen: false });
    s.lifecycle.invalidate(); s.lifecycle.invalidate();
    s.step();
    expect(s.draw).toHaveBeenCalledTimes(1);
    s.lifecycle.update({ onScreen: true });
    s.step(200);
    expect(s.draw).toHaveBeenLastCalledWith(200, false);
    expect(s.draw).toHaveBeenCalledTimes(2);
    expect(s.callbacks.size).toBe(0);
  });
  it('disposes idempotently and rejects any late callbacks or invalidations', () => {
    const s = setup();
    const stale = s.callbacks.get(0)!;
    s.lifecycle.dispose();
    s.lifecycle.dispose();
    s.lifecycle.invalidate();
    s.lifecycle.update({ reducedMotion: true });
    stale(50);
    expect(s.callbacks.size).toBe(0);
    expect(s.cancelFrame).toHaveBeenCalledTimes(1);
    expect(s.draw).not.toHaveBeenCalled();
  });
  it('stops rendering after a draw error and signals fallback once', () => {
    const s = setup(undefined, vi.fn(() => { throw new Error('WebGL draw failed'); }));
    s.step();
    s.lifecycle.invalidate();
    s.lifecycle.update({ reducedMotion: true });
    s.step();
    expect(s.onError).toHaveBeenCalledTimes(1);
    expect(s.callbacks.size).toBe(0);
  });
});
