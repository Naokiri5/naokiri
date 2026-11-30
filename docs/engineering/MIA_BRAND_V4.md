# MIA AI V4.0 — Unified Brand Identity

The approved forward-facing bear emblem was traced from the owner-supplied V4.0 reference (binary silhouette IoU `0.99559`). The original custom `MIA AI` wordmark and badge were extracted from the approved lockup without retypesetting; `wordmark-black.png` and `logo-compact-black.png` retain exact source RGBA pixels in the wordmark region. SVG signatures embed that original wordmark artwork alongside the traced vector bear emblem, with dedicated black and white variants for Daylight (`light`) and Midnight (`dark`) appearance modes.

## Asset inventory (`web/public/brand/v4/`)

- **Primary signature with slogan** (`Trading reimagined for the age of intelligence`): `logo-primary-black.svg`, `logo-primary-black.png`, `logo-primary-white.svg`, `logo-primary-white.png`
- **Compact horizontal logo**: `logo-compact-black.svg`, `logo-compact-black.png`, `logo-compact-white.svg`, `logo-compact-white.png`
- **Standalone bear emblem**: `emblem-black.svg`, `emblem-black.png`, `emblem-white.svg`, `emblem-white.png`
- **Original custom wordmark**: `wordmark-black.png`, `wordmark-white.png`
- **Browser favicons & icons**: `favicon.svg`, `favicon.ico`, `favicon.png`, `apple-touch-icon.png` (`180×180`), `app-icons/icon-192.png` (`192×192`), `app-icons/icon-512.png` (`512×512`), `manifest.webmanifest`
- **Social-sharing artwork**: `social.png` (`1200×630`)

## Website integration

- **Shared `MiaMark` / `MiaWordmark` (`web/src/brand.tsx`)**: Reads `useMiaTheme()` to serve the genuine `-black` V4 assets in Daylight (`light`) mode and `-white` V4 assets in Midnight (`dark`) mode without CSS `filter: invert(1)`, preserving original black wordmark pixel values.
- **Desktop, mobile & collapsed sidebar branding (`ProtectedApp.tsx`, `Navigation.tsx`, `cockpit.css`)**: Full V4 bear + wordmark lockup in expanded navigation; standalone V4 bear emblem when the desktop sidebar rail is collapsed (`sidebarCollapsed` local display preference).
- **Landing & authentication (`Landing.tsx`, `AtelierStory.tsx`, `AccessScreen.tsx`)**: Header V4 lockup, animated intelligence spheres around `MiaMark` (honoring reduced-motion settings), and the primary V4 signature with slogan in the landing footer and authentication screen.
- **Preserved assets & boundaries**: Trader Joe's character/3D studio, `mia-companion.webp` illustration, Autopilot session controls, BrainOS/FAST/DEEP pipelines, Privy authentication, and PAPER/LIVE safety locks remain untouched. Legacy `/mia.svg` stays in place for rollback.