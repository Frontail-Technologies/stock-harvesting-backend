import { shiftDateString } from "./trading-calendar";

const FIFTY_TWO_WEEK_CALENDAR_DAYS = 365;
const RECENT_SESSION_COUNT = 10;

export const PUBLIC_PERFORMANCE_PERIODS = [
  { period: "1W", days: 7 },
  { period: "1M", days: 30 },
  { period: "3M", days: 91 },
  { period: "6M", days: 182 },
  { period: "1Y", days: 365 },
] as const;

export type PublicDailyRow = {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export function roundPct(value: number) {
  return Math.round(value * 100) / 100;
}

function pctChange(from: number, to: number) {
  return from === 0 ? null : roundPct(((to - from) / from) * 100);
}

// Pure: every derived number on the public page comes from here, from the
// stored daily rows (ascending by date).
export function summarizeDailyRows(rows: PublicDailyRow[]) {
  const latestRow = rows.at(-1);
  if (!latestRow) {
    return {
      latest: null,
      fiftyTwoWeek: null,
      performance: PUBLIC_PERFORMANCE_PERIODS.map(({ period }) => ({ period, changePct: null })),
      recentSessions: [],
    };
  }

  const previous = rows.at(-2) ?? null;
  const latest = {
    date: latestRow.time,
    open: latestRow.open,
    high: latestRow.high,
    low: latestRow.low,
    close: latestRow.close,
    volume: latestRow.volume,
    previousClose: previous?.close ?? null,
    change: previous ? latestRow.close - previous.close : null,
    changePct: previous ? pctChange(previous.close, latestRow.close) : null,
  };

  const windowStart = shiftDateString(latestRow.time, -FIFTY_TWO_WEEK_CALENDAR_DAYS);
  const window = rows.filter((row) => row.time > windowStart);
  let highRow = window[0];
  let lowRow = window[0];
  for (const row of window) {
    if (row.high > highRow.high) highRow = row;
    if (row.low < lowRow.low) lowRow = row;
  }
  const fiftyTwoWeek = {
    high: highRow.high,
    highDate: highRow.time,
    low: lowRow.low,
    lowDate: lowRow.time,
    fromHighPct: pctChange(highRow.high, latestRow.close),
  };

  const performance = PUBLIC_PERFORMANCE_PERIODS.map(({ period, days }) => {
    const cutoff = shiftDateString(latestRow.time, -days);
    const base = [...rows].reverse().find((row) => row.time <= cutoff);
    return { period, changePct: base ? pctChange(base.close, latestRow.close) : null };
  });

  return {
    latest,
    fiftyTwoWeek,
    performance,
    recentSessions: rows.slice(-RECENT_SESSION_COUNT).reverse(),
  };
}
