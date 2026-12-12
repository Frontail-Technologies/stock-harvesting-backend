import { describe, expect, it } from "vitest";

import { summarizeDailyRows, type PublicDailyRow } from "./market-data.public-stock-summary";

function row(time: string, close: number, extra: Partial<PublicDailyRow> = {}): PublicDailyRow {
  return { time, open: close, high: close, low: close, close, volume: 1000, ...extra };
}

describe("summarizeDailyRows", () => {
  it("returns empty sections when there is no stored history", () => {
    const summary = summarizeDailyRows([]);
    expect(summary.latest).toBeNull();
    expect(summary.fiftyTwoWeek).toBeNull();
    expect(summary.recentSessions).toEqual([]);
    expect(summary.performance.every((entry) => entry.changePct === null)).toBe(true);
  });

  it("derives the latest session change from the previous close", () => {
    const summary = summarizeDailyRows([row("2026-12-10", 100), row("2026-12-11", 105, { high: 107, low: 99 })]);
    expect(summary.latest).toMatchObject({
      date: "2026-12-11",
      close: 105,
      high: 107,
      low: 99,
      previousClose: 100,
      change: 5,
      changePct: 5,
    });
  });

  it("finds the 52-week high and low with their dates, ignoring older rows", () => {
    const summary = summarizeDailyRows([
      row("2025-11-01", 50, { high: 500, low: 1 }),
      row("2026-03-14", 120, { high: 130 }),
      row("2026-06-09", 90, { low: 80 }),
      row("2026-12-11", 117),
    ]);
    expect(summary.fiftyTwoWeek).toEqual({
      high: 130,
      highDate: "2026-03-14",
      low: 80,
      lowDate: "2026-06-09",
      fromHighPct: -10,
    });
  });

  it("measures each period against the last close on or before its cutoff", () => {
    const summary = summarizeDailyRows([
      row("2025-12-10", 50),
      row("2026-11-11", 80),
      row("2026-12-04", 100),
      row("2026-12-11", 110),
    ]);
    const byPeriod = Object.fromEntries(summary.performance.map((entry) => [entry.period, entry.changePct]));
    expect(byPeriod["1W"]).toBe(10);
    expect(byPeriod["1M"]).toBe(37.5);
    expect(byPeriod["1Y"]).toBe(120);
  });

  it("reports a period as unavailable when history is too short", () => {
    const summary = summarizeDailyRows([row("2026-12-10", 100), row("2026-12-11", 101)]);
    const byPeriod = Object.fromEntries(summary.performance.map((entry) => [entry.period, entry.changePct]));
    expect(byPeriod["1W"]).toBeNull();
    expect(byPeriod["1Y"]).toBeNull();
  });

  it("lists the ten most recent sessions newest first", () => {
    const rows = Array.from({ length: 15 }, (_, index) => row(`2026-11-${String(index + 10).padStart(2, "0")}`, index));
    const summary = summarizeDailyRows(rows);
    expect(summary.recentSessions).toHaveLength(10);
    expect(summary.recentSessions[0].time).toBe("2026-11-24");
    expect(summary.recentSessions[9].time).toBe("2026-11-15");
  });
});
