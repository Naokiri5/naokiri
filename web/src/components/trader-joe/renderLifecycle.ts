type RenderState = { visible: boolean; onScreen: boolean; reducedMotion: boolean };

type RenderOptions = {
  initial: RenderState;
  requestFrame: (callback: FrameRequestCallback) => number;
  cancelFrame: (id: number) => void;
  draw: (timeMs: number, animate: boolean) => void;
  onError: () => void;
};

/**
 * One animation frame at most. Changes remain dirty while suspended so a static
 * reduced-motion canvas catches up when it becomes visible again.
 */
export function createRenderLifecycle({ initial, requestFrame, cancelFrame, draw, onError }: RenderOptions) {
  let state = { ...initial };
  let disposed = false;
  let dirty = true;
  let pending: { id: number } | undefined;
  const canDraw = () => !disposed && state.visible && state.onScreen;
  function stop() {
    if (!pending) return;
    const frame = pending;
    pending = undefined;
    cancelFrame(frame.id);
  }
  function dispose() {
    disposed = true;
    stop();
  }
  function schedule() {
    if (!canDraw()) { stop(); return; }
    if (pending || (state.reducedMotion && !dirty)) return;
    const frame = { id: 0 };
    pending = frame;
    frame.id = requestFrame(time => {
      // A canceled/stale callback can never draw or replace a newer frame.
      if (pending !== frame) return;
      pending = undefined;
      if (!canDraw()) return;
      if (state.reducedMotion && !dirty) return;
      dirty = false;
      try { draw(time, !state.reducedMotion); }
      catch { dispose(); onError(); return; }
      schedule();
    });
  }
  function update(patch: Partial<RenderState>) {
    if (disposed) return;
    const next = { ...state, ...patch };
    if (next.visible === state.visible && next.onScreen === state.onScreen && next.reducedMotion === state.reducedMotion) return;
    if (next.reducedMotion !== state.reducedMotion) stop();
    state = next;
    dirty = true;
    schedule();
  }
  function invalidate() {
    if (disposed) return;
    dirty = true;
    schedule();
  }
  schedule();
  return { update, invalidate, dispose };
}
