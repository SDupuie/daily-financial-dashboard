#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { addDays, chicagoDateParts, isIsoDate, isIsoDateTime } = require('./calendar_contract');
const { envFileValue, fetchFinnhubMarketHolidays, finnhubApiKey, fullMarketClosure } = require('./market_calendar');
const { atomicWriteJson } = require('./staging_writer');
const { singleScriptBlockById } = require('./dashboard_script_blocks');

const REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_PORTFOLIO_OUTPUT = path.resolve(process.cwd(), 'generated', 'asset_allocation_portfolio.json');
const DEFAULT_SUMMARY_OUTPUT = path.resolve(process.cwd(), 'generated', 'asset_allocation_summary.json');
const DEFAULT_INPUT = path.resolve(process.cwd(), 'daily_financial_news.html');
const DEFAULT_REFRESH_URL = 'http://127.0.0.1:2200/api/asset-market-data';
const DEFAULT_EXPORT_PATH = '/Users/Scott/Projects/Asset Allocation Dashboard/exports/daily-tape-summary.json';
const DASHBOARD_TIME_ZONE = 'America/Chicago';

// Staging helper only: computes instrument-level ETF data and imports one
// sanitized portfolio summary. It never imports tactical allocation logic.
const HOLDINGS = [
  { symbol: 'VTI', sleeve: 'U.S. total market equity', swatch: 'vti' },
  { symbol: 'VEA', sleeve: 'Developed ex-U.S. equity', swatch: 'vea' },
  { symbol: 'VWO', sleeve: 'Emerging markets equity', swatch: 'vwo' },
  { symbol: 'VNQ', sleeve: 'U.S. real estate', swatch: 'vnq' },
  { symbol: 'DBC', sleeve: 'Broad commodities', swatch: 'dbc' },
  { symbol: 'GLD', sleeve: 'Gold', swatch: 'gld' },
  { symbol: 'IEF', sleeve: '7-10Y U.S. Treasuries', swatch: 'ief' },
  { symbol: 'BOXX', sleeve: 'Cash / T-bill alternative', swatch: 'boxx' }
];

function parseArgs(argv) {
  const args = {
    portfolioOutput: DEFAULT_PORTFOLIO_OUTPUT,
    summaryOutput: DEFAULT_SUMMARY_OUTPUT,
    input: DEFAULT_INPUT,
    refreshUrl: DEFAULT_REFRESH_URL,
    exportPath: DEFAULT_EXPORT_PATH,
    timeoutMs: REQUEST_TIMEOUT_MS,
    compact: false,
    skipPortfolio: false,
    skipSummary: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--portfolio-output') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--portfolio-output requires a path.');
      args.portfolioOutput = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--input') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--input requires a path.');
      args.input = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--summary-output') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--summary-output requires a path.');
      args.summaryOutput = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--refresh-url') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--refresh-url requires a URL.');
      args.refreshUrl = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === '--export-path') {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) throw new Error('--export-path requires a path.');
      args.exportPath = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      if (!Number.isFinite(Number(argv[i + 1])) || Number(argv[i + 1]) < 1000) throw new Error('--timeout-ms must be a finite number of at least 1000 milliseconds.');
      args.timeoutMs = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg === '--skip-portfolio') {
      args.skipPortfolio = true;
      continue;
    }
    if (arg === '--skip-summary') {
      args.skipSummary = true;
      continue;
    }
    if (arg === '--compact') {
      args.compact = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (args.skipPortfolio && args.skipSummary) {
    throw new Error('At least one of portfolio or summary must be enabled.');
  }

  return args;
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/fetch_asset_allocation.js [options]

Options:
  --input PATH             Canonical dashboard used for row-level carry-forward
  --portfolio-output PATH  Portfolio rows JSON output (default: generated/asset_allocation_portfolio.json)
  --summary-output PATH    Sanitized summary JSON output (default: generated/asset_allocation_summary.json)
  --refresh-url URL        Local Asset Allocation refresh endpoint
  --export-path PATH       Sanitized Asset Allocation export JSON path
  --timeout-ms 10000       HTTP timeout in ms
  --skip-portfolio         Skip ETF row fetch
  --skip-summary           Skip sanitized portfolio summary refresh/import
  --compact                Print compact summary output
  --help                   Show this help
`);
}

function dashboardDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: DASHBOARD_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date).reduce((memo, part) => {
    memo[part.type] = part.value;
    return memo;
  }, {});
  return {
    isoDate: `${parts.year}-${parts.month}-${parts.day}`,
    year: Number(parts.year),
    monthIndex: Number(parts.month) - 1
  };
}

function dashboardIsoDate(date) {
  return dashboardDateParts(date).isoDate;
}

function monthKey(date) {
  return dashboardIsoDate(date).slice(0, 7);
}

function utcDate(year, monthIndex, day) {
  return new Date(Date.UTC(year, monthIndex, day));
}

function chartUrl(host, symbol, period1, period2) {
  const encoded = encodeURIComponent(symbol);
  return `https://${host}.finance.yahoo.com/v8/finance/chart/${encoded}?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplits&includeAdjustedClose=true&includePrePost=false`;
}

function fetchJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let response;
    let req;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
      if (response && !response.destroyed) response.destroy();
      if (req && !req.destroyed) req.destroy();
    };
    req = https.get(url, {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'Daily-Financial-Dashboard/1.0'
      }
    }, (res) => {
      response = res;
      let body = '';
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('Response aborted before completion.')));
      res.on('close', () => {
        if (!res.complete) fail(new Error('Response closed before completion.'));
      });
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (!settled) body += chunk; });
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) {
          fail(new Error('Response ended before completion.'));
          return;
        }
        settled = true;
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`Invalid JSON: ${error.message}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    req.on('error', fail);
  });
}

function fetchUrl(urlText, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlText);
    } catch (error) {
      reject(new Error(`Invalid refresh URL: ${error.message}`));
      return;
    }

    let settled = false;
    let response;
    let req;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
      if (response && !response.destroyed) response.destroy();
      if (req && !req.destroyed) req.destroy();
    };
    const client = url.protocol === 'https:' ? https : http;
    req = client.get(url, { timeout: timeoutMs }, (res) => {
      response = res;
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('Response aborted before completion.')));
      res.on('close', () => {
        if (!res.complete) fail(new Error('Response closed before completion.'));
      });
      res.resume();
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) {
          fail(new Error('Response ended before completion.'));
          return;
        }
        settled = true;
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        resolve();
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    req.on('error', fail);
  });
}

function asPercent(value) {
  return `${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: 'always'
  }).format(value)}%`;
}

function asMoney(value) {
  if (!Number.isFinite(value)) return 'Unavailable';
  if (Math.abs(value) < 0.00005) return '$0.00';
  return `$${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4
  }).format(value)}`;
}

function asSignedMoney(value) {
  if (!Number.isFinite(value)) return 'Unavailable';
  const absValue = Math.abs(value);
  if (absValue < 0.005) return '$0.00';
  const sign = value > 0 ? '+' : '-';
  return `${sign}$${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(absValue)}`;
}

function asPrice(value) {
  if (!Number.isFinite(value)) return 'Unavailable';
  return `$${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value)}`;
}

function direction(value) {
  if (!Number.isFinite(value) || Math.abs(value) < 0.005) return 'flat';
  return value > 0 ? 'up' : 'down';
}

function dayText(epochSeconds) {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

function dateText(date) {
  return date.toISOString().slice(0, 10);
}

function sessionDates(now, monthStart, holidays) {
  const { isoDate, clockMinutes } = chicagoDateParts(now);
  function session(date) {
    while ([0, 6].includes(new Date(date).getUTCDay()) || (holidays && fullMarketClosure(holidays, date))) {
      date = addDays(date, -1);
    }
    return date;
  }
  const latest = session(clockMinutes < 8 * 60 + 30 ? addDays(isoDate, -1) : isoDate);
  return [latest, session(addDays(latest, -1)), session(addDays(dateText(monthStart), -1))];
}

function priceWindow(rows, dates) {
  const byDate = new Map();
  for (const row of rows) {
    if (!isIsoDate(row.date) || row.date > dates[0] || byDate.has(row.date)) {
      throw new Error('invalid, future or duplicate price date');
    }
    byDate.set(row.date, row);
  }
  // Never skip a missing session and silently compute a multi-day "daily" return.
  return dates.map((date) => {
    const row = byDate.get(date);
    if (!row) throw new Error(`missing session ${date}`);
    const missing = ['close', 'adjusted_close'].filter((key) => !Number.isFinite(row[key]) || row[key] <= 0);
    if (missing.length) throw new Error(`${date} missing usable ${missing.join(' and ')}`);
    return row;
  });
}

function dividendEventsInRange(events, rangeStart, rangeEndExclusive) {
  if (!Array.isArray(events)) throw new Error('invalid dividend response');
  return events.map((event) => {
    if (!isIsoDate(event?.date) || !Number.isFinite(event.value) || event.value < 0
      || (event.currency && event.currency !== 'USD')) throw new Error('invalid dividend event');
    return { exDate: event.date, amount: event.value };
  }).filter(({ exDate }) => exDate >= dateText(rangeStart) && exDate < dateText(rangeEndExclusive))
    .sort((a, b) => a.exDate.localeCompare(b.exDate));
}

function bucketDividendEvents(events, observationDate, currentMonthEnd) {
  return events.reduce((buckets, event) => {
    if (!event?.exDate) return buckets;
    if (event.exDate <= observationDate) {
      buckets.current.push(event);
    } else if (event.exDate <= currentMonthEnd) {
      buckets.upcoming.push(event);
    } else {
      buckets.future.push(event);
    }
    return buckets;
  }, {
    current: [],
    upcoming: [],
    future: []
  });
}

function sumDividends(events) {
  return events.reduce((sum, event) => {
    const amount = Number(event?.amount);
    return sum + (Number.isFinite(amount) ? amount : 0);
  }, 0);
}

function pctChange(current, base) {
  if (!Number.isFinite(current) || !Number.isFinite(base) || base === 0) return null;
  return ((current / base) - 1) * 100;
}

function parseHolding(holding, payload, monthStart, now, currentMonthEnd, lookaheadEndExclusive,
  dates = sessionDates(now, monthStart), events) {
  const result = payload?.chart?.result?.[0];
  const rows = result.timestamp.map((timestamp, index) => ({
    date: Number.isFinite(timestamp) ? dayText(timestamp) : null,
    close: result.indicators?.quote?.[0]?.close?.[index],
    adjusted_close: result.indicators?.adjclose?.[0]?.adjclose?.[index]
  }));
  return holdingRow(holding, priceWindow(rows, dates),
    events ?? yahooDividends(result, monthStart, lookaheadEndExclusive), now, currentMonthEnd);
}

function yahooDividends(result, monthStart, lookaheadEndExclusive) {
  const { dividends = {} } = result.events ?? {};
  if (!dividends || typeof dividends !== 'object' || Array.isArray(dividends)) throw new Error('invalid Yahoo dividends');
  return dividendEventsInRange(Object.values(dividends).map((event) => ({
    date: Number.isFinite(event?.date) ? dayText(event.date) : null,
    value: event?.amount
  })), monthStart, lookaheadEndExclusive);
}

function holdingRow(holding, [latest, previous, mtdBase], events, now, currentMonthEnd) {
  const dividendBuckets = bucketDividendEvents(events, dashboardIsoDate(now), dateText(currentMonthEnd));
  const dividends = dividendBuckets.current;
  const dailyTRValue = pctChange(latest.adjusted_close, previous.adjusted_close);
  const mtdTRValue = pctChange(latest.adjusted_close, mtdBase.adjusted_close);
  const dailyPriceChangeValue = latest.close - previous.close;
  const mtdPriceChangeValue = latest.close - mtdBase.close;
  const monthDivPerShareValue = sumDividends(dividends);
  const upcomingCurrentMonthDividendsValue = sumDividends(dividendBuckets.upcoming);
  const futureMonthDividendsValue = sumDividends(dividendBuckets.future);
  return {
    ticker: holding.symbol,
    sleeve: holding.sleeve,
    swatch: holding.swatch,
    priceDate: latest.date,
    price: asPrice(latest.close),
    priceValue: latest.close,
    dailyPriceChange: asSignedMoney(dailyPriceChangeValue),
    dailyPriceChangeValue,
    dailyTR: Number.isFinite(dailyTRValue) ? asPercent(dailyTRValue) : 'Unavailable',
    dailyTRValue,
    dailyDir: direction(dailyTRValue),
    mtdPriceChange: asSignedMoney(mtdPriceChangeValue),
    mtdPriceChangeValue,
    mtdTR: Number.isFinite(mtdTRValue) ? asPercent(mtdTRValue) : 'Unavailable',
    mtdTRValue,
    mtdDir: direction(mtdTRValue),
    monthDivPerShareValue,
    dividends,
    upcomingCurrentMonthDividendsValue,
    upcomingCurrentMonthDividendEvents: dividendBuckets.upcoming,
    futureMonthDividendsValue,
    futureMonthDividendEvents: dividendBuckets.future
  };
}

// Share the holiday lookup and account allowance across the eight concurrent requests.
function portfolioSources(args, now, monthStart) {
  const get = args.fetchJson || fetchJson;
  const dates = sessionDates(now, monthStart);
  let calendar;
  let allowance;
  let key;

  async function datesFor(available) {
    if (dates.every((date) => available.includes(date))) return dates;
    calendar ??= fetchFinnhubMarketHolidays(args.finnhubApiKey ?? finnhubApiKey(), {
      requestJson: get, timeoutMs: args.timeoutMs
    }).catch(() => null);
    const holidays = await calendar;
    return holidays ? sessionDates(now, monthStart, holidays) : dates;
  }

  async function request(endpoint, params) {
    key ??= args.eodhdApiKey ?? (process.env.DASHBOARD_TEST_NO_API_CREDENTIALS === '1'
      ? '' : process.env.EODHD_API_KEY || envFileValue('EODHD_API_KEY'));
    if (!key) throw new Error('EODHD_API_KEY unavailable');
    const query = new URLSearchParams({ ...params, fmt: 'json', api_token: key });
    try {
      return await get(`https://eodhd.com/api/${endpoint}?${query}`, args.timeoutMs);
    } catch (error) {
      // Authenticated URLs and response bodies must never enter dashboard diagnostics.
      throw new Error(/^HTTP \d{3}$/.test(error.message) ? error.message : 'request failed');
    }
  }

  async function checkAllowance() {
    const { apiRequests, apiRequestsDate, dailyRateLimit } = await request('user');
    const today = dateText(now);
    if (!Number.isInteger(apiRequests) || apiRequests < 0 || !Number.isInteger(dailyRateLimit)
      || !isIsoDate(apiRequestsDate) || apiRequestsDate > today) throw new Error('invalid account usage');
    const used = apiRequestsDate === today ? apiRequests : 0;
    return { remaining: dailyRateLimit - used - 1 }; // Leave one call for MOVE.
  }

  async function eodhd(symbol, from, dividends, lookaheadEndExclusive) {
    allowance ??= checkAllowance();
    const budget = await allowance;
    const cost = dividends ? 1 : 2;
    if (budget.remaining < cost) throw new Error('daily allowance reserved or exhausted');
    budget.remaining -= cost;
    const rows = await request(`eod/${symbol}.US`, { from, to: dates[0], period: 'd', order: 'a' });
    if (!Array.isArray(rows)) throw new Error('invalid price response');
    const prices = priceWindow(rows, await datesFor(rows.map((row) => row?.date)));
    const events = dividends ?? dividendEventsInRange(await request(`div/${symbol}.US`, {
      from: dateText(monthStart), to: addDays(dateText(lookaheadEndExclusive), -1)
    }), monthStart, lookaheadEndExclusive);
    return { prices, events };
  }

  return { get, datesFor, eodhd };
}

async function fetchHolding(holding, args, period1, period2, monthStart, now, currentMonthEnd, lookaheadEndExclusive) {
  const sources = args.sources || portfolioSources(args, now, monthStart);
  const { symbol } = holding;
  const failures = [];
  let dividends;
  let closedEarly = false;
  let split = false;
  const { isoDate, clockMinutes } = chicagoDateParts(now);
  for (const host of ['query1', 'query2']) {
    try {
      const payload = await sources.get(chartUrl(host, symbol, period1, period2), args.timeoutMs);
      const result = payload?.chart?.result?.[0];
      if (payload?.chart?.error || !Array.isArray(result?.timestamp) || !result.timestamp.length
        || (result.meta?.symbol && result.meta.symbol !== symbol)) throw new Error('missing or mismatched chart');
      const end = result.meta?.currentTradingPeriod?.regular?.end;
      if (Number.isFinite(end) && dayText(end) === isoDate && end * 1000 <= now.getTime()) closedEarly = true;
      const dates = await sources.datesFor(result.timestamp.map((ts) => Number.isFinite(ts) && dayText(ts)));
      split ||= Object.values(result.events?.splits || {}).some((event) =>
        dayText(event.date) > dates[2] && dayText(event.date) <= dates[0]);
      const events = yahooDividends(result, monthStart, lookaheadEndExclusive);
      if (!dividends || events.length) dividends = events;
      const row = parseHolding(holding, payload, monthStart, now, currentMonthEnd, lookaheadEndExclusive, dates, dividends);
      return { ...row, priceSource: `Yahoo ${host}`, ...(failures.length ? { priceFailures: failures } : {}) };
    } catch (error) {
      failures.push(`${host}: ${error.message}`);
    }
  }

  try {
    if (clockMinutes >= 8 * 60 + 30 && clockMinutes < 15 * 60 && !closedEarly
      && (await sources.datesFor([]))[0] === isoDate) throw new Error('session still open');
    if (split) throw new Error('unadjusted prices span a split');
    const { prices, events } = await sources.eodhd(symbol, dayText(period1), dividends, lookaheadEndExclusive);
    return {
      ...holdingRow(holding, prices, events, now, currentMonthEnd),
      priceSource: 'EODHD',
      dividendSource: dividends ? 'Yahoo' : 'EODHD',
      priceFailures: failures
    };
  } catch (error) {
    throw new Error([...failures, `EODHD: ${error.message}`].join(' | '));
  }
}

function readCanonicalPortfolio(input) {
  try {
    const html = fs.readFileSync(input, 'utf8');
    return JSON.parse(singleScriptBlockById(html, 'dashboard-data', { type: 'application/json' }).content)?.assetAllocationPortfolio || null;
  } catch (_error) {
    return null;
  }
}

function timestampInDashboardMonth(timestamp, month) {
  return isIsoDateTime(timestamp) && dashboardIsoDate(new Date(timestamp))?.startsWith(`${month}-`);
}

function unavailableHoldingRow(holding, checkedAt) {
  return {
    ticker: holding.symbol,
    sleeve: holding.sleeve,
    swatch: holding.swatch,
    price: 'Unavailable',
    dailyPriceChange: 'Unavailable',
    dailyTR: 'Unavailable',
    mtdPriceChange: 'Unavailable',
    mtdTR: 'Unavailable',
    monthDivPerShareValue: 0,
    dividends: [],
    upcomingCurrentMonthDividendsValue: 0,
    upcomingCurrentMonthDividendEvents: [],
    futureMonthDividendsValue: 0,
    futureMonthDividendEvents: [],
    availability: {
      status: 'unavailable',
      reason: 'source_refresh_failed',
      checkedAt
    }
  };
}

async function fetchPortfolioRows(args, dependencies = {}) {
  const now = dependencies.now instanceof Date ? dependencies.now : new Date();
  const checkedAt = now.toISOString();
  const calendar = dashboardDateParts(now);
  const monthStart = utcDate(calendar.year, calendar.monthIndex, 1);
  const currentMonthEnd = utcDate(calendar.year, calendar.monthIndex + 1, 0);
  const lookaheadEndExclusive = utcDate(calendar.year, calendar.monthIndex + 2, 1);
  const lookbackStart = utcDate(calendar.year, calendar.monthIndex - 1, 20);
  const period1 = Math.floor(lookbackStart.getTime() / 1000);
  const period2 = Math.floor(lookaheadEndExclusive.getTime() / 1000);
  const sources = portfolioSources(args, now, monthStart);
  const settled = await Promise.allSettled(
    HOLDINGS.map((holding) => (dependencies.fetchHolding || fetchHolding)(
      holding,
      { ...args, sources },
      period1,
      period2,
      monthStart,
      now,
      currentMonthEnd,
      lookaheadEndExclusive
    ))
  );
  const currentMonth = monthKey(now);
  const canonical = readCanonicalPortfolio(args.input);
  const canonicalLastValidatedAt = String(canonical?.availability?.lastValidatedAt || canonical?.compiledAt || '').trim();
  const priorByTicker = new Map(
    (canonical?.month === currentMonth && Array.isArray(canonical?.rows) ? canonical.rows : [])
      .map((row) => [row?.ticker, row])
  );
  const failures = [];
  const failedHoldingRow = (holding, message) => {
    failures.push({ ticker: holding.symbol, message });
    const prior = priorByTicker.get(holding.symbol);
    const priorAvailabilityStatus = prior?.availability?.status;
    const priorErrors = prior ? validateAssetAllocationHoldingRow(prior, {
      holding,
      rowLabel: `Asset Allocation prior ${holding.symbol}`,
      month: currentMonth,
      observationTimestamp: canonicalLastValidatedAt
    }) : [];
    if (prior && priorAvailabilityStatus !== 'unavailable' && !priorErrors.length) {
      const lastValidatedAt = String(prior.availability?.lastValidatedAt || canonicalLastValidatedAt).trim();
      const candidate = {
        ...prior,
        availability: {
          status: 'carried_forward',
          reason: 'source_refresh_failed',
          checkedAt,
          lastValidatedAt
        }
      };
      const candidateErrors = validateAssetAllocationHoldingRow(candidate, {
        holding,
        rowLabel: `Asset Allocation fallback ${holding.symbol}`,
        month: currentMonth,
        observationTimestamp: checkedAt
      });
      if (!candidateErrors.length) return candidate;
    }
    return unavailableHoldingRow(holding, checkedAt);
  };
  const rows = settled.map((result, index) => {
    const holding = HOLDINGS[index];
    if (result.status === 'fulfilled') {
      const rowErrors = validateAssetAllocationHoldingRow(result.value, {
        holding,
        rowLabel: `Asset Allocation fresh ${holding.symbol}`,
        month: currentMonth,
        observationTimestamp: checkedAt,
        allowAvailability: false
      });
      if (!rowErrors.length) return result.value;
      return failedHoldingRow(holding, rowErrors.join(' '));
    }
    return failedHoldingRow(holding, result.reason?.message || 'source unavailable');
  });
  return {
    compiledAt: now.toISOString(),
    source: rows.some((row) => row.priceSource === 'EODHD')
      ? 'Yahoo Finance Chart API + EODHD' : 'Yahoo Finance Chart API',
    month: currentMonth,
    rows,
    ...(failures.length ? {
      availability: {
        status: 'partial',
        reason: 'source_refresh_failed',
        checkedAt: now.toISOString(),
        failures
      }
    } : {})
  };
}

function normalizedSummary(raw, stale, refreshError) {
  const status = raw?.status === 'available' ? 'available' : 'unavailable';
  const value = Number(raw?.portfolioMtdReturnValue);
  const available = status === 'available' && Number.isFinite(value);

  if (!isIsoDate(raw?.asOf)) {
    throw new Error('Asset Allocation summary asOf must be YYYY-MM-DD.');
  }
  if (status === 'available' && !Number.isFinite(value)) {
    throw new Error('Asset Allocation summary portfolioMtdReturnValue must be finite when status is available.');
  }

  return {
    asOf: raw.asOf,
    portfolioMtdReturnValue: available ? value : null,
    status: available ? 'available' : 'unavailable',
    stale,
    ...(refreshError ? { refreshError } : {})
  };
}

function buildAssetAllocationFallback(canonicalPortfolio, { month, asOf, checkedAt = new Date() } = {}) {
  const timestamp = new Date(checkedAt).toISOString();
  // MTD values cannot cross a month boundary: retain a complete prior section
  // only within the same month, otherwise publish an explicit empty state.
  const lastValidatedAt = String(canonicalPortfolio?.availability?.lastValidatedAt || canonicalPortfolio?.compiledAt || '').trim();
  const sameMonth = canonicalPortfolio?.month === month
    && Array.isArray(canonicalPortfolio?.rows)
    && canonicalPortfolio.rows.length === HOLDINGS.length
    && timestampInDashboardMonth(lastValidatedAt, month);
  if (sameMonth) {
    return {
      ...structuredClone(canonicalPortfolio),
      portfolioMtdReturnStale: true,
      availability: {
        status: 'carried_forward',
        reason: 'source_refresh_failed',
        checkedAt: timestamp,
        ...(lastValidatedAt ? { lastValidatedAt } : {})
      }
    };
  }
  return {
    ...structuredClone(canonicalPortfolio || {}),
    compiledAt: timestamp,
    source: 'Yahoo Finance Chart API',
    month,
    rows: [],
    portfolioMtdReturnAsOf: asOf,
    portfolioMtdReturnValue: null,
    portfolioMtdReturnStatus: 'unavailable',
    portfolioMtdReturnStale: false,
    availability: {
      status: 'unavailable',
      reason: 'source_refresh_failed',
      checkedAt: timestamp
    }
  };
}

function buildAssetAllocationSummaryFallback(canonicalPortfolio, { asOf } = {}) {
  const priorAsOf = String(canonicalPortfolio?.portfolioMtdReturnAsOf || '');
  // MTD portfolio return can carry forward only inside the same calendar month;
  // crossing months would mix incompatible return bases.
  const sameMonth = /^\d{4}-\d{2}-\d{2}$/.test(priorAsOf) && priorAsOf.slice(0, 7) === String(asOf || '').slice(0, 7);
  const priorValue = Number(canonicalPortfolio?.portfolioMtdReturnValue);
  const available = sameMonth
    && canonicalPortfolio?.portfolioMtdReturnStatus === 'available'
    && Number.isFinite(priorValue);
  return {
    asOf: available ? priorAsOf : asOf,
    portfolioMtdReturnValue: available ? priorValue : null,
    status: available ? 'available' : 'unavailable',
    stale: available,
    refreshError: 'Source refresh failed; retrying on the next run.'
  };
}

function dividendBucketBounds(month) {
  const match = String(month || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return {
    monthStart: `${month}-01`,
    nextMonthStart: dateText(utcDate(year, monthIndex + 1, 1)),
    lookaheadEnd: dateText(utcDate(year, monthIndex + 2, 1))
  };
}

function validateDividendBucket(errors, row, rowLabel, {
  eventsField,
  totalField,
  bucketLabel,
  observationDate,
  bounds
}) {
  const events = row[eventsField];
  if (!Array.isArray(events)) {
    errors.push(`${rowLabel}.${eventsField} must be an array.`);
    return;
  }
  let eventTotal = 0;
  events.forEach((event, eventIndex) => {
    const eventLabel = `${rowLabel}.${eventsField}[${eventIndex}]`;
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      errors.push(`${eventLabel} must be an object.`);
      return;
    }
    const validDate = isIsoDate(event.exDate);
    if (!validDate) errors.push(`${eventLabel}.exDate must be an ISO date.`);
    if (!Number.isFinite(event.amount) || event.amount < 0) {
      errors.push(`${eventLabel}.amount must be a finite non-negative number.`);
    } else {
      eventTotal += event.amount;
    }
    if (!validDate || !observationDate || !bounds) return;
    const belongs = bucketLabel === 'current'
      ? event.exDate >= bounds.monthStart && event.exDate < bounds.nextMonthStart && event.exDate <= observationDate
      : bucketLabel === 'upcoming'
        ? event.exDate > observationDate && event.exDate < bounds.nextMonthStart
        : event.exDate >= bounds.nextMonthStart && event.exDate < bounds.lookaheadEnd;
    if (!belongs) errors.push(`${eventLabel}.exDate does not belong in the ${bucketLabel} dividend bucket.`);
  });
  const total = row[totalField];
  if (!Number.isFinite(total) || total < 0) {
    errors.push(`${rowLabel}.${totalField} must be a finite non-negative number.`);
  } else if (Math.abs(total - eventTotal) > 1e-9) {
    errors.push(`${rowLabel}.${totalField} must equal the sum of ${eventsField}.`);
  }
}

function validateAssetAllocationHoldingRow(row, {
  holding = null,
  rowLabel = 'Asset Allocation portfolio staging row',
  month,
  observationTimestamp,
  allowAvailability = true
} = {}) {
  const errors = [];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return [`${rowLabel} must be an object.`];
  if (holding && row.ticker !== holding.symbol) errors.push(`${rowLabel}.ticker must be ${holding.symbol}.`);
  const requiredFields = ['sleeve', 'price', 'dailyPriceChange', 'dailyTR', 'mtdPriceChange', 'mtdTR'];
  for (const field of requiredFields) {
    if (typeof row[field] !== 'string' || !row[field].trim()) errors.push(`${rowLabel}.${field} must be a populated string.`);
  }

  const bounds = dividendBucketBounds(month);
  const availability = row.availability;
  if (availability !== undefined) {
    if (!allowAvailability) errors.push(`${rowLabel}.availability is not allowed on a fresh row.`);
    if (!availability || typeof availability !== 'object' || Array.isArray(availability)) {
      errors.push(`${rowLabel}.availability must be an object.`);
    } else {
      if (!['carried_forward', 'unavailable'].includes(availability.status)) errors.push(`${rowLabel}.availability.status must be carried_forward or unavailable.`);
      if (availability.reason !== 'source_refresh_failed') errors.push(`${rowLabel}.availability.reason must be source_refresh_failed.`);
      if (!isIsoDateTime(availability.checkedAt)) errors.push(`${rowLabel}.availability.checkedAt must be an offset-bearing ISO timestamp.`);
      if (availability.status === 'carried_forward' && !isIsoDateTime(availability.lastValidatedAt)) {
        errors.push(`${rowLabel}.availability.lastValidatedAt must be an offset-bearing ISO timestamp when carried_forward.`);
      } else if (availability.lastValidatedAt !== undefined
        && (!isIsoDateTime(availability.lastValidatedAt) || !timestampInDashboardMonth(availability.lastValidatedAt, month))) {
        errors.push(`${rowLabel}.availability.lastValidatedAt must fall within the dashboard month.`);
      }
    }
  }

  const lastValidatedAt = availability?.status === 'carried_forward' && isIsoDateTime(availability.lastValidatedAt)
    ? availability.lastValidatedAt
    : observationTimestamp;
  const observationDate = isIsoDateTime(lastValidatedAt) ? dashboardIsoDate(new Date(lastValidatedAt)) : '';
  const dividendBuckets = [
    ['dividends', 'monthDivPerShareValue', 'current'],
    ['upcomingCurrentMonthDividendEvents', 'upcomingCurrentMonthDividendsValue', 'upcoming'],
    ['futureMonthDividendEvents', 'futureMonthDividendsValue', 'future']
  ];
  for (const [eventsField, totalField, bucketLabel] of dividendBuckets) {
    validateDividendBucket(errors, row, rowLabel, {
      eventsField,
      totalField,
      bucketLabel,
      observationDate,
      bounds
    });
  }
  return errors;
}

function validateAssetAllocationPortfolioPayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['Asset Allocation portfolio staging payload must be an object.'];
  const unavailable = payload.availability?.status === 'unavailable';
  const partial = payload.availability?.status === 'partial';
  const carriedForward = payload.availability?.status === 'carried_forward';
  // ETF rows resolve independently; partial payloads are valid only when every
  // failed ticker has matching row-level and section-level diagnostics.
  if (!isIsoDateTime(payload.compiledAt)) errors.push('Asset Allocation portfolio staging compiledAt must be an offset-bearing ISO timestamp.');
  if (typeof payload.source !== 'string' || !payload.source.trim()) errors.push('Asset Allocation portfolio staging source must be populated.');
  const bucketBounds = dividendBucketBounds(payload.month);
  if (!bucketBounds) errors.push('Asset Allocation portfolio staging month must be YYYY-MM.');
  const payloadObservationDate = isIsoDateTime(payload.compiledAt)
    ? dashboardIsoDate(new Date(payload.compiledAt))
    : '';
  if (bucketBounds && payloadObservationDate && !payloadObservationDate.startsWith(`${payload.month}-`)) {
    errors.push('Asset Allocation portfolio staging compiledAt must fall within its dashboard month.');
  }
  if (payload.availability !== undefined) {
    if (!['partial', 'carried_forward', 'unavailable'].includes(payload.availability?.status)) errors.push('Asset Allocation portfolio staging availability.status must be partial, carried_forward, or unavailable.');
    if (payload.availability?.reason !== 'source_refresh_failed') errors.push('Asset Allocation portfolio staging availability.reason must be source_refresh_failed.');
    if (!isIsoDateTime(payload.availability?.checkedAt)) errors.push('Asset Allocation portfolio staging availability.checkedAt must be an offset-bearing ISO timestamp.');
    if (partial && (!Array.isArray(payload.availability.failures) || !payload.availability.failures.length)) errors.push('Partial Asset Allocation portfolio staging availability.failures must be a non-empty array.');
    if (!partial && payload.availability.failures !== undefined) errors.push('Non-partial Asset Allocation portfolio staging availability.failures is not allowed.');
  }
  if (!Array.isArray(payload.rows)) return ['Asset Allocation portfolio staging rows must be an array.'];
  if (!unavailable) {
    const expectedTickers = new Set(HOLDINGS.map((holding) => holding.symbol));
    const seenTickers = new Set();
    if (payload.rows.length !== HOLDINGS.length) {
      errors.push(`Asset Allocation portfolio staging must contain exactly ${HOLDINGS.length} rows.`);
    }
    payload.rows.forEach((row, index) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`Asset Allocation portfolio staging rows[${index}] must be an object.`);
        return;
      }
      const ticker = String(row.ticker || '').trim();
      if (!expectedTickers.has(ticker)) errors.push(`Asset Allocation portfolio staging rows[${index}].ticker is unexpected: ${ticker || '(blank)'}.`);
      else if (seenTickers.has(ticker)) errors.push(`Asset Allocation portfolio staging contains duplicate ticker ${ticker}.`);
      else seenTickers.add(ticker);
      const holding = HOLDINGS.find((candidate) => candidate.symbol === ticker);
      errors.push(...validateAssetAllocationHoldingRow(row, {
        holding,
        rowLabel: `Asset Allocation portfolio staging rows[${index}]`,
        month: payload.month,
        observationTimestamp: payload.compiledAt
      }));
    });
    for (const holding of HOLDINGS) {
      if (!seenTickers.has(holding.symbol)) errors.push(`Asset Allocation portfolio staging is missing ${holding.symbol}.`);
    }
    const degradedRows = payload.rows.filter((row) => row?.availability !== undefined);
    if (!partial && !carriedForward && degradedRows.length) errors.push('Healthy Asset Allocation portfolio staging cannot contain row availability markers.');
    if (partial && Array.isArray(payload.availability?.failures)) {
      const failureTickers = new Set();
      for (const failure of payload.availability.failures) {
        if (!expectedTickers.has(failure?.ticker)) errors.push(`Asset Allocation portfolio staging availability failure names unknown ticker ${failure?.ticker || '(blank)'}.`);
        else if (failureTickers.has(failure.ticker)) errors.push(`Asset Allocation portfolio staging availability contains duplicate ticker ${failure.ticker}.`);
        else failureTickers.add(failure.ticker);
        if (typeof failure?.message !== 'string' || !failure.message.trim()) errors.push(`Asset Allocation portfolio staging availability failure ${failure?.ticker || '(blank)'} must include a message.`);
      }
      for (const row of payload.rows) {
        if (Boolean(row?.availability) !== failureTickers.has(row?.ticker)) errors.push(`Asset Allocation portfolio staging availability failure must correspond to degraded row ${row?.ticker || '(blank)'}.`);
      }
    }
  } else if (payload.rows.length) {
    errors.push('Unavailable Asset Allocation portfolio staging must contain no rows.');
  }
  return errors;
}

function validateAssetAllocationSummaryPayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['Asset Allocation summary staging payload must be an object.'];
  if (!isIsoDate(payload.asOf)) errors.push('Asset Allocation summary asOf must be YYYY-MM-DD.');
  if (!['available', 'unavailable'].includes(payload.status)) errors.push('Asset Allocation summary status must be available or unavailable.');
  if (typeof payload.stale !== 'boolean') errors.push('Asset Allocation summary stale must be boolean.');
  if (payload.status === 'available' && !Number.isFinite(payload.portfolioMtdReturnValue)) errors.push('Asset Allocation summary portfolioMtdReturnValue must be finite when status is available.');
  if (payload.status === 'unavailable' && payload.portfolioMtdReturnValue !== null) errors.push('Asset Allocation summary portfolioMtdReturnValue must be null when status is unavailable.');
  return errors;
}

async function fetchPortfolioSummary(args) {
  let stale = false;
  let refreshError = '';

  try {
    // The refresh endpoint updates the separate project's sanitized export file.
    // Its HTTP response is intentionally ignored so display data can only come
    // from the narrow JSON contract below.
    await fetchUrl(args.refreshUrl, args.timeoutMs);
  } catch (error) {
    stale = true;
    refreshError = error.message;
    if (!fs.existsSync(args.exportPath)) {
      throw new Error(`Refresh failed (${refreshError}) and export file does not exist: ${args.exportPath}`);
    }
  }

  const raw = JSON.parse(fs.readFileSync(args.exportPath, 'utf8'));
  return normalizedSummary(raw, stale, refreshError);
}

function compactPortfolioText(portfolio) {
  return portfolio.rows
    .map((row) => `${row.ticker} ${row.price} ${Number.isFinite(row.monthDivPerShareValue) ? asMoney(row.monthDivPerShareValue) : 'Unavailable'} ${row.dailyPriceChange} ${row.dailyTR} ${row.mtdPriceChange} ${row.mtdTR}`)
    .join(' | ');
}

function compactSummaryText(summary) {
  const display = summary.status === 'available'
    ? `${summary.portfolioMtdReturnValue >= 0 ? '+' : ''}${summary.portfolioMtdReturnValue.toFixed(2)}%`
    : 'Unavailable';
  return `${display} as of ${summary.asOf}${summary.stale ? ' (stale)' : ''}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const messages = [];
  let portfolio = null;
  let summary = null;

  if (!args.skipPortfolio) {
    portfolio = await fetchPortfolioRows(args);
    atomicWriteJson(args.portfolioOutput, portfolio);
    messages.push(args.compact ? compactPortfolioText(portfolio) : `Wrote ${args.portfolioOutput}`);
  }

  if (!args.skipSummary) {
    try {
      summary = await fetchPortfolioSummary(args);
    } catch (error) {
      summary = {
        asOf: dashboardIsoDate(new Date()),
        portfolioMtdReturnValue: null,
        status: 'unavailable',
        stale: false,
        refreshError: error.message
      };
    }
    atomicWriteJson(args.summaryOutput, summary);
    messages.push(args.compact ? compactSummaryText(summary) : `Wrote ${args.summaryOutput}`);
  }

  process.stdout.write(`${messages.join('\n')}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`fetch_asset_allocation failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  buildAssetAllocationFallback,
  buildAssetAllocationSummaryFallback,
  fetchHolding,
  fetchPortfolioRows,
  normalizedSummary,
  parseHolding,
  validateAssetAllocationPortfolioPayload,
  validateAssetAllocationSummaryPayload
};
