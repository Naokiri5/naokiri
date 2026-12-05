import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { PrimaryNav } from './Navigation';
import { MiaWordmark } from './brand';
import './cockpit.css';

/** Shared Atelier presentation. Its callers retain all data, authentication and execution authority. */
export function AtelierFrame({ collapsed, onToggleCollapse, status, actions, children, overlays }: {
  collapsed: boolean;
  onToggleCollapse: () => void;
  status: ReactNode;
  actions: ReactNode;
  children: ReactNode;
  overlays?: ReactNode;
}) {
  return <div className={'shell mia-operator-shell' + (collapsed ? ' collapsed' : '')}>
    <a className="mia-skip-link" href="#mia-main-content">Skip to main content</a>
    <header className="top">
      <Link className="brand" to="/app" aria-label="MIA Autopilot"><MiaWordmark /></Link>
      <div className="mia-top-status">{status}</div>
      <div className="mia-top-actions">{actions}</div>
    </header>
    <PrimaryNav collapsed={collapsed} onToggleCollapse={onToggleCollapse} />
    <main id="mia-main-content" tabIndex={-1}>{children}</main>
    {overlays}
  </div>;
}
