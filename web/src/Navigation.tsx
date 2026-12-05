import { Link, NavLink, useLocation } from 'react-router-dom';
import { ALL_PAGES, NAV_GROUPS, groupForPath, type NavPage } from './nav';
import { Icon, type IconName } from './brand';

const sectionIcons: Record<string, IconName> = { autopilot: 'compass', 'trader-joe': 'message', 'smart-portfolio': 'pie', settings: 'settings' };

export function PrimaryNav({ collapsed = false, onToggleCollapse }: { collapsed?: boolean; onToggleCollapse?: () => void }) {
  const current = groupForPath(useLocation().pathname);
  return <nav className="mia-primary-nav" aria-label="Main">
    {NAV_GROUPS.map((group) => <Link key={group.id} to={group.pages[0].to}
      title={collapsed ? group.label : undefined}
      className={current?.id === group.id ? 'active' : undefined}
      aria-current={current?.id === group.id ? 'page' : undefined}>
      <Icon name={sectionIcons[group.id] ?? 'compass'} size={17} />
      <span className="mia-nav-label">{group.label}</span>
    </Link>)}
    {onToggleCollapse && <button type="button" className="ghost mia-rail-toggle" onClick={onToggleCollapse}
      aria-pressed={collapsed} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
      <Icon name="sidebar" size={16} />
      <span className="mia-nav-label">Collapse</span>
    </button>}
  </nav>;
}
/**
 * Secondary tools remain directly accessible without cluttering the four
 * top-level destinations. Derived from the existing page catalogue: no
 * duplicate screen registrations or hidden workspaces.
 */
export function GroupTabs({ pages = ALL_PAGES }: { pages?: readonly NavPage[] } = {}) {
  const loc = useLocation();
  const group = groupForPath(loc.pathname);
  if (!group) return null;
  const tools = pages.filter((page) =>
    !group.pages.some((primary) => primary.to === page.to) &&
    groupForPath(page.to)?.id === group.id,
  );
  if (!tools.length) return null;
  return <details className="section-tools">
    <summary>{group.label} tools</summary>
    <nav className="section-tool-links" aria-label={`${group.label} tools`}>
      {tools.map((page) => <NavLink key={page.to} to={page.to} title={page.desc}>{page.label}</NavLink>)}
    </nav>
  </details>;
}
