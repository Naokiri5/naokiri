import { describe, expect, it } from 'vitest';
import { displayLinkedWallets } from './linkedWallets';

const evm = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const otherEvm = '0x0000000000000000000000000000000000000001';
const solana = 'So11111111111111111111111111111111111111112';
const otherSolana = 'so11111111111111111111111111111111111111112';

describe('displayLinkedWallets', () => {
  it('classifies known Privy wallet metadata and SDK smart wallet accounts', () => {
    expect(displayLinkedWallets([
      { type: 'wallet', chainType: 'ethereum', address: evm, walletClientType: 'privy-v2' },
      { type: 'wallet', chainType: 'solana', address: solana, walletClientType: 'privy' },
      { type: 'wallet', chainType: 'solana', address: otherSolana, connectorType: 'wallet_connect' },
      { type: 'smart_wallet', address: otherEvm, smartWalletType: 'kernel' },
    ])).toEqual([
      { chain: 'ethereum', address: evm, source: 'embedded' },
      { chain: 'solana', address: solana, source: 'embedded' },
      { chain: 'solana', address: otherSolana, source: 'external' },
      { chain: 'ethereum', address: otherEvm, source: 'smart' },
    ]);
  });

  it('retains public addresses without claiming a source for unknown or conflicting metadata', () => {
    expect(displayLinkedWallets([
      { type: 'wallet', chainType: 'ethereum', address: evm, walletClientType: 'other-provider', connectorType: 'embedded' },
      { type: 'wallet', chainType: 'ethereum', address: otherEvm, walletClientType: 'privy', connectorType: 'injected' },
      { type: 'wallet', chainType: 'solana', address: solana, id: 'provider-id', delegated: true, walletClientType: 'phantom' },
      { type: 'wallet', chainType: 'solana', address: otherSolana },
    ])).toEqual([
      { chain: 'ethereum', address: evm, source: 'unknown' },
      { chain: 'ethereum', address: otherEvm, source: 'unknown' },
      { chain: 'solana', address: solana, source: 'external' },
      { chain: 'solana', address: otherSolana, source: 'unknown' },
    ]);
  });

  it('deduplicates EVM case variants while preserving presentation and detecting inconsistent sources', () => {
    expect(displayLinkedWallets([
      { type: 'wallet', chainType: 'ethereum', address: evm, walletClientType: 'privy' },
      { type: 'wallet', chainType: 'ethereum', address: evm.toLowerCase(), walletClientType: 'privy-v2' },
    ])).toEqual([{ chain: 'ethereum', address: evm, source: 'embedded' }]);

    expect(displayLinkedWallets([
      { type: 'wallet', chainType: 'ethereum', address: evm, walletClientType: 'privy' },
      { type: 'wallet', chainType: 'ethereum', address: evm.toLowerCase(), walletClientType: 'metamask' },
      { type: 'wallet', chainType: 'ethereum', address: evm, walletClientType: 'privy' },
    ])).toEqual([{ chain: 'ethereum', address: evm, source: 'unknown' }]);
  });

  it('filters unsupported chains, nonwallet records, and addresses with invalid syntax or size', () => {
    expect(displayLinkedWallets([
      null,
      9,
      { type: 'email', chainType: 'ethereum', address: evm },
      { type: 'wallet', chainType: 'base', address: evm },
      { type: 'wallet', address: evm },
      { type: 'smart_wallet', chainType: 'solana', address: solana },
      { type: 'wallet', chainType: 'ethereum', address: evm.slice(0, -1) },
      { type: 'wallet', chainType: 'ethereum', address: evm.replace('BeAed', 'BeGed') },
      { type: 'wallet', chainType: 'ethereum', address: `${evm}\n` },
      { type: 'wallet', chainType: 'solana', address: 'z'.repeat(32) },
      { type: 'wallet', chainType: 'solana', address: 'z'.repeat(44) },
      { type: 'wallet', chainType: 'solana', address: solana.replace('o', 'O') },
      { type: 'wallet', chainType: 'solana', address: '1'.repeat(32) },
    ])).toEqual([{ chain: 'solana', address: '1'.repeat(32), source: 'unknown' }]);
  });
});
