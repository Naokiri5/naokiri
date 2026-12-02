import { useEffect, useRef, useState } from 'react';
import type { JoeState } from './JoeStateMapper';
import { JoeStudio, type MonitorId } from './studio';
import { JoeFallback } from './JoeFallback';
import { createRenderLifecycle } from './renderLifecycle';

/**
 * WebGL canvas for Trader Joe's studio. Loaded lazily (its own chunk with three.js), so the rest of MIA never waits
 * on 3D. The render loop runs only while the canvas is on screen and the tab is visible; with reduced motion it
 * draws a single still frame per state change instead of animating. Any WebGL failure falls back to static art.
 */
export default function TraderJoeScene({ state, reducedMotion, onMonitor }: {
  state: JoeState;
  reducedMotion: boolean;
  onMonitor: (monitor: MonitorId) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const studio = useRef<JoeStudio | null>(null);
  const [failed, setFailed] = useState(false);
  const stateRef = useRef(state); stateRef.current = state;
  const motionRef = useRef(reducedMotion); motionRef.current = reducedMotion;
  /** Redraw now and resume the loop if it may run; replaced by the mounted studio. */
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    const target = canvas.current; if (!target) return;
    const el = target;
    let s: JoeStudio;
    try { s = new JoeStudio(el); } catch { setFailed(true); return; }
    studio.current = s;
    let width = 0, height = 0;
    let closed = false;
    const main = el.closest('main');
    // Observer-less environments still suspend work when the canvas leaves the viewport.
    const intersects = () => {
      const rect = el.getBoundingClientRect();
      const root = main?.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0
        && rect.bottom > Math.max(0, root?.top ?? 0) && rect.top < Math.min(window.innerHeight, root?.bottom ?? window.innerHeight)
        && rect.right > Math.max(0, root?.left ?? 0) && rect.left < Math.min(window.innerWidth, root?.right ?? window.innerWidth);
    };
    const observesIntersection = typeof IntersectionObserver === 'function';
    const lifecycle = createRenderLifecycle({
      initial: { visible: document.visibilityState === 'visible', onScreen: !observesIntersection && intersects(), reducedMotion: motionRef.current },
      requestFrame: cb => requestAnimationFrame(cb),
      cancelFrame: id => cancelAnimationFrame(id),
      draw: (time, animate) => {
        const w = el.clientWidth, h = el.clientHeight;
        if (w <= 0 || h <= 0) return;
        if (w !== width || h !== height) { s.resize(w, h); width = w; height = h; }
        s.setState(stateRef.current, time);
        s.render(time / 1000, animate);
      },
      onError: () => { cleanup(); setFailed(true); },
    });
    const checkIntersection = () => lifecycle.update({ onScreen: intersects() });
    const resized = () => { if (!observesIntersection) checkIntersection(); lifecycle.invalidate(); };
    const sizer = typeof ResizeObserver === 'function' ? new ResizeObserver(resized) : null;
    sizer?.observe(el);
    const seen = observesIntersection ? new IntersectionObserver(entries => {
      const entry = entries.find(item => item.target === el);
      if (entry) lifecycle.update({ onScreen: entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0 });
    }) : null;
    seen?.observe(el);
    if (!seen) {
      main?.addEventListener('scroll', checkIntersection, { passive: true });
      window.addEventListener('scroll', checkIntersection, { passive: true });
    }
    window.addEventListener('resize', resized);
    const vis = () => lifecycle.update({ visible: document.visibilityState === 'visible' });
    document.addEventListener('visibilitychange', vis);
    const lost = (event: Event) => { event.preventDefault(); cleanup(); setFailed(true); };
    el.addEventListener('webglcontextlost', lost);
    kick.current = () => {
      lifecycle.update({ reducedMotion: motionRef.current });
      lifecycle.invalidate();
    };
    function cleanup() {
      if (closed) return;
      closed = true;
      lifecycle.dispose();
      sizer?.disconnect(); seen?.disconnect();
      main?.removeEventListener('scroll', checkIntersection);
      window.removeEventListener('scroll', checkIntersection);
      window.removeEventListener('resize', resized);
      document.removeEventListener('visibilitychange', vis);
      el.removeEventListener('webglcontextlost', lost);
      kick.current = () => {};
      studio.current = null;
      s.dispose();
    }
    return cleanup;
  }, []);

  // A state or motion-preference change redraws once (reduced motion) or resumes the loop.
  useEffect(() => { kick.current(); }, [state, reducedMotion]);

  if (failed) return <JoeFallback caption="3D view unavailable on this device." />;
  return <canvas ref={canvas} className="mia-joe-canvas" aria-hidden="true"
    onClick={(event) => {
      const s = studio.current; if (!s) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const hit = s.pick(((event.clientX - r.left) / r.width) * 2 - 1, -((event.clientY - r.top) / r.height) * 2 + 1);
      if (hit) onMonitor(hit);
    }} />;
}
