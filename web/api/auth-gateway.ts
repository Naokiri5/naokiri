import { handlePrivyWalletPreview } from '../../server/src/security/privyWalletPreview.js';
import { RUNTIME_GATE_HEADERS, RUNTIME_GATE_STATUS, runtimeGateBody } from './runtime-gate.mjs';

export default {
  async fetch(request: Request) {
    return (await handlePrivyWalletPreview(request)) ?? Response.json(runtimeGateBody(), {
      status: RUNTIME_GATE_STATUS,
      headers: RUNTIME_GATE_HEADERS,
    });
  },
};
