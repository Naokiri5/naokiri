export type DisplayWallet = {
  chain: 'ethereum' | 'solana';
  address: string;
  source: 'embedded' | 'external' | 'smart' | 'unknown';
};

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const EXTERNAL_CONNECTORS = new Set(['injected', 'wallet_connect', 'coinbase_wallet']);
const EXTERNAL_CLIENTS = new Set([
  'metamask', 'phantom', 'brave_wallet', 'rainbow', 'uniswap_wallet_extension',
  'uniswap_extension', 'rabby_wallet', 'bybit_wallet', 'ronin_wallet', 'haha_wallet',
  'crypto.com_wallet_extension', 'crypto.com_onchain', 'binance', 'bitget_wallet',
  'coinbase_wallet', 'coinbase_smart_wallet', 'base_account', 'solflare', 'glow',
  'backpack', 'jupiter', 'mobile_wallet_adapter',
]);

function isSolanaAddress(address: string): boolean {
  if (address.length < 32 || address.length > 44) return false;
  let leadingZeros = 0;
  while (address[leadingZeros] === '1') leadingZeros++;

  let value = 0n;
  for (const character of address) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  const nonzeroBytes = value === 0n ? 0 : Math.ceil(value.toString(16).length / 2);
  return leadingZeros + nonzeroBytes === 32;
}

function walletSource(client: unknown, connector: unknown): DisplayWallet['source'] {
  const embedded = client === 'privy' || client === 'privy-v2';
  const external = (typeof client === 'string' && EXTERNAL_CLIENTS.has(client)) ||
    (typeof connector === 'string' && EXTERNAL_CONNECTORS.has(connector));
  if (embedded) return external ? 'unknown' : 'embedded';
  return external && connector !== 'embedded' ? 'external' : 'unknown';
}

/** Browser SDK metadata for display only. This does not establish wallet ownership or authorization. */
export function displayLinkedWallets(accounts: readonly unknown[]): DisplayWallet[] {
  const wallets = new Map<string, DisplayWallet>();
  for (const account of accounts) {
    if (typeof account !== 'object' || account === null || Array.isArray(account)) continue;
    const { type, chainType, address, walletClientType, connectorType } = account as Record<string, unknown>;
    if ((type !== 'wallet' && type !== 'smart_wallet') || typeof address !== 'string') continue;

    // The SDK's EVM smart wallet record carries an address but can omit chainType.
    const chain = type === 'smart_wallet' && chainType === undefined ? 'ethereum' : chainType;
    if (chain !== 'ethereum' && chain !== 'solana') continue;
    if (type === 'smart_wallet' && chain !== 'ethereum') continue;
    const valid = chain === 'ethereum'
      ? address.length === 42 && /^0x[0-9a-f]{40}$/i.test(address)
      : isSolanaAddress(address);
    if (!valid) continue;

    const key = `${chain}:${chain === 'ethereum' ? address.toLowerCase() : address}`;
    const source = type === 'smart_wallet' ? 'smart' : walletSource(walletClientType, connectorType);
    const existing = wallets.get(key);
    if (!existing) wallets.set(key, { chain, address, source });
    else if (existing.source !== source) wallets.set(key, { ...existing, source: 'unknown' });
  }
  return [...wallets.values()];
}
