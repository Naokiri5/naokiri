import type { ReactNode } from 'react';

export function WalletAccess({ title, role, children }: {
  title: string;
  role?: 'alert' | 'status';
  children?: ReactNode;
}) {
  return <main className="mia-wallet-login mia-wallet-standalone">
    <section className="mia-wallet-card" aria-labelledby="mia-wallet-heading" role={role}>
      <a className="mia-wallet-mark" href="/" aria-label="MIA home">M</a>
      <div className="mia-wallet-eyebrow">MIA · Secure access</div>
      {role === 'status' ? <span id="mia-wallet-heading">{title}</span> : <h1 id="mia-wallet-heading">{title}</h1>}
      {children}
    </section>
  </main>;
}
