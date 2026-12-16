interface UsageCounters {
  dispatchedRequests: number;
  tokenReportedResponses: number;
  reportedInputTokens: number;
  reportedOutputTokens: number;
}

const since = Date.now();
const counters = new Map<string, UsageCounters>();

function countsFor(id: string): UsageCounters {
  let counts = counters.get(id);
  if (!counts) {
    counts = { dispatchedRequests: 0, tokenReportedResponses: 0, reportedInputTokens: 0, reportedOutputTokens: 0 };
    counters.set(id, counts);
  }
  return counts;
}

/** Record each dispatch at the transport boundary. Provider billing can differ from MIA's observed usage. */
export function recordProviderDispatch(id: string) {
  countsFor(id).dispatchedRequests++;
}

export function recordProviderModelTokens(id: string, usage: { input: number; output: number }) {
  if (!Number.isSafeInteger(usage.input) || usage.input < 0 ||
      !Number.isSafeInteger(usage.output) || usage.output < 0) return;
  const counts = countsFor(id);
  const inputTotal = counts.reportedInputTokens + usage.input;
  const outputTotal = counts.reportedOutputTokens + usage.output;
  if (!Number.isSafeInteger(inputTotal) || !Number.isSafeInteger(outputTotal)) return;
  counts.reportedInputTokens = inputTotal;
  counts.reportedOutputTokens = outputTotal;
  counts.tokenReportedResponses++;
}

export function providerUsageSnapshot(providerIds: readonly string[]) {
  return {
    scope: 'PROCESS' as const,
    since,
    providers: providerIds.map(id => {
      const counts = counters.get(id);
      return {
        id,
        dispatchedRequests: counts?.dispatchedRequests ?? 0,
        reportedInputTokens: counts?.tokenReportedResponses ? counts.reportedInputTokens : null,
        reportedOutputTokens: counts?.tokenReportedResponses ? counts.reportedOutputTokens : null,
        tokenReportedResponses: counts?.tokenReportedResponses ?? 0,
      };
    }),
  };
}
