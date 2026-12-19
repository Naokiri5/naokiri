import { handleMarketDex } from '../../server/src/research/marketData.js';

// Owner-session-only public DexScreener / pump.fun pairs (read only). No trading authority.
export default {
  async fetch(request: Request) {
    return handleMarketDex(request);
  },
};
