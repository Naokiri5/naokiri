import { useEffect, useRef, useState } from 'react';
import { MiaMark } from '../brand';
import type { CoreHandle, CorePalette } from './brainCoreScene';

/** Reads the Atelier tokens so the WebGL core follows the active theme without its own colour constants. */
function paletteFromTheme(): CorePalette {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.theme !== 'light';
  return {
    // Light theme uses the text-safe accent forms so the core keeps contrast on white.
    fast: dark ? v('--mia-fast', '#f48bb8') : v('--mia-fast-ink', '#a3402f'),
    deep: dark ? v('--mia-deep', '#a5d8ff') : v('--mia-deep-ink', '#1f5b85'),
    accent: v('--mia-lavender', '#c4a9ff'),
    line: dark ? v('--mia-edge', '#4b4165') : v('--mia-faint', '#66707b'),
    surface: v('--mia-panel', '#1d1930'),
    dark,
  };
}

/**
 * Lazy host for the BrainOS core. The static mark renders first and stays for no-WebGL, load failure or
 * context loss. three.js is fetched only when the section approaches the viewport.
 */
export function BrainCore({ active, theme, reduced }: { active: number; theme: string; reduced: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<CoreHandle | null>(null);
  const activeRef = useRef(active);
  const [status, setStatus] = useState<'idle' | 'ready' | 'fallback'>('idle');
  activeRef.current = active;

  useEffect(() => { handle.current?.refresh(); }, [active]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let disposed = false;
    const compact = window.matchMedia?.('(max-width: 760px)').matches ?? false;
    const load = () => {
      import('./brainCoreScene').then(({ mountBrainCore }) => {
        if (disposed) return;
        handle.current = mountBrainCore({
          canvas: el, reduced, compact, palette: paletteFromTheme(),
          getActive: () => activeRef.current,
          onReady: () => { if (!disposed) setStatus('ready'); },
          onFail: () => { if (!disposed) setStatus('fallback'); },
        });
      }).catch(() => { if (!disposed) setStatus('fallback'); });
    };
    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io?.disconnect(); load(); } }, { rootMargin: '600px 0px' })
      : null;
    if (io) io.observe(el); else load();
    return () => { disposed = true; io?.disconnect(); handle.current?.dispose(); handle.current = null; setStatus('idle'); };
  }, [theme, reduced]);

  return <div className="atelier-core" data-status={status} data-motion={reduced ? 'off' : 'on'} aria-hidden="true">
    <span className="atelier-core-fallback"><MiaMark size={54} /></span>
    <canvas ref={canvas} className="atelier-core-canvas" />
  </div>;
}
