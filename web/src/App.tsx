import { lazy, Suspense } from 'react';
import { useLocation } from 'react-router-dom';
import Landing from './Landing';
import { WalletAccess } from './privy/WalletAccess';

const ProtectedApp = lazy(() => import('./ProtectedApp'));

export default function App() {
  const { pathname } = useLocation();
  if (pathname === '/') return <Landing />;
  return <Suspense fallback={<WalletAccess title="Connecting to MIA…" role="status" />}>
    <ProtectedApp />
  </Suspense>;
}
