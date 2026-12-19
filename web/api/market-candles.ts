import { handleMarketCandles } from '../../server/src/research/marketData.js';

// Owner-session-only public candles (Binance spot, read only). No trading authority.
export default {
  async fetch(request: Request) {
    return handleMarketCandles(request);
  },
};
