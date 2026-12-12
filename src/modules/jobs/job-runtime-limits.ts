import { JOB_NAMES } from "../../shared/constants";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const JOB_RUNTIME_LIMITS_MS: Record<string, number> = {
  [JOB_NAMES.chartCandleEnsureFresh]: 15 * MINUTE_MS,
  [JOB_NAMES.instrumentSync]: 45 * MINUTE_MS,
  [JOB_NAMES.priceRefresh]: 45 * MINUTE_MS,
  [JOB_NAMES.sectorClassificationSync]: 15 * MINUTE_MS,
  [JOB_NAMES.candleBootstrapReconcile]: 10 * MINUTE_MS,
  [JOB_NAMES.indexCandleBackfill]: 2 * HOUR_MS,
  [JOB_NAMES.dailyCandleSync]: 8 * HOUR_MS,
  [JOB_NAMES.marketDataCatchUp]: 8 * HOUR_MS,
  [JOB_NAMES.weeklyStrongBacktestBackfill]: 4 * HOUR_MS,
  [JOB_NAMES.weeklyStrongBacktestHistoricalRebuild]: 4 * HOUR_MS,
  [JOB_NAMES.collectionPrepare]: 2 * HOUR_MS,
};

const DEFAULT_JOB_RUNTIME_LIMIT_MS = 2 * HOUR_MS;

export function getJobRuntimeLimitMs(jobName: string) {
  return JOB_RUNTIME_LIMITS_MS[jobName] ?? DEFAULT_JOB_RUNTIME_LIMIT_MS;
}

// Keeps the runtime timer armed until `run` settles. The `await` is the
// point: `try { return promise } finally { clearTimeout }` runs the finally
// as soon as the promise is returned, which silently disarmed this limit in
// production and let a hung daily sync hold a worker slot for days.
export async function runWithRuntimeLimit<T>(
  limitMs: number,
  run: () => Promise<T>,
  onExceeded: () => void,
): Promise<T> {
  const timer = setTimeout(onExceeded, limitMs);
  timer.unref();
  try {
    return await run();
  } finally {
    clearTimeout(timer);
  }
}
