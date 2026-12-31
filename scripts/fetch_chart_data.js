#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const https = require('https');
const { atomicWriteJson } = require('./staging_writer');
const { isIsoDate, scheduledNow } = require('./calendar_contract');
const { singleScriptBlockById } = require('./dashboard_script_blocks');
const {
  mapConcurrent,
  retryAfterDelayMs,
  sleep,
  withRetry
} = require('./fetch_concurrency');

const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_INPUT = path.resolve(process.cwd(), 'daily_financial_news.html');
const DEFAULT_OUTPUT = path.resolve(process.cwd(), 'generated', 'chart_data.json');
const DEFAULT_DAYS = 1826;
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const FINNHUB_HOST = 'finnhub.io';
const EODHD_HOST = 'eodhd.com';
const EODHD_MOVE_SYMBOL = 'MOVE.INDX';
const COIN_METRICS_HOST = 'community-api.coinmetrics.io';
const REALIZED_PRICE_ASSETS = new Map([['BTC', 'btc'], ['ETH', 'eth'], ['XRP', 'xrp']]);
const EODHD_FREE_HISTORY_DAYS = 365;
const CHART_ROW_CONCURRENCY = 4;
const DEFAULT_YAHOO_RATE_LIMIT_RETRIES = 1;
const DEFAULT_YAHOO_RATE_LIMIT_DELAY_MS = 3000;
const DEFAULT_FUTURES_DELAY_MS = 750;
const QUOTE_BEHAVIORS = new Set(['session', 'futures', 'crypto_utc', 'daily_observation']);
const CASH_INDEX_TICKERS = new Set(['SPX', 'NDX', 'DJI', 'RUT', 'VIX']);
const COMMODITY_FUTURES = new Map([
  ['GC=F', { root: 'GC', exchange: 'CMX', months: 'GJMQVZ', candidateCount: 3 }],
  ['SI=F', { root: 'SI', exchange: 'CMX', months: 'HKNUZ', candidateCount: 3 }],
  ['HG=F', { root: 'HG', exchange: 'CMX', months: 'FGHJKMNQUVXZ', candidateCount: 4 }],
  ['CL=F', { root: 'CL', exchange: 'NYM', months: 'FGHJKMNQUVXZ', candidateCount: 4 }],
  ['BZ=F', { root: 'BZ', exchange: 'NYM', months: 'FGHJKMNQUVXZ', candidateCount: 4 }],
  ['NG=F', { root: 'NG', exchange: 'NYM', months: 'FGHJKMNQUVXZ', candidateCount: 4 }]
]);
const REQUIRED_YIELD_CURVE_COMPARISONS = [
  { label: '1M ago', minDays: 20, maxDays: 45 },
  { label: '6M ago', minDays: 150, maxDays: 215 }
];
const TREASURY_FIELDS = new Map([
  ['TREASURY:CURVE', 'BC_10YEAR'],
  ['TREASURY:3M', 'BC_3MONTH'],
  ['TREASURY:2Y', 'BC_2YEAR'],
  ['TREASURY:10Y', 'BC_10YEAR'],
  ['TREASURY:30Y', 'BC_30YEAR']
]);
const CONFIGURED_CHART_ROWS = Object.freeze([
  ['S&P 500', 'SPX', '^GSPC'], ['Nasdaq 100', 'NDX', '^NDX'], ['Dow Industrials', 'DJI', '^DJI'], ['Russell 2000', 'RUT', '^RUT'], ['VIX', 'VIX', '^VIX'],
  ['2Y–10Y Yield Curve', 'USYC', 'TREASURY:CURVE'], ['3-Month T-Bill', 'UST3M', 'TREASURY:3M'], ['2-Yr Treasury', 'UST2Y', 'TREASURY:2Y'], ['10-Yr Treasury', 'UST10Y', 'TREASURY:10Y'], ['30-Yr Treasury', 'UST30Y', 'TREASURY:30Y'],
  ['U.S. Dollar', 'UUP', 'UUP'], ['WTI Crude', 'CL', 'CL=F'], ['Gold', 'GC', 'GC=F'], ['Silver', 'SI', 'SI=F'], ['Copper', 'HG', 'HG=F'], ['Brent Crude', 'BZ', 'BZ=F'], ['Natural Gas', 'NG', 'NG=F'],
  ['Developed ex-U.S.', 'VEA', 'VEA'], ['Emerging Markets', 'VWO', 'VWO'], ['7-10Y Treasury ETF', 'IEF', 'IEF'], ['US Aggregate Bond', 'AGG', 'AGG'], ['IG Corporate Bond', 'LQD', 'LQD'], ['HY Corporate Bond', 'HYG', 'HYG'],
  ['Communications', 'VOX', 'VOX'], ['Consumer Staples', 'VDC', 'VDC'], ['Discretionary', 'VCR', 'VCR'], ['Energy', 'VDE', 'VDE'], ['Financials', 'VFH', 'VFH'], ['Health Care', 'VHT', 'VHT'], ['Industrials', 'VIS', 'VIS'], ['Materials', 'VAW', 'VAW'], ['Real Estate', 'VNQ', 'VNQ'], ['Semiconductors', 'SMH', 'SMH'], ['Technology', 'VGT', 'VGT'], ['Utilities', 'VPU', 'VPU'],
  ['Commodity Index', 'DBC', 'DBC'], ['Commodity Strategy', 'PDBC', 'PDBC'], ['MOVE Index', 'MOVE', 'MOVE.INDX'], ['Bitcoin', 'BTC', 'BTC-USD'], ['Ethereum', 'ETH', 'ETH-USD'], ['Solana', 'SOL', 'SOL-USD'], ['XRP', 'XRP', 'XRP-USD'], ['Bitcoin ETF', 'IBIT', 'IBIT'], ['Ethereum ETF', 'ETHA', 'ETHA'], ['Strategy Inc.', 'MSTR', 'MSTR']
]);
let envLoaded = false;

function errorStatusCode(error) {
  if (Number.isFinite(error?.statusCode)) return Number(error.statusCode);
  const match = String(error?.message || '').match(/\bHTTP\s+(\d{3})\b/);
  return match ? Number(match[1]) : null;
}

function isRetryableYahooError(error) {
  const statusCode = errorStatusCode(error);
  if ([408, 425, 429, 500, 502, 503, 504].includes(statusCode)) return true;
  if (typeof error?.transient === 'boolean') return error.transient;
  return /(?:timed out|timeout|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket hang up)/i.test(String(error?.message || ''));
}

async function fetchYahooJsonWithRetry(url, args = {}, headers = {}, dependencies = {}) {
  const fetchJsonFn = dependencies.fetchJson || fetchJson;
  const configuredRetries = Number(args.yahooRateLimitRetries ?? DEFAULT_YAHOO_RATE_LIMIT_RETRIES);
  const configuredDelayMs = Number(args.yahooRateLimitDelayMs ?? DEFAULT_YAHOO_RATE_LIMIT_DELAY_MS);
  const retries = Number.isFinite(configuredRetries)
    ? Math.max(0, Math.floor(configuredRetries))
    : DEFAULT_YAHOO_RATE_LIMIT_RETRIES;
  const fallbackDelayMs = Number.isFinite(configuredDelayMs)
    ? Math.max(0, configuredDelayMs)
    : DEFAULT_YAHOO_RATE_LIMIT_DELAY_MS;
  return withRetry(
    () => fetchJsonFn(url, args, headers),
    {
      retries,
      delayMs: fallbackDelayMs,
      sleep: dependencies.sleep,
      shouldRetryError: isRetryableYahooError
    }
  );
}

async function fetchYahooChartJson(urlForHost, args = {}, headers = {}) {
  const errors = [];
  for (const host of YAHOO_HOSTS) {
    try {
      return {
        host,
        payload: await fetchYahooJsonWithRetry(urlForHost(host), args, headers)
      };
    } catch (error) {
      errors.push(`${host}: ${error.message}`);
      if (args.delayMs) await sleep(args.delayMs);
    }
  }
  throw new Error(errors.join(' | '));
}

function freshFuturesTime(seconds, runAt) {
  if (!Number.isSafeInteger(seconds)) return false;
  const age = runAt.getTime() - seconds * 1000;
  return age >= 0 && age <= 60 * 60 * 1000;
}

// Without bars, identify the active month by matching the alias snapshot.
// Never price one contract against another, or use the range's chartPreviousClose.
function matchingFuturesQuote(alias, exchange, aliasPayload, contracts, runAt) {
  const read = (symbol, payload) => {
    const meta = payload?.chart?.result?.[0]?.meta;
    if (meta?.symbol !== symbol || meta.instrumentType !== 'FUTURE' || meta.exchangeName !== exchange
      || !freshFuturesTime(meta.regularMarketTime, runAt)
      || !Number.isFinite(meta.regularMarketPrice) || meta.regularMarketPrice <= 0) return null;
    return {
      symbol, price: meta.regularMarketPrice, regularMarketTime: meta.regularMarketTime,
      previousClose: Number.isFinite(meta.previousClose) && meta.previousClose > 0 ? meta.previousClose : null
    };
  };
  const active = read(alias, aliasPayload);
  if (!active) throw new Error(`${alias} quote is stale or invalid`);
  const matches = [];
  for (const [symbol, payload] of contracts) {
    const quote = read(symbol, payload);
    if (quote && quote.price === active.price
      && Math.abs(quote.regularMarketTime - active.regularMarketTime) <= 300
      && (quote.previousClose === null || active.previousClose === null || quote.previousClose === active.previousClose)) {
      matches.push(quote);
    }
  }
  if (matches.length !== 1) throw new Error(`${alias} has no unique fresh contract match (${matches.length} matches)`);
  return matches[0];
}

const TREASURY_CURVE_POINTS = [
  { label: '1M', field: 'BC_1MONTH', years: 1 / 12 },
  { label: '1.5M', field: 'BC_1_5MONTH', years: 1.5 / 12 },
  { label: '2M', field: 'BC_2MONTH', years: 2 / 12 },
  { label: '3M', field: 'BC_3MONTH', years: 3 / 12 },
  { label: '4M', field: 'BC_4MONTH', years: 4 / 12 },
  { label: '6M', field: 'BC_6MONTH', years: 0.5 },
  { label: '1Y', field: 'BC_1YEAR', years: 1 },
  { label: '2Y', field: 'BC_2YEAR', years: 2 },
  { label: '3Y', field: 'BC_3YEAR', years: 3 },
  { label: '5Y', field: 'BC_5YEAR', years: 5 },
  { label: '7Y', field: 'BC_7YEAR', years: 7 },
  { label: '10Y', field: 'BC_10YEAR', years: 10 },
  { label: '20Y', field: 'BC_20YEAR', years: 20 },
  { label: '30Y', field: 'BC_30YEAR', years: 30 }
];

// Intraday index futures use the same Yahoo chart provider but retain their
// separate staging payload and session-comparison rules behind a CLI subcommand.
const futuresModule = (() => {
const REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_OUTPUT = path.resolve(process.cwd(), 'generated', 'futures_module.json');

// Staging helper only: production reads embedded futuresModule.futures from daily_financial_news.html.
const FUTURES = [
  { symbol: 'ES=F', contractRoot: 'ES', contractExchange: 'CME', label: 'S&P Futures', body: 'S&P 500 futures before the cash open.' },
  { symbol: 'NQ=F', contractRoot: 'NQ', contractExchange: 'CME', label: 'Nasdaq Futures', body: 'Growth and AI tone before the cash open.' },
  { symbol: 'YM=F', contractRoot: 'YM', contractExchange: 'CBT', label: 'Dow Futures', body: 'Blue-chip and defensive leadership read.' },
  { symbol: 'RTY=F', contractRoot: 'RTY', contractExchange: 'CME', label: 'Russell Futures', body: 'Small-cap and domestic cyclicals read.' }
];
const FUTURES_MODES = new Set(['premarket', 'session']);
const FUTURES_QUARTERS = [
  { month: 3, code: 'H' },
  { month: 6, code: 'M' },
  { month: 9, code: 'U' },
  { month: 12, code: 'Z' }
];
const FUTURES_MATCH_BAR_COUNT = 3;
const MIN_FUTURES_CHART_POINTS = 12;
const MIN_FUTURES_CHART_SPAN_MINUTES = 60;

function isOffsetIsoTimestamp(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function isExplicitFuturesContract(spec, symbol) {
  return new RegExp(`^${spec.contractRoot}[HMUZ]\\d{2}\\.${spec.contractExchange}$`).test(String(symbol || ''));
}

// These index futures are quarterly, so the calendar quarter and its successor
// cover both sides of a roll without encoding an expiration or roll schedule.
function futuresContractCandidates(spec, runAt = new Date()) {
  const date = chicagoIsoDate(new Date(runAt).getTime() / 1000);
  const [year, month] = String(date || '').split('-').map(Number);
  if (!Number.isInteger(year) || !Number.isInteger(month)) throw new Error('Futures contract date is invalid.');
  const index = FUTURES_QUARTERS.findIndex((quarter) => quarter.month >= month);
  const currentIndex = index < 0 ? 0 : index;
  const currentYear = index < 0 ? year + 1 : year;
  const nextIndex = (currentIndex + 1) % FUTURES_QUARTERS.length;
  const nextYear = currentYear + (currentIndex === FUTURES_QUARTERS.length - 1 ? 1 : 0);
  const contract = (quarter, contractYear) => `${spec.contractRoot}${quarter.code}${String(contractYear).slice(-2)}.${spec.contractExchange}`;
  return [
    contract(FUTURES_QUARTERS[currentIndex], currentYear),
    contract(FUTURES_QUARTERS[nextIndex], nextYear)
  ];
}

// The published dashboard contributes identity only. Prepare handles saved quotes separately.
function priorFuturesContracts(input) {
  try {
    const rows = readDashboardData(input)?.futuresModule?.futures;
    return new Map(FUTURES.map((spec) => {
      const row = Array.isArray(rows) ? rows.find((item) => item?.symbol === spec.symbol) : null;
      const contractSymbol = String(row?.raw?.contractSymbol || '');
      return [spec.symbol, isExplicitFuturesContract(spec, contractSymbol) ? contractSymbol : ''];
    }));
  } catch (_error) {
    return new Map();
  }
}

function futuresMatchBars(payload, runAt = new Date()) {
  const result = payload?.chart?.result?.[0];
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const quote = result?.indicators?.quote?.[0] || {};
  // Yahoo appends a live quote at an irregular or still-open timestamp. Matching
  // only completed five-minute buckets prevents request timing from choosing a contract.
  const completedCutoff = Math.floor(new Date(runAt).getTime() / 300000) * 300 - 300;
  return timestamps.map((timestamp, index) => ({
    timestamp: Number(timestamp),
    open: quote.open?.[index],
    high: quote.high?.[index],
    low: quote.low?.[index],
    close: quote.close?.[index]
  })).filter((bar) => bar.timestamp % 300 === 0
    && bar.timestamp <= completedCutoff
    && [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite));
}

function sameFuturesBar(left, right) {
  return ['open', 'high', 'low', 'close']
    .every((field) => Math.abs(left[field] - right[field]) <= 1e-9);
}

function resolveFuturesContract(aliasPayload, contractPayloads, runAt = new Date()) {
  const aliasBars = futuresMatchBars(aliasPayload, runAt).slice(-FUTURES_MATCH_BAR_COUNT);
  if (aliasBars.length < FUTURES_MATCH_BAR_COUNT) return '';
  const matches = [...contractPayloads.entries()].filter(([_symbol, payload]) => {
    const byTimestamp = new Map(futuresMatchBars(payload, runAt).map((bar) => [bar.timestamp, bar]));
    return aliasBars.every((bar) => byTimestamp.has(bar.timestamp)
      && sameFuturesBar(bar, byTimestamp.get(bar.timestamp)));
  });
  // A roll may contain one mixed boundary bar. No unique match deliberately
  // hands selection to the fresh prior-contract fallback instead of guessing.
  return matches.length === 1 ? matches[0][0] : '';
}

function assertFuturesPayload(spec, symbol, payload) {
  const meta = payload?.chart?.result?.[0]?.meta;
  if (meta?.symbol !== symbol || meta?.instrumentType !== 'FUTURE') {
    throw new Error(`${symbol} response did not identify the requested futures contract`);
  }
  if (symbol !== spec.symbol && (meta.exchangeName !== spec.contractExchange || !isExplicitFuturesContract(spec, symbol))) {
    throw new Error(`${symbol} response did not identify a supported ${spec.contractRoot} contract`);
  }
  return payload;
}

function validateFuturesPayload(payload, { expectedMode = '' } = {}) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['Futures staging payload must be an object.'];
  }
  if (!isOffsetIsoTimestamp(payload.compiledAt)) errors.push('Futures staging compiledAt must be an offset-bearing ISO timestamp.');
  if (typeof payload.source !== 'string' || !payload.source.trim()) errors.push('Futures staging source must be populated.');
  if (!FUTURES_MODES.has(payload.mode)) errors.push('Futures staging mode must be premarket or session.');
  if (expectedMode && payload.mode !== expectedMode) errors.push(`Futures staging mode must be ${expectedMode} for this update window.`);
  const unavailable = payload.availability?.status === 'unavailable';
  const partial = payload.availability?.status === 'partial';
  if (payload.availability !== undefined) {
    if (!payload.availability || typeof payload.availability !== 'object' || Array.isArray(payload.availability)) {
      errors.push('Futures staging availability must be an object.');
    } else {
      if (!unavailable && !partial) errors.push('Futures staging availability.status must be partial or unavailable.');
      if (payload.availability.reason !== 'source_refresh_failed') errors.push('Futures staging availability.reason must be source_refresh_failed.');
      if (!isOffsetIsoTimestamp(payload.availability.checkedAt)) errors.push('Futures staging availability.checkedAt must be an offset-bearing ISO timestamp.');
      if (partial && (!Array.isArray(payload.availability.failures) || !payload.availability.failures.length)) errors.push('Partial Futures staging availability.failures must be a non-empty array.');
      if (!partial && payload.availability.failures !== undefined) errors.push('Non-partial Futures staging availability.failures is not allowed.');
    }
  }
  if (!Array.isArray(payload.futures)) {
    errors.push('Futures staging futures must be an array.');
    return errors;
  }
  if (unavailable) {
    if (payload.futures.length) errors.push('Unavailable Futures staging must contain no rows.');
    return errors;
  }
  if (payload.futures.length !== FUTURES.length) {
    errors.push(`Futures staging payload must contain exactly ${FUTURES.length} rows.`);
  }
  for (const [index, spec] of FUTURES.entries()) {
    const row = payload.futures[index];
    const label = `Futures staging futures[${index}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    if (row.symbol !== spec.symbol) errors.push(`${label}.symbol must be ${spec.symbol}.`);
    if (row.availability !== undefined && row.availability?.status !== 'unavailable') {
      errors.push(`${label}.availability.status must be unavailable.`);
    }
    if (row.availability?.status === 'unavailable') {
      if (row.availability.reason !== 'source_refresh_failed') errors.push(`${label}.availability.reason must be source_refresh_failed.`);
      if (!isOffsetIsoTimestamp(row.availability.checkedAt)) errors.push(`${label}.availability.checkedAt must be an offset-bearing ISO timestamp.`);
      if (typeof row.label !== 'string' || !row.label.trim()) errors.push(`${label}.label must be populated.`);
      if (row.value !== 'Unavailable') errors.push(`${label}.value must be Unavailable when the row is unavailable.`);
      if (typeof row.body !== 'string' || !row.body.trim()) errors.push(`${label}.body must explain unavailable data.`);
      continue;
    }
    for (const field of ['label', 'value', 'body']) {
      if (typeof row[field] !== 'string' || !row[field].trim()) errors.push(`${label}.${field} must be populated.`);
    }
    if (!['up', 'down', 'flat'].includes(row.dir)) errors.push(`${label}.dir must be up, down, or flat.`);
    if (row.quoteOnly !== undefined && row.quoteOnly !== true) errors.push(`${label}.quoteOnly must be true when present.`);
    if (row.quoteOnly === true) {
      if (!Array.isArray(row.series) || row.series.length) errors.push(`${label}.series must be empty for a quote-only row.`);
    } else if (!Array.isArray(row.series) || !isUsableFuturesChart(row.series)) {
      errors.push(`${label}.series must contain at least ${MIN_FUTURES_CHART_POINTS} chart points spanning ${MIN_FUTURES_CHART_SPAN_MINUTES} minutes.`);
    } else if (row.series.some((point) => !Array.isArray(point) || point.length < 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) || point[1] <= 0)) {
      errors.push(`${label}.series points must contain finite numeric times and positive prices.`);
    }
    if (!row.raw || typeof row.raw !== 'object' || Array.isArray(row.raw)) {
      errors.push(`${label}.raw must be an object.`);
      continue;
    }
    if (row.snapshotAt !== undefined && row.quoteOnly !== true) errors.push(`${label} snapshots must be quotes.`);
    if (!isExplicitFuturesContract(spec, row.raw.contractSymbol)) {
      errors.push(`${label}.raw.contractSymbol must identify an explicit ${spec.contractRoot} quarterly contract.`);
    }
    if (row.raw.instrumentType !== 'FUTURE') errors.push(`${label}.raw.instrumentType must be FUTURE.`);
    if (row.raw.exchangeName !== spec.contractExchange) errors.push(`${label}.raw.exchangeName must be ${spec.contractExchange}.`);
    if (row.quoteOnly === true) {
      const { price, previousClose, regularMarketTime, contractSymbol } = row.raw;
      const runAt = new Date(payload.compiledAt);
      if (!isOffsetIsoTimestamp(payload.compiledAt)
        || !validIndexSnapshot(spec, row.raw, payload.mode, runAt, row.snapshotAt)) {
        errors.push(`${label} invalid quote-only price, previousClose, contractSymbol or regularMarketTime.`);
      } else {
        const expected = indexQuoteRow(spec, { price, previousClose, regularMarketTime, symbol: contractSymbol }, payload.mode, row.chartError);
        for (const field of ['dir', 'value', 'body']) {
          if (row[field] !== expected[field]) errors.push(`${label}.${field} must match the quote.`);
        }
        for (const field of ['referencePrice', 'delta', 'pct', 'sessionDate']) {
          if (row.raw[field] !== expected.raw[field]) errors.push(`${label}.raw.${field} must match the quote.`);
        }
      }
      continue;
    }
    for (const field of ['price', 'regularMarketTime', 'referencePrice', 'previousClose', 'delta', 'pct']) {
      if (!Number.isFinite(row.raw[field])) errors.push(`${label}.raw.${field} must be numeric.`);
    }
    for (const field of ['price', 'referencePrice', 'previousClose']) {
      if (Number.isFinite(row.raw[field]) && row.raw[field] <= 0) errors.push(`${label}.raw.${field} must be positive.`);
    }
    if (payload.mode === 'session' && (!Number.isFinite(row.raw.sessionOpen) || row.raw.sessionOpen <= 0)) {
      errors.push(`${label}.raw.sessionOpen must be positive for Session Futures.`);
    }
    const expectedDir = row.raw.pct > 0 ? 'up' : row.raw.pct < 0 ? 'down' : 'flat';
    if (Number.isFinite(row.raw.pct) && row.dir !== expectedDir) errors.push(`${label}.dir must match raw.pct.`);
  }
  const unavailableRows = payload.futures.filter((row) => row?.availability?.status === 'unavailable');
  if (partial && unavailableRows.length === FUTURES.length) errors.push('Partial Futures staging must contain at least one available row.');
  if (!partial && unavailableRows.length) errors.push('Unavailable Futures rows require partial section availability diagnostics.');
  if (partial && Array.isArray(payload.availability?.failures)) {
    const failedSymbols = new Set();
    for (const failure of payload.availability.failures) {
      if (!FUTURES.some((spec) => spec.symbol === failure?.symbol)) errors.push(`Futures staging availability failure names unknown symbol ${failure?.symbol || '(blank)'}.`);
      else if (failedSymbols.has(failure.symbol)) errors.push(`Futures staging availability contains duplicate symbol ${failure.symbol}.`);
      else failedSymbols.add(failure.symbol);
      if (typeof failure?.message !== 'string' || !failure.message.trim()) errors.push(`Futures staging availability failure ${failure?.symbol || '(blank)'} must include a message.`);
    }
    for (const row of payload.futures) {
      const rowUnavailable = row?.availability?.status === 'unavailable';
      if (rowUnavailable !== failedSymbols.has(row?.symbol)) errors.push(`Futures staging availability failure must correspond to unavailable row ${row?.symbol || '(blank)'}.`);
    }
  }
  return errors;
}

function buildUnavailableFuturesPayload(mode, checkedAt = new Date()) {
  const timestamp = new Date(checkedAt).toISOString();
  return {
    compiledAt: timestamp,
    source: 'Yahoo Finance Chart API',
    mode,
    availability: {
      status: 'unavailable',
      reason: 'source_refresh_failed',
      checkedAt: timestamp
    },
    futures: []
  };
}

function unavailableFutureRow(spec, error, checkedAt = new Date()) {
  return {
    symbol: spec.symbol,
    label: spec.label,
    value: 'Unavailable',
    body: 'Current contract data is unavailable; retrying on the next update.',
    dir: 'flat',
    series: [],
    raw: {},
    availability: {
      status: 'unavailable',
      reason: 'source_refresh_failed',
      checkedAt: new Date(checkedAt).toISOString(),
      message: error?.message || String(error || 'source unavailable')
    }
  };
}

function parseArgs(argv) {
  const args = {
    input: DEFAULT_INPUT,
    output: DEFAULT_OUTPUT,
    timeoutMs: REQUEST_TIMEOUT_MS,
    delayMs: DEFAULT_FUTURES_DELAY_MS,
    yahooRateLimitRetries: DEFAULT_YAHOO_RATE_LIMIT_RETRIES,
    yahooRateLimitDelayMs: DEFAULT_YAHOO_RATE_LIMIT_DELAY_MS,
    compact: false,
    mode: 'premarket',
    asOf: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--input requires a path.');
      args.input = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--output') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--output requires a path.');
      args.output = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 1000) throw new Error('--timeout-ms must be a finite number of at least 1000 milliseconds.');
      args.timeoutMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--delay-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--delay-ms must be a finite nonnegative number.');
      args.delayMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--yahoo-rate-limit-retries') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--yahoo-rate-limit-retries must be a finite nonnegative number.');
      args.yahooRateLimitRetries = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--yahoo-rate-limit-delay-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--yahoo-rate-limit-delay-ms must be a finite nonnegative number.');
      args.yahooRateLimitDelayMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--compact') {
      args.compact = true;
      continue;
    }
    if (arg === '--as-of') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--as-of requires an ISO timestamp.');
      args.asOf = new Date(argv[i + 1]);
      if (Number.isNaN(args.asOf.getTime())) throw new Error('--as-of must be a valid ISO timestamp.');
      i += 1;
      continue;
    }
    if (arg === '--session') {
      args.mode = 'session';
      continue;
    }
    if (arg === '--premarket') {
      args.mode = 'premarket';
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return args;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/fetch_chart_data.js futures [options]

Options:
  --input PATH        Dashboard HTML containing the prior selected contracts
  --output PATH       JSON output path (default: generated/futures_module.json)
  --timeout-ms 10000  HTTP timeout in ms per request
  --delay-ms 750      Delay between futures requests and Yahoo host fallbacks
  --yahoo-rate-limit-retries 1      Retries for Yahoo rate limits and transient source errors
  --yahoo-rate-limit-delay-ms 3000  Fallback delay before retrying Yahoo rate limits
  --compact           Print one-line symbol summary
  --as-of TIMESTAMP   Fixed run timestamp used as compiledAt and data cutoff
  --session           Scope series to 8:30 AM-3:00 PM Central; store official times as 9:30 AM-4:00 PM Eastern
  --premarket         Use Yahoo's prior-close comparison (default)
  --help              Show this help
`);
}

function yahooFuturesChartUrl(host, symbol, args, rangeOverride = '') {
  const range = rangeOverride || (args.mode === 'session' ? '5d' : '1d');
  return `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=5m`;
}

function numberFormat(maximumFractionDigits = 2) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits });
}

function signedNumber(value) {
  const formatted = numberFormat(2).format(value);
  return value > 0 ? `+${formatted}` : formatted;
}

function timeText(epochSeconds) {
  if (!Number.isFinite(epochSeconds)) return 'Live update';
  return `Updated ${new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/Chicago',
    timeZoneName: 'short'
  }).format(new Date(epochSeconds * 1000))}`;
}

function chicagoClockMinutes(epochSeconds) {
  const seconds = Number(epochSeconds);
  if (!Number.isFinite(seconds)) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(seconds * 1000));
  const part = (type) => parts.find((item) => item.type === type)?.value || '';
  const hour = Number(part('hour'));
  const minute = Number(part('minute'));
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return (hour % 24) * 60 + minute;
}

function chicagoIsoDate(epochSeconds) {
  const seconds = Number(epochSeconds);
  if (!Number.isFinite(seconds)) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(seconds * 1000));
  const part = (type) => parts.find((item) => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function easternIsoDate(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function isRegularSessionPoint(timestamp) {
  const minutes = chicagoClockMinutes(timestamp);
  return minutes !== null && minutes >= 8 * 60 + 30 && minutes <= 15 * 60;
}

function chartSpanMinutes(points) {
  return points.length < 2 ? 0 : (points.at(-1)[0] - points[0][0]) / 60;
}

function isUsableFuturesChart(points) {
  return Array.isArray(points)
    && points.length >= MIN_FUTURES_CHART_POINTS
    && chartSpanMinutes(points) >= MIN_FUTURES_CHART_SPAN_MINUTES;
}

function isWeekendChicago(date) {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'short'
  }).format(date);
  return weekday === 'Sat' || weekday === 'Sun';
}

function downsample(points, maxPoints = 72) {
  if (points.length <= maxPoints) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  return Array.from({ length: maxPoints }, (_value, index) => {
    const sourceIndex = Math.round(index * step);
    return points[sourceIndex];
  });
}

function parsePricePoints(payload) {
  const result = payload?.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  return timestamps.map((timestamp, index) => {
    const price = Number(closes[index]);
    return Number.isFinite(timestamp) && Number.isFinite(price) && price > 0
      ? [timestamp, price]
      : null;
  }).filter(Boolean);
}

function withLatestQuotePoint(points, quoteTime, quotePrice) {
  const normalized = Array.isArray(points) ? points.slice() : [];
  if (!Number.isFinite(quoteTime) || !Number.isFinite(quotePrice) || quotePrice <= 0) {
    return normalized;
  }
  if (!normalized.length) {
    return [[quoteTime, quotePrice]];
  }

  const lastPoint = normalized[normalized.length - 1];
  const lastTime = Number(lastPoint?.[0]);
  if (!Number.isFinite(lastTime)) {
    normalized.push([quoteTime, quotePrice]);
    return normalized;
  }
  if (quoteTime > lastTime) {
    normalized.push([quoteTime, quotePrice]);
    return normalized;
  }
  if (quoteTime === lastTime) {
    normalized[normalized.length - 1] = [quoteTime, quotePrice];
  }
  return normalized;
}

function easternCashOpen(runAt) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(runAt);
  const value = (type) => Number(parts.find((part) => part.type === type)?.value);
  const year = value('year');
  const month = value('month');
  const day = value('day');
  const targetUtc = Date.UTC(year, month - 1, day, 9, 30);
  const observed = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(new Date(targetUtc));
  const observedValue = (type) => Number(observed.find((part) => part.type === type)?.value);
  const targetLocalMs = Date.UTC(year, month - 1, day, 9, 30);
  const observedLocalMs = Date.UTC(
    observedValue('year'),
    observedValue('month') - 1,
    observedValue('day'),
    observedValue('hour'),
    observedValue('minute')
  );
  return new Date(targetUtc + targetLocalMs - observedLocalMs);
}

function premarketCutoff(runAt) {
  const runTime = runAt instanceof Date ? runAt : new Date(runAt);
  if (Number.isNaN(runTime.getTime())) throw new Error('Premarket run time must be a valid date.');
  const cashOpen = easternCashOpen(runTime);
  return new Date(Math.min(runTime.getTime(), cashOpen.getTime()));
}

function regularSessionComparison(points, symbol) {
  const sessions = new Map();
  for (const point of points) {
    const [timestamp] = point;
    if (!isRegularSessionPoint(timestamp)) continue;
    const date = chicagoIsoDate(timestamp);
    if (!date) continue;
    if (!sessions.has(date)) sessions.set(date, []);
    sessions.get(date).push(point);
  }

  const sessionDates = [...sessions.keys()].sort().filter((date) => isUsableFuturesChart(sessions.get(date)));
  if (sessionDates.length < 2) {
    throw new Error(`${symbol} response did not include at least two usable regular-session windows`);
  }

  const sessionDate = sessionDates[sessionDates.length - 1];
  const referenceDate = sessionDates[sessionDates.length - 2];
  const sessionPoints = sessions.get(sessionDate);
  const referencePoint = sessions.get(referenceDate).at(-1);
  if (!isUsableFuturesChart(sessionPoints) || !referencePoint) {
    throw new Error(`${symbol} response did not include usable regular-session comparison points`);
  }

  return {
    sessionDate,
    sessionPoints,
    referenceDate,
    referenceTime: referencePoint[0],
    referencePrice: referencePoint[1]
  };
}

function latestRegularSessionClose(points, symbol, latestTimestamp = Number.POSITIVE_INFINITY, beforeDate = '') {
  const cutoffTimestamp = Number.isFinite(latestTimestamp)
    ? latestTimestamp
    : Number.POSITIVE_INFINITY;
  const sessions = new Map();
  for (const point of points) {
    const [timestamp] = point;
    if (timestamp > cutoffTimestamp) continue;
    if (!isRegularSessionPoint(timestamp)) continue;
    const date = chicagoIsoDate(timestamp);
    if (beforeDate && date >= beforeDate) continue;
    if (!date) continue;
    if (!sessions.has(date)) sessions.set(date, []);
    sessions.get(date).push(point);
  }

  const referenceDate = [...sessions.keys()].sort().at(-1);
  const referencePoint = referenceDate ? sessions.get(referenceDate)?.at(-1) : null;
  if (!referencePoint) {
    throw new Error(`${symbol} response did not include a usable prior regular-session close`);
  }
  return {
    referenceDate,
    referenceTime: referencePoint[0]
  };
}

function parseFuture(spec, payload, args, referencePayload = null, runAt = new Date()) {
  const meta = payload?.chart?.result?.[0]?.meta;
  const previousClose = Number(meta?.chartPreviousClose);
  const quotePrice = Number(meta?.regularMarketPrice);
  const quoteTime = Number(meta?.regularMarketTime);
  if (!Number.isFinite(quotePrice) || !Number.isFinite(previousClose)) {
    throw new Error(`${spec.symbol} response was missing price metadata`);
  }

  const pricePoints = parsePricePoints(payload);
  const referencePoints = args.mode === 'premarket' ? parsePricePoints(referencePayload) : [];
  const sessionComparison = args.mode === 'session'
    ? regularSessionComparison(pricePoints, spec.symbol)
    : null;
  const cutoff = args.mode === 'premarket' ? premarketCutoff(runAt) : null;
  const premarketReference = args.mode === 'premarket'
    ? latestRegularSessionClose(referencePoints, spec.symbol, cutoff?.getTime() / 1000, easternIsoDate(runAt))
    : null;
  const boundedPricePoints = cutoff
    ? pricePoints.filter(([timestamp]) => timestamp <= cutoff.getTime() / 1000)
    : pricePoints;
  const boundedQuoteTime = cutoff && quoteTime > cutoff.getTime() / 1000 ? null : quoteTime;
  let fallbackSessionComparison = null;
  let comparisonPoints = sessionComparison
    ? sessionComparison.sessionPoints
    : withLatestQuotePoint(boundedPricePoints, boundedQuoteTime, quotePrice);
  if (!sessionComparison && !isUsableFuturesChart(comparisonPoints) && isWeekendChicago(runAt) && referencePoints.length) {
    fallbackSessionComparison = regularSessionComparison(referencePoints, spec.symbol);
    comparisonPoints = fallbackSessionComparison.sessionPoints;
  }
  if (!isUsableFuturesChart(comparisonPoints)) {
    throw new Error(`${spec.symbol} response did not include a usable futures chart`);
  }

  const activeSessionComparison = sessionComparison || fallbackSessionComparison;
  const referencePrice = activeSessionComparison ? activeSessionComparison.referencePrice : previousClose;
  const price = comparisonPoints.at(-1)[1];
  const regularMarketTime = comparisonPoints.at(-1)[0];
  const referenceLabel = activeSessionComparison ? '4 PM ET close' : 'prior close';
  const delta = price - referencePrice;
  const pct = referencePrice ? (delta / referencePrice) * 100 : 0;

  return {
    label: spec.label,
    symbol: spec.symbol,
    value: signedPct(pct),
    dir: delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat',
    body: `${numberFormat(2).format(price)} last · ${signedNumber(delta)} vs ${referenceLabel} · ${timeText(regularMarketTime)}`,
    series: downsample(comparisonPoints),
    raw: {
      contractSymbol: meta?.symbol || null,
      instrumentType: meta?.instrumentType || null,
      exchangeName: meta?.exchangeName || null,
      ...(activeSessionComparison || premarketReference ? {
        marketTimeZone: 'America/New_York'
      } : {}),
      price,
      regularMarketTime: Number(regularMarketTime) || null,
      referencePrice,
      referenceLabel,
      ...(activeSessionComparison || premarketReference ? {
        referenceDate: activeSessionComparison?.referenceDate || premarketReference.referenceDate,
        referenceTime: activeSessionComparison?.referenceTime || premarketReference.referenceTime,
        referenceCloseEastern: '4:00 PM ET'
      } : {}),
      quotePrice: price,
      quoteTime: Number.isFinite(regularMarketTime) ? regularMarketTime : null,
      previousClose,
      ...(activeSessionComparison ? {
        sessionDate: activeSessionComparison.sessionDate,
        sessionStartEastern: '9:30 AM ET',
        sessionEndEastern: '4:00 PM ET',
        sessionOpen: comparisonPoints[0][1],
        sessionOpenTime: comparisonPoints[0][0]
      } : {}),
      delta,
      pct
    }
  };
}

function validIndexQuoteTime(seconds, runAt, mode) {
  if (!freshFuturesTime(seconds, runAt) || isWeekendChicago(runAt)) return false;
  if (mode === 'premarket') return seconds * 1000 <= premarketCutoff(runAt).getTime();
  const open = easternCashOpen(runAt).getTime();
  // Quotes may include the hour after the cash close, up to the 5 PM ET trading halt.
  return seconds * 1000 >= open && seconds * 1000 <= open + 450 * 60_000;
}

function validIndexSnapshot(spec, raw, mode, runAt, snapshotAt) {
  const { price, previousClose, regularMarketTime, contractSymbol } = raw;
  if (!Number.isFinite(price) || price <= 0
    || (previousClose !== null && (!Number.isFinite(previousClose) || previousClose <= 0))
    || !futuresContractCandidates(spec, runAt).includes(contractSymbol)) return false;
  if (snapshotAt === undefined) return validIndexQuoteTime(regularMarketTime, runAt, mode);
  if (!isOffsetIsoTimestamp(snapshotAt)) return false;
  const captured = new Date(snapshotAt);
  const today = chicagoIsoDate(runAt.getTime() / 1000);
  if (captured > runAt || chicagoIsoDate(captured.getTime() / 1000) !== today
    || !Number.isSafeInteger(regularMarketTime) || regularMarketTime <= 0
    || regularMarketTime * 1000 > captured.getTime() || chicagoIsoDate(regularMarketTime) !== today) return false;
  // A chart can be fetched after its window closes. Test its last point against
  // the chart cutoff, while a standalone quote must have been fresh at capture.
  if (raw.referenceLabel === (mode === 'session' ? '4 PM ET close' : 'prior close')) {
    const close = easternCashOpen(captured).getTime() + (mode === 'session' ? 390 : 0) * 60000;
    return previousClose !== null && validIndexQuoteTime(regularMarketTime, new Date(Math.min(close, captured.getTime())), mode);
  }
  return raw.referenceLabel === undefined && validIndexQuoteTime(regularMarketTime, captured, mode);
}

function indexQuoteRow(spec, quote, mode, chartError) {
  const { price, previousClose, regularMarketTime, symbol } = quote;
  const delta = previousClose === null ? null : price - previousClose;
  const pct = previousClose === null ? null : delta / previousClose * 100;
  return {
    symbol: spec.symbol, label: spec.label, quoteOnly: true, chartError, series: [],
    value: pct === null ? '—' : signedPct(pct),
    dir: delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat',
    body: [`${numberFormat(2).format(price)} last`, delta === null ? 'Previous close unavailable' : `${signedNumber(delta)} vs previous close`, timeText(regularMarketTime)].join(' · '),
    raw: {
      contractSymbol: symbol, instrumentType: 'FUTURE', exchangeName: spec.contractExchange,
      price, regularMarketTime, previousClose, referencePrice: previousClose, delta, pct,
      ...(mode === 'session' ? { sessionDate: easternIsoDate(new Date(regularMarketTime * 1000)) } : {})
    }
  };
}

async function fetchFuture(spec, args, runAt = new Date(), priorContract = '', dependencies = {}) {
  const calendarCandidates = futuresContractCandidates(spec, runAt);
  const previousContract = calendarCandidates.includes(priorContract) ? priorContract : '';
  const fetchPayload = dependencies.fetchFuturesPayload || (async (symbol, range) => (
    await fetchYahooChartJson(
      (host) => yahooFuturesChartUrl(host, symbol, args, range),
      args
    )
  ).payload);
  const requestErrors = [];
  let requestCount = 0;
  const loadPayload = async (symbol, range) => {
    if (requestCount && args.delayMs) await (dependencies.sleep || sleep)(args.delayMs);
    requestCount += 1;
    try {
      return assertFuturesPayload(spec, symbol, await fetchPayload(symbol, range, args));
    } catch (error) {
      requestErrors.push(`${symbol}: ${error.message}`);
      return null;
    }
  };

  const matchRange = args.mode === 'session' ? '5d' : '1d';
  const aliasPayload = await loadPayload(spec.symbol, matchRange);
  const contractPayloads = new Map();
  for (const symbol of calendarCandidates) {
    const payload = await loadPayload(symbol, matchRange);
    if (payload) contractPayloads.set(symbol, payload);
  }

  const latestCompletedByContract = new Map([...contractPayloads].map(([symbol, payload]) => [
    symbol,
    futuresMatchBars(payload, runAt).at(-1)?.timestamp
  ]));
  const freshestCompleted = Math.max(
    ...[...latestCompletedByContract.values()].filter(Number.isFinite)
  );
  // An expired contract can remain queryable with old bars. Give prior/calendar
  // preference only to candidates no more than one completed bucket behind.
  const eligibleContractPayloads = new Map([...contractPayloads].filter(([symbol]) => {
    const timestamp = latestCompletedByContract.get(symbol);
    return Number.isFinite(timestamp) && timestamp >= freshestCompleted - 300;
  }));
  const matchedContract = aliasPayload
    ? resolveFuturesContract(aliasPayload, eligibleContractPayloads, runAt)
    : '';
  // A confirmed match can advance the roll; otherwise prior identity keeps the
  // row available, and calendar order bootstraps dashboards without that field.
  // Every option here still uses a fresh explicit-contract payload from this run.
  const selectionOrder = [...new Set([
    matchedContract,
    previousContract,
    ...calendarCandidates
  ].filter(Boolean))];
  const parseErrors = [];
  for (const symbol of selectionOrder) {
    const payload = eligibleContractPayloads.get(symbol);
    if (!payload) continue;
    // Premarket uses a one-day display series but must obtain its reference from
    // the same explicit contract's five-day history, never from the mixed alias.
    const referencePayload = args.mode === 'premarket'
      ? await loadPayload(symbol, '5d')
      : null;
    if (args.mode === 'premarket' && !referencePayload) continue;
    try {
      return parseFuture(spec, payload, args, referencePayload, runAt);
    } catch (error) {
      parseErrors.push(`${symbol}: ${error.message}`);
    }
  }

  if (!eligibleContractPayloads.size) parseErrors.push(`${spec.symbol} no completed five-minute contract bars`);
  const chartError = [...requestErrors, ...parseErrors].join(' | ');
  try {
    const quote = matchingFuturesQuote(spec.symbol, spec.contractExchange, aliasPayload, contractPayloads, runAt);
    if (!validIndexQuoteTime(quote.regularMarketTime, runAt, args.mode)) throw new Error('quote outside edition window');
    return indexQuoteRow(spec, quote, args.mode, chartError);
  } catch (error) {
    throw new Error(`${chartError} | ${error.message}`);
  }
}

function futuresOutput(args, checkedAt, results, failures) {
  if (failures.length === FUTURES.length) return { ...buildUnavailableFuturesPayload(args.mode, checkedAt), chartErrors: failures };
  return {
    compiledAt: checkedAt.toISOString(),
    source: 'Yahoo Finance Chart API',
    mode: args.mode,
    ...(failures.length ? {
      availability: {
        status: 'partial',
        reason: 'source_refresh_failed',
        checkedAt: checkedAt.toISOString(),
        failures
      }
    } : {}),
    futures: results
  };
}

// Called once by Prepare after validation, including when the fetch process failed.
function recoverFuturesSnapshots(payload, directory) {
  const { mode, compiledAt } = payload;
  const runAt = new Date(compiledAt);
  const file = path.join(directory, `futures_${mode}_snapshots.json`);
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Cannot read ${mode} snapshots: ${error.message}`);
  }
  const snapshots = {};
  const failures = [];
  let refreshed = false;
  let recovered = false;
  const rows = FUTURES.map((spec, index) => {
    const row = payload.futures[index];
    const prior = saved?.mode === mode && saved.snapshots?.[spec.symbol];
    if (prior && prior.snapshotAt !== undefined && validIndexSnapshot(spec, prior, mode, runAt, prior.snapshotAt)) {
      snapshots[spec.symbol] = prior;
    }
    if (row && !row.availability) {
      const { contractSymbol, regularMarketTime, price, referencePrice } = row.raw;
      const snapshot = {
        contractSymbol, regularMarketTime, price, previousClose: referencePrice, snapshotAt: compiledAt,
        ...(!row.quoteOnly ? { referenceLabel: row.raw.referenceLabel } : {})
      };
      if (!row.snapshotAt && validIndexSnapshot(spec, snapshot, mode, runAt, compiledAt)
        && (!snapshots[spec.symbol] || regularMarketTime >= prior.regularMarketTime)) {
        snapshots[spec.symbol] = snapshot;
        refreshed = true;
      }
      return row;
    }
    const message = row?.availability?.message || payload.chartErrors?.find(item => item.symbol === spec.symbol)?.message || 'Source unavailable';
    const snapshot = snapshots[spec.symbol];
    if (!snapshot) {
      failures.push({ symbol: spec.symbol, message });
      return row || unavailableFutureRow(spec, new Error(message), runAt);
    }
    recovered = true;
    const quote = indexQuoteRow(spec, { ...snapshot, symbol: snapshot.contractSymbol }, mode, message);
    quote.snapshotAt = snapshot.snapshotAt;
    if (snapshot.referenceLabel) quote.raw.referenceLabel = snapshot.referenceLabel;
    return quote;
  });
  if (refreshed) {
    try {
      atomicWriteJson(file, { mode, snapshots });
    } catch (error) {
      console.warn(`Cannot save ${mode} snapshots: ${error.message}`);
    }
  }
  if (!recovered) return payload;
  const result = futuresOutput({ mode }, runAt, rows, failures);
  const errors = validateFuturesPayload(result, { expectedMode: mode });
  if (!errors.length) return result;
  console.warn(`Ignoring invalid ${mode} recovery: ${errors.join(' ')}`);
  return payload;
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  const args = parseArgs(argv);
  const checkedAt = args.asOf || (dependencies.now instanceof Date ? dependencies.now : scheduledNow());
  const previousContracts = dependencies.priorContracts || priorFuturesContracts(args.input);
  const results = FUTURES.map((spec) => unavailableFutureRow(
    spec,
    new Error('Refresh did not complete before this staging snapshot.'),
    checkedAt
  ));
  const failuresBySymbol = new Map(FUTURES.map((spec) => [
    spec.symbol,
    { symbol: spec.symbol, message: 'Refresh did not complete before this staging snapshot.' }
  ]));
  const writeJson = dependencies.writeJson || atomicWriteJson;
  const writeProgress = () => {
    // Output is a staging payload; the published page renders embedded futuresModule.futures only.
    const progressOutput = futuresOutput(args, checkedAt, results, [...failuresBySymbol.values()]);
    const progressErrors = validateFuturesPayload(progressOutput, { expectedMode: args.mode });
    if (progressErrors.length) throw new Error(`Generated Futures staging payload is invalid: ${progressErrors.join(' ')}`);
    writeJson(args.output, progressOutput);
  };

  for (const [index, spec] of FUTURES.entries()) {
    try {
      results[index] = await (dependencies.fetchFuture || fetchFuture)(
        spec,
        args,
        checkedAt,
        previousContracts.get(spec.symbol) || '',
        dependencies
      );
      failuresBySymbol.delete(spec.symbol);
    } catch (error) {
      failuresBySymbol.set(spec.symbol, { symbol: spec.symbol, message: error?.message || 'source unavailable' });
      results[index] = unavailableFutureRow(spec, error, checkedAt);
    }
    if (index < FUTURES.length - 1) {
      writeProgress();
      if (args.delayMs) await (dependencies.sleep || sleep)(args.delayMs);
    }
  }

  const failures = [...failuresBySymbol.values()];
  const output = futuresOutput(args, checkedAt, results, failures);
  const errors = validateFuturesPayload(output, { expectedMode: args.mode });
  if (errors.length) throw new Error(`Generated Futures staging payload is invalid: ${errors.join(' ')}`);
  writeJson(args.output, output);

  if (args.compact) {
    process.stdout.write(results.map((row) => `${row.symbol} ${row.value}`).join(' | '));
    process.stdout.write('\n');
  } else {
    process.stdout.write(`Wrote ${args.output}\n`);
  }
}

  return {
    buildUnavailableFuturesPayload,
    easternCashOpen,
    fetchFuture,
    futuresContractCandidates,
    parseArgs,
    parseFuture,
    premarketCutoff,
    priorFuturesContracts,
    recoverFuturesSnapshots,
    resolveFuturesContract,
    run: main,
    scheduledNow,
    validateFuturesPayload
  };
})();

function parseArgs(argv) {
  const args = {
    input: DEFAULT_INPUT,
    output: DEFAULT_OUTPUT,
    days: DEFAULT_DAYS,
    timeoutMs: REQUEST_TIMEOUT_MS,
    delayMs: 250,
    yahooRateLimitRetries: DEFAULT_YAHOO_RATE_LIMIT_RETRIES,
    yahooRateLimitDelayMs: DEFAULT_YAHOO_RATE_LIMIT_DELAY_MS,
    asOf: null,
    tickers: [],
    compact: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--input requires a path.');
      args.input = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--output') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--output requires a path.');
      args.output = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--days') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 5) throw new Error('--days must be a finite number of at least 5 days.');
      args.days = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 1000) throw new Error('--timeout-ms must be a finite number of at least 1000 milliseconds.');
      args.timeoutMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--as-of') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--as-of requires an ISO timestamp.');
      args.asOf = new Date(argv[i + 1]);
      if (Number.isNaN(args.asOf.getTime())) throw new Error('--as-of must be a valid ISO timestamp.');
      i += 1;
      continue;
    }
    if (arg === '--delay-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--delay-ms must be a finite nonnegative number.');
      args.delayMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--yahoo-rate-limit-retries') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--yahoo-rate-limit-retries must be a finite nonnegative number.');
      args.yahooRateLimitRetries = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--yahoo-rate-limit-delay-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 0) throw new Error('--yahoo-rate-limit-delay-ms must be a finite nonnegative number.');
      args.yahooRateLimitDelayMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--ticker') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--ticker requires a symbol.');
      args.tickers.push(String(argv[i + 1]).trim().toUpperCase());
      i += 1;
      continue;
    }
    if (arg === '--compact') {
      args.compact = true;
      continue;
    }
    if (arg === '--embed-compact' || arg === '--embed-source') {
      throw new Error('Direct dashboard writes are not supported; use run_daily_update.js --apply-chart-data-json or --sync-chart-quotes.');
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return args;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/fetch_chart_data.js [options]
       node scripts/fetch_chart_data.js futures [options]

Options:
  --input PATH        Dashboard HTML to read (default: daily_financial_news.html)
  --output PATH       Unified chart JSON output path (default: generated/chart_data.json)
  --days 1826         Calendar days of daily history to request
  --timeout-ms 15000  HTTP timeout in ms per request
  --as-of TIMESTAMP   Fixed run timestamp used as generatedAt and chart cutoff
  --delay-ms 250      Delay between source requests
  --yahoo-rate-limit-retries 1      Retries for Yahoo rate limits and transient source errors
  --yahoo-rate-limit-delay-ms 3000  Fallback delay before retrying Yahoo rate limits
  --ticker SYMBOL     Fetch only this dashboard ticker (repeatable)
  --compact           Print one-line series summary
  --help              Show this help
`);
}

function loadEnv(file = path.resolve(process.cwd(), '.env')) {
  if (envLoaded) return;
  envLoaded = true;
  if (process.env.DASHBOARD_TEST_NO_API_CREDENTIALS === '1') return;
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index < 0) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && !process.env[key]) process.env[key] = value;
  }
}

function readDashboardData(input) {
  const html = fs.readFileSync(input, 'utf8');
  return JSON.parse(singleScriptBlockById(html, 'dashboard-data', { type: 'application/json' }).content);
}

function configuredChartRows() {
  return CONFIGURED_CHART_ROWS.map(([name, ticker, sourceSymbol], index) => ({
    index, section: 'tape', name, ticker, sourceSymbol
  }));
}

function readChartableRows(input) {
  const data = readDashboardData(input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('dashboard-data root must be an object');
  if (!data.tape || typeof data.tape !== 'object' || Array.isArray(data.tape)) throw new Error('dashboard-data tape must be an object');
  if (!Array.isArray(data.tape.rows)) throw new Error('dashboard-data tape.rows must be an array');
  return configuredChartRows();
}

function readEmbeddedChartPayload(input) {
  try {
    const html = fs.readFileSync(input, 'utf8');
    const payload = roundChartPayload(JSON.parse(singleScriptBlockById(html, 'chart-data', { type: 'application/json' }).content));
    return Array.isArray(payload.series) ? payload : null;
  } catch (_error) {
    return null;
  }
}

function isoDateFromDate(date) {
  return date.toISOString().slice(0, 10);
}

function isoDateFromEpochSeconds(value) {
  return isoDateFromDate(new Date(value * 1000));
}

function isoDateFromEpochSecondsInTimeZone(value, timeZone) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date(seconds * 1000));
    const part = (type) => parts.find((item) => item.type === type)?.value || '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  } catch (_error) {
    return '';
  }
}

function monthKeysBetween(startDate, endDate) {
  const keys = [];
  const cursor = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
  const endKey = endDate.getUTCFullYear() * 100 + endDate.getUTCMonth() + 1;
  while ((cursor.getUTCFullYear() * 100 + cursor.getUTCMonth() + 1) <= endKey) {
    keys.push(`${cursor.getUTCFullYear()}${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return keys;
}

function fetchText(url, args, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseReceived = false;
    let body = '';
    let response;
    const finishError = (reason) => {
      if (settled) return;
      settled = true;
      const statusCode = Number.isFinite(response?.statusCode) ? response.statusCode : null;
      const message = String(reason?.message || reason || 'Response body was incomplete');
      const error = new Error(statusCode === null ? message : `HTTP ${statusCode}: ${message}`);
      if (statusCode !== null) {
        error.statusCode = statusCode;
        error.headers = response.headers || {};
      }
      error.transient = statusCode === null || (statusCode >= 200 && statusCode < 300)
        || [408, 425, 429, 500, 502, 503, 504].includes(statusCode);
      error.bodyPreview = body.slice(0, 240).trim();
      if (response?.destroy && !response.destroyed) response.destroy();
      reject(error);
    };
    const req = https.get(url, {
      timeout: args.timeoutMs,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Daily-Financial-Dashboard/1.0',
        'Accept': 'application/json,text/xml,application/xml,text/plain,*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Connection': 'close',
        ...headers
      }
    }, (res) => {
      responseReceived = true;
      response = res;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (settled) return;
        body += chunk;
      });
      res.on('aborted', () => finishError(new Error('Response aborted before completion')));
      res.on('error', finishError);
      res.on('close', () => {
        if (!settled && !res.complete) finishError(new Error('Response closed before completion'));
      });
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) {
          finishError(new Error('Response ended before completion'));
          return;
        }
        settled = true;
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 160).trim()}`);
          error.statusCode = res.statusCode;
          error.headers = res.headers || {};
          error.bodyPreview = body.slice(0, 240).trim();
          reject(error);
          return;
        }
        resolve(body);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${args.timeoutMs}ms`));
    });
    req.on('error', (error) => {
      if (settled) return;
      if (responseReceived) finishError(error);
      else {
        settled = true;
        reject(error);
      }
    });
  });
}

async function fetchJson(url, args, headers) {
  const text = await fetchText(url, args, headers);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error.message}`);
  }
}

function yahooChartUrl(host, symbol, startDate, endDate) {
  const period1 = Math.floor(startDate.getTime() / 1000);
  const period2 = Math.floor((endDate.getTime() + 24 * 60 * 60 * 1000) / 1000);
  const params = new URLSearchParams({
    period1: String(period1),
    period2: String(period2),
    interval: '1d',
    events: 'history',
    includePrePost: 'false'
  });
  return `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${params.toString()}`;
}

function finnhubQuoteUrl(symbol, token) {
  const params = new URLSearchParams({
    symbol,
    token
  });
  return `https://${FINNHUB_HOST}/api/v1/quote?${params.toString()}`;
}

function eodhdMoveUrl(token, startDate, endDate) {
  const freeHistoryStart = new Date(endDate.getTime() - EODHD_FREE_HISTORY_DAYS * 24 * 60 * 60 * 1000);
  const requestedStart = startDate > freeHistoryStart ? startDate : freeHistoryStart;
  const params = new URLSearchParams({
    api_token: token,
    from: isoDateFromDate(requestedStart),
    to: isoDateFromDate(endDate),
    period: 'd',
    order: 'a',
    fmt: 'json'
  });
  return `https://${EODHD_HOST}/api/eod/${EODHD_MOVE_SYMBOL}?${params.toString()}`;
}

function treasuryXmlUrl(monthKey) {
  const params = new URLSearchParams({
    data: 'daily_treasury_yield_curve',
    field_tdr_date_value_month: monthKey
  });
  return `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?${params.toString()}`;
}

function asFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asStoredChartNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function fourDecimalNumber(value) {
  const numeric = asStoredChartNumber(value);
  if (numeric === null) return null;
  const scale = 10 ** 4;
  const epsilon = Math.sign(numeric || 1) * Number.EPSILON * Math.max(1, Math.abs(numeric));
  return Math.round((numeric + epsilon) * scale) / scale;
}

function objectBar(bar) {
  if (Array.isArray(bar)) {
    const [time, open, high, low, close, volume] = bar;
    return {
      time,
      open,
      high,
      low,
      close,
      ...(volume === null || volume === undefined ? {} : { volume })
    };
  }
  return bar && typeof bar === 'object' ? bar : {};
}

function compactChartBar(rawBar) {
  const bar = objectBar(rawBar);
  const volume = asStoredChartNumber(bar.volume);
  return [
    String(bar.time || ''),
    fourDecimalNumber(bar.open),
    fourDecimalNumber(bar.high),
    fourDecimalNumber(bar.low),
    fourDecimalNumber(bar.close),
    volume === null ? null : Math.round(volume)
  ];
}

function roundChartPayload(payload) {
  return {
    ...payload,
    series: (Array.isArray(payload?.series) ? payload.series : []).map((series) => {
      const seriesFields = series || {};
      const quote = seriesFields.quote && typeof seriesFields.quote === 'object' && !Array.isArray(seriesFields.quote)
        ? {
            ...seriesFields.quote,
            last: fourDecimalNumber(seriesFields.quote.last),
            previous: seriesFields.quote.previous === null ? null : fourDecimalNumber(seriesFields.quote.previous),
            ...(seriesFields.quote.open === undefined ? {} : { open: fourDecimalNumber(seriesFields.quote.open) }),
            ...(seriesFields.quote.high === undefined ? {} : { high: fourDecimalNumber(seriesFields.quote.high) }),
            ...(seriesFields.quote.low === undefined ? {} : { low: fourDecimalNumber(seriesFields.quote.low) })
          }
        : seriesFields.quote;
      return {
        ...seriesFields,
        ...(quote === undefined ? {} : { quote }),
        ...(seriesFields.realizedPrice && Array.isArray(seriesFields.realizedPrice.values) ? {
          realizedPrice: {
            ...seriesFields.realizedPrice,
            values: seriesFields.realizedPrice.values.map((point) => point && typeof point === 'object' && !Array.isArray(point)
              ? { ...point, value: fourDecimalNumber(point.value) }
              : point)
          }
        } : {}),
        bars: (Array.isArray(series?.bars) ? series.bars : []).map((rawBar) => {
          const bar = objectBar(rawBar);
          return {
            time: String(bar.time || ''),
            open: fourDecimalNumber(bar.open),
            high: fourDecimalNumber(bar.high),
            low: fourDecimalNumber(bar.low),
            close: fourDecimalNumber(bar.close),
            ...(asStoredChartNumber(bar.volume) === null ? {} : { volume: Math.round(bar.volume) })
          };
        })
      };
    })
  };
}

function compactChartPayload(payload) {
  const rounded = roundChartPayload(payload);
  return {
    ...rounded,
    barEncoding: 'tuple-v1',
    series: rounded.series.map((series) => ({
      ...series,
      bars: series.bars.map(compactChartBar)
    }))
  };
}

function buildChartDataFallback(canonicalChartData, checkedAt = new Date()) {
  if (canonicalChartData?.availability?.status === 'unavailable') return buildUnavailableChartData(checkedAt);
  const timestamp = new Date(checkedAt).toISOString();
  const rounded = roundChartPayload(canonicalChartData);
  const carriedSeries = [];
  for (const row of configuredChartRows()) {
    const prior = (Array.isArray(rounded.series) ? rounded.series : [])
      .find((item) => String(item?.ticker || '').toUpperCase() === row.ticker);
    if (!prior || prior.sourceSymbol !== row.sourceSymbol) return buildUnavailableChartData(timestamp);
    const result = validateChartSeriesContract(prior, { ...row, name: '' });
    if (result.errors.length) return buildUnavailableChartData(timestamp);
    const renamed = prior.name !== row.name;
    const carried = carriedForwardChartSeries({ ...result.series, name: row.name }, timestamp);
    if (renamed) carried.quoteRevision = timestamp;
    carriedSeries.push(carried);
  }
  // Mark the payload and each series stale so renderers and validators cannot
  // treat carried-forward chart history as freshly reviewed market data.
  const fallback = {
    ...rounded,
    availability: {
      status: 'carried_forward',
      reason: 'source_refresh_failed',
      checkedAt: timestamp
    },
    series: carriedSeries
  };
  if (validateChartStagingPayload(fallback, configuredChartRows()).length) return buildUnavailableChartData(timestamp);
  return fallback;
}

function buildUnavailableChartData(checkedAt = new Date()) {
  const timestamp = new Date(checkedAt).toISOString();
  return {
    schemaVersion: 1,
    generatedAt: timestamp,
    availability: {
      status: 'unavailable',
      reason: 'source_refresh_failed',
      checkedAt: timestamp
    },
    series: []
  };
}

function carriedForwardChartSeries(prior, checkedAt) {
  const { realizedPrice, ...corePrior } = prior;
  return {
    ...corePrior,
    ...(realizedPrice === undefined || !REALIZED_PRICE_ASSETS.has(prior.ticker) ? {} : {
      realizedPrice: priorRealizedPriceOverlay(prior.ticker, realizedPrice, checkedAt),
      quoteRevision: checkedAt
    }),
    availability: {
      status: 'carried_forward',
      reason: 'source_refresh_failed',
      checkedAt
    }
  };
}

function isChartQuoteRevision(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function isQuoteObservedAt(value) {
  return isIsoDate(value) || isChartQuoteRevision(value);
}

// Supplemental history has its own gate: a bad overlay never disqualifies the
// otherwise usable quote/history bundle from per-series carry-forward.
function validateRealizedPriceOverlay(overlay, ticker, { label = `${ticker}.realizedPrice` } = {}) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return [`${label} must be an object.`];
  const errors = [];
  if (!REALIZED_PRICE_ASSETS.has(ticker) || overlay.asset !== REALIZED_PRICE_ASSETS.get(ticker)) errors.push(`${label}.asset must match BTC, ETH, or XRP.`);
  if (overlay.source !== 'Coin Metrics Community API' || overlay.sourceKey !== 'coin_metrics_community') errors.push(`${label} must identify Coin Metrics Community API.`);
  if (!['fresh', 'stale', 'unavailable'].includes(overlay.freshness)) errors.push(`${label}.freshness is invalid.`);
  if (!isChartQuoteRevision(overlay.checkedAt)) errors.push(`${label}.checkedAt must be an offset-bearing ISO timestamp.`);
  if (overlay.freshness === 'fresh' ? overlay.reason !== undefined : overlay.reason !== 'source_refresh_failed') errors.push(`${label}.reason must match freshness.`);
  if (!Array.isArray(overlay.values)) return [...errors, `${label}.values must be an array.`];
  if (overlay.freshness === 'unavailable') {
    if (overlay.values.length || overlay.observedAt !== null) errors.push(`${label} unavailable history must be empty with observedAt null.`);
    return errors;
  }
  if (overlay.values.length < 2) errors.push(`${label}.values must contain at least two daily observations.`);
  let previousTime = '';
  const completedDate = isChartQuoteRevision(overlay.checkedAt)
    ? isoDateFromDate(new Date(Date.parse(overlay.checkedAt) - 86400000))
    : '';
  for (const [index, point] of overlay.values.entries()) {
    if (!point || typeof point !== 'object' || Array.isArray(point)
      || Object.keys(point).some((key) => !['time', 'value'].includes(key))) {
      errors.push(`${label}.values[${index}] must contain only time and value.`);
      continue;
    }
    if (!isIsoDate(point.time) || point.time > completedDate || (previousTime && point.time <= previousTime)) errors.push(`${label}.values[${index}].time must be a completed, strictly ascending UTC date.`);
    if (asStoredChartNumber(point.value) === null || point.value <= 0) errors.push(`${label}.values[${index}].value must be a positive finite JSON number.`);
    previousTime = point.time;
  }
  if (!isIsoDate(overlay.observedAt) || overlay.observedAt !== overlay.values.at(-1)?.time) errors.push(`${label}.observedAt must match the latest observation.`);
  return errors;
}

function priorRealizedPriceOverlay(ticker, prior, checkedAt) {
  const base = { asset: REALIZED_PRICE_ASSETS.get(ticker), source: 'Coin Metrics Community API', sourceKey: 'coin_metrics_community', checkedAt };
  if (!validateRealizedPriceOverlay(prior, ticker).length && prior.freshness !== 'unavailable') {
    return { ...prior, checkedAt, freshness: 'stale', reason: 'source_refresh_failed' };
  }
  return { ...base, freshness: 'unavailable', reason: 'source_refresh_failed', observedAt: null, values: [] };
}

async function fetchRealizedPriceOverlays(rows, args, startDate, endDate, priorByTicker = new Map(), dependencies = {}) {
  const tickers = rows.map((row) => String(row.ticker || '').toUpperCase()).filter((ticker) => REALIZED_PRICE_ASSETS.has(ticker));
  const checkedAt = (dependencies.now instanceof Date ? dependencies.now : new Date()).toISOString();
  const overlays = new Map(tickers.map((ticker) => [ticker, priorRealizedPriceOverlay(ticker, priorByTicker.get(ticker)?.realizedPrice, checkedAt)]));
  if (!tickers.length) return overlays;
  const completedEndDate = isoDateFromDate(new Date(endDate.getTime() - 86400000));
  const rangeStartDate = isoDateFromDate(startDate);
  const params = new URLSearchParams({ assets: tickers.map((ticker) => REALIZED_PRICE_ASSETS.get(ticker)).join(','), metrics: 'PriceUSD,CapMVRVCur', frequency: '1d', start_time: rangeStartDate, end_time: completedEndDate, page_size: '10000' });
  const pointsByAsset = new Map(tickers.map((ticker) => [REALIZED_PRICE_ASSETS.get(ticker), []]));
  const invalidAssets = new Set();
  try {
    let url = `https://${COIN_METRICS_HOST}/v4/timeseries/asset-metrics?${params}`;
    const seenUrls = new Set();
    while (url) {
      const pageUrl = new URL(url);
      if (pageUrl.protocol !== 'https:' || pageUrl.hostname !== COIN_METRICS_HOST || pageUrl.port || pageUrl.username || pageUrl.password || pageUrl.pathname !== '/v4/timeseries/asset-metrics' || seenUrls.has(pageUrl.href)) throw new Error('Invalid Coin Metrics pagination URL.');
      seenUrls.add(pageUrl.href);
      if (seenUrls.size > 100) throw new Error('Coin Metrics pagination exceeded the supported history window.');
      const payload = await (dependencies.fetchJson || fetchJson)(pageUrl.href, args, {});
      if (!payload || !Array.isArray(payload.data)) throw new Error('Coin Metrics daily metrics are malformed.');
      for (const row of payload.data) {
        if (!row || !pointsByAsset.has(row.asset)) continue;
        const time = typeof row.time === 'string' && /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?Z$/.test(row.time) ? row.time.slice(0, 10) : '';
        const price = ['string', 'number'].includes(typeof row.PriceUSD) ? asFiniteNumber(row.PriceUSD) : null;
        const mvrv = ['string', 'number'].includes(typeof row.CapMVRVCur) ? asFiniteNumber(row.CapMVRVCur) : null;
        const value = price !== null && mvrv !== null && price > 0 && mvrv > 0 ? fourDecimalNumber(price / mvrv) : null;
        if (!isIsoDate(time) || time < rangeStartDate || time > completedEndDate || value === null || value <= 0) invalidAssets.add(row.asset);
        else pointsByAsset.get(row.asset).push({ time, value });
      }
      if (payload.next_page_url !== undefined && payload.next_page_url !== null && typeof payload.next_page_url !== 'string') throw new Error('Coin Metrics pagination metadata is malformed.');
      url = payload.next_page_url ? new URL(payload.next_page_url, pageUrl).href : '';
    }
    for (const ticker of tickers) {
      const asset = REALIZED_PRICE_ASSETS.get(ticker);
      if (invalidAssets.has(asset)) continue;
      const values = pointsByAsset.get(asset).sort((left, right) => left.time.localeCompare(right.time));
      const overlay = { asset, source: 'Coin Metrics Community API', sourceKey: 'coin_metrics_community', checkedAt, freshness: 'fresh', observedAt: values.at(-1)?.time ?? null, values };
      if (!validateRealizedPriceOverlay(overlay, ticker).length) overlays.set(ticker, overlay);
    }
  } catch (_error) {
    // Transport/pagination failure leaves independent validated prior histories.
  }
  return overlays;
}

function quoteObservationDate(quote, series) {
  if (isIsoDate(quote?.observedAt)) return quote.observedAt;
  const seconds = Date.parse(String(quote?.observedAt || '')) / 1000;
  if (!Number.isFinite(seconds)) return '';
  if (quote.behavior === 'crypto_utc') return isoDateFromEpochSeconds(seconds);
  return isoDateFromEpochSecondsInTimeZone(seconds, series.exchangeTimezoneName || 'UTC');
}

function nextIsoDate(value) {
  if (!isIsoDate(value)) return '';
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return isoDateFromDate(date);
}

function validateChartPayloadMetadata(payload, { label = 'Chart staging' } = {}) {
  const errors = [];
  if (payload?.schemaVersion !== 1) errors.push(`${label} schemaVersion must be 1.`);
  if (!isChartQuoteRevision(payload?.generatedAt)) errors.push(`${label} generatedAt must be an offset-bearing ISO timestamp.`);
  if (payload?.availability?.status === 'unavailable') return errors;
  const range = payload?.range;
  if (!range || typeof range !== 'object' || Array.isArray(range)) {
    errors.push(`${label} range must be an object.`);
    return errors;
  }
  if (!isIsoDate(range.startDate) || !isIsoDate(range.endDate)) {
    errors.push(`${label} range.startDate and range.endDate must be ISO dates.`);
  } else if (range.startDate > range.endDate) {
    errors.push(`${label} range.startDate must not be after range.endDate.`);
  }
  if (!Number.isInteger(range.days) || range.days < DEFAULT_DAYS) {
    errors.push(`${label} range.days must be an integer of at least ${DEFAULT_DAYS} so the 5Y chart shortcut has enough embedded history.`);
  }
  return errors;
}

function chartDayGap(laterDate, earlierDate) {
  if (!isIsoDate(laterDate) || !isIsoDate(earlierDate)) return null;
  const later = Date.parse(`${laterDate}T00:00:00Z`);
  const earlier = Date.parse(`${earlierDate}T00:00:00Z`);
  if (!Number.isFinite(later) || !Number.isFinite(earlier)) return null;
  return Math.round((later - earlier) / 86400000);
}

function yieldCurvePointsKey(points) {
  return JSON.stringify(points.map((point) => [
    String(point?.label || ''),
    Number(point?.years),
    Number(point?.value)
  ]));
}

function validateYieldCurvePointSet(errors, label, fieldName, points, referencePoints = null) {
  if (points.length < 2) errors.push(`${label}.${fieldName} must contain a Treasury curve.`);
  if (referencePoints && points.length !== referencePoints.length) {
    errors.push(`${label}.${fieldName} must match the current Treasury curve maturity count.`);
  }
  for (const [pointIndex, pointRaw] of points.entries()) {
    const point = pointRaw && typeof pointRaw === 'object' ? pointRaw : {};
    const referencePoint = referencePoints?.[pointIndex];
    if (typeof point.label !== 'string' || !point.label.trim()) {
      errors.push(`${label}.${fieldName}[${pointIndex}].label must be populated.`);
    }
    if (referencePoint && point.label !== referencePoint.label) {
      errors.push(`${label}.${fieldName}[${pointIndex}].label must match current curve maturity ${referencePoint.label}.`);
    }
    if (asFiniteNumber(point.years) === null || Number(point.years) <= 0) {
      errors.push(`${label}.${fieldName}[${pointIndex}].years must be positive.`);
    }
    if (asFiniteNumber(point.value) === null) {
      errors.push(`${label}.${fieldName}[${pointIndex}].value must be numeric.`);
    }
  }
}

function validateYieldCurveComparisons(errors, label, item, curvePoints) {
  const comparisonCurves = Array.isArray(item.comparisonCurves) ? item.comparisonCurves : [];
  if (!Array.isArray(item.comparisonCurves)) {
    errors.push(`${label}.comparisonCurves must include 1M ago and 6M ago Treasury curves.`);
  }
  const seenDates = new Map();
  const seenPointSets = new Map();
  for (const expected of REQUIRED_YIELD_CURVE_COMPARISONS) {
    const comparisonIndex = comparisonCurves.findIndex((comparison) => comparison?.label === expected.label);
    if (comparisonIndex < 0) {
      errors.push(`${label}.comparisonCurves must include ${expected.label}.`);
      continue;
    }
    const comparison = comparisonCurves[comparisonIndex];
    if (!isIsoDate(comparison.date)) {
      errors.push(`${label}.comparisonCurves[${comparisonIndex}].date must be an ISO date.`);
    } else {
      if (seenDates.has(comparison.date)) {
        errors.push(`${label}.comparisonCurves[${comparisonIndex}].date must be distinct from ${seenDates.get(comparison.date)}.`);
      }
      seenDates.set(comparison.date, expected.label);
      const ageDays = chartDayGap(item.curveDate, comparison.date);
      if (ageDays === null || ageDays < expected.minDays || ageDays > expected.maxDays) {
        errors.push(`${label}.comparisonCurves[${comparisonIndex}].date must be ${expected.label} relative to curveDate.`);
      }
    }
    const points = Array.isArray(comparison.points) ? comparison.points : [];
    validateYieldCurvePointSet(errors, label, `comparisonCurves[${comparisonIndex}].points`, points, curvePoints);
    const pointKey = yieldCurvePointsKey(points);
    if (seenPointSets.has(pointKey)) {
      errors.push(`${label}.comparisonCurves[${comparisonIndex}].points must be distinct from ${seenPointSets.get(pointKey)}.`);
    }
    seenPointSets.set(pointKey, expected.label);
  }
}

function isCoherentChartOhlc(bar) {
  const open = asStoredChartNumber(bar.open);
  const high = asStoredChartNumber(bar.high);
  const low = asStoredChartNumber(bar.low);
  const close = asStoredChartNumber(bar.close);
  if ([open, high, low, close].some((value) => value === null)) return false;
  if (high < Math.max(open, low, close) || low > Math.min(open, high, close)) return false;
  return !(close > 0 && [open, high, low].some((value) => value <= 0));
}

function validateChartSeriesContract(rawSeries, expectedRow = null, options = {}) {
  const errors = [];
  const warnings = [];
  const sourceItem = rawSeries && typeof rawSeries === 'object' && !Array.isArray(rawSeries) ? rawSeries : {};
  const ticker = String(sourceItem.ticker || '').trim().toUpperCase();
  const label = options.label || ticker || 'Chart series';
  const item = {
    ...sourceItem,
    bars: Array.isArray(sourceItem.bars) ? sourceItem.bars.map(objectBar) : sourceItem.bars
  };
  if (!ticker) errors.push(`${label}.ticker must be populated.`);
  if (sourceItem.realizedPrice !== undefined) errors.push(...validateRealizedPriceOverlay(sourceItem.realizedPrice, ticker, { label: `${label}.realizedPrice` }));
  const expectedSource = String(expectedRow?.sourceSymbol || '');
  if (expectedSource && item.sourceSymbol !== expectedSource) errors.push(`${label}.sourceSymbol must be ${expectedSource}.`);
  const expectedName = String(expectedRow?.name || '');
  if (expectedName && item.name !== expectedName) errors.push(`${label}.name must be ${expectedName}.`);
  if (item.providerSymbol !== undefined) {
    errors.push(`${label}.providerSymbol is not supported; use sourceSymbol for provider identity.`);
  }
  if (ticker === 'MOVE' || expectedSource === EODHD_MOVE_SYMBOL) {
    if (item.sourceSymbol !== EODHD_MOVE_SYMBOL) errors.push(`${label}.sourceSymbol must be ${EODHD_MOVE_SYMBOL}.`);
    if (item.source !== 'EODHD EOD API') errors.push(`${label}.source must be EODHD EOD API.`);
    if (item.sourceKey !== 'eodhd_eod') errors.push(`${label}.sourceKey must be eodhd_eod.`);
    if (item.fetchedFrom !== EODHD_HOST) errors.push(`${label}.fetchedFrom must be ${EODHD_HOST}.`);
  }
  const expectedSection = String(expectedRow?.section || '');
  if (expectedSection && item.section !== expectedSection) errors.push(`${label}.section must be ${expectedSection}.`);
  if (!isChartQuoteRevision(item.quoteRevision)) errors.push(`${label}.quoteRevision must be an offset-bearing ISO timestamp.`);
  if (item.availability !== undefined) {
    if (!item.availability || typeof item.availability !== 'object' || Array.isArray(item.availability)) {
      errors.push(`${label}.availability must be an object.`);
    } else {
      if (item.availability.status !== 'carried_forward') errors.push(`${label}.availability.status must be carried_forward.`);
      if (item.availability.reason !== 'source_refresh_failed') errors.push(`${label}.availability.reason must be source_refresh_failed.`);
      if (!isChartQuoteRevision(item.availability.checkedAt)) errors.push(`${label}.availability.checkedAt must be an offset-bearing ISO timestamp.`);
      if (item.availability.failures !== undefined) errors.push(`${label}.availability.failures is not allowed.`);
    }
  }
  if (!['ohlc', 'close'].includes(item.dataKind)) errors.push(`${label}.dataKind must be ohlc or close.`);
  if (typeof item.priceOnly !== 'boolean') errors.push(`${label}.priceOnly must be boolean.`);
  if (item.sourceKey === 'yahoo_chart') {
    if (item.dataKind !== 'ohlc') errors.push(`${label}.dataKind must be ohlc for Yahoo chart series.`);
    if (item.priceOnly !== false) errors.push(`${label}.priceOnly must be false for Yahoo chart series.`);
  }
  if (typeof item.noVolume !== 'boolean') errors.push(`${label}.noVolume must be boolean.`);
  if (CASH_INDEX_TICKERS.has(ticker) && item.noVolume !== true) {
    errors.push(`${label}.noVolume must be true for cash-index and VIX series.`);
  }
  if (item.dailyChangeReference !== undefined) {
    errors.push(`${label}.dailyChangeReference is not supported; derive daily change from quote.last and quote.previous.`);
  }
  if (item.sourceSymbol === 'TREASURY:CURVE') {
    const curvePoints = Array.isArray(item.curvePoints) ? item.curvePoints : [];
    validateYieldCurvePointSet(errors, label, 'curvePoints', curvePoints);
    validateYieldCurveComparisons(errors, label, item, curvePoints);
  }
  const quoteOnly = item.quote?.quoteOnly === true && COMMODITY_FUTURES.has(item.sourceSymbol);
  if (item.quote?.quoteOnly !== undefined && !quoteOnly) errors.push(`${label}.quote.quoteOnly is reserved for commodity futures.`);
  if (item.historyStatus !== undefined && (!quoteOnly || !['retained', 'unavailable'].includes(item.historyStatus))) {
    errors.push(`${label}.historyStatus must identify retained or unavailable commodity history.`);
  }
  const noHistory = quoteOnly && item.historyStatus === 'unavailable';
  if (noHistory && item.bars?.length !== 0) errors.push(`${label}.bars must be empty for unavailable history.`);
  if (!Array.isArray(item.bars) || (!noHistory && item.bars.length < 2)) {
    errors.push(`${label}.bars must contain at least two daily bars.`);
    return { errors, warnings, series: item };
  }
  let previousTime = '';
  const enforceRange = item.availability?.status !== 'carried_forward' && item.historyStatus !== 'retained';
  const rangeStartDate = isIsoDate(options.rangeStartDate) ? options.rangeStartDate : '';
  const rangeEndDate = isIsoDate(options.rangeEndDate) ? options.rangeEndDate : '';
  for (const [barIndex, bar] of item.bars.entries()) {
    const barLabel = `${label}.bars[${barIndex}]`;
    if (!isIsoDate(bar.time)) errors.push(`${barLabel}.time must be an ISO date.`);
    else if (enforceRange && rangeStartDate && rangeEndDate && (bar.time < rangeStartDate || bar.time > rangeEndDate)) {
      errors.push(`${barLabel}.time must fall within payload range ${rangeStartDate} to ${rangeEndDate}.`);
    }
    if (previousTime && bar.time <= previousTime) errors.push(`${barLabel}.time must be strictly ascending.`);
    previousTime = bar.time;
    for (const key of ['open', 'high', 'low', 'close']) {
      if (asStoredChartNumber(bar[key]) === null) errors.push(`${barLabel}.${key} must be a finite JSON number.`);
    }
    if (!isCoherentChartOhlc(bar)) errors.push(`${barLabel} has incoherent OHLC values.`);
    if (bar.volume !== undefined && (asStoredChartNumber(bar.volume) === null || bar.volume < 0)) {
      errors.push(`${barLabel}.volume must be a non-negative finite JSON number when present.`);
    }
    if (item.priceOnly && !(bar.open === bar.high && bar.high === bar.low && bar.low === bar.close)) {
      errors.push(`${barLabel} must synthesize OHLC from close for priceOnly series.`);
    }
    if (item.noVolume && bar.volume !== undefined) {
      errors.push(`${barLabel}.volume must be omitted when noVolume is true.`);
    }
  }
  const hasVolume = item.bars.some((bar) => bar.volume !== undefined);
  if (typeof item.noVolume === 'boolean' && item.noVolume !== !hasVolume) {
    errors.push(`${label}.noVolume must be ${!hasVolume} to match its ${options.volumeDescription || 'chart'} volume bars.`);
  }
  const quote = item.quote;
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
    errors.push(`${label}.quote must be an object.`);
  } else {
    const expectedBehavior = quoteBehavior(item);
    if (!QUOTE_BEHAVIORS.has(quote.behavior)) errors.push(`${label}.quote.behavior is invalid.`);
    else if (quote.behavior !== expectedBehavior) errors.push(`${label}.quote.behavior must be ${expectedBehavior}.`);
    if (!isQuoteObservedAt(quote.observedAt)) errors.push(`${label}.quote.observedAt must be an ISO date or offset-bearing ISO timestamp.`);
    if (asStoredChartNumber(quote.last) === null) errors.push(`${label}.quote.last must be a finite JSON number.`);
    if (quote.previous !== null && asStoredChartNumber(quote.previous) === null) {
      errors.push(`${label}.quote.previous must be a finite JSON number or null.`);
    }
    const ohlKeys = ['open', 'high', 'low'];
    if (quote.behavior === 'daily_observation') {
      if (!isIsoDate(quote.observedAt)) errors.push(`${label}.quote.observedAt must be an ISO date for daily observations.`);
      for (const key of ohlKeys) {
        if (quote[key] !== undefined) errors.push(`${label}.quote.${key} is not supported for daily observations.`);
      }
      if (quote.contractSymbol !== undefined) errors.push(`${label}.quote.contractSymbol is only supported for futures.`);
    } else {
      if (quoteOnly) {
        if (ohlKeys.some((key) => quote[key] !== undefined)) errors.push(`${label}.quote must omit open/high/low for a quote-only snapshot.`);
        if (!isChartQuoteRevision(quote.observedAt)) errors.push(`${label}.quote.observedAt must include the quote time.`);
        if (item.availability?.status !== 'carried_forward' && isChartQuoteRevision(item.quoteRevision)) {
          // A focused merge can advance the bundle cutoff without refreshing this ticker.
          const cutoff = new Date(Math.min(Date.parse(item.quoteRevision), Date.parse(options.generatedAt || item.quoteRevision)));
          if (!freshFuturesTime(Date.parse(quote.observedAt) / 1000, cutoff)) {
            errors.push(`${label}.quote.observedAt is stale or after the requested cutoff.`);
          }
          if (Number.isFinite(cutoff.getTime()) && !commodityContractCandidates(item.sourceSymbol, cutoff).includes(quote.contractSymbol)) {
            errors.push(`${label}.quote.contractSymbol must be eligible at the quote cutoff.`);
          }
        }
      } else {
        for (const key of ohlKeys) {
          if (asStoredChartNumber(quote[key]) === null) errors.push(`${label}.quote.${key} must be a finite JSON number.`);
        }
      }
      if ([quote.open, quote.high, quote.low, quote.last].every((value) => asStoredChartNumber(value) !== null)
        && (quote.high < Math.max(quote.open, quote.low, quote.last)
          || quote.low > Math.min(quote.open, quote.high, quote.last))) {
        errors.push(`${label}.quote has incoherent OHL/last values.`);
      }
      for (const key of ['last', 'previous', ...ohlKeys]) {
        if (quote[key] !== null && asStoredChartNumber(quote[key]) !== null && quote[key] <= 0) {
          errors.push(`${label}.quote.${key} must be positive.`);
        }
      }
      if (quote.behavior === 'futures') {
        if ((quoteOnly || quote.previous !== null || quote.contractSymbol !== undefined)
          && !isExplicitCommodityContract(item.sourceSymbol, quote.contractSymbol)) {
          errors.push(`${label}.quote.contractSymbol must identify a supported explicit futures contract.`);
        }
      } else if (quote.contractSymbol !== undefined) {
        errors.push(`${label}.quote.contractSymbol is only supported for futures.`);
      }
    }
    const observationDate = quoteObservationDate(quote, item);
    const latestBarDate = item.bars.at(-1)?.time;
    const observationMatchesLatest = quote.behavior === 'futures'
      ? latestBarDate === observationDate || latestBarDate === nextIsoDate(observationDate)
      : latestBarDate === observationDate;
    if (observationDate && isIsoDate(latestBarDate) && !observationMatchesLatest
      && !(quoteOnly && item.historyStatus === 'retained' && latestBarDate < observationDate)) {
      errors.push(`${label}.quote.observedAt must identify the latest chart bar date.`);
    }
    if (quote.behavior === 'daily_observation' && item.sourceSymbol !== 'TREASURY:CURVE'
      && asStoredChartNumber(quote.last) !== null && quote.last !== item.bars.at(-1)?.close) {
      errors.push(`${label}.quote.last must match the latest daily observation close.`);
    }
  }
  return { errors, warnings, series: item };
}

function validateChartStagingPayload(payload, expectedRows = []) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['Chart staging payload must be an object.'];
  errors.push(...validateChartPayloadMetadata(payload));
  // Quote rows are derived from series during Apply; allowing stored quoteRows
  // here would create a second editable price surface.
  if (payload.quoteRows !== undefined) errors.push('Chart staging quoteRows is no longer stored; derive quote rows from series.');
  if (!Array.isArray(payload.series)) return [...errors, 'Chart staging series must be an array.'];
  if (payload.availability?.status === 'unavailable') {
    if (payload.availability.reason !== 'source_refresh_failed') errors.push('Unavailable Chart staging availability.reason must be source_refresh_failed.');
    if (!isChartQuoteRevision(payload.availability.checkedAt)) errors.push('Unavailable Chart staging availability.checkedAt must be an offset-bearing ISO timestamp.');
    if (payload.availability.failures !== undefined) errors.push('Unavailable Chart staging availability.failures is not allowed.');
    if (payload.series.length) errors.push('Unavailable Chart staging must contain no series.');
    return errors;
  }
  const rangeStartDate = isIsoDate(payload?.range?.startDate) ? payload.range.startDate : '';
  const rangeEndDate = isIsoDate(payload?.range?.endDate) ? payload.range.endDate : '';
  const expectedByTicker = new Map(expectedRows.map((row) => [
    String(row?.ticker || '').trim().toUpperCase(),
    row
  ]).filter(([ticker]) => ticker));
  const byTicker = new Map();
  for (const [index, item] of payload.series.entries()) {
    const ticker = String(item?.ticker || '').trim().toUpperCase();
    const label = `Chart staging ${ticker || `series[${index}]`}`;
    if (ticker && byTicker.has(ticker)) errors.push(`Chart staging series contains duplicate ticker ${ticker}.`);
    else if (ticker) byTicker.set(ticker, item);
    const expectedRow = expectedByTicker.get(ticker);
    if (ticker && expectedByTicker.size && !expectedRow) errors.push(`${label} is not present in the expected chart roster.`);
    const result = validateChartSeriesContract(item, expectedRow, {
      label,
      volumeDescription: 'staging',
      generatedAt: payload.generatedAt,
      rangeStartDate,
      rangeEndDate
    });
    errors.push(...result.errors);
  }
  for (const row of expectedRows) {
    const ticker = String(row?.ticker || '').trim().toUpperCase();
    if (ticker && !byTicker.has(ticker)) errors.push(`Chart staging series is missing ${ticker}.`);
  }
  const availability = payload.availability;
  const carriedTickers = new Set(
    [...byTicker.entries()]
      .filter(([, item]) => item?.availability?.status === 'carried_forward')
      .map(([ticker]) => ticker)
  );
  if (availability === undefined) {
    for (const ticker of carriedTickers) errors.push(`Chart staging carried-forward series ${ticker} requires partial availability diagnostics.`);
  } else if (!availability || typeof availability !== 'object' || Array.isArray(availability)) {
    errors.push('Chart staging availability must be an object.');
  } else {
    if (!['partial', 'carried_forward'].includes(availability.status)) errors.push('Chart staging availability.status must be partial or carried_forward.');
    if (availability.reason !== 'source_refresh_failed') errors.push('Chart staging availability.reason must be source_refresh_failed.');
    if (!isChartQuoteRevision(availability.checkedAt)) errors.push('Chart staging availability.checkedAt must be an offset-bearing ISO timestamp.');
    if (availability.status === 'partial') {
      if (!Array.isArray(availability.failures) || !availability.failures.length) {
        errors.push('Chart staging partial availability.failures must be a non-empty array.');
      } else {
        const failureTickers = new Set();
        availability.failures.forEach((failure, index) => {
          const ticker = String(failure?.ticker || '').trim().toUpperCase();
          if (!ticker) errors.push(`Chart staging availability.failures[${index}].ticker must be populated.`);
          else if (failureTickers.has(ticker)) errors.push(`Chart staging availability.failures contains duplicate ticker ${ticker}.`);
          else failureTickers.add(ticker);
          if (typeof failure?.message !== 'string' || !failure.message.trim()) errors.push(`Chart staging availability.failures[${index}].message must be populated.`);
          if (ticker && !byTicker.has(ticker)) errors.push(`Chart staging availability failure names unknown ticker ${ticker}.`);
          else if (ticker && !carriedTickers.has(ticker)) errors.push(`Chart staging availability failure ${ticker} must identify a carried_forward series.`);
        });
        for (const ticker of carriedTickers) {
          if (!failureTickers.has(ticker)) errors.push(`Chart staging carried_forward series ${ticker} must have a matching availability failure.`);
        }
      }
    } else {
      if (availability.failures !== undefined) errors.push('Chart staging carried_forward availability.failures is not allowed.');
      if (carriedTickers.size !== byTicker.size) errors.push('Chart staging carried_forward availability requires every series to be marked carried_forward.');
    }
  }
  try {
    deriveQuoteRowsFromSeries(payload.series);
  } catch (error) {
    errors.push(`Chart staging quote derivation failed: ${error.message}`);
  }
  return errors;
}

function sortBars(bars) {
  return bars.sort((a, b) => a.time.localeCompare(b.time));
}

function uniqueBars(bars) {
  const byDate = new Map();
  for (const bar of bars) {
    byDate.set(bar.time, bar);
  }
  return sortBars([...byDate.values()]);
}

function mergeMoveHistory(item, prior, row, startDate, endDate) {
  if (String(item?.ticker || '').toUpperCase() !== 'MOVE'
    || item?.sourceSymbol !== EODHD_MOVE_SYMBOL
    || !Array.isArray(item?.bars)
  ) return item;

  const rangeStartDate = isoDateFromDate(startDate);
  const rangeEndDate = isoDateFromDate(endDate);
  const sourceFreshBars = uniqueBars(item.bars.map(objectBar))
    .filter((bar) => bar.time >= rangeStartDate && bar.time <= rangeEndDate);
  if (item.sourceKey === 'eodhd_eod') {
    if (!prior) return { ...item, bars: sourceFreshBars };
    const priorValidation = validateChartSeriesContract(prior, row, { label: 'Prior canonical MOVE' });
    if (priorValidation.errors.length) {
      throw new Error(`MOVE prior canonical history is invalid: ${priorValidation.errors.join(' ')}`);
    }
    return {
      ...item,
      bars: uniqueBars([...priorValidation.series.bars, ...sourceFreshBars].map(objectBar))
        .filter((bar) => bar.time >= rangeStartDate && bar.time <= rangeEndDate)
    };
  }
  return item;
}

function closeOnlyBar(time, close) {
  return { time, open: close, high: close, low: close, close };
}

function isUsableOhlc(open, high, low, close) {
  if ([open, high, low, close].some((value) => value === null)) return false;
  if (high < Math.max(open, low, close) || low > Math.min(open, high, close)) return false;
  return !(close > 0 && [open, high, low].some((value) => value <= 0));
}

function quoteBehavior(row) {
  if (String(row?.sourceSymbol || '').startsWith('TREASURY:') || String(row?.ticker || '').toUpperCase() === 'MOVE') {
    return 'daily_observation';
  }
  if (COMMODITY_FUTURES.has(String(row?.sourceSymbol || ''))) return 'futures';
  if (/^[A-Z0-9]+-USD$/.test(String(row?.sourceSymbol || ''))) return 'crypto_utc';
  return 'session';
}

function commodityContractCandidates(sourceSymbol, runAt = new Date()) {
  const spec = COMMODITY_FUTURES.get(String(sourceSymbol || ''));
  if (!spec) return [];
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: 'numeric'
  }).formatToParts(runAt);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return [];
  const monthCodes = [...spec.months].map((code) => ({ code, month: 'FGHJKMNQUVXZ'.indexOf(code) + 1 }));
  const currentIndex = monthCodes.findIndex((candidate) => candidate.month >= month);
  const normalizedIndex = currentIndex < 0 ? 0 : currentIndex;
  const currentYear = currentIndex < 0 ? year + 1 : year;
  const symbol = (candidate, contractYear) => `${spec.root}${candidate.code}${String(contractYear).slice(-2)}.${spec.exchange}`;
  return Array.from({ length: spec.candidateCount }, (_value, offset) => {
    const index = (normalizedIndex + offset) % monthCodes.length;
    const contractYear = currentYear + Math.floor((normalizedIndex + offset) / monthCodes.length);
    return symbol(monthCodes[index], contractYear);
  });
}

function isExplicitCommodityContract(sourceSymbol, contractSymbol) {
  const spec = COMMODITY_FUTURES.get(String(sourceSymbol || ''));
  return Boolean(spec && new RegExp(`^${spec.root}[${spec.months}]\\d{2}\\.${spec.exchange}$`).test(String(contractSymbol || '')));
}

function supportsFinnhubQuote(row) {
  // Eligibility follows the provider symbol, so U.S.-listed crypto exposures
  // such as IBIT, ETHA, and MSTR can repair a malformed Yahoo latest candle.
  return /^[A-Z][A-Z0-9.]*$/.test(String(row?.sourceSymbol || ''));
}

function finnhubQuoteToken() {
  loadEnv();
  return String(process.env.FINNHUB_API_KEY || '').trim();
}

function eodhdApiToken() {
  loadEnv();
  return String(process.env.EODHD_API_KEY || '').trim();
}

function finnhubQuoteBarFromPayload(payload) {
  const open = asFiniteNumber(payload?.o);
  const high = asFiniteNumber(payload?.h);
  const low = asFiniteNumber(payload?.l);
  const close = asFiniteNumber(payload?.c);
  const previous = asFiniteNumber(payload?.pc);
  const timestamp = asFiniteNumber(payload?.t);
  if (!timestamp || previous === null || !isUsableOhlc(open, high, low, close)) return null;
  return {
    time: isoDateFromEpochSeconds(timestamp),
    open,
    high,
    low,
    close,
    quote: {
      behavior: 'session',
      observedAt: new Date(timestamp * 1000).toISOString(),
      last: close,
      previous,
      open,
      high,
      low
    },
    latestQuoteSource: 'Finnhub Quote API'
  };
}

async function fetchFinnhubQuoteBar(row, args) {
  const token = finnhubQuoteToken();
  if (!token || !supportsFinnhubQuote(row)) return null;
  try {
    const payload = await fetchJson(finnhubQuoteUrl(row.sourceSymbol, token), args, {
      'Accept': 'application/json'
    });
    return finnhubQuoteBarFromPayload(payload);
  } catch (_error) {
    return null;
  }
}

function mergeFinnhubQuoteBar(series, quoteBar, volumeByDate = null) {
  if (!quoteBar || !Array.isArray(series?.bars) || series.priceOnly || series.dataKind !== 'ohlc') return series;
  const bars = [...series.bars];
  const lastIndex = bars.length - 1;
  const latest = bars[lastIndex];
  if (!latest || quoteBar.time < latest.time) return series;

  // Finnhub quote repairs OHLC only; keep Yahoo's same-date volume when Yahoo supplied it in the raw payload.
  const yahooVolume = series.noVolume ? undefined : volumeByDate?.get?.(quoteBar.time);
  const existingVolume = series.noVolume ? undefined
    : quoteBar.time === latest.time ? latest.volume : yahooVolume;
  const mergedQuoteBar = existingVolume === undefined ? quoteBar : { ...quoteBar, volume: existingVolume };
  if (quoteBar.time === latest.time) {
    bars[lastIndex] = mergedQuoteBar;
  } else {
    bars.push(mergedQuoteBar);
  }

  return {
    ...series,
    source: series.source === 'Yahoo Finance Chart API'
      ? 'Yahoo Finance Chart API + Finnhub Quote API'
      : series.source,
    latestQuoteSource: 'Finnhub Quote API',
    quote: quoteBar.quote,
    bars: uniqueBars(bars)
  };
}

function yahooLatestTimestampDate(payload) {
  const result = payload?.chart?.result?.[0];
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  for (let index = timestamps.length - 1; index >= 0; index -= 1) {
    if (Number.isFinite(Number(timestamps[index]))) {
      return isoDateFromEpochSeconds(timestamps[index]);
    }
  }
  return '';
}

function yahooCompletedSessionDate(payload, { endDate = null } = {}) {
  const meta = payload?.chart?.result?.[0]?.meta || {};
  const timeZone = String(meta.exchangeTimezoneName || '').trim();
  const regularEnd = asFiniteNumber(meta.currentTradingPeriod?.regular?.end);
  const cutoffSeconds = endDate instanceof Date && !Number.isNaN(endDate.getTime())
    ? endDate.getTime() / 1000
    : null;
  if (!timeZone || regularEnd === null || cutoffSeconds === null) return '';
  const regularEndDate = isoDateFromEpochSecondsInTimeZone(regularEnd, timeZone);
  if (!isIsoDate(regularEndDate)) return '';
  if (cutoffSeconds >= regularEnd) return regularEndDate;

  const regularMarketTime = asFiniteNumber(meta.regularMarketTime);
  const regularMarketDate = regularMarketTime === null
    ? ''
    : isoDateFromEpochSecondsInTimeZone(regularMarketTime, timeZone);
  return isIsoDate(regularMarketDate) && regularMarketDate < regularEndDate
    ? regularMarketDate
    : '';
}

function maxIsoDate(...dates) {
  return dates.filter(isIsoDate).sort().at(-1) || '';
}

function yahooFreshnessWatermarkDate(payload, { endDate = null } = {}) {
  const watermark = maxIsoDate(yahooLatestTimestampDate(payload), yahooCompletedSessionDate(payload, { endDate }));
  const rangeEndDate = endDate instanceof Date && !Number.isNaN(endDate.getTime()) ? isoDateFromDate(endDate) : '';
  return rangeEndDate && watermark > rangeEndDate ? rangeEndDate : watermark;
}

function shouldUseFinnhubQuoteFallback(series, yahooPayload, options = {}) {
  if (!Array.isArray(series?.bars)) return false;
  const seriesLatestDate = String(series.bars.at(-1)?.time || '');
  const yahooFreshnessDate = yahooFreshnessWatermarkDate(yahooPayload, options);
  // Call Finnhub only when Yahoo exposes a newer dated row or completed-session watermark than the usable OHLC bars we could build.
  // This catches malformed latest Yahoo candles without making Finnhub a second quote authority.
  return Boolean(seriesLatestDate && yahooFreshnessDate && yahooFreshnessDate > seriesLatestDate);
}

function assertFinnhubQuoteRepairFreshness(row, series, yahooPayload, options = {}) {
  if (!Array.isArray(series?.bars)) return;
  const seriesLatestDate = String(series.bars.at(-1)?.time || '');
  const yahooFreshnessDate = yahooFreshnessWatermarkDate(yahooPayload, options);
  if (seriesLatestDate && yahooFreshnessDate && yahooFreshnessDate > seriesLatestDate) {
    throw new Error(`${row.ticker} latest Yahoo completed session for ${yahooFreshnessDate} is unavailable or unusable`);
  }
}

function numberFormat(value, maximumFractionDigits = 2) {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits
  }).format(value);
}

function signedNumber(value) {
  const formatted = numberFormat(Math.abs(value), 2);
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `-${formatted}`;
  return '0.00';
}

function signedPct(value) {
  return `${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: 'always'
  }).format(value)}%`;
}

function direction(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return 'flat';
  return value > 0 ? 'up' : 'down';
}

function signedBasisPoints(value) {
  const rounded = Math.round(value);
  if (rounded > 0) return `+${rounded} bp`;
  if (rounded < 0) return `${rounded} bp`;
  return '0 bp';
}

function formatCryptoPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price)) return 'Unavailable';
  const decimals = price >= 10000 ? 0 : price >= 2 ? 2 : 4;
  return `$${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  }).format(price)}`;
}

function formatCryptoDelta(delta, price) {
  if (!Number.isFinite(delta)) return 'Unavailable';
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const decimals = Math.abs(delta) >= 100 ? 0 : price >= 2 ? 2 : 4;
  return `${sign}$${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  }).format(Math.abs(delta))}`;
}

function treasuryCurveSpreadBpFromEntry(entry) {
  const twoYear = asFiniteNumber(entry?.BC_2YEAR);
  const tenYear = asFiniteNumber(entry?.BC_10YEAR);
  return twoYear === null || tenYear === null ? null : (tenYear - twoYear) * 100;
}

function quoteRowFromSeries(item) {
  const quote = item?.quote;
  if (!quote || typeof quote !== 'object' || !QUOTE_BEHAVIORS.has(quote.behavior)
    || asStoredChartNumber(quote.last) === null) {
    throw new Error(`${item?.ticker || 'Chart series'} quote metadata is unavailable`);
  }
  const unavailable = '—';
  const hasPrevious = asStoredChartNumber(quote.previous) !== null;
  const delta = hasPrevious ? quote.last - quote.previous : null;
  const pct = hasPrevious && quote.previous ? (delta / quote.previous) * 100 : null;
  const isYield = item.unit === 'percent_yield';
  const isCurve = item.sourceSymbol === 'TREASURY:CURVE';
  const isCrypto = quote.behavior === 'crypto_utc';
  const noOhl = quote.behavior === 'daily_observation' || quote.quoteOnly === true;
  const formatPrice = (value) => isCrypto ? formatCryptoPrice(value) : numberFormat(value, 2);
  const formattedDelta = delta === null ? unavailable
    : isCrypto ? formatCryptoDelta(delta, quote.last)
      : isYield ? signedBasisPoints(isCurve ? delta : delta * 100)
        : signedNumber(delta);
  return {
    name: item.name,
    ticker: item.ticker,
    last: isCurve ? signedBasisPoints(quote.last)
      : isYield ? `${numberFormat(quote.last, 2)}%` : formatPrice(quote.last),
    previous: !hasPrevious ? unavailable
      : isCurve ? signedBasisPoints(quote.previous)
        : isYield ? `${numberFormat(quote.previous, 2)}%` : formatPrice(quote.previous),
    delta: formattedDelta,
    pct: isYield || pct === null ? unavailable : signedPct(pct),
    open: noOhl ? unavailable : formatPrice(quote.open),
    high: noOhl ? unavailable : formatPrice(quote.high),
    low: noOhl ? unavailable : formatPrice(quote.low),
    dir: direction(isYield ? (isCurve ? delta : delta === null ? null : delta * 100) : pct),
    sourceSymbol: item.sourceSymbol,
    asOf: quote.observedAt,
    quoteRevision: item.quoteRevision
  };
}

function deriveQuoteRowsFromSeries(series) {
  // Keep every downstream price view reproducible from the canonical series payload rather than
  // letting derived quote rows drift into a separately maintained market-data store.
  return (Array.isArray(series) ? series : []).map(quoteRowFromSeries);
}

async function commoditySnapshot(row, args, endDate, dependencies, dailyPayloads, errors) {
  const alias = row.sourceSymbol;
  const { exchange } = COMMODITY_FUTURES.get(alias);
  const candidates = commodityContractCandidates(alias, endDate);
  for (const host of YAHOO_HOSTS) {
    const load = async (symbol) => {
      if (args.delayMs) await (dependencies.sleep || sleep)(args.delayMs);
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`;
      return fetchYahooJsonWithRetry(url, args, {}, dependencies);
    };
    try {
      const aliasPayload = await load(alias);
      const contracts = new Map();
      for (const symbol of candidates) {
        try {
          contracts.set(symbol, await load(symbol));
        } catch (error) {
          errors.push(`${host}/${symbol}: ${error.message}`);
        }
      }
      const snapshot = matchingFuturesQuote(alias, exchange, aliasPayload, contracts, endDate);
      const quote = {
        behavior: 'futures', quoteOnly: true, contractSymbol: snapshot.symbol,
        observedAt: new Date(snapshot.regularMarketTime * 1000).toISOString(),
        last: snapshot.price, previous: snapshot.previousClose
      };
      // Even when explicit daily candles failed, the continuous chart may be healthy.
      for (const [dailyHost, daily] of dailyPayloads) {
        try {
          const series = parseYahooSeries(row, daily, dailyHost, { quote });
          assertFinnhubQuoteRepairFreshness(row, series, daily, { endDate });
          const validation = validateChartSeriesContract({ ...series, quoteRevision: endDate.toISOString() }, row);
          if (!validation.errors.length) return { ...series, chartError: errors.join(' | ') };
          errors.push(`${dailyHost}: ${validation.errors.join(' ')}`);
        } catch (error) {
          errors.push(`${dailyHost}: ${error.message}`);
        }
      }
      const prior = dependencies.priorSeries;
      const retained = prior?.ticker === row.ticker && validateChartSeriesContract(prior, row);
      const bars = retained && !retained.errors.length ? retained.series.bars : [];
      const meta = aliasPayload.chart.result[0].meta;
      return {
        ...seriesBase(row), source: 'Yahoo Finance Chart API', sourceKey: 'yahoo_chart', fetchedFrom: host,
        dataKind: 'ohlc', priceOnly: false, noVolume: !bars.some((bar) => bar.volume !== undefined),
        currency: meta.currency || null, exchangeTimezoneName: meta.exchangeTimezoneName || null,
        quote, bars, historyStatus: bars.length ? 'retained' : 'unavailable', chartError: errors.join(' | ')
      };
    } catch (error) {
      errors.push(`${host}/${alias}: ${error.message}`);
    }
  }
  throw new Error(errors.join(' | '));
}

async function fetchYahooSeries(row, args, startDate, endDate, dependencies = {}) {
  const errors = [];
  const dailyPayloads = new Map();
  // Yahoo occasionally fails one chart host while the other is healthy, so keep both as equivalent fallbacks.
  for (const host of YAHOO_HOSTS) {
    try {
      const payload = await fetchYahooJsonWithRetry(
        yahooChartUrl(host, row.sourceSymbol, startDate, endDate),
        args,
        {},
        dependencies
      );
      let series;
      if (COMMODITY_FUTURES.has(row.sourceSymbol)) {
        dailyPayloads.set(host, payload);
        const candidates = commodityContractCandidates(row.sourceSymbol, endDate);
        const priorContract = String(dependencies.priorSeries?.quote?.contractSymbol || '');
        if (isExplicitCommodityContract(row.sourceSymbol, priorContract) && !candidates.includes(priorContract)) {
          candidates.push(priorContract);
        }
        const contractPayloads = new Map();
        const contractSeries = new Map();
        for (const symbol of candidates) {
          if (args.delayMs) await (dependencies.sleep || sleep)(args.delayMs);
          try {
            const contractPayload = await fetchYahooJsonWithRetry(
              yahooChartUrl(host, symbol, startDate, endDate), args, {}, dependencies
            );
            const meta = contractPayload?.chart?.result?.[0]?.meta;
            if (meta?.symbol !== symbol || meta?.instrumentType !== 'FUTURE') {
              throw new Error('response did not identify the requested explicit contract');
            }
            const candidate = parseYahooSeries(row, contractPayload, host, { contractSymbol: symbol });
            // Validate before freshness/selection so a malformed preferred contract
            // cannot suppress a usable alternative. The caller owns the final revision.
            const validation = validateChartSeriesContract({ ...candidate, quoteRevision: endDate.toISOString() }, row);
            if (validation.errors.length) throw new Error(validation.errors.join(' '));
            contractPayloads.set(symbol, contractPayload);
            contractSeries.set(symbol, candidate);
          } catch (error) {
            errors.push(`${host}/${symbol}: ${error.message}`);
          }
        }
        const freshestDate = [...contractPayloads.values()]
          .map((candidatePayload) => dailyYahooMatchBars(candidatePayload).at(-1)?.time || '')
          .sort().at(-1) || '';
        const eligiblePayloads = new Map([...contractPayloads].filter(([_symbol, candidatePayload]) => (
          dailyYahooMatchBars(candidatePayload).at(-1)?.time === freshestDate
        )));
        const matched = resolveCommodityContract(payload, eligiblePayloads);
        const selectionOrder = [...new Set([
          matched,
          priorContract,
          ...candidates
        ].filter(Boolean))];
        const selected = contractSeries.get(selectionOrder.find((symbol) => eligiblePayloads.has(symbol)));
        if (!selected) throw new Error(`${row.sourceSymbol} explicit contract quote data was unavailable`);
        series = parseYahooSeries(row, payload, host, { quote: selected.quote });
      } else {
        series = parseYahooSeries(row, payload, host);
      }
      const quoteBar = shouldUseFinnhubQuoteFallback(series, payload, { endDate })
        ? await fetchFinnhubQuoteBar(row, args)
        : null;
      const repairedSeries = mergeFinnhubQuoteBar(series, quoteBar, yahooVolumeByDate(payload));
      assertFinnhubQuoteRepairFreshness(row, repairedSeries, payload, { endDate });
      return repairedSeries;
    } catch (error) {
      errors.push(`${host}: ${error.message}`);
      if (args.delayMs) await sleep(args.delayMs);
    }
  }
  if (COMMODITY_FUTURES.has(row.sourceSymbol)) {
    return commoditySnapshot(row, args, endDate, dependencies, dailyPayloads, errors);
  }
  throw new Error(errors.join(' | '));
}

function parseEodhdMoveSeries(row, payload, startDate, endDate) {
  if (!Array.isArray(payload)) throw new Error(`${EODHD_MOVE_SYMBOL} response must be an array`);
  const rangeStartDate = isoDateFromDate(startDate);
  const rangeEndDate = isoDateFromDate(endDate);
  const bars = [];
  for (const [index, entry] of payload.entries()) {
    const time = String(entry?.date || '');
    if (!isIsoDate(time)) throw new Error(`${EODHD_MOVE_SYMBOL} response row ${index} has an invalid date`);
    if (time < rangeStartDate || time > rangeEndDate) continue;
    const open = asFiniteNumber(entry?.open);
    const high = asFiniteNumber(entry?.high);
    const low = asFiniteNumber(entry?.low);
    const close = asFiniteNumber(entry?.close);
    if (!isUsableOhlc(open, high, low, close)) {
      throw new Error(`${EODHD_MOVE_SYMBOL} response row ${index} has invalid OHLC data`);
    }
    bars.push({ time, open, high, low, close });
  }
  const normalizedBars = uniqueBars(bars);
  if (normalizedBars.length < 2) {
    throw new Error(`${EODHD_MOVE_SYMBOL} response did not include at least two usable daily bars`);
  }
  return {
    ...seriesBase(row),
    source: 'EODHD EOD API',
    sourceKey: 'eodhd_eod',
    fetchedFrom: EODHD_HOST,
    dataKind: 'ohlc',
    priceOnly: false,
    noVolume: true,
    currency: 'USD',
    exchangeTimezoneName: 'America/New_York',
    quote: {
      behavior: 'daily_observation',
      observedAt: normalizedBars.at(-1).time,
      last: normalizedBars.at(-1).close,
      previous: normalizedBars.at(-2).close
    },
    bars: normalizedBars
  };
}

async function fetchEodhdMoveSeries(row, args, startDate, endDate) {
  const token = eodhdApiToken();
  if (!token) throw new Error('EODHD_API_KEY is required to refresh MOVE.');
  const payload = await fetchJson(eodhdMoveUrl(token, startDate, endDate), args, {
    'Accept': 'application/json'
  });
  return parseEodhdMoveSeries(row, payload, startDate, endDate);
}

function yahooVolumeByDate(payload) {
  const result = payload?.chart?.result?.[0];
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const volumes = Array.isArray(result?.indicators?.quote?.[0]?.volume)
    ? result.indicators.quote[0].volume
    : [];
  return new Map(timestamps.map((timestamp, index) => {
    const volume = asFiniteNumber(volumes[index]);
    return Number.isFinite(timestamp) && volume !== null
      ? [isoDateFromEpochSeconds(timestamp), volume]
      : null;
  }).filter(Boolean));
}

function yahooQuoteFromResult(row, result, bars, { contractSymbol = '' } = {}) {
  const behavior = quoteBehavior(row);
  const quoteTime = asFiniteNumber(result?.meta?.regularMarketTime);
  const metadataLast = asFiniteNumber(result?.meta?.regularMarketPrice);
  const observedDate = quoteTime && metadataLast !== null
    ? behavior === 'crypto_utc'
      ? isoDateFromEpochSeconds(quoteTime)
      : isoDateFromEpochSecondsInTimeZone(quoteTime, result?.meta?.exchangeTimezoneName || 'UTC')
    : '';
  const latestBarIndex = bars.length - 1;
  const futuresMetadataMatches = behavior === 'futures'
    && (bars[latestBarIndex]?.time === observedDate || bars[latestBarIndex]?.time === nextIsoDate(observedDate));
  const exactObservedIndex = behavior === 'futures'
    ? futuresMetadataMatches ? latestBarIndex : -1
    : bars.findLastIndex((bar) => bar.time === observedDate);
  // A provider quote timestamp is used only with the daily candle containing
  // that quote. Otherwise the latest completed daily candle is the observation;
  // this never invents a fetch-time or midnight timestamp for its close.
  const observedBarIndex = exactObservedIndex >= 0 ? exactObservedIndex : latestBarIndex;
  const observedBar = bars[observedBarIndex];
  const previousBar = observedBarIndex > 0 ? bars[observedBarIndex - 1] : null;
  if (!observedBar) throw new Error(`${row.sourceSymbol} response did not include an OHLC bar for its quote observation`);
  const previous = asStoredChartNumber(previousBar?.close);
  if (previous === null) throw new Error(`${row.sourceSymbol} response did not include a prior comparison close`);
  const useMetadata = exactObservedIndex >= 0;
  return {
    behavior,
    observedAt: useMetadata ? new Date(quoteTime * 1000).toISOString() : observedBar.time,
    last: useMetadata ? metadataLast : observedBar.close,
    previous,
    open: observedBar.open,
    high: observedBar.high,
    low: observedBar.low,
    ...(contractSymbol ? { contractSymbol } : {})
  };
}

function dailyYahooMatchBars(payload) {
  const result = payload?.chart?.result?.[0];
  const timestamps = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const quote = result?.indicators?.quote?.[0] || {};
  return timestamps.map((timestamp, index) => {
    const open = asFiniteNumber(quote.open?.[index]);
    const high = asFiniteNumber(quote.high?.[index]);
    const low = asFiniteNumber(quote.low?.[index]);
    const close = asFiniteNumber(quote.close?.[index]);
    return Number.isFinite(Number(timestamp)) && isUsableOhlc(open, high, low, close)
      ? { time: isoDateFromEpochSeconds(Number(timestamp)), open, high, low, close }
      : null;
  }).filter(Boolean);
}

function sameDailyYahooBar(left, right) {
  return left?.time === right?.time && ['open', 'high', 'low', 'close']
    .every((field) => Math.abs(left[field] - right[field]) <= 1e-9);
}

function resolveCommodityContract(aliasPayload, contractPayloads) {
  const aliasBars = dailyYahooMatchBars(aliasPayload).slice(-3);
  if (aliasBars.length < 2) return '';
  const matches = [...contractPayloads].filter(([_symbol, payload]) => {
    const barsByDate = new Map(dailyYahooMatchBars(payload).map((bar) => [bar.time, bar]));
    return aliasBars.every((bar) => barsByDate.has(bar.time) && sameDailyYahooBar(bar, barsByDate.get(bar.time)));
  });
  return matches.length === 1 ? matches[0][0] : '';
}

function parseYahooSeries(row, payload, host, options = {}) {
  const result = payload?.chart?.result?.[0];
  const chartError = payload?.chart?.error;
  if (!result) {
    throw new Error(chartError?.description || 'response did not include chart data');
  }

  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quote = result.indicators?.quote?.[0] || {};
  const volumes = Array.isArray(quote.volume) ? quote.volume : [];
  const suppressVolume = CASH_INDEX_TICKERS.has(String(row?.ticker || '').toUpperCase());
  const hasRealVolume = !suppressVolume && volumes.some((value) => Number.isFinite(Number(value)) && Number(value) > 0);
  const points = timestamps.map((timestamp, index) => {
    const close = asFiniteNumber(quote.close?.[index]);
    if (!Number.isFinite(timestamp) || close === null) return null;

    const open = asFiniteNumber(quote.open?.[index]);
    const high = asFiniteNumber(quote.high?.[index]);
    const low = asFiniteNumber(quote.low?.[index]);
    const volume = asFiniteNumber(volumes[index]);
    return {
      time: isoDateFromEpochSeconds(timestamp),
      open,
      high,
      low,
      close,
      hasOhlc: isUsableOhlc(open, high, low, close),
      volume
    };
  }).filter(Boolean);
  const bars = points.map((point) => {
    if (!point.hasOhlc) return null;
    const bar = { time: point.time, open: point.open, high: point.high, low: point.low, close: point.close };
    if (hasRealVolume && point.volume !== null) {
      bar.volume = point.volume;
    }
    return bar;
  }).filter(Boolean);

  if (!bars.length) {
    throw new Error(`${row.sourceSymbol} response did not include usable daily OHLC bars`);
  }

  const series = {
    ...seriesBase(row),
    source: 'Yahoo Finance Chart API',
    sourceKey: 'yahoo_chart',
    fetchedFrom: host,
    dataKind: 'ohlc',
    priceOnly: false,
    noVolume: !hasRealVolume,
    currency: result.meta?.currency || null,
    exchangeTimezoneName: result.meta?.exchangeTimezoneName || null,
    bars: uniqueBars(bars)
  };
  series.quote = options.quote || yahooQuoteFromResult(row, result, series.bars, options);
  return series;
}

async function fetchTreasurySeries(row, args, startDate, endDate, treasuryMonthCache) {
  const field = TREASURY_FIELDS.get(row.sourceSymbol);
  if (!field) {
    throw new Error(`Unsupported Treasury sourceSymbol ${row.sourceSymbol}`);
  }

  const monthKeys = monthKeysBetween(startDate, endDate);
  const monthEntries = [];
  for (const monthKey of monthKeys) {
    if (!treasuryMonthCache.has(monthKey)) {
      // Treasury serves yield-curve data one month at a time; cache the parsed month for 10Y and 30Y rows.
      const xml = await fetchText(treasuryXmlUrl(monthKey), args);
      treasuryMonthCache.set(monthKey, parseTreasuryXml(xml));
      if (args.delayMs) await sleep(args.delayMs);
    }
    monthEntries.push(...treasuryMonthCache.get(monthKey));
  }

  const filteredEntries = monthEntries.filter((entry) => (
    entry.time && entry.time >= isoDateFromDate(startDate) && entry.time <= isoDateFromDate(endDate)
  )).sort((a, b) => a.time.localeCompare(b.time));
  const bars = filteredEntries.map((entry) => {
    const close = asFiniteNumber(entry[field]);
    return entry.time && close !== null ? closeOnlyBar(entry.time, close) : null;
  }).filter(Boolean);

  if (!bars.length) {
    throw new Error(`${row.sourceSymbol} response did not include usable Treasury yield history`);
  }

  const latestCurveEntry = row.sourceSymbol === 'TREASURY:CURVE' ? filteredEntries.at(-1) : null;
  const previousDailyCurveEntry = row.sourceSymbol === 'TREASURY:CURVE'
    ? filteredEntries.filter((entry) => entry.time && entry.time < latestCurveEntry?.time).at(-1)
    : null;
  // Treasury skips weekends and holidays, so comparison snapshots use the nearest available curve date.
  const comparisonCurveEntries = row.sourceSymbol === 'TREASURY:CURVE'
    ? [
        { label: '1M ago', entry: treasuryCurveEntryNearMonthsAgo(filteredEntries, latestCurveEntry?.time, 1) },
        { label: '6M ago', entry: treasuryCurveEntryNearMonthsAgo(filteredEntries, latestCurveEntry?.time, 6) }
      ].filter((comparison) => comparison.entry)
    : null;
  const curve = latestCurveEntry ? treasuryCurvePointsFromEntry(latestCurveEntry) : [];
  if (row.sourceSymbol === 'TREASURY:CURVE' && curve.length < 2) {
    throw new Error(`${row.sourceSymbol} response did not include usable Treasury curve points`);
  }

  const series = {
    ...seriesBase(row),
    source: 'Treasury.gov Daily Treasury Yield Curve Rate Data',
    sourceKey: 'treasury_yield_curve',
    dataKind: 'close',
    priceOnly: true,
    noVolume: true,
    unit: 'percent_yield',
    exchangeTimezoneName: null,
    quote: {
      behavior: 'daily_observation',
      observedAt: bars.at(-1).time,
      last: row.sourceSymbol === 'TREASURY:CURVE'
        ? treasuryCurveSpreadBpFromEntry(latestCurveEntry)
        : bars.at(-1).close,
      previous: row.sourceSymbol === 'TREASURY:CURVE'
        ? treasuryCurveSpreadBpFromEntry(previousDailyCurveEntry)
        : bars.at(-2)?.close ?? null
    },
    bars: uniqueBars(bars)
  };
  if (curve.length) {
    series.curveDate = latestCurveEntry.time;
    series.curvePoints = curve;
    series.comparisonCurves = comparisonCurveEntries.map((comparison) => ({
      label: comparison.label,
      date: comparison.entry.time,
      points: treasuryCurvePointsFromEntry(comparison.entry)
    }));
  }
  return series;
}

function isoDateMonthsAgo(isoDate, months) {
  const source = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(source.getTime())) return null;
  const targetMonth = source.getUTCMonth() - months;
  const target = new Date(Date.UTC(source.getUTCFullYear(), targetMonth, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(source.getUTCDate(), lastDay));
  return isoDateFromDate(target);
}

function treasuryCurveEntryNearMonthsAgo(entries, latestIsoDate, months) {
  const targetIsoDate = latestIsoDate ? isoDateMonthsAgo(latestIsoDate, months) : null;
  if (!targetIsoDate) return null;
  const targetTime = new Date(`${targetIsoDate}T00:00:00Z`).getTime();
  return entries
    .filter((entry) => entry.time && entry.time < latestIsoDate)
    .reduce((best, entry) => {
      const distance = Math.abs(new Date(`${entry.time}T00:00:00Z`).getTime() - targetTime);
      if (!best || distance < best.distance) return { entry, distance };
      if (distance === best.distance && entry.time < best.entry.time) return { entry, distance };
      return best;
    }, null)?.entry || null;
}

function parseTreasuryXml(xml) {
  const entries = [];
  const propertyBlocks = xml.match(/<m:properties>[\s\S]*?<\/m:properties>/g) || [];
  for (const block of propertyBlocks) {
    const time = extractXmlField(block, 'NEW_DATE')?.slice(0, 10) || null;
    const entry = { time };
    for (const point of TREASURY_CURVE_POINTS) {
      entry[point.field] = extractXmlField(block, point.field);
    }
    entries.push(entry);
  }
  return entries.filter((entry) => entry.time);
}

function treasuryCurvePointsFromEntry(entry) {
  return TREASURY_CURVE_POINTS.map((point) => {
    const value = asFiniteNumber(entry[point.field]);
    return value === null ? null : {
      label: point.label,
      years: point.years,
      value
    };
  }).filter(Boolean);
}

function extractXmlField(block, field) {
  const pattern = new RegExp(`<d:${field}(?:\\s[^>]*)?>([^<]*)<\\/d:${field}>`);
  const match = block.match(pattern);
  return match ? match[1] : null;
}

function seriesBase(row) {
  return {
    ticker: row.ticker,
    name: row.name,
    section: row.section || 'tape',
    sourceSymbol: row.sourceSymbol
  };
}

async function fetchSeries(row, args, startDate, endDate, treasuryMonthCache, dependencies = {}) {
  if (row.sourceSymbol.startsWith('TREASURY:')) {
    return fetchTreasurySeries(row, args, startDate, endDate, treasuryMonthCache);
  }
  if (String(row?.ticker || '').toUpperCase() === 'MOVE') {
    return fetchEodhdMoveSeries(row, args, startDate, endDate);
  }
  return fetchYahooSeries(row, args, startDate, endDate, dependencies);
}

function chartOutput({ args, series, failures, generatedAt, quoteRevision, startDate, endDate }) {
  return {
    schemaVersion: 1,
    generatedAt,
    range: {
      days: args.days,
      startDate: isoDateFromDate(startDate),
      endDate: isoDateFromDate(endDate)
    },
    ...(failures.length ? {
      availability: {
        status: 'partial',
        reason: 'source_refresh_failed',
        checkedAt: quoteRevision,
        failures
      }
    } : {}),
    series
  };
}

function validateAndWriteChartOutput(output, expectedRows, writeJson, outputPath) {
  const validationErrors = validateChartStagingPayload(output, expectedRows);
  if (validationErrors.length) throw new Error(`Chart staging payload is invalid: ${validationErrors.join(' ')}`);
  writeJson(outputPath, output);
}

async function main(argv = process.argv.slice(2), dependencies = {}) {
  const args = parseArgs(argv);
  const requestedTickers = new Set(args.tickers.filter(Boolean));
  const inputRows = readChartableRows(args.input).filter((row) => !requestedTickers.size || requestedTickers.has(row.ticker));
  if (!inputRows.length) throw new Error('No chartable rows matched the requested --ticker values.');
  const executionTime = dependencies.now instanceof Date ? dependencies.now : new Date();
  const endDate = args.asOf || executionTime;
  // generatedAt is the requested chart cutoff; quoteRevision identifies this fetch.
  const generatedAt = endDate.toISOString();
  const quoteRevision = executionTime.toISOString();
  const startDate = new Date(endDate.getTime() - args.days * 24 * 60 * 60 * 1000);
  const treasuryMonthCache = new Map();
  const canonicalPayload = readEmbeddedChartPayload(args.input);
  const rawCanonicalByTicker = new Map(
    (canonicalPayload?.series || []).map((item) => [String(item?.ticker || '').toUpperCase(), item])
  );
  const canonicalByTicker = new Map();
  const moveHistoryByTicker = new Map();
  for (const row of inputRows) {
    const tickerKey = String(row.ticker || '').toUpperCase();
    const prior = rawCanonicalByTicker.get(tickerKey);
    if (!prior) continue;
    const { realizedPrice, ...corePrior } = prior;
    const priorValidation = validateChartSeriesContract(corePrior, { ...row, name: '' }, { label: `Prior canonical ${tickerKey}` });
    if (!priorValidation.errors.length) {
      if (realizedPrice !== undefined && REALIZED_PRICE_ASSETS.has(tickerKey)) priorValidation.series.realizedPrice = priorRealizedPriceOverlay(tickerKey, realizedPrice, quoteRevision);
      const renamed = priorValidation.series.name !== row.name;
      priorValidation.series.name = row.name;
      if (renamed) priorValidation.series.quoteRevision = quoteRevision;
      canonicalByTicker.set(tickerKey, priorValidation.series);
      if (tickerKey === 'MOVE') moveHistoryByTicker.set(tickerKey, priorValidation.series);
      continue;
    }
  }
  const seriesByIndex = inputRows.map((row) => {
    const prior = canonicalByTicker.get(String(row.ticker || '').toUpperCase());
    return prior ? carriedForwardChartSeries(prior, quoteRevision) : null;
  });
  const failuresByTicker = new Map(inputRows.map((row) => [
    String(row.ticker || '').toUpperCase(),
    { ticker: row.ticker, message: 'Refresh did not complete before this staging snapshot.' }
  ]));
  const writeJson = dependencies.writeJson || atomicWriteJson;
  const reportProgress = () => {
    // Persist only full-roster snapshots. The initial carried-forward state and
    // each completed row are recoverable without exposing a half-written ticker set.
    const series = seriesByIndex.filter(Boolean);
    if (series.length !== inputRows.length) return;
    const failures = [...failuresByTicker.values()];
    const output = chartOutput({ args, series, failures, generatedAt, quoteRevision, startDate, endDate });
    validateAndWriteChartOutput(output, inputRows, writeJson, args.output);
  };
  const processRow = async (index) => {
    const row = inputRows[index];
    const tickerKey = String(row.ticker || '').toUpperCase();
    try {
      const item = await (dependencies.fetchSeries || fetchSeries)(
        row,
        args,
        startDate,
        endDate,
        treasuryMonthCache,
        { priorSeries: canonicalByTicker.get(tickerKey) }
      );
      const prior = tickerKey === 'MOVE' ? moveHistoryByTicker.get(tickerKey) : canonicalByTicker.get(tickerKey);
      const { realizedPrice: _unusedOverlay, ...coreItem } = item;
      const refreshedSeries = {
        ...mergeMoveHistory(coreItem, prior, row, startDate, endDate),
        name: row.name,
        section: row.section,
        ...(REALIZED_PRICE_ASSETS.has(tickerKey) ? {
          realizedPrice: priorRealizedPriceOverlay(tickerKey, rawCanonicalByTicker.get(tickerKey)?.realizedPrice, quoteRevision)
        } : {}),
        quoteRevision
      };
      const validationErrors = validateChartStagingPayload(
        chartOutput({
          args,
          series: [refreshedSeries],
          failures: [],
          generatedAt,
          quoteRevision,
          startDate,
          endDate
        }),
        [row]
      );
      if (validationErrors.length) throw new Error(validationErrors.join(' '));
      seriesByIndex[index] = refreshedSeries;
      failuresByTicker.delete(tickerKey);
    } catch (error) {
      const prior = canonicalByTicker.get(tickerKey);
      failuresByTicker.set(tickerKey, { ticker: row.ticker, message: error.message });
      if (!prior) {
        seriesByIndex[index] = null;
        return;
      }
      seriesByIndex[index] = carriedForwardChartSeries(prior, quoteRevision);
    }
    reportProgress();
  };

  reportProgress();
  const treasuryIndexes = inputRows.map((row, index) => row.sourceSymbol.startsWith('TREASURY:') ? index : null).filter((index) => index !== null);
  const independentIndexes = inputRows.map((row, index) => row.sourceSymbol.startsWith('TREASURY:') ? null : index).filter((index) => index !== null);
  const concurrencyOptions = { delayMs: args.delayMs, sleep: dependencies.sleep || sleep };
  await Promise.all([
    mapConcurrent(independentIndexes, CHART_ROW_CONCURRENCY, processRow, concurrencyOptions),
    mapConcurrent(treasuryIndexes, 1, processRow, concurrencyOptions)
  ]);

  const overlays = await (dependencies.fetchRealizedPriceOverlays || fetchRealizedPriceOverlays)(inputRows, args, startDate, endDate, rawCanonicalByTicker, { ...dependencies, now: executionTime });
  for (const [index, row] of inputRows.entries()) {
    const overlay = overlays.get(String(row.ticker || '').toUpperCase());
    if (seriesByIndex[index] && overlay) seriesByIndex[index] = { ...seriesByIndex[index], realizedPrice: overlay, quoteRevision };
  }

  const missingRows = inputRows.filter((row, index) => !seriesByIndex[index]
    && !canonicalByTicker.has(String(row.ticker || '').toUpperCase()));
  if (missingRows.length) {
    throw new Error(`${missingRows.map((row) => row.ticker).join(', ')} refresh failed and no validated embedded series is available.`);
  }
  const series = seriesByIndex.filter(Boolean);
  const failures = [...failuresByTicker.values()];
  const output = chartOutput({ args, series, failures, generatedAt, quoteRevision, startDate, endDate });
  validateAndWriteChartOutput(output, inputRows, writeJson, args.output);

  if (args.compact) {
    process.stdout.write(series.map((item) => `${item.ticker}:${item.bars.length}`).join(' | '));
    process.stdout.write('\n');
  } else {
    process.stdout.write(`Wrote ${args.output} with ${series.length} series\n`);
  }
}

// The optional local market server imports these helpers to avoid maintaining a second ticker/source routing map.
module.exports = {
  DEFAULT_DAYS,
  REQUEST_TIMEOUT_MS,
  buildChartDataFallback,
  buildUnavailableChartData,
  buildUnavailableFuturesPayload: futuresModule.buildUnavailableFuturesPayload,
  CHART_ROW_CONCURRENCY,
    easternCashOpen: futuresModule.easternCashOpen,
  deriveQuoteRowsFromSeries,
  commodityContractCandidates,
  compactChartPayload,
  eodhdMoveUrl,
  assertFinnhubQuoteRepairFreshness,
  fetchSeries,
  fetchRealizedPriceOverlays,
  fetchEodhdMoveSeries,
  fetchFuture: futuresModule.fetchFuture,
  fetchYahooSeries,
  fetchYahooJsonWithRetry,
  finnhubQuoteBarFromPayload,
  futuresContractCandidates: futuresModule.futuresContractCandidates,
  isoDateFromDate,
  mergeFinnhubQuoteBar,
  yahooCompletedSessionDate,
  yahooFreshnessWatermarkDate,
  yahooLatestTimestampDate,
  quoteRowFromSeries,
  parseArgs,
  parseEodhdMoveSeries,
  parseYahooSeries,
    parseFuture: futuresModule.parseFuture,
    premarketCutoff: futuresModule.premarketCutoff,
  priorFuturesContracts: futuresModule.priorFuturesContracts,
  recoverFuturesSnapshots: futuresModule.recoverFuturesSnapshots,
  resolveCommodityContract,
  resolveFuturesContract: futuresModule.resolveFuturesContract,
    scheduledNow: futuresModule.scheduledNow,
  runFutures: futuresModule.run,
  roundChartPayload,
  runChart: main,
  validateChartPayloadMetadata,
  validateChartSeriesContract,
  configuredChartRows,
  validateChartStagingPayload,
  validateRealizedPriceOverlay,
  readChartableRows,
  readEmbeddedChartPayload,
  shouldUseFinnhubQuoteFallback,
  supportsFinnhubQuote,
  retryAfterDelayMs,
  sleep,
  validateFuturesPayload: futuresModule.validateFuturesPayload
};

if (require.main === module) {
  const futuresMode = process.argv[2] === 'futures';
  const command = futuresMode ? futuresModule.run(process.argv.slice(3)) : main();
  command.catch((error) => {
    process.stderr.write(`${futuresMode ? 'fetch_chart_data futures' : 'fetch_chart_data'} failed: ${error.message}\n`);
    process.exit(1);
  });
}
