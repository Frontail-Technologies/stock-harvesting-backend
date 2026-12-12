import { and, asc, desc, eq, isNotNull, ne, sql } from "drizzle-orm";

import { db } from "../../db/client";
import { instruments, marketCollectionMembers, marketCollections } from "../../db/schema";
import { CANDLE_TIMEFRAME } from "../../shared/constants";
import { getOrSetCache } from "../../shared/cache";
import { normalizeSymbol } from "../../shared/normalize";
import { readChartCandles } from "./market-data.candles";
import { activeUniverseFilter } from "./market-data.universe";
import { AUTO_CLASSIFIED_COLLECTION_CODE } from "./sector-classification.service";
import { roundPct, summarizeDailyRows, type PublicDailyRow } from "./market-data.public-stock-summary";
import { shiftDateString } from "./trading-calendar";

// Public, signed-out stock pages (/stocks/:exchange/:symbol) and their
// sitemap. Everything here is a read of data already stored in Postgres:
// no provider call is ever made on this path, so crawlers and anonymous
// traffic cannot spend the GlobalDataFeeds hourly quota that the daily
// candle sync depends on. Proprietary Weekly Strong output is deliberately
// absent - the public page shows plain price history only.

// The first public rollout indexes this collection's members only; every
// other active instrument still renders, but as noindex.
export const PUBLIC_INDEXABLE_COLLECTION_CODE = "BSE500";
export const PUBLIC_INDEXABLE_EXCHANGE = "BSE";

const SUMMARY_CACHE_TTL_MS = 15 * 60_000;
const INDEXABLE_CACHE_TTL_MS = 60 * 60_000;
const HISTORY_CALENDAR_DAYS = 400;
const PEER_LIMIT = 6;

function toNumberRow(row: {
  time: string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: string | number;
}): PublicDailyRow {
  return {
    time: row.time,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
  };
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

async function readPublicCollections(instrumentId: string) {
  return db
    .select({ code: marketCollections.code, name: marketCollections.name })
    .from(marketCollectionMembers)
    .innerJoin(marketCollections, eq(marketCollectionMembers.collectionId, marketCollections.id))
    .where(and(
      eq(marketCollectionMembers.instrumentId, instrumentId),
      eq(marketCollectionMembers.active, true),
      eq(marketCollections.active, true),
      ne(marketCollections.code, AUTO_CLASSIFIED_COLLECTION_CODE),
    ))
    .orderBy(asc(marketCollections.name));
}

async function readPeers(input: {
  exchange: string;
  instrumentId: string;
  industry: string | null;
  sector: string | null;
}) {
  const groupFilter = input.industry
    ? eq(instruments.industry, input.industry)
    : input.sector
      ? eq(instruments.sector, input.sector)
      : null;
  if (!groupFilter) return [];

  const rows = await db
    .select({
      symbol: instruments.symbol,
      name: instruments.name,
      close: instruments.latestClose,
      changePct: instruments.latestChangePct,
    })
    .from(instruments)
    .where(and(
      activeUniverseFilter(input.exchange),
      groupFilter,
      ne(instruments.id, input.instrumentId),
      isNotNull(instruments.latestClose),
    ))
    // Traded value, not share volume: by volume alone, penny stocks with
    // huge share counts outrank the large, well-known names in the group.
    .orderBy(sql`(${instruments.latestClose} * ${instruments.latestVolume}) desc nulls last`, asc(instruments.symbol))
    .limit(PEER_LIMIT);

  return rows.map((row) => ({
    symbol: row.symbol,
    name: row.name,
    close: Number(row.close),
    changePct: row.changePct === null ? null : roundPct(Number(row.changePct)),
  }));
}

export async function getPublicStockSummary(input: { symbol: string; exchange: string }) {
  const symbol = normalizeSymbol(input.symbol);
  const exchange = input.exchange.toUpperCase();

  return getOrSetCache(`publicStockSummary:${exchange}:${symbol}`, SUMMARY_CACHE_TTL_MS, async () => {
    const [instrument] = await db
      .select({
        id: instruments.id,
        symbol: instruments.symbol,
        name: instruments.name,
        sector: instruments.sector,
        industry: instruments.industry,
      })
      .from(instruments)
      .where(and(activeUniverseFilter(exchange), eq(instruments.symbol, symbol)))
      .limit(1);
    if (!instrument) return null;

    const [rows, collections, peers] = await Promise.all([
      readChartCandles({
        instrumentId: instrument.id,
        timeframe: CANDLE_TIMEFRAME.day,
        from: shiftDateString(todayIso(), -HISTORY_CALENDAR_DAYS),
      }),
      readPublicCollections(instrument.id),
      readPeers({ exchange, instrumentId: instrument.id, industry: instrument.industry, sector: instrument.sector }),
    ]);
    const summary = summarizeDailyRows(rows.map(toNumberRow));

    return {
      stock: {
        symbol: instrument.symbol,
        exchange,
        name: instrument.name,
        sector: instrument.sector,
        industry: instrument.industry,
      },
      ...summary,
      collections,
      peers,
      indexable:
        summary.latest !== null
        && exchange === PUBLIC_INDEXABLE_EXCHANGE
        && collections.some((collection) => collection.code === PUBLIC_INDEXABLE_COLLECTION_CODE),
    };
  });
}

export async function listIndexablePublicStocks() {
  return getOrSetCache("publicStockIndexable", INDEXABLE_CACHE_TTL_MS, async () => {
    const rows = await db
      .select({
        symbol: instruments.symbol,
        exchange: instruments.exchange,
        lastModified: instruments.latestPriceAt,
      })
      .from(marketCollectionMembers)
      .innerJoin(marketCollections, eq(marketCollectionMembers.collectionId, marketCollections.id))
      .innerJoin(instruments, eq(marketCollectionMembers.instrumentId, instruments.id))
      .where(and(
        eq(marketCollections.code, PUBLIC_INDEXABLE_COLLECTION_CODE),
        eq(marketCollections.exchange, PUBLIC_INDEXABLE_EXCHANGE),
        eq(marketCollections.active, true),
        eq(marketCollectionMembers.active, true),
        activeUniverseFilter(PUBLIC_INDEXABLE_EXCHANGE),
        isNotNull(instruments.latestPriceAt),
      ))
      .orderBy(desc(instruments.latestVolume), asc(instruments.symbol));
    return rows;
  });
}
