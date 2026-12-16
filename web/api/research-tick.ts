import { handleResearchTick } from '../../server/src/research/handlers.js';

// Called by the Vercel Schedule in web/vercel.json. Does nothing unless the production secret and store are configured.
export default {
  async fetch(request: Request) {
    return handleResearchTick(request);
  },
};
