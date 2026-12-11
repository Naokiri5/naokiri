import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useWorkspacePreferences } from '../workspacePreferences';

export type SectionLink = { id: string; label: string };
const stickyOffset = (nav: HTMLElement | null) => nav && getComputedStyle(nav).position === 'sticky' ? nav.offsetHeight : 0;

/** Scroll-spy uses the actual scroll root and DOM order, without changing URL or route state. */
export function currentSection(sections: readonly { id: string; top: number }[], line: number, atEnd: boolean, preferred?: string): string | undefined {
  const selected = sections.find(section => section.id === preferred);
  if (atEnd) return selected && selected.top >= line - 2 ? selected.id : sections.at(-1)?.id;
  const passed = sections.filter(section => section.top <= line);
  if (!passed.length) return sections[0]?.id;
  const top = Math.max(...passed.map(section => section.top));
  const tied = passed.filter(section => Math.abs(section.top - top) < 1);
  return tied.find(section => section.id === preferred)?.id ?? tied[0]?.id;
}

export function SectionIndex({ sections, label }: { sections: readonly SectionLink[]; label: string }) {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(sections[0]?.id ?? '');
  const { reducedMotion } = useWorkspacePreferences();
  const { hash } = useLocation();
  useEffect(() => {
    const main = nav.current?.closest('main');
    if (!main) return;
    let frame: number | undefined;
    const targets = () => sections.flatMap(({ id }) => {
      const el = document.getElementById(id);
      return el && main.contains(el) ? [el] : [];
    });
    const refresh = () => {
      frame = undefined;
      const line = main.getBoundingClientRect().top + stickyOffset(nav.current) + 18;
      const distance = main.scrollHeight - main.clientHeight;
      const next = currentSection(targets().map(el => ({ id: el.id, top: el.getBoundingClientRect().top })), line,
        distance > 2 && main.scrollTop >= distance - 2, document.activeElement?.id);
      if (next) setActive(next);
    };
    const schedule = () => { if (frame === undefined) frame = requestAnimationFrame(refresh); };
    main.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(main);
    if (nav.current) observer?.observe(nav.current);
    if (nav.current?.parentElement) observer?.observe(nav.current.parentElement);
    for (const el of targets()) observer?.observe(el);
    schedule();
    return () => {
      main.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [sections]);

  const jump = useCallback((id: string, behavior: ScrollBehavior) => {
    const main = nav.current?.closest('main');
    const el = document.getElementById(id);
    if (!el || !main?.contains(el)) return;
    setActive(id);
    el.focus({ preventScroll: true });
    main.scrollTo({ top: Math.max(0, main.scrollTop + el.getBoundingClientRect().top - main.getBoundingClientRect().top - stickyOffset(nav.current) - 16), behavior });
  }, []);
  useEffect(() => {
    const id = hash.slice(1);
    if (sections.some(section => section.id === id)) jump(id, 'instant');
  }, [hash, jump, sections]);
  const behavior = reducedMotion ? 'instant' : 'smooth';
  return <nav ref={nav} className="mia-section-index" aria-label={label}>
    <span className="mia-section-index-label">On this page</span>
    <div className="mia-section-index-links">{sections.map(({ id, label }) =>
      <button key={id} type="button" aria-current={active === id ? 'location' : undefined} onClick={() => jump(id, behavior)}>{label}</button>)}</div>
    <select className="mia-section-index-select" aria-label={label + ' section'} value={active} onChange={e => jump(e.target.value, behavior)}>
      {sections.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>
  </nav>;
}
