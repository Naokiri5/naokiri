import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon, MiaWordmark, type IconName } from './brand';
import { useMiaTheme } from './theme';
import { AtelierStory, type IntelligenceMode } from './AtelierStory';
import miaImage from './assets/mia-companion.webp';
import './landing.css';

const navigation = [
  { label: 'The Atelier', target: 'philosophy' },
  { label: 'Intelligence', target: 'engine' },
  { label: 'Trader Joe', target: 'joe' },
  { label: 'Safety', target: 'guardian' },
];

const highlights: { label: string; detail: string; icon: IconName; target: string; mode?: IntelligenceMode }[] = [
  { label: 'FAST Intelligence', detail: 'Market discovery', icon: 'bolt', target: 'engine', mode: 'fast' },
  { label: 'DEEP Intelligence', detail: 'Strategy research', icon: 'layers', target: 'engine', mode: 'deep' },
  { label: 'Guardian', detail: 'Live execution remains locked', icon: 'shield', target: 'guardian' },
];

function HeroArt({ mode, setMode }: { mode: IntelligenceMode; setMode: (mode: IntelligenceMode) => void }) {
  return <div className="atelier-hero-art" data-mode={mode} aria-label="MIA character and intelligence modes">
    <div className="atelier-hero-shadow" aria-hidden="true" />
    <div className="atelier-hero-companion">
      <img className="atelier-hero-mia" src={miaImage} alt="MIA, a hovering pearl and lavender robot with a luminous lime visor" width="1080" height="1080" fetchPriority="high" />
    </div>
    <div className="atelier-hero-modes" role="group" aria-label="Preview intelligence modes">
      <button type="button" className="atelier-holo holo-fast" aria-label="Preview FAST" aria-pressed={mode === 'fast'} onClick={() => setMode('fast')}>
        <span className="atelier-icon-tile"><Icon name="bolt" size={20} /></span>
        <span><strong>FAST</strong><small>Discovery radar</small></span>
      </button>
      <button type="button" className="atelier-holo holo-deep" aria-label="Preview DEEP" aria-pressed={mode === 'deep'} onClick={() => setMode('deep')}>
        <span className="atelier-icon-tile"><Icon name="layers" size={20} /></span>
        <span><strong>DEEP</strong><small>Strategy architect</small></span>
      </button>
    </div>
  </div>;
}

export default function Landing({ memberAccess = false }: { memberAccess?: boolean }) {
  const [mode, setMode] = useState<IntelligenceMode>('fast');
  const [menu, setMenu] = useState(false);
  const [theme, toggleTheme] = useMiaTheme();
  const [motionOff, setMotionOff] = useState(() => {
    try { return localStorage.getItem('mia-atelier-motion') === 'off'; }
    catch { return false; }
  });
  const toggleMotion = () => {
    try { localStorage.setItem('mia-atelier-motion', motionOff ? 'on' : 'off'); } catch { /* Storage can be unavailable. */ }
    setMotionOff(!motionOff);
  };
  const menuButton = useRef<HTMLButtonElement>(null);
  const systemReduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const reduceMotion = motionOff || systemReduced;

  useEffect(() => {
    if (!menu) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenu(false);
      menuButton.current?.focus();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [menu]);

  return <div className="atelier" id="top" data-motion={motionOff ? 'off' : 'on'}>
    <a className="atelier-skip" href="#atelier-main">Skip to content</a>
    <header className="atelier-header">
      <div className="atelier-container atelier-header-row">
        <a href="#top" className="atelier-home" aria-label="MIA home"><MiaWordmark /></a>
        <nav className="atelier-nav" aria-label="Landing navigation">
          {navigation.map(({ label, target }) => <a key={target} href={'#' + target}>{label}</a>)}
        </nav>
        <div className="atelier-header-actions">
          <button className="atelier-icon-button" type="button" aria-label={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'} onClick={toggleTheme}>
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={17} />
          </button>
          <Link className="atelier-button atelier-button-outline atelier-header-cta" to="/autopilot">Enter MIA <Icon name="arrow-up-right" size={15} /></Link>
          <button className="atelier-icon-button atelier-menu-toggle" type="button" ref={menuButton} aria-label={menu ? 'Close menu' : 'Open menu'}
            aria-expanded={menu} aria-controls="atelier-mobile-nav" onClick={() => setMenu(!menu)}><Icon name={menu ? 'close' : 'menu'} size={20} /></button>
        </div>
        <nav id="atelier-mobile-nav" className="atelier-mobile-nav" aria-label="Mobile landing navigation" hidden={!menu}>
          {navigation.map(({ label, target }) => <a key={target} href={'#' + target} onClick={() => setMenu(false)}>{label}</a>)}
          <Link to="/autopilot" onClick={() => setMenu(false)}>Enter MIA <Icon name="arrow-up-right" size={16} /></Link>
          {memberAccess && <Link to="/account" onClick={() => setMenu(false)}>Member sign-in <Icon name="arrow-up-right" size={16} /></Link>}
        </nav>
      </div>
    </header>

    <main id="atelier-main">
      <section className="atelier-masthead" aria-labelledby="atelier-hero-heading" data-mode={mode}>
        <div className="atelier-container atelier-hero">
          <div className="atelier-hero-copy">
            <h1 id="atelier-hero-heading"><span>Trading reimagined</span>{' '}<em>for the age of intelligence</em></h1>
            <p>MIA watches crypto markets, tests strategy ideas on paper and records why every trade was taken or refused.
              FAST looks for early signals. DEEP checks the structure behind them.</p>
            <div className="atelier-actions">
              <Link className="atelier-button atelier-button-primary" to="/autopilot">Enter MIA <Icon name="arrow-up-right" size={18} /></Link>
              <a className="atelier-button atelier-button-outline" href="#engine">Explore Intelligence <Icon name="arrow-down" size={16} /></a>
            </div>
          </div>
          <HeroArt mode={mode} setMode={setMode} />
        </div>
        <div className="atelier-highlights">
          <div className="atelier-container atelier-highlights-row">
            {highlights.map(({ label, detail, icon, target, mode: highlightMode }) =>
              <a key={label} href={'#' + target} data-tone={highlightMode ?? 'guardian'} onClick={() => highlightMode && setMode(highlightMode)}>
                <span className="atelier-icon-tile"><Icon name={icon} size={20} /></span>
                <span><strong>{label}</strong><small>{detail}</small></span>
                <Icon name="chevron" size={16} />
              </a>)}
          </div>
        </div>
      </section>

      <AtelierStory mode={mode} setMode={setMode} theme={theme} reduced={reduceMotion} />
    </main>

    <footer className="atelier-footer">
      <div className="atelier-container atelier-footer-row">
        <a href="#top" className="atelier-home" aria-label="MIA home"><MiaWordmark primary /></a>
        <p>Discover faster. Think deeper. Execute with discipline.</p>
        <div className="atelier-footer-actions">
          {memberAccess && <Link to="/account">Member sign-in</Link>}
          <button type="button" className="atelier-button atelier-button-outline" aria-pressed={motionOff} onClick={toggleMotion}>Reduce motion</button>
          <a href="#top" className="atelier-button atelier-button-outline">Back to top <Icon name="arrow-up-right" size={15} /></a>
        </div>
      </div>
    </footer>
  </div>;
}
