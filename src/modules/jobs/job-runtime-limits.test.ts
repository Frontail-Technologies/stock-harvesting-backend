import { afterEach, describe, expect, it, vi } from "vitest";

import { JOB_NAMES } from "../../shared/constants";
import { getJobRuntimeLimitMs, runWithRuntimeLimit } from "./job-runtime-limits";

describe("runWithRuntimeLimit", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays armed while the job promise is still pending", async () => {
    vi.useFakeTimers();
    const onExceeded = vi.fn();
    // Never settles, like the daily sync stuck on a refused GDF connect.
    void runWithRuntimeLimit(1_000, () => new Promise<never>(() => undefined), onExceeded);

    await vi.advanceTimersByTimeAsync(999);
    expect(onExceeded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onExceeded).toHaveBeenCalledTimes(1);
  });

  it("disarms once the job settles", async () => {
    vi.useFakeTimers();
    const onExceeded = vi.fn();

    await expect(runWithRuntimeLimit(1_000, async () => "done", onExceeded)).resolves.toBe("done");
    await expect(
      runWithRuntimeLimit(1_000, async () => { throw new Error("boom"); }, onExceeded),
    ).rejects.toThrow("boom");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onExceeded).not.toHaveBeenCalled();
  });
});

describe("getJobRuntimeLimitMs", () => {
  it("bounds interactive chart repair jobs well below bulk sync jobs", () => {
    expect(getJobRuntimeLimitMs(JOB_NAMES.chartCandleEnsureFresh)).toBe(15 * 60_000);
    expect(getJobRuntimeLimitMs(JOB_NAMES.dailyCandleSync)).toBe(8 * 60 * 60_000);
  });

  it("gives unknown jobs a finite fallback", () => {
    expect(getJobRuntimeLimitMs("unknown-job")).toBe(2 * 60 * 60_000);
  });
});
