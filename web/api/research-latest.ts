import { handleResearchLatest } from '../../server/src/research/handlers.js';

// Owner-session-only read of the latest research snapshot. Evidence only; no trading authority.
export default {
  async fetch(request: Request) {
    return handleResearchLatest(request);
  },
};
