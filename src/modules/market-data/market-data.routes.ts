import { Router } from "express";

import { CANDLE_TIMEFRAME, type CandleTimeframe } from "../../shared/constants";
import { sendData } from "../../shared/http";
import { asyncHandler, requireAuth, validate } from "../../shared/middleware";
import {
  candleParamsSchema,
  candleQuerySchema,
  chartEligibleStockSearchQuerySchema,
  ensureFreshCandlesBodySchema,
  historyRangeQuerySchema,
  indexRelativeStrengthQuerySchema,
  publicCandleQuerySchema,
  stockListQuerySchema,
  type MoveFilter,
} from "./market-data.schemas";
import { notFound } from "../../shared/errors";
import { fetchCurrentDayDelayedCandle } from "./market-data.candle-sync";
import { getPublicStockSummary, listIndexablePublicStocks } from "./market-data.public-stock";
import { getProviderCapabilityState } from "../market-stream/market-stream.capabilities";
import {
  ensureFreshDailyCandles,
  getChartCandles,
  getChartHistoryRange,
  getIndexRelativeStrength,
  listStocks,
  listSupportedExchanges,
  searchChartEligibleBseStocks,
} from "./market-data.service";

export const marketDataRouter = Router();

// Public: the global stock search (navbar, landing hero, Ctrl+K command
// panel) must work for signed-out visitors on the public marketing site,
// not just inside the authenticated app. This is a pure read of public
// market data (symbol/name/exchange/price) - no user-specific data, no
// mutation - so it's safe to expose without a session. Registered before
// the router-wide requireAuth below so only this one route is public;
// every other market-data route (including the near-identical /stocks
// list) stays authenticated exactly as before.
marketDataRouter.get(
  "/stocks/search",
  validate({ query: stockListQuerySchema }),
  asyncHandler(async (req, res) => {
    const query = req.query as unknown as {
      q?: string;
      page: number;
      limit: number;
      sortBy: "symbol" | "name" | "close" | "changePct" | "volume";
      sortDirection: "asc" | "desc";
      exchange: string;
      moveFilter: MoveFilter;
      minVolume?: number;
      includeUnpriced?: boolean;
    };
    sendData(res, await listStocks(query));
  })
);

// Public for the same reason /stocks/search above is: the landing hero's
// exchange selector (and every other exchange picker built on
// MarketSelector) needs this list before a visitor has ever signed in -
// it's public exchange metadata (code/name/currency/country), not
// user-specific data. Previously sat after the router-wide requireAuth
// below, which meant every logged-out visitor's dropdown silently got an
// empty list and rendered "No exchanges found" even though real options
// existed.
marketDataRouter.get("/exchanges", asyncHandler(async (_req, res) => {
  sendData(res, { exchanges: await listSupportedExchanges() });
}));

// Public: the /stocks/[exchange]/[symbol] SEO/discovery page server-renders
// a basic daily price chart for anonymous visitors - the same canonical
// daily candle data any signed-in user already gets from
// /charts/:symbol/candles, just without the login requirement. Deliberately
// narrower than that route: daily timeframe only (no week/month, no
// from/to override), full history every time - nothing for a caller to
// tune. Reuses getChartCandles directly, so there is exactly one candle
// implementation, not a parallel one.
marketDataRouter.get(
  "/public/candles/:symbol",
  validate({ params: candleParamsSchema, query: publicCandleQuerySchema }),
  asyncHandler(async (req, res) => {
    const params = req.params as { symbol: string };
    const query = req.query as unknown as { exchange: string };
    const result = await getChartCandles({
      symbol: params.symbol,
      timeframe: CANDLE_TIMEFRAME.day,
      exchange: query.exchange,
    });

    sendData(res, result);
  })
);

// Public: the signed-out /stocks/:exchange/:symbol page. A database-only
// summary (no provider call) - see market-data.public-stock.ts for why.
marketDataRouter.get(
  "/public/stocks/:symbol/summary",
  validate({ params: candleParamsSchema, query: publicCandleQuerySchema }),
  asyncHandler(async (req, res) => {
    const params = req.params as { symbol: string };
    const query = req.query as unknown as { exchange: string };
    const summary = await getPublicStockSummary({ symbol: params.symbol, exchange: query.exchange });
    if (!summary) throw notFound("Stock not found");
    sendData(res, summary);
  })
);

// Public: the stock pages listed in the frontend sitemap.
marketDataRouter.get(
  "/public/stocks/indexable",
  asyncHandler(async (_req, res) => {
    sendData(res, { stocks: await listIndexablePublicStocks() });
  })
);

// Public: signed-out visitors can view /charts. Both routes below are
// database-only reads (getChartHistoryRange/getChartCandles), so anonymous
// traffic never reaches the provider. The provider-backed chart routes
// (/candles/ensure-fresh, /charts/:symbol/current-day-candle) and the
// Weekly Strong scanner routes stay behind requireAuth.
marketDataRouter.get(
  "/history-range",
  validate({ query: historyRangeQuerySchema }),
  asyncHandler(async (req, res) => {
    const query = req.query as unknown as {
      symbol: string;
      timeframe: CandleTimeframe;
      exchange: string;
    };

    sendData(res, await getChartHistoryRange(query));
  })
);

marketDataRouter.get(
  "/charts/:symbol/candles",
  validate({ params: candleParamsSchema, query: candleQuerySchema }),
  asyncHandler(async (req, res) => {
    const params = req.params as { symbol: string };
    const query = req.query as unknown as {
      timeframe: CandleTimeframe;
      from?: string;
      to?: string;
      before?: string;
      limit?: number;
      exchange: string;
    };
    const result = await getChartCandles({
      symbol: params.symbol,
      timeframe: query.timeframe,
      from: query.from,
      to: query.to,
      before: query.before,
      limit: query.limit,
      exchange: query.exchange,
      // Chart display may show the current forming weekly bar. The default
      // service behavior remains completed-only for analytical callers.
      includeIncompleteWeekly: true,
    });

    sendData(res, result);
  })
);

marketDataRouter.use(requireAuth);

// Watchlist/Charts stock-selection picker only - see
// searchChartEligibleBseStocks for why this is a separate, deliberately
// narrower endpoint than /stocks/search rather than a mode of it.
marketDataRouter.get(
  "/stocks/search/chart-eligible",
  validate({ query: chartEligibleStockSearchQuerySchema }),
  asyncHandler(async (req, res) => {
    const query = req.query as unknown as { q: string; limit: number };
    sendData(res, { stocks: await searchChartEligibleBseStocks(query) });
  })
);

marketDataRouter.get(
  "/index-relative-strength",
  validate({ query: indexRelativeStrengthQuerySchema }),
  asyncHandler(async (req, res) => {
    const query = req.query as unknown as { limit: number; exchange: string };
    sendData(res, await getIndexRelativeStrength(query.limit, query.exchange));
  })
);

marketDataRouter.get("/stocks", validate({ query: stockListQuerySchema }), asyncHandler(async (req, res) => {
  const query = req.query as unknown as {
    q?: string;
    page: number;
    limit: number;
    sortBy: "symbol" | "name" | "close" | "changePct" | "volume";
    sortDirection: "asc" | "desc";
    exchange: string;
    moveFilter: MoveFilter;
    minVolume?: number;
    includeUnpriced?: boolean;
  };
  sendData(res, await listStocks(query));
}));

marketDataRouter.post(
  "/candles/ensure-fresh",
  validate({ body: ensureFreshCandlesBodySchema }),
  asyncHandler(async (req, res) => {
    const body = req.body as {
      symbol: string;
      exchange: string;
      waitForCompletion?: boolean;
      forceRefresh?: boolean;
    };
    sendData(
      res,
      await ensureFreshDailyCandles({
        ...body,
        waitForCompletion: body.waitForCompletion ?? false,
      })
    );
  })
);

marketDataRouter.get(
  "/charts/:symbol/current-day-candle",
  validate({ params: candleParamsSchema, query: publicCandleQuerySchema }),
  asyncHandler(async (req, res) => {
    const params = req.params as { symbol: string };
    const query = req.query as unknown as { exchange: string };
    const candle = await fetchCurrentDayDelayedCandle({ symbol: params.symbol, exchange: query.exchange });
    sendData(res, {
      candle,
      capability:
        query.exchange === "BSE"
          ? getProviderCapabilityState("global-datafeeds", "BSE")
          : null,
    });
  })
);

