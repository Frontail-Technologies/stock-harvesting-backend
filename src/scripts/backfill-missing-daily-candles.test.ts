import { describe, expect, it } from "vitest";

import { findMissingDates, parseArgs } from "./backfill-missing-daily-candles";

describe("findMissingDates", () => {
  it("returns only the dates each symbol lacks", () => {
    const missing = findMissingDates(
      [
        { id: "a", symbol: "TCS" },
        { id: "b", symbol: "INFY" },
        { id: "c", symbol: "ITC" },
      ],
      [
        { instrumentId: "a", time: "2026-12-01" },
        { instrumentId: "a", time: "2026-12-02" },
        { instrumentId: "b", time: "2026-12-02" },
      ],
      ["2026-12-01", "2026-12-02"],
    );

    expect(missing.get("TCS")).toBeUndefined();
    expect(missing.get("INFY")).toEqual(["2026-12-01"]);
    expect(missing.get("ITC")).toEqual(["2026-12-01", "2026-12-02"]);
  });
});

describe("parseArgs", () => {
  it("reads flags and key=value pairs", () => {
    expect(parseArgs(["--exchange=BSE", "--from=2026-11-24", "--dry-run"])).toEqual({
      exchange: "BSE",
      from: "2026-11-24",
      "dry-run": true,
    });
  });
});
