import { and, eq, gte, lte } from "drizzle-orm";

import { db, pool } from "../db/client";
import { candles, instruments } from "../db/schema";
import { CANDLE_TIMEFRAME } from "../shared/constants";
import { env } from "../shared/env";
import { getErrorMessage } from "../shared/errors";
import {
  startGdfSessionBroker,
  stopGdfSessionBroker,
} from "../modules/data-provider/adapters/global-datafeeds/global-datafeeds.session-broker";
import {
  backfillDailyCandles,
  invalidateDashboardSnapshotsForExchange,
} from "../modules/market-data/market-data.candle-sync";
import { getRecentExpectedTradingDays } from "../modules/market-data/trading-calendar";
import { activeUniverseFilter } from "../modules/market-data/market-data.universe";
import { reconcileWeeklyStrongBacktests } from "../modules/weekly-strong-backtest/weekly-strong-backtest.reconciliation";

// Fills daily candles that are missing per (symbol, date) between --from and
// the latest expected trading day. Unlike the scheduled jobs, it only asks GDF
// for dates a symbol is actually missing, so a multi-day outage costs one call
// per missing candle instead of one call per symbol per scheduled run.
//
//   npx tsx src/scripts/backfill-missing-daily-candles.ts --exchange=BSE --from=2026-11-24 [--dry-run]
//
// Runs through the worker's GDF session (only one session is allowed per key).
// Safe to re-run: missing pairs are recomputed from the database every time.

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HOLIDAY_PROBE_SIZE = 5;
const PROGRESS_INTERVAL_MS = 30_000;

export function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (const raw of argv) {
    if (!raw.startsWith("--")) continue;
    const eq = raw.indexOf("=");
    if (eq === -1) args[raw.slice(2)] = true;
    else args[raw.slice(2, eq)] = raw.slice(eq + 1);
  }
  return args;
}

// symbol -> dates it lacks, for every symbol in `universe`.
export function findMissingDates(
  universe: Array<{ id: string; symbol: string }>,
  present: Array<{ instrumentId: string; time: string }>,
  dates: string[],
) {
  const have = new Set(present.map((row) => `${row.instrumentId}|${row.time}`));
  const missing = new Map<string, string[]>();
  for (const instrument of universe) {
    const lacking = dates.filter((date) => !have.has(`${instrument.id}|${date}`));
    if (lacking.length > 0) missing.set(instrument.symbol, lacking);
  }
  return missing;
}

function line(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

async function loadMissing(exchange: string, dates: string[]) {
  const from = dates[0];
  const to = dates.at(-1)!;
  const universe = await db
    .select({ id: instruments.id, symbol: instruments.symbol })
    .from(instruments)
    .where(activeUniverseFilter(exchange));
  const present = await db
    .select({ instrumentId: candles.instrumentId, time: candles.time })
    .from(candles)
    .where(and(
      eq(candles.exchange, exchange),
      eq(candles.timeframe, CANDLE_TIMEFRAME.day),
      gte(candles.time, from),
      lte(candles.time, to),
    ));
  return { universe, present, missing: findMissingDates(universe, present, dates) };
}

async function fetchDates(exchange: string, symbol: string, dates: string[]) {
  const result = await backfillDailyCandles({
    symbol,
    exchange,
    from: dates[0],
    to: dates.at(-1)!,
    intradayRepairDates: dates,
  });
  return {
    inserted: result.dailyCandles.length,
    failedDates: result.providerFailedDates ?? [],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const exchange = String(args.exchange ?? "BSE").toUpperCase();
  const from = String(args.from ?? "");
  const dryRun = Boolean(args["dry-run"]);
  if (!DATE_PATTERN.test(from)) throw new Error("Pass --from=YYYY-MM-DD");
  if (!env.GLOBAL_DATAFEEDS_ENABLED || !env.GLOBAL_DATAFEEDS_API_KEY) {
    throw new Error("GLOBAL_DATAFEEDS_ENABLED / GLOBAL_DATAFEEDS_API_KEY are not set");
  }

  // Through the worker, every request queues behind the worker's own sync
  // traffic on its one serialized socket and can time out waiting. --direct
  // opens this process's own session instead: stop the worker first, since
  // GDF allows only one session per key.
  const direct = Boolean(args.direct);
  const broker = direct ? null : startGdfSessionBroker("proxy");
  if (!direct) {
    if (!broker) throw new Error("Refusing to open a second GDF session: Redis/broker is not configured");
    await broker.ready;
    if (!broker.isStarted()) throw new Error("Cannot reach the worker's GDF session through Redis");
  }
  line(direct ? "Mode: DIRECT GDF session (the worker must be stopped)" : "Mode: through the worker's GDF session");

  try {
    let dates = getRecentExpectedTradingDays(exchange, new Date(), 60)
      .filter((date) => date >= from)
      .sort();
    if (dates.length === 0) throw new Error(`No expected trading days on or after ${from}`);

    let { universe, present, missing } = await loadMissing(exchange, dates);
    const perDate = new Map(dates.map((date) => [date, 0]));
    for (const row of present) perDate.set(row.time, (perDate.get(row.time) ?? 0) + 1);
    line(`${exchange}: ${universe.length} active instruments, dates ${dates[0]}..${dates.at(-1)}`);
    for (const date of dates) line(`  ${date}: ${perDate.get(date) ?? 0} candles stored`);

    // A weekday with no stored candles at all may be an exchange holiday (the
    // calendar only skips weekends). Probe a few symbols before spending a call
    // per instrument on it.
    // Probe with symbols that traded on the latest populated date, so a thinly
    // traded instrument's empty answer is never mistaken for a closed market.
    const latestPopulated = [...dates].reverse().find((date) => (perDate.get(date) ?? 0) > 100);
    const symbolById = new Map(universe.map((row) => [row.id, row.symbol]));
    const probe = present
      .filter((row) => row.time === latestPopulated)
      .map((row) => symbolById.get(row.instrumentId))
      .filter((symbol): symbol is string => Boolean(symbol))
      .slice(0, HOLIDAY_PROBE_SIZE);
    const holidays = new Set<string>();
    for (const date of dates.filter((d) => (perDate.get(d) ?? 0) === 0)) {
      if (probe.length === 0) break;
      if (dryRun) {
        line(`  ${date}: empty - would probe ${probe.length} symbols for a holiday`);
        continue;
      }
      let found = 0;
      let answered = 0;
      for (const symbol of probe) {
        try {
          const outcome = await fetchDates(exchange, symbol, [date]);
          if (outcome.failedDates.length === 0) answered += 1;
          found += outcome.inserted;
        } catch (error) {
          line(`  probe ${symbol} ${date} failed: ${getErrorMessage(error, "Unknown error")}`);
        }
      }
      if (answered === probe.length && found === 0) {
        holidays.add(date);
        line(`  ${date}: provider has no session data for ${probe.length} probes - treating as a holiday`);
      }
    }
    if (holidays.size > 0) {
      dates = dates.filter((date) => !holidays.has(date));
      ({ missing } = await loadMissing(exchange, dates));
    }

    // ~1,600 BSE instruments have no candle on any normal session (suspended or
    // untraded). Asking GDF for each of them on every missing date is the
    // bulk of the cost and returns nothing, so by default only symbols that
    // traded at least once in the window are fetched.
    if (!args["include-inactive"]) {
      const tradedIds = new Set(present.map((row) => row.instrumentId));
      const tradedSymbols = new Set(universe.filter((row) => tradedIds.has(row.id)).map((row) => row.symbol));
      const skipped = [...missing.keys()].filter((symbol) => !tradedSymbols.has(symbol));
      for (const symbol of skipped) missing.delete(symbol);
      line(`skipping ${skipped.length} symbols with no candle anywhere in the window (pass --include-inactive to fetch them)`);
    }

    const totalCalls = [...missing.values()].reduce((sum, list) => sum + list.length, 0);
    line(`${missing.size} symbols missing ${totalCalls} daily candles${dryRun ? " (dry run, nothing fetched)" : ""}`);
    if (dryRun || missing.size === 0) return;

    let done = 0;
    let inserted = 0;
    const failed: string[] = [];
    let lastProgress = Date.now();
    for (const [symbol, symbolDates] of missing) {
      try {
        const outcome = await fetchDates(exchange, symbol, symbolDates);
        inserted += outcome.inserted;
        if (outcome.failedDates.length > 0) failed.push(symbol);
      } catch (error) {
        failed.push(symbol);
        line(`  ${symbol} failed: ${getErrorMessage(error, "Unknown error")}`);
      }
      done += 1;
      if (Date.now() - lastProgress >= PROGRESS_INTERVAL_MS) {
        lastProgress = Date.now();
        line(`progress ${done}/${missing.size} symbols, ${inserted} candles stored, ${failed.length} with failures`);
      }
    }

    line(`done: ${inserted} candles stored for ${missing.size} symbols; ${failed.length} symbols had failed dates (re-run to retry them)`);
    await invalidateDashboardSnapshotsForExchange(exchange);
    line("dashboard snapshots invalidated");
    if (!args["skip-backtests"]) {
      await reconcileWeeklyStrongBacktests(exchange);
      line("weekly strong backtests reconciled");
    }
  } finally {
    await stopGdfSessionBroker();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${getErrorMessage(error, "Backfill failed")}\n`);
    process.exit(1);
  });
}
