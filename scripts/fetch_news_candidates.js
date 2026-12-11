#!/usr/bin/env node

const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const {
  isIsoDate,
  isIsoDateTime,
  sameDateTimeParts,
  validDateTimeParts,
  zonedDateParts,
  zonedTimeToUtc
} = require('./calendar_contract');
const {
  allowedNewsDates,
  candidateInFuturesPublicationWindow,
  canonicalStoryUrl,
  futuresStoryPublicationWindow,
  normalizeStoryTitle,
  reutersArticlePublishedOn
} = require('./news_contract');
const {
  APPROVED_NEWS_SOURCES,
  MARKETAUX_TICKER_NEWS_PATHS,
  newsAcquisitionPaths,
  yahooReutersArticleUrl
} = require('./news_sources');
const { atomicWriteJson } = require('./staging_writer');
const { mapConcurrent } = require('./fetch_concurrency');
const { singleScriptBlockById } = require('./dashboard_script_blocks');
const { createNewsBrowserReader } = require('./news_browser');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_INPUT = path.join(ROOT, 'daily_financial_news.html');
const DEFAULT_OUTPUT = path.join(ROOT, 'generated', 'news_candidates.json');
const STOCKFIT_URL = 'https://api.stockfit.io/v1/api/lookup/news/market';
const MARKETAUX_URL = 'https://api.marketaux.com/v1/news/all';
const YAHOO_REUTERS_LISTING_URL = 'https://finance.yahoo.com/topic/stock-market-news/';
const REUTERS_NEWS_SITEMAP_INDEX_URL = 'https://www.reuters.com/arc/outboundfeeds/news-sitemap-index/?outputType=xml';
const REUTERS_NEWS_SITEMAP_URL = 'https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml';
const ARTICLE_BYTE_LIMIT = 1_000_000;
const ARTICLE_EXCERPT_LIMIT = 1000;
const ARTICLE_CONCURRENCY = 8;
const REUTERS_SITEMAP_CONCURRENCY = 8;
const REUTERS_SITEMAP_MAX_SLICES = 100;
const REUTERS_SITEMAP_BODY_LIMIT = 2_000_000;
const YAHOO_REUTERS_LISTING_BODY_LIMIT = 3_000_000;
const NEWS_HTTP_MAX_HEADER_SIZE = 65536;
const NEWS_HTTP_MAX_REDIRECTS = 5;
const NEWS_HTTP_MAX_COMPRESSED_BODY_BYTES = 8_000_000;
const NEWS_HTTP_MAX_DECODED_BODY_BYTES = 8_000_000;
const IMPERSONATED_NEWS_DOMAINS = ['apnews.com', 'axios.com', 'investing.com', 'crowdfundinsider.com'];
const PROVENANCE_PRIORITY = Object.freeze({ 'yahoo-reuters': 5, 'ap-public': 4, rss: 3, marketaux: 1, stockfit: 1 });
const MARKETAUX_TICKERS = new Set(MARKETAUX_TICKER_NEWS_PATHS.map((pathEntry) => pathEntry.ticker));
// Five free-tier pages provide up to 15 candidates per ticker while bounding
// all three configured ticker paths to 15 Marketaux requests per update.
const MARKETAUX_MAX_PAGES = 5;
const REUTERS_UNSUPPORTED_PATHS = new Set(['ar', 'de', 'default', 'es', 'fr', 'it', 'ja', 'pt', 'ru', 'zh']);
const STRICT_CRYPTO_TITLE_PATTERN = /\b(?:bitcoin|crypto(?:currenc(?:y|ies))?|ethereum|ether|stablecoins?|blockchain|digital[- ]assets?)\b/i;
const FIXED_ZONE_OFFSETS = Object.freeze({
  UT: 0,
  UTC: 0,
  GMT: 0,
  EST: -5 * 60,
  EDT: -4 * 60,
  CST: -6 * 60,
  CDT: -5 * 60,
  MST: -7 * 60,
  MDT: -6 * 60,
  PST: -8 * 60,
  PDT: -7 * 60
});
const GENERIC_ZONE_NAMES = Object.freeze({
  ET: 'America/New_York',
  CT: 'America/Chicago',
  MT: 'America/Denver',
  PT: 'America/Los_Angeles'
});
const NAMED_ZONE_PATTERN = '(?:UT|UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|ET|CT|MT|PT)';
const MONTH_NAMES = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
});

function parseArgs(argv) {
  const args = {
    input: DEFAULT_INPUT,
    output: DEFAULT_OUTPUT,
    asOf: new Date(),
    searchTimeoutMs: 20000,
    articleTimeoutMs: 10000
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--input' || arg === '--output') {
      if (!argv[index + 1] || argv[index + 1].startsWith('-')) throw new Error(`${arg} requires a path.`);
      args[arg.slice(2)] = path.resolve(process.cwd(), argv[++index]);
      continue;
    }
    if (arg === '--as-of') {
      if (!argv[index + 1] || argv[index + 1].startsWith('-')) throw new Error('--as-of requires an ISO timestamp.');
      args.asOf = new Date(argv[++index]);
      if (Number.isNaN(args.asOf.getTime())) throw new Error('--as-of must be a valid ISO timestamp.');
      continue;
    }
    if (arg === '--search-timeout-ms' || arg === '--article-timeout-ms') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value <= 0) throw new Error(`${arg} must be a positive integer.`);
      args[arg === '--search-timeout-ms' ? 'searchTimeoutMs' : 'articleTimeoutMs'] = value;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`Usage: node scripts/fetch_news_candidates.js [options]\n\nOptions:\n  --input PATH                 Dashboard or candidate HTML used for still-fresh prior cards\n  --output PATH                Staging output (default: generated/news_candidates.json)\n  --as-of TIMESTAMP            Fixed run timestamp used for News freshness\n  --search-timeout-ms N        Per-feed/API timeout (default: 20000)\n  --article-timeout-ms N       Per-article timeout (default: 10000)\n`);
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function loadEnv(file = path.join(ROOT, '.env')) {
  if (process.env.DASHBOARD_TEST_NO_API_CREDENTIALS === '1' || !fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[2] === '') continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

function chicagoIsoDate(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value || '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function chicagoMidnight(isoDate) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const guess = Date.UTC(year, month - 1, day);
  const observed = zonedDateParts(new Date(guess), 'America/Chicago');
  const observedAsUtc = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute, observed.second);
  return new Date(guess - (observedAsUtc - guess));
}

function newsHttpError(error) {
  if (!error) return new Error('HTTP request failed');
  if (error.message && error.code) return new Error(`${error.code}: ${error.message}`);
  if (error.message) return error;
  return new Error(String(error));
}

function responseHeaders(headers) {
  const byName = new Map(Object.entries(headers || {}).map(([key, value]) => [
    key.toLowerCase(),
    Array.isArray(value) ? value.join(', ') : String(value)
  ]));
  return {
    get(name) {
      return byName.get(String(name || '').toLowerCase()) || null;
    }
  };
}

function sameOriginRedirect(nextUrl, currentUrl) {
  return nextUrl.origin === currentUrl.origin;
}

function requestNewsResponse(url, { timeoutMs, headers, deadline, maxBodyBytes, maxDecodedBytes, allowRedirect, stopWhen }, redirectCount) {
  const currentUrl = new URL(String(url));
  const client = currentUrl.protocol === 'https:' ? https : currentUrl.protocol === 'http:' ? http : null;
  if (!client) throw new Error(`Unsupported protocol ${currentUrl.protocol}`);
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error(`Request timed out after ${timeoutMs}ms`);
  const requestHeaders = { ...headers };
  if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'accept-encoding')) {
    requestHeaders['Accept-Encoding'] = 'gzip, deflate, br';
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let timer = null;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(newsHttpError(error));
      req?.destroy();
    };
    const succeed = (response) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(response);
    };
    const follow = (nextUrl, nextHeaders) => {
      if (settled) return;
      let nextRequest;
      try {
        nextRequest = requestNewsResponse(nextUrl, {
          timeoutMs,
          headers: nextHeaders,
          deadline,
          maxBodyBytes,
          maxDecodedBytes,
          allowRedirect,
          stopWhen
        }, redirectCount + 1);
      } catch (error) {
        fail(error);
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(nextRequest);
    };

    timer = setTimeout(() => {
      const error = new Error(`Request timed out after ${timeoutMs}ms`);
      if (req) req.destroy(error);
      fail(error);
    }, remainingMs);

    try {
      req = client.request(currentUrl, {
        method: 'GET',
        headers: requestHeaders,
        maxHeaderSize: NEWS_HTTP_MAX_HEADER_SIZE
      }, (res) => {
        const status = Number(res.statusCode || 0);
        const location = res.headers.location;
        res.on('error', fail);
        if ([301, 302, 303, 307, 308].includes(status) && location) {
          try {
            if (redirectCount >= NEWS_HTTP_MAX_REDIRECTS) {
              fail(new Error(`Too many redirects after ${NEWS_HTTP_MAX_REDIRECTS}`));
              return;
            }
            const nextUrl = new URL(location, currentUrl);
            if (nextUrl.username || nextUrl.password || !allowRedirect(nextUrl, currentUrl)) {
              fail(new Error('Redirect target is outside the request policy.'));
              return;
            }
            const nextHeaders = { ...requestHeaders };
            if (nextUrl.origin !== currentUrl.origin) {
              for (const key of Object.keys(nextHeaders)) {
                if (key.toLowerCase() === 'authorization') delete nextHeaders[key];
              }
            }
            follow(nextUrl, nextHeaders);
            res.destroy();
          } catch (error) {
            fail(error);
          }
          return;
        }

        if (status < 200 || status >= 300) {
          fail(new Error(`HTTP ${status}`));
          res.destroy();
          return;
        }

        const chunks = [];
        let receivedBytes = 0;
        let decodedBytes = 0;
        let nextInspection = 65536;
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase().split(',')[0].trim();
        const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip()
          : encoding === 'deflate' ? zlib.createInflate()
            : encoding === 'br' && typeof zlib.createBrotliDecompress === 'function' ? zlib.createBrotliDecompress()
              : null;
        const decodedStream = decoder || res;
        const finish = () => {
          if (settled) return;
          const decoded = Buffer.concat(chunks, decodedBytes);
          succeed({
            ok: true,
            status,
            url: currentUrl.toString(),
            headers: responseHeaders(res.headers),
            async text() { return decoded.toString('utf8'); },
            async json() { return JSON.parse(decoded.toString('utf8')); }
          });
        };
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > maxBodyBytes) {
            fail(new Error(`HTTP response body exceeded ${maxBodyBytes} compressed bytes`));
            res.destroy();
          }
        });
        res.on('aborted', () => fail(new Error('Response ended before completion')));
        if (decoder) decodedStream.on('error', fail);
        decodedStream.on('data', (chunk) => {
          if (settled) return;
          const remaining = maxDecodedBytes - decodedBytes;
          if (chunk.length > remaining && !stopWhen) {
            fail(new Error(`HTTP response body exceeded ${maxDecodedBytes} decoded bytes`));
            res.destroy();
            return;
          }
          const accepted = chunk.subarray(0, remaining);
          chunks.push(accepted);
          decodedBytes += accepted.length;
          try {
            if (stopWhen && (decodedBytes >= nextInspection || chunk.length > remaining)) {
              if (chunk.length > remaining || stopWhen(Buffer.concat(chunks, decodedBytes).toString('utf8'))) {
                finish();
                res.destroy();
                decoder?.destroy();
                return;
              }
              nextInspection = decodedBytes + 65536;
            }
          } catch (error) {
            fail(error);
            res.destroy();
          }
        });
        decodedStream.on('end', finish);
        if (decoder) res.pipe(decoder);
      });
      req.on('error', fail);
      req.end();
    } catch (error) {
      fail(error);
    }
  });
}

async function fetchResponse(url, {
  timeoutMs,
  headers = {},
  maxBodyBytes = NEWS_HTTP_MAX_COMPRESSED_BODY_BYTES,
  maxDecodedBytes = NEWS_HTTP_MAX_DECODED_BODY_BYTES,
  allowRedirect = sameOriginRedirect,
  stopWhen = null,
  retryForbidden = true,
  impersonate = false
}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Request timeout must be a positive number');
  }
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes <= 0 || !Number.isFinite(maxDecodedBytes) || maxDecodedBytes <= 0) {
    throw new Error('HTTP body limits must be positive numbers');
  }
  if (typeof allowRedirect !== 'function') {
    throw new Error('HTTP redirect policy must be a function');
  }
  if (stopWhen !== null && typeof stopWhen !== 'function') {
    throw new Error('HTTP early-stop policy must be a function');
  }
  const options = {
    timeoutMs,
    headers,
    deadline: Date.now() + timeoutMs,
    maxBodyBytes,
    maxDecodedBytes,
    allowRedirect,
    stopWhen
  };
  if (impersonate) {
    if (!impersonatedNewsHost(url)) throw new Error('News HTTP transport URL is outside its publisher policy.');
    return fetchImpersonatedNewsResponse(url, options);
  }
  try {
    return await requestNewsResponse(url, options, 0);
  } catch (error) {
    if (!retryForbidden || error.message !== 'HTTP 403' || !impersonatedNewsHost(url)) throw error;
    return fetchImpersonatedNewsResponse(url, options);
  }
}

async function fetchStockfit(acquisitionPath, { timeoutMs, env = process.env, fetchPage = fetchResponse }) {
  const apiKey = String(env.STOCKFIT_API_KEY || '').trim();
  if (!apiKey) throw new Error('STOCKFIT_API_KEY is not configured.');
  const url = new URL(STOCKFIT_URL);
  url.searchParams.set('limit', String(acquisitionPath.limit || 50));
  const response = await fetchPage(url, {
    timeoutMs,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
    }
  });
  const payload = await response.json();
  if (!Array.isArray(payload?.news)) throw new Error('StockFit response must contain news[].');
  return { items: payload.news.map((item) => ({
    title: item.title,
    url: item.link,
    publishedAt: item.publishedAt,
    summary: item.summary,
    providerSourceName: item.source
  })) };
}

async function fetchMarketaux(acquisitionPath, { eligibleDates, timeoutMs, env = process.env, fetchPage = fetchResponse }) {
  const apiKey = String(env.MARKETAUX_API_KEY || '').trim();
  if (!apiKey) throw new Error('MARKETAUX_API_KEY is not configured.');
  const ticker = marketauxTickerForPath(acquisitionPath);
  if (!ticker) throw new Error('Marketaux requests are limited to configured single-ticker paths.');
  const earliestEligibleDate = [...eligibleDates].sort()[0];
  if (!earliestEligibleDate) throw new Error('Marketaux requires at least one eligible News date.');
  const publishedAfter = chicagoMidnight(earliestEligibleDate).toISOString().slice(0, 19);
  const requestLimit = acquisitionPath.limit || 3;
  const requestPage = async (page) => {
    const url = new URL(MARKETAUX_URL);
    url.searchParams.set('search', `"${ticker}"`);
    url.searchParams.set('language', 'en');
    url.searchParams.set('published_after', publishedAfter);
    url.searchParams.set('sort', 'relevance_score');
    url.searchParams.set('limit', String(requestLimit));
    url.searchParams.set('page', String(page));
    url.searchParams.set('api_token', apiKey);
    const response = await fetchPage(url, { timeoutMs, headers: { Accept: 'application/json' } });
    const payload = await response.json();
    if (payload?.error) {
      const message = String(payload.error.message || payload.error.code || 'Marketaux request failed.');
      throw new Error(message.replaceAll(apiKey, '[redacted]'));
    }
    if (!Array.isArray(payload?.data)) throw new Error('Marketaux response must contain data[].');
    if (payload.meta?.page !== page) {
      throw new Error(`Marketaux response page metadata did not match requested page ${page}.`);
    }
    const { found, limit, returned } = payload.meta;
    if (!Number.isInteger(found) || found < 0 || found > 20_000
      || !Number.isInteger(limit) || limit <= 0 || limit > requestLimit) {
      throw new Error('Marketaux response must contain valid bounded meta.found and meta.limit values.');
    }
    if (!Number.isInteger(returned) || returned < 0 || returned > limit || returned !== payload.data.length) {
      throw new Error('Marketaux meta.returned must match data.length within meta.limit.');
    }
    return payload;
  };
  const firstPayload = await requestPage(1);
  const items = [...firstPayload.data];
  const pageErrors = [];
  const pageCount = Math.min(Math.ceil(firstPayload.meta.found / firstPayload.meta.limit), MARKETAUX_MAX_PAGES);
  let lastPayload = firstPayload;
  // A valid short page ends Marketaux results even when meta.found is larger.
  for (let page = 2; page <= pageCount && lastPayload.meta.returned === lastPayload.meta.limit; page += 1) {
    try {
      const payload = await requestPage(page);
      items.push(...payload.data);
      lastPayload = payload;
    } catch (error) {
      pageErrors.push(`page ${page}: ${String(error?.message || error)}`);
      break;
    }
  }
  return {
    items: items.map((item) => ({
      title: item.title,
      url: item.url,
      publishedAt: item.published_at,
      summary: item.description || item.snippet,
      providerSourceName: item.source,
      providerRelevanceScore: item.relevance_score
    })),
    ...(pageErrors.length ? { error: `Marketaux ${ticker} pagination partial: ${pageErrors.join('; ')}` } : {})
  };
}

async function fetchRss(acquisitionPath, { timeoutMs }) {
  const response = await fetchResponse(acquisitionPath.feedUrl, {
    timeoutMs,
    headers: {
      Accept: 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5',
      'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
    }
  });
  const xml = await response.text();
  if (!/<(?:rss|feed)\b/i.test(xml)) throw new Error('RSS response is not a feed document.');
  const items = parseNewsFeed(xml);
  if (!items.length) throw new Error('RSS response contains no items.');
  return { items };
}

async function fetchApPublic(acquisitionPath, { timeoutMs }) {
  const response = await fetchResponse(acquisitionPath.feedUrl, {
    timeoutMs,
    headers: {
      Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5',
      'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
    }
  });
  const xml = await response.text();
  if (!/<urlset\b/i.test(xml)) throw new Error('AP news sitemap response is not a urlset document.');
  const items = parseApNewsSitemap(xml);
  if (!items.length) throw new Error('AP news sitemap contains no English article items.');
  return { items };
}

async function fetchAcquisitionPath(acquisitionPath, options) {
  if (acquisitionPath.provider === 'stockfit') return fetchStockfit(acquisitionPath, options);
  if (acquisitionPath.provider === 'marketaux') return fetchMarketaux(acquisitionPath, options);
  if (acquisitionPath.provider === 'rss') return fetchRss(acquisitionPath, options);
  if (acquisitionPath.provider === 'ap-public') return fetchApPublic(acquisitionPath, options);
  if (acquisitionPath.provider === 'yahoo-reuters') return fetchYahooReuters(acquisitionPath, options);
  throw new Error(`Unsupported News provider ${acquisitionPath.provider}.`);
}

function hasExplicitTimestampZone(value) {
  if (value instanceof Date) return true;
  const text = String(value || '').trim();
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) || new RegExp(`\\b${NAMED_ZONE_PATTERN}\\b`, 'i').test(text);
}

function normalizeMeridiemSpacing(value) {
  return String(value || '').replace(/(\d)(AM|PM)\b/gi, '$1 $2');
}

function adjustedHour(hour, meridiem) {
  if (!meridiem) return hour;
  if (hour < 1 || hour > 12) return 24;
  const upper = meridiem.toUpperCase();
  if (upper === 'AM') return hour === 12 ? 0 : hour;
  return hour === 12 ? 12 : hour + 12;
}

function structuredTimestampParts(value) {
  // Match only the timestamp shapes this fetcher intentionally supports. A null
  // result lets genuinely unstructured strings reach Date fallback; a matched
  // but invalid result is rejected before Date can roll it to another day.
  const text = normalizeMeridiemSpacing(value).trim();
  let match = text.match(new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})(?:[T\\s](\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\.\\d+)?(?:\\s*(?:Z|[+-]\\d{2}:?\\d{2}|${NAMED_ZONE_PATTERN}))?)?$`, 'i'));
  if (match) {
    return {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] || 0),
      minute: Number(match[5] || 0),
      second: Number(match[6] || 0)
    };
  }
  match = text.match(new RegExp(`^(?:[A-Za-z]{3},\\s*)?(\\d{1,2})\\s+([A-Za-z]{3,9})\\s+(\\d{4})(?:\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM)?(?:\\s*(?:Z|[+-]\\d{2}:?\\d{2}|${NAMED_ZONE_PATTERN}))?)?$`, 'i'));
  if (match) {
    const month = MONTH_NAMES[match[2].toLowerCase()];
    if (!month) return null;
    return {
      year: Number(match[3]),
      month,
      day: Number(match[1]),
      hour: adjustedHour(Number(match[4] || 0), match[7]),
      minute: Number(match[5] || 0),
      second: Number(match[6] || 0)
    };
  }
  match = text.match(new RegExp(`^(?:[A-Za-z]{3},\\s*)?([A-Za-z]{3,9})\\s+(\\d{1,2}),\\s*(\\d{4})(?:\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM)?(?:\\s*(?:Z|[+-]\\d{2}:?\\d{2}|${NAMED_ZONE_PATTERN}))?)?$`, 'i'));
  if (!match) return null;
  const month = MONTH_NAMES[match[1].toLowerCase()];
  if (!month) return null;
  return {
    year: Number(match[3]),
    month,
    day: Number(match[2]),
    hour: adjustedHour(Number(match[4] || 0), match[7]),
    minute: Number(match[5] || 0),
    second: Number(match[6] || 0)
  };
}

function structuredTimestampIsMalformed(value) {
  const parts = structuredTimestampParts(value);
  return parts ? !validDateTimeParts(parts) : false;
}

function dateForNamedZone(parts, zone) {
  if (!validDateTimeParts(parts)) return null;
  const upperZone = String(zone || '').toUpperCase();
  if (Object.prototype.hasOwnProperty.call(FIXED_ZONE_OFFSETS, upperZone)) {
    return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
      - FIXED_ZONE_OFFSETS[upperZone] * 60000);
  }
  const timeZone = GENERIC_ZONE_NAMES[upperZone];
  if (!timeZone) return null;
  const date = zonedTimeToUtc(parts, timeZone);
  return sameDateTimeParts(parts, zonedDateParts(date, timeZone)) ? date : null;
}

function parseNamedZoneTimestamp(value) {
  const text = normalizeMeridiemSpacing(value).trim();
  const isoMatch = text.match(new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})[T\\s](\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\.\\d+)?\\s*(${NAMED_ZONE_PATTERN})$`, 'i'));
  if (isoMatch) {
    return dateForNamedZone({
      year: Number(isoMatch[1]),
      month: Number(isoMatch[2]),
      day: Number(isoMatch[3]),
      hour: Number(isoMatch[4]),
      minute: Number(isoMatch[5]),
      second: Number(isoMatch[6] || 0)
    }, isoMatch[7]);
  }
  const rfcDayMonthMatch = text.match(new RegExp(`^(?:[A-Za-z]{3},\\s*)?(\\d{1,2})\\s+([A-Za-z]{3,9})\\s+(\\d{4})\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM)?\\s*(${NAMED_ZONE_PATTERN})$`, 'i'));
  if (rfcDayMonthMatch) {
    const month = MONTH_NAMES[rfcDayMonthMatch[2].toLowerCase()];
    if (!month) return null;
    return dateForNamedZone({
      year: Number(rfcDayMonthMatch[3]),
      month,
      day: Number(rfcDayMonthMatch[1]),
      hour: adjustedHour(Number(rfcDayMonthMatch[4]), rfcDayMonthMatch[7]),
      minute: Number(rfcDayMonthMatch[5]),
      second: Number(rfcDayMonthMatch[6] || 0)
    }, rfcDayMonthMatch[8]);
  }
  const monthMatch = text.match(new RegExp(`^(?:[A-Za-z]{3},\\s*)?([A-Za-z]{3,9})\\s+(\\d{1,2}),\\s*(\\d{4})\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM)?\\s*(${NAMED_ZONE_PATTERN})$`, 'i'));
  if (!monthMatch) return null;
  const month = MONTH_NAMES[monthMatch[1].toLowerCase()];
  if (!month) return null;
  return dateForNamedZone({
    year: Number(monthMatch[3]),
    month,
    day: Number(monthMatch[2]),
    hour: adjustedHour(Number(monthMatch[4]), monthMatch[7]),
    minute: Number(monthMatch[5]),
    second: Number(monthMatch[6] || 0)
  }, monthMatch[8]);
}

function parseNewsTimestamp(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }
  const text = String(value || '').trim();
  if (!text) return null;
  if (structuredTimestampIsMalformed(text)) return null;
  const namedZoneDate = parseNamedZoneTimestamp(text);
  if (namedZoneDate && !Number.isNaN(namedZoneDate.getTime())) return namedZoneDate;
  if (hasExplicitTimestampZone(text)) {
    const explicitDate = new Date(normalizeMeridiemSpacing(text));
    if (!Number.isNaN(explicitDate.getTime())) return explicitDate;
  }
  const isoWithoutZone = text.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)$/);
  if (isoWithoutZone) {
    const utcDate = new Date(`${isoWithoutZone[1]}T${isoWithoutZone[2]}Z`);
    if (!Number.isNaN(utcDate.getTime())) return utcDate;
  }
  const assumedGmtDate = new Date(`${normalizeMeridiemSpacing(text)} GMT`);
  if (!Number.isNaN(assumedGmtDate.getTime())) return assumedGmtDate;
  return null;
}

function decodeHtml(value) {
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return entities[entity.toLowerCase()] ?? match;
  });
}

function plainText(value) {
  return decodeHtml(String(value || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function highConfidenceCryptoTitle(value) {
  return STRICT_CRYPTO_TITLE_PATTERN.test(plainText(value));
}

function xmlValue(block, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return plainText(block.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'))?.[1]);
}

function parseNewsFeed(xml) {
  const rssItems = [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((match) => match[1]);
  const atomItems = [...String(xml).matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((match) => match[1]);
  return [...rssItems, ...atomItems].map((block) => {
    const atomLink = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i)?.[1];
    const publishedAt = xmlValue(block, 'pubDate') || xmlValue(block, 'dc:date') || xmlValue(block, 'published');
    return {
      title: xmlValue(block, 'title'),
      url: xmlValue(block, 'link') || decodeHtml(atomLink || ''),
      publishedAt,
      summary: xmlValue(block, 'description') || xmlValue(block, 'summary') || xmlValue(block, 'content:encoded')
    };
  });
}

function parseApNewsSitemap(xml) {
  const urlBlocks = [...String(xml).matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)].map((match) => match[1]);
  return urlBlocks.map((block) => {
    const url = canonicalStoryUrl(xmlValue(block, 'loc'));
    const publishedAt = firstValidDate([xmlValue(block, 'news:publication_date')]);
    return {
      title: xmlValue(block, 'news:title'),
      url,
      publishedAt: publishedAt ? publishedAt.toISOString() : '',
      language: xmlValue(block, 'news:language'),
      publishedAtVerified: true
    };
  }).filter((item) => item.language === 'eng'
    && /^https:\/\/apnews\.com\/article\//.test(item.url)
    && item.title
    && item.publishedAt);
}

function parseYahooReutersListings(html) {
  if (typeof html !== 'string' || !/<html\b/i.test(html) || !/<\/html>\s*$/i.test(html)) {
    throw new Error('Yahoo Reuters listing is not a complete HTML document.');
  }
  let foundListing = false;
  const items = new Map();
  // Read the public page's embedded main-list response; never call its private
  // API or infer authorship from photo credits, summaries, or Reuters mentions.
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\btype=["']application\/json["']/i.test(script[1])
      || !/\bdata-sveltekit-fetched\b/i.test(script[1])
      || decodeHtml(script[1].match(/\bdata-url=["']([^"']+)["']/i)?.[1]) !== 'https://nexus-finance-prod.media.yahoo.com/') continue;
    let edges;
    try {
      const response = JSON.parse(script[2]);
      if (response.status !== 200 || typeof response.body !== 'string') continue;
      edges = JSON.parse(response.body)?.data?.lightyearList?.main?.edges;
    } catch (_error) {
      continue;
    }
    if (!Array.isArray(edges)) continue;
    foundListing = true;
    for (const edge of edges) {
      const asset = edge?.node?.asset;
      const content = asset?.contentAttributes;
      if (asset?.__typename !== 'Story' || content?.isHosted !== true
        || content.provider?.providerId !== 'reuters.com' || content.provider?.displayName !== 'Reuters'
        || typeof asset.title !== 'string' || !isIsoDateTime(content.pubDate)) continue;
      const url = yahooReutersArticleUrl(content.canonicalUrl);
      const title = plainText(asset.title);
      const publishedAt = parseNewsTimestamp(content.pubDate);
      if (!url || !title || !publishedAt || items.has(url)) continue;
      items.set(url, {
        title,
        url,
        publishedAt: publishedAt.toISOString(),
        syndicatedPublishedOn: publishedAt.toISOString().slice(0, 10),
        providerSourceName: 'Reuters',
        ...(typeof content.summary === 'string' ? { summary: plainText(content.summary) } : {})
      });
    }
  }
  if (!foundListing) throw new Error('Yahoo Reuters response contains no valid embedded main listing.');
  return { items: [...items.values()] };
}

function reutersSitemapPageUrl(value) {
  try {
    const sourceUrl = new URL(decodeHtml(value));
    if (sourceUrl.protocol !== 'https:'
      || sourceUrl.hostname !== 'www.reuters.com'
      || sourceUrl.pathname !== '/arc/outboundfeeds/news-sitemap/'
      || sourceUrl.searchParams.get('outputType') !== 'xml') return '';
    const rawOffset = sourceUrl.searchParams.get('from');
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    if (!Number.isInteger(offset)
      || offset < 0
      || offset > (REUTERS_SITEMAP_MAX_SLICES - 1) * 100
      || offset % 100 !== 0) return '';
    const target = new URL(REUTERS_NEWS_SITEMAP_URL);
    target.searchParams.set('size', '100');
    if (offset) target.searchParams.set('from', String(offset));
    return target.toString();
  } catch (_error) {
    return '';
  }
}

function parseReutersNewsSitemapIndex(xml) {
  if (typeof xml !== 'string'
    || !/^\s*(?:<\?xml\b[^?]*\?>\s*)?<sitemapindex\b[\s\S]*<\/sitemapindex>\s*$/i.test(xml)) {
    throw new Error('Reuters News sitemap index is not a sitemapindex document.');
  }
  const openingCount = [...xml.matchAll(/<sitemap\b[^>]*>/gi)].length;
  const closingCount = [...xml.matchAll(/<\/sitemap\s*>/gi)].length;
  const blocks = [...xml.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap\s*>/gi)].map((match) => match[1]);
  if (!blocks.length || blocks.length !== openingCount || blocks.length !== closingCount) {
    throw new Error('Reuters News sitemapindex contains malformed sitemap entries.');
  }
  if (blocks.length > REUTERS_SITEMAP_MAX_SLICES) {
    throw new Error(`Reuters News sitemap index exceeds ${REUTERS_SITEMAP_MAX_SLICES} slices.`);
  }
  const urls = blocks.map((block) => reutersSitemapPageUrl(xmlValue(block, 'loc')));
  if (!urls.length || urls.some((url) => !url)) {
    throw new Error('Reuters News sitemap index contains an invalid page URL.');
  }
  const uniqueUrls = [...new Set(urls)];
  const offsets = uniqueUrls.map((url) => Number(new URL(url).searchParams.get('from') || 0)).sort((left, right) => left - right);
  if (uniqueUrls.length !== urls.length
    || offsets.some((offset, index) => offset !== index * 100)) {
    throw new Error('Reuters News sitemap index contains duplicate or non-contiguous page offsets.');
  }
  return [...uniqueUrls].sort((left, right) => Number(new URL(left).searchParams.get('from') || 0)
    - Number(new URL(right).searchParams.get('from') || 0));
}

function englishReutersArticleUrl(value) {
  const url = canonicalStoryUrl(value);
  if (!url || sourceForUrl(url)?.id !== 'reuters' || !articlePathUrl(url)) return '';
  const firstPath = new URL(url).pathname.split('/').filter(Boolean)[0]?.toLowerCase() || '';
  return REUTERS_UNSUPPORTED_PATHS.has(firstPath) ? '' : url;
}

function parseReutersNewsSitemap(xml) {
  if (typeof xml !== 'string'
    || !/^\s*(?:<\?xml\b[^?]*\?>\s*)?<urlset\b[\s\S]*<\/urlset>\s*$/i.test(xml)) {
    throw new Error('Reuters News sitemap page is not a urlset document.');
  }
  const openingCount = [...xml.matchAll(/<url\b[^>]*>/gi)].length;
  const closingCount = [...xml.matchAll(/<\/url\s*>/gi)].length;
  const blocks = [...xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url\s*>/gi)].map((match) => match[1]);
  if (!blocks.length || blocks.length !== openingCount || blocks.length !== closingCount) {
    throw new Error('Reuters News sitemap urlset contains malformed or no URL entries.');
  }
  const entries = blocks.map((block) => {
    const url = englishReutersArticleUrl(xmlValue(block, 'loc'));
    const title = xmlValue(block, 'news:title');
    const publicationName = xmlValue(block, 'news:name');
    const language = xmlValue(block, 'news:language');
    const publishedOn = reutersArticlePublishedOn(url);
    return {
      title,
      url,
      publishedOn,
      language,
      publicationName
    };
  }).filter((entry) => entry?.url
    && entry.title
    && entry.publicationName === 'Reuters'
    && entry.language === 'en'
    && isIsoDate(entry.publishedOn));
  if (!entries.length) {
    throw new Error('Reuters News sitemap urlset contains no valid English article entries.');
  }
  return entries;
}

async function fetchReutersSitemapLookup({ timeoutMs, fetchPage = fetchResponse } = {}) {
  const headers = {
    Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5',
    'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
  };
  const indexResponse = await fetchPage(REUTERS_NEWS_SITEMAP_INDEX_URL, {
    timeoutMs,
    headers,
    maxBodyBytes: REUTERS_SITEMAP_BODY_LIMIT,
    maxDecodedBytes: REUTERS_SITEMAP_BODY_LIMIT,
    allowRedirect: (nextUrl) => nextUrl.toString() === REUTERS_NEWS_SITEMAP_INDEX_URL
  });
  if (indexResponse.url && new URL(indexResponse.url).toString() !== REUTERS_NEWS_SITEMAP_INDEX_URL) {
    throw new Error('Reuters News sitemap index redirected outside its fixed endpoint.');
  }
  const pageUrls = parseReutersNewsSitemapIndex(await indexResponse.text());
  const pages = await mapConcurrent(pageUrls, REUTERS_SITEMAP_CONCURRENCY, async (url) => {
    try {
      const response = await fetchPage(url, {
        timeoutMs,
        headers,
        maxBodyBytes: REUTERS_SITEMAP_BODY_LIMIT,
        maxDecodedBytes: REUTERS_SITEMAP_BODY_LIMIT,
        allowRedirect: (nextUrl) => nextUrl.toString() === url
      });
      if (response.url && new URL(response.url).toString() !== url) {
        throw new Error('Reuters News sitemap page redirected outside its indexed endpoint.');
      }
      return { entries: parseReutersNewsSitemap(await response.text()), error: null };
    } catch (error) {
      return { entries: [], error: String(error?.message || error) };
    }
  });
  const pageErrors = pages.map((page, index) => page.error ? { url: pageUrls[index], error: page.error } : null).filter(Boolean);
  return {
    entries: pages.flatMap((page) => page.entries),
    pageCount: pageUrls.length,
    failedPageCount: pageErrors.length,
    ...(pageErrors.length ? { error: `Reuters News sitemap partial: ${pageErrors.length} of ${pageUrls.length} slices failed.` } : {})
  };
}

async function fetchYahooReuters(acquisitionPath, { eligibleDates, timeoutMs, fetchPage = fetchResponse } = {}) {
  if (acquisitionPath?.feedUrl !== YAHOO_REUTERS_LISTING_URL) {
    throw new Error('Yahoo Reuters acquisition requires its fixed U.S. listing URL.');
  }
  if (!(eligibleDates instanceof Set) || !eligibleDates.size || [...eligibleDates].some((date) => !isIsoDate(date))) {
    throw new Error('Yahoo Reuters acquisition requires eligible calendar dates.');
  }
  const headers = {
    Accept: 'text/html,application/xhtml+xml',
    'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
  };
  const response = await fetchPage(YAHOO_REUTERS_LISTING_URL, {
    timeoutMs,
    headers,
    maxBodyBytes: YAHOO_REUTERS_LISTING_BODY_LIMIT,
    maxDecodedBytes: YAHOO_REUTERS_LISTING_BODY_LIMIT,
    allowRedirect: (nextUrl) => nextUrl.toString() === YAHOO_REUTERS_LISTING_URL
  });
  if (response.url && new URL(response.url).toString() !== YAHOO_REUTERS_LISTING_URL) {
    throw new Error('Yahoo Reuters page redirected outside its fixed listing endpoint.');
  }
  const listingItems = parseYahooReutersListings(await response.text()).items
    .filter((item) => eligibleDates.has(chicagoIsoDate(new Date(item.publishedAt))));
  if (!listingItems.length) return { items: [] };
  const lookup = await fetchReutersSitemapLookup({ timeoutMs, fetchPage })
    .catch((error) => ({ entries: [], error: `Reuters sitemap lookup unavailable: ${String(error?.message || error)}` }));
  const lookupByHeadlineAndDate = new Map();
  for (const entry of lookup.entries) {
    const normalizedTitle = normalizeStoryTitle(entry.title);
    if (!normalizedTitle) continue;
    const key = `${entry.publishedOn}\n${normalizedTitle}`;
    if (!lookupByHeadlineAndDate.has(key)) lookupByHeadlineAndDate.set(key, new Set());
    lookupByHeadlineAndDate.get(key).add(entry.url);
  }
  const items = listingItems.map((item) => {
    const publishedDate = item.syndicatedPublishedOn;
    const normalizedTitle = normalizeStoryTitle(item.title);
    const matches = normalizedTitle
      ? [...(lookupByHeadlineAndDate.get(`${publishedDate}\n${normalizedTitle}`) || [])]
      : [];
    const articleFetchUrl = item.url;
    return {
      ...item,
      url: matches.length === 1 ? matches[0] : articleFetchUrl,
      articleFetchUrl
    };
  });
  return {
    items,
    ...(lookup.error ? { error: lookup.error } : {})
  };
}

function sourceForUrl(value) {
  let hostname;
  try {
    hostname = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
  } catch (_error) {
    return null;
  }
  return APPROVED_NEWS_SOURCES.find((source) => source.domains.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
  )) || null;
}

function marketauxTickerForPath(acquisitionPath) {
  const ticker = String(acquisitionPath?.ticker || '').toUpperCase();
  return acquisitionPath?.provider === 'marketaux'
    && MARKETAUX_TICKERS.has(ticker)
    && MARKETAUX_TICKER_NEWS_PATHS.some((pathEntry) => pathEntry.id === acquisitionPath.id && pathEntry.ticker === ticker)
    ? ticker
    : '';
}

function publisherHostname(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    const address = hostname.replace(/^\[|\]$/g, '');
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || net.isIP(address)) return '';
    return hostname;
  } catch (_error) {
    return '';
  }
}

function articleRedirectAllowed(candidateUrl, nextUrl) {
  const candidateHostname = publisherHostname(candidateUrl);
  const nextHostname = publisherHostname(nextUrl);
  if (!candidateHostname || !nextHostname) return false;
  const source = sourceForUrl(candidateUrl);
  if (source) {
    return sourceForUrl(nextUrl.toString())?.id === source.id;
  }
  return nextHostname === candidateHostname;
}

// Apply acquisition exclusions to both downloaded items and retained prior cards.
// Keep publisher identities in the catalog for historical provenance.
function excludedNewsUrl(url, source) {
  const pathname = new URL(url).pathname;
  return source?.id === 'kiplinger'
    || (source?.id === 'reuters' && /^\/(sports|lifestyle|fact-check|latam|live|podcasts|science|sustainability|wider-image|investigations)(\/|$)/i.test(pathname))
    || (source?.id === 'yahoo-finance' && /^\/(?:quote|research\/reports)(?:\/|$)/i.test(pathname))
    || (source?.id === 'coingecko' && /^\/en\/(?:coins|stocks)(?:\/|$)/i.test(pathname));
}

function normalizeProviderCandidate(item, acquisitionPath, eligibleDates) {
  const url = canonicalStoryUrl(item?.url);
  const yahooReuters = acquisitionPath?.provider === 'yahoo-reuters';
  const source = yahooReuters
    ? APPROVED_NEWS_SOURCES.find((entry) => entry.id === 'reuters')
    : sourceForUrl(url);
  const tickerSearchSymbol = marketauxTickerForPath(acquisitionPath);
  // Normalize before the Chicago-date freshness check; malformed structured
  // provider timestamps must be rejected instead of rolling into an eligible day.
  const publishedAt = parseNewsTimestamp(item?.publishedAt);
  const title = plainText(item?.title);
  // CryptoSlate's published path (including its trailing slash) is needed for
  // retrieval; its normalized URL still owns identity and duplicate checks.
  const publishedUrl = source?.id === 'crypto-slate' && publisherHostname(item?.url)
    ? new URL(item.url).href.split('#', 1)[0] : '';
  const articleFetchUrl = yahooReuters ? yahooReutersArticleUrl(item?.articleFetchUrl)
    : publishedUrl !== url ? publishedUrl : '';
  if (!url || excludedNewsUrl(url, source) || (!source && !tickerSearchSymbol) || !publishedAt || !title
    || (yahooReuters && (!articleFetchUrl || item.providerSourceName !== 'Reuters'
      || !isIsoDateTime(item.publishedAt)
      || (url !== articleFetchUrl && (!englishReutersArticleUrl(url)
        || reutersArticlePublishedOn(url) !== publishedAt.toISOString().slice(0, 10)))))) return null;
  const sourceDomain = publisherHostname(url);
  if (!sourceDomain) return null;
  const publishedOn = chicagoIsoDate(publishedAt);
  if (!eligibleDates.has(publishedOn)) return null;
  const pool = acquisitionPath.pool === 'cryptoCandidates'
    || highConfidenceCryptoTitle(title)
    ? 'cryptoCandidates'
    : acquisitionPath.pool;
  const candidate = {
    title,
    url,
    publishedOn,
    ...(publishedAt ? { publishedAt: publishedAt.toISOString() } : {}),
    dateSource: yahooReuters || source?.id === 'yahoo-finance' ? 'hosted_syndication' : 'provider_published',
    ...(yahooReuters ? { syndicatedPublishedOn: publishedAt.toISOString().slice(0, 10) } : {}),
    ...(publishedAt && item.publishedAtVerified === true && source?.id !== 'yahoo-finance' && !yahooReuters
      ? { publishedAtVerified: true }
      : {}),
    sourceId: source?.id || `marketaux:${sourceDomain}`,
    sourceLabel: source?.displayName || sourceDomain,
    articleAccess: source?.articleAccess || 'unknown',
    sourceDomain,
    provider: acquisitionPath.provider,
    ...(plainText(item.summary) ? { providerSummary: plainText(item.summary) } : {}),
    ...(plainText(item.providerSourceName) ? { providerSourceName: plainText(item.providerSourceName) } : {}),
    ...(item.providerRelevanceScore !== null
      && item.providerRelevanceScore !== undefined
      && item.providerRelevanceScore !== ''
      && Number.isFinite(Number(item.providerRelevanceScore))
      ? { providerRelevanceScore: Number(item.providerRelevanceScore) }
      : {}),
    ...(item.article ? { article: item.article } : {}),
    ...(tickerSearchSymbol ? { tickerSearchSymbols: [tickerSearchSymbol] } : {}),
    origin: 'downloaded',
    pool,
    searchPathIds: [acquisitionPath.id]
  };
  if (articleFetchUrl) {
    Object.defineProperty(candidate, 'articleFetchUrl', {
      value: articleFetchUrl,
      configurable: true
    });
  }
  return candidate;
}

function metaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return plainText(match[1]);
  }
  return '';
}

function firstValidDate(values) {
  // Page metadata often has several date fields. Prefer offset-bearing values so
  // an ambiguous JSON-LD datePublished cannot override a precise article time.
  const candidates = values.filter((value) => value instanceof Date || String(value || '').trim());
  for (const value of [
    ...candidates.filter(hasExplicitTimestampZone),
    ...candidates.filter((value) => !hasExplicitTimestampZone(value))
  ]) {
    const date = parseNewsTimestamp(value);
    if (date) return date;
  }
  return null;
}

function extractArticlePaywall(html) {
  const articles = [];
  for (const [, markup] of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let data;
    try {
      data = JSON.parse(markup);
    } catch (_error) {
      continue;
    }
    const nodes = Array.isArray(data) ? data : [data];
    for (const node of nodes) {
      for (const item of [node, node?.mainEntity, ...(Array.isArray(node?.['@graph']) ? node['@graph'] : [])]) {
        if ([item?.['@type']].flat().some((type) => typeof type === 'string'
          && /^(?:https?:\/\/schema\.org\/)?(?:[a-z]*Article|BlogPosting)$/i.test(type))) {
          articles.push(item);
        }
      }
    }
  }

  if (articles.length !== 1) return null;
  const [article] = articles;
  const free = article.isAccessibleForFree;
  if ([free, ...[article.hasPart].flat().map((part) => part?.isAccessibleForFree)]
    .some((value) => value === false || value === 'false')) return true;
  if (free !== true && free !== 'true') return null;

  if (typeof article.articleBody !== 'string' || !/<\/html\s*>/i.test(html)) return null;
  const structuredBody = plainText(article.articleBody);
  if (structuredBody.length < 40) return null;
  // A free label or a copy of the article in page metadata can accompany a preview.
  // Require the full structured body to also be present in the anonymous HTML.
  const visible = html.replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, ' ');
  const region = visible.match(/<article\b[^>]*>(?:(?!<\/article\s*>)[\s\S])*?<h1\b[^>]*>[\s\S]*?<\/h1\s*>([\s\S]*?)<\/article\s*>/i);
  if (!region || /<[^>]+(?:\shidden(?:\s|=|>)|aria-hidden\s*=\s*["']true["']|display\s*:\s*none|visibility\s*:\s*hidden|paywall|metered)/i.test(visible)) {
    return null;
  }
  const prose = region[1].replace(/<(nav|aside|header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  const paragraphs = [...prose.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)]
    .map((match) => plainText(match[1])).filter(Boolean).join(' ');
  return paragraphs === structuredBody ? false : null;
}

function extractArticleExcerpt(html) {
  const structuredBody = String(html).match(/["']articleBody["']\s*:\s*("(?:\\.|[^"\\])*")/i);
  if (structuredBody) {
    try {
      const text = plainText(JSON.parse(structuredBody[1].replace(/[\u0000-\u001f]/g, ' ')));
      if (text.length >= 40) return text.slice(0, ARTICLE_EXCERPT_LIMIT);
    } catch (_error) {
      // Fall back to visible article paragraphs when structured data is malformed.
    }
  }

  const heading = /<h1\b[^>]*>[\s\S]*?<\/h1>/i.exec(html);
  if (!heading) return '';
  const beforeHeading = html.slice(0, heading.index);
  const enclosing = (tag) => {
    const opened = [...beforeHeading.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'gi'))].at(-1)?.index ?? -1;
    const closed = [...beforeHeading.matchAll(new RegExp(`<\\/${tag}\\s*>`, 'gi'))].at(-1)?.index ?? -1;
    return opened > closed;
  };
  const tag = enclosing('article') ? 'article' : enclosing('main') ? 'main' : '';
  const start = heading.index + heading[0].length;
  const close = tag ? html.toLowerCase().indexOf(`</${tag}>`, start) : -1;
  const region = html.slice(start, close < 0 ? undefined : close)
    .replace(/<(script|style|template|nav|aside|header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(script|style|template|nav|aside|header|footer)\b[^>]*>[\s\S]*$/i, ' ');
  const body = region.match(/<(div|section)\b(?=[^>]*(?:class|id|data-module)=["'][^"']*(?:article[-_]?body|story[-_]?body)[^"']*["'])[^>]*>([\s\S]*?)<\/\1\s*>/i);
  let bodyText = plainText(body?.[2]);
  // Preserve existing prose qualification and already-complete excerpts. A
  // short qualifying body may end at a nested layout div rather than its own
  // closing tag; extend that body without changing paragraph fallback rules.
  if (bodyText.length >= 40 && bodyText.length < ARTICLE_EXCERPT_LIMIT) {
    const start = body.index + body[0].indexOf('>') + 1;
    const tags = /<!--[\s\S]*?-->|<\/?(?:div|section)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    const sameTag = new RegExp(`^<\\/?${body[1]}\\b`, 'i');
    tags.lastIndex = start;
    let depth = 1;
    let end = region.length;
    for (let tag; (tag = tags.exec(region));) {
      if (!sameTag.test(tag[0])) continue;
      depth += /^<\//.test(tag[0]) ? -1 : 1;
      if (!depth) {
        end = tag.index;
        break;
      }
    }
    const bodyHtml = region.slice(start, end)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      .replace(/<\/?[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, ' ')
      .replace(/<[^>]*$/, ' ');
    bodyText = plainText(bodyHtml);
  }
  if (bodyText.length >= 40) return bodyText.slice(0, ARTICLE_EXCERPT_LIMIT);
  const paragraphs = [...region.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => plainText(match[1]))
    .filter((value) => value.length >= 40);
  return paragraphs.join(' ').slice(0, ARTICLE_EXCERPT_LIMIT);
}

function extractArticleMetadata(html) {
  const jsonDates = [...String(html).matchAll(/["']datePublished["']\s*:\s*["']([^"']+)["']/gi)].map((match) => match[1]);
  const publishedAt = firstValidDate([
    metaContent(html, 'article:published_time'),
    metaContent(html, 'datePublished'),
    ...jsonDates
  ]);
  return {
    pageTitle: metaContent(html, 'og:title') || plainText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]),
    description: metaContent(html, 'description') || metaContent(html, 'og:description'),
    excerpt: extractArticleExcerpt(html),
    section: metaContent(html, 'article:section'),
    publishedAt
  };
}

function impersonatedNewsHost(url) {
  const hostname = publisherHostname(url);
  return IMPERSONATED_NEWS_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function requestImpersonatedNewsResponse(url, { deadline, timeoutMs, headers, maxBodyBytes, maxDecodedBytes, stopWhen }) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error(`Request timed out after ${timeoutMs}ms`);
  const python = path.join(__dirname, '.news-http-env', 'bin', 'python');
  const helper = path.join(__dirname, 'fetch_news_http.py');

  return new Promise((resolve, reject) => {
    const accept = Object.entries(headers).find(([name]) => name.toLowerCase() === 'accept')?.[1] || '*/*';
    const child = spawn(python, [helper, url, String(remainingMs), String(maxBodyBytes), String(maxDecodedBytes), accept, stopWhen ? '1' : '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: process.env.LANG || 'C' }
    });
    let settled = false;
    let metadata = null;
    let metadataBytes = Buffer.alloc(0);
    let stderr = '';
    let decodedBytes = 0;
    let nextInspection = 65536;
    const chunks = [];
    const timer = setTimeout(() => fail(new Error(`Request timed out after ${timeoutMs}ms`)), remainingMs);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(newsHttpError(error));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      const body = Buffer.concat(chunks, decodedBytes);
      resolve({
        ok: metadata.status >= 200 && metadata.status < 300,
        status: metadata.status,
        url,
        headers: responseHeaders(metadata.headers),
        async text() { return body.toString('utf8'); },
        async json() { return JSON.parse(body.toString('utf8')); }
      });
    };

    child.on('error', (error) => fail(error.code === 'ENOENT'
      ? new Error('News HTTP retry is not installed. Run npm run install:news-client.')
      : error));
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-1024); });
    child.stdout.on('data', (buffer) => {
      if (settled) return;
      try {
        let body = buffer;
        if (!metadata) {
          const newline = buffer.indexOf(10);
          const part = newline < 0 ? buffer : buffer.subarray(0, newline);
          metadataBytes = Buffer.concat([metadataBytes, part]);
          if (metadataBytes.length > NEWS_HTTP_MAX_HEADER_SIZE) throw new Error('HTTP response headers exceeded 65536 bytes');
          if (newline < 0) return;
          metadata = JSON.parse(metadataBytes.toString('utf8'));
          if (!Number.isInteger(metadata.status) || metadata.status < 100 || metadata.status > 599
            || !metadata.headers || typeof metadata.headers !== 'object') {
            throw new Error('Invalid News HTTP response metadata');
          }
          body = buffer.subarray(newline + 1);
        }
        if (!body.length || metadata.status < 200 || metadata.status >= 300) return;
        const remaining = maxDecodedBytes - decodedBytes;
        if (body.length > remaining && !stopWhen) {
          throw new Error(`HTTP response body exceeded ${maxDecodedBytes} decoded bytes`);
        }
        const accepted = body.subarray(0, remaining);
        chunks.push(accepted);
        decodedBytes += accepted.length;
        if (stopWhen && (decodedBytes >= nextInspection || body.length > remaining)) {
          if (decodedBytes >= maxDecodedBytes || stopWhen(Buffer.concat(chunks, decodedBytes).toString('utf8'))) {
            finish();
            return;
          }
          nextInspection = decodedBytes + 65536;
        }
      } catch (error) {
        fail(error);
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(`News HTTP retry failed${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      } else if (!metadata) {
        fail(new Error('News HTTP retry returned no response metadata'));
      } else {
        finish();
      }
    });
  });
}

async function fetchImpersonatedNewsResponse(url, options) {
  let currentUrl = String(url);
  for (let redirects = 0; redirects <= NEWS_HTTP_MAX_REDIRECTS; redirects += 1) {
    const response = await requestImpersonatedNewsResponse(currentUrl, options);
    const location = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      if (redirects === NEWS_HTTP_MAX_REDIRECTS) throw new Error(`Too many redirects after ${NEWS_HTTP_MAX_REDIRECTS}`);
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.username || nextUrl.password || !options.allowRedirect(nextUrl, new URL(currentUrl))) {
        throw new Error('Redirect target is outside the request policy.');
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }
  throw new Error(`Too many redirects after ${NEWS_HTTP_MAX_REDIRECTS}`);
}

async function fetchArticlePage(candidate, { timeoutMs, browserReader = null }) {
  const requestUrl = candidate.articleFetchUrl || candidate.url;
  const requestedUrls = new Set([new URL(requestUrl).href.split('#', 1)[0]]);
  const stopWhen = (html) => {
    const metadata = extractArticleMetadata(html);
    return metadata.excerpt.length >= ARTICLE_EXCERPT_LIMIT && Boolean(metadata.publishedAt);
  };
  const allowRedirect = (nextUrl) => {
    const target = nextUrl.href.split('#', 1)[0];
    if (requestedUrls.has(target) || !articleRedirectAllowed(requestUrl, nextUrl)) return false;
    requestedUrls.add(target);
    return true;
  };
  let html;
  let finalUrl;
  if (sourceForUrl(requestUrl)?.id === 'coindesk') {
    if (!articleRedirectAllowed(requestUrl, new URL(requestUrl))) {
      throw new Error('Article URL is outside the request policy.');
    }
    const reader = browserReader || createNewsBrowserReader();
    try {
      const result = await reader.read(requestUrl, {
        timeoutMs,
        maxHeaderBytes: NEWS_HTTP_MAX_HEADER_SIZE,
        maxBodyBytes: NEWS_HTTP_MAX_COMPRESSED_BODY_BYTES,
        maxDecodedBytes: ARTICLE_BYTE_LIMIT,
        maxRedirects: NEWS_HTTP_MAX_REDIRECTS,
        allowRedirect,
        stopWhen
      });
      html = result.html;
      finalUrl = result.url;
    } finally {
      if (!browserReader) await reader.close();
    }
  } else {
    const response = await fetchResponse(requestUrl, {
      timeoutMs,
      maxDecodedBytes: ARTICLE_BYTE_LIMIT,
      stopWhen,
      retryForbidden: false,
      // Use the existing bounded helper as the first and only attempt here.
      impersonate: sourceForUrl(requestUrl)?.id === 'investing-com',
      allowRedirect,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
      }
    });
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      throw new Error(`Unsupported content type ${contentType || 'unknown'}`);
    }
    html = await response.text();
    finalUrl = response.url;
  }
  return {
    ...extractArticleMetadata(html),
    paywalled: extractArticlePaywall(html),
    finalUrl: candidate.articleFetchUrl
      ? candidate.url
      : canonicalStoryUrl(finalUrl || candidate.url) || candidate.url
  };
}

function readDashboardData(input) {
  if (!input || !fs.existsSync(input)) return null;
  const html = fs.readFileSync(input, 'utf8');
  return JSON.parse(singleScriptBlockById(html, 'dashboard-data', { type: 'application/json' }).content);
}

function priorCandidate(item, pool, eligibleDates) {
  const url = canonicalStoryUrl(item?.url);
  const source = sourceForUrl(url);
  const title = String(item?.title || '').trim();
  const publishedOn = String(item?.publishedOn || '');
  const publishedAt = isIsoDateTime(item?.publishedAt) ? item.publishedAt : '';
  const sourceLabel = String(item?.sourceLabel || '').trim();
  const tickerSearchSymbols = [...new Set((Array.isArray(item?.tickerSearchSymbols) ? item.tickerSearchSymbols : [])
    .map((ticker) => String(ticker || '').toUpperCase())
    .filter((ticker) => MARKETAUX_TICKERS.has(ticker)))];
  if (!url || excludedNewsUrl(url, source) || !publisherHostname(url) || (!source && !tickerSearchSymbols.length)
    || !title || !sourceLabel || !eligibleDates.has(publishedOn)) return null;
  return {
    title,
    url,
    publishedOn,
    sourceLabel,
    articleAccess: source?.articleAccess || 'unknown',
    ...(publishedAt ? { publishedAt } : {}),
    dateSource: 'prior_validated_card',
    origin: 'prior_card',
    priorCard: true,
    ...(tickerSearchSymbols.length ? { tickerSearchSymbols } : {}),
    priorCollection: pool,
    pool,
    priorCopy: {
      ...(item.tag ? { tag: item.tag } : {}),
      ...(item.body ? { body: item.body } : {})
    },
    searchPathIds: []
  };
}

function priorNewsCandidates(data, eligibleDates) {
  const general = [
    ...(Array.isArray(data?.stories) ? data.stories : []),
    ...(Array.isArray(data?.futuresModule?.stories) ? data.futuresModule.stories : [])
  ].map((item) => priorCandidate(item, 'generalCandidates', eligibleDates)).filter(Boolean);
  const crypto = (Array.isArray(data?.crypto?.notes) ? data.crypto.notes : [])
    .map((item) => priorCandidate(item, 'cryptoCandidates', eligibleDates)).filter(Boolean);
  return { generalCandidates: general, cryptoCandidates: crypto };
}

function candidateProvenancePriority(candidate) {
  return candidate.origin === 'downloaded' ? PROVENANCE_PRIORITY[candidate.provider] || 0 : -1;
}

function combineCandidate(preferred, other) {
  const searchPathIds = [...new Set([...(preferred.searchPathIds || []), ...(other.searchPathIds || [])])];
  const tickerSearchSymbols = [...new Set([...(preferred.tickerSearchSymbols || []), ...(other.tickerSearchSymbols || [])])];
  const combined = {
    ...other,
    ...preferred,
    ...(preferred.pool === 'cryptoCandidates' || other.pool === 'cryptoCandidates' ? { pool: 'cryptoCandidates' } : {}),
    ...(preferred.priorCard || other.priorCard ? { priorCard: true } : {}),
    ...(preferred.priorCopy || other.priorCopy ? { priorCopy: preferred.priorCopy || other.priorCopy } : {}),
    ...(tickerSearchSymbols.length ? { tickerSearchSymbols } : {}),
    searchPathIds
  };
  const articleFetchUrl = preferred.articleFetchUrl
    || (preferred.url === other.url ? other.articleFetchUrl : '');
  if (articleFetchUrl) {
    Object.defineProperty(combined, 'articleFetchUrl', {
      value: articleFetchUrl,
      configurable: true
    });
  }
  return combined;
}

function deduplicateCandidates(candidates) {
  const selected = [];
  for (const candidate of candidates) {
    const titleKey = normalizeStoryTitle(candidate.title);
    const index = selected.findIndex((item) => item.url === candidate.url
      || (titleKey && normalizeStoryTitle(item.title) === titleKey));
    if (index < 0) {
      selected.push(candidate);
      continue;
    }
    const existing = selected[index];
    const preferred = candidateProvenancePriority(candidate) > candidateProvenancePriority(existing) ? candidate : existing;
    selected[index] = combineCandidate(preferred, preferred === candidate ? existing : candidate);
  }
  return selected;
}

function candidateOrder(left, right) {
  return String(right.publishedAt || `${right.publishedOn}T00:00:00Z`)
    .localeCompare(String(left.publishedAt || `${left.publishedOn}T00:00:00Z`))
    || left.url.localeCompare(right.url);
}

function candidateForHandoff(candidate) {
  const output = { ...candidate };
  delete output.pagePublishedAt;
  delete output.pageDateFresh;
  if (output.publishedAtVerified !== true) delete output.publishedAt;
  return output;
}

function articlePathUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname.split('/').filter(Boolean).length > 0;
  } catch (_error) {
    return false;
  }
}

function articleRecord(page) {
  return {
    accessible: true,
    finalUrl: page.finalUrl || '',
    pageTitle: page.pageTitle || '',
    description: page.description || '',
    excerpt: page.excerpt || '',
    ...(page.section ? { section: page.section } : {})
  };
}

async function reviewArticle(candidate, { eligibleDates, fetchArticle, articleTimeoutMs }) {
  try {
    const hostedPage = await fetchArticle(candidate, { timeoutMs: articleTimeoutMs });
    const reviewedUrl = candidate.articleFetchUrl || candidate.url;
    const paywalled = reviewedUrl === candidate.url && hostedPage.finalUrl === candidate.url
      && typeof hostedPage.paywalled === 'boolean' ? hostedPage.paywalled : null;
    candidate.article = { ...articleRecord(hostedPage), paywalled };
    // Yahoo's listing time remains syndication evidence, even when the reader
    // link matched Reuters. Reading the copy cannot verify Reuters precision.
    if (hostedPage.publishedAt && candidate.provider !== 'yahoo-reuters') {
      const publishedOn = chicagoIsoDate(hostedPage.publishedAt);
      candidate.pagePublishedAt = hostedPage.publishedAt.toISOString();
      // An already verified provider timestamp remains authoritative; page review
      // still supplies article text even if the page exposes a different date.
      if (candidate.publishedAtVerified !== true) {
        candidate.pageDateFresh = eligibleDates.has(publishedOn);
      }
      if (candidate.pageDateFresh) {
        candidate.publishedAt = candidate.pagePublishedAt;
        candidate.publishedOn = publishedOn;
        if (candidate.sourceId === 'yahoo-finance') {
          candidate.dateSource = 'hosted_syndication';
          delete candidate.publishedAtVerified;
        } else {
          candidate.dateSource = 'article_page';
          candidate.publishedAtVerified = true;
        }
      }
    }
  } catch (error) {
    candidate.article = { accessible: false, paywalled: null, error: String(error?.message || error) };
  } finally {
    delete candidate.articleFetchUrl;
  }
}

async function collectNewsCandidates({
  asOf = new Date(),
  dashboardData = null,
  acquisitionPaths = newsAcquisitionPaths(),
  searchTimeoutMs = 20000,
  articleTimeoutMs = 10000,
  fetchPath = fetchAcquisitionPath,
  fetchArticle = fetchArticlePage,
  offline = false,
  clock = () => new Date(),
  env = process.env,
  onProgress = null
} = {}) {
  const eligibleDates = allowedNewsDates(asOf);
  const futuresWindow = futuresStoryPublicationWindow(
    dashboardData?.futuresModule?.sectionTitle,
    asOf.toISOString(),
    asOf,
    dashboardData?.futuresModule?.futures
  );
  // Futures selections follow the displayed session window, while the general
  // story pool keeps the normal News freshness dates.
  const futuresDates = Array.isArray(futuresWindow?.dates) && futuresWindow.dates.length
    ? new Set(futuresWindow.dates)
    : eligibleDates;
  const generalAcquisitionDates = futuresWindow
    ? new Set([...eligibleDates, ...futuresDates])
    : eligibleDates;
  const attemptsByIndex = Array(acquisitionPaths.length).fill(null);
  const downloadedByIndex = Array.from({ length: acquisitionPaths.length }, () => []);
  const normalizedDownloaded = [];
  const articleReview = {
    eligibleDownloadedCount: 0,
    reviewCandidateCount: 0,
    reviewedCount: 0,
    concurrency: ARTICLE_CONCURRENCY,
    status: 'not_started'
  };
  const downloadedCandidates = () => downloadedByIndex.flat();
  const buildArtifact = (status = articleReview.status) => {
    const prior = priorNewsCandidates(dashboardData, eligibleDates);
    const futuresPrior = futuresWindow ? priorNewsCandidates(dashboardData, futuresDates) : prior;
    // Prior Futures cards compete only inside the Futures pool; they should not
    // stretch the broad-market freshness window after the displayed session rolls.
    const candidates = deduplicateCandidates([
      ...normalizedDownloaded.filter((candidate) => candidate.pageDateFresh !== false),
      ...prior.generalCandidates,
      ...prior.cryptoCandidates,
      ...futuresPrior.generalCandidates
    ]).filter((candidate) => candidate.sourceId !== 'ap'
      || String(candidate.article?.section || '').trim().toLowerCase() !== 'sports');
    return {
      schemaVersion: 2,
      generatedAt: asOf.toISOString(),
      finishedAt: clock().toISOString(),
      eligibleDates: [...eligibleDates].sort(),
      sourceCatalog: APPROVED_NEWS_SOURCES,
      attempts: attemptsByIndex.filter(Boolean),
      articleReview: { ...articleReview, status },
      generalCandidates: candidates
        .filter((candidate) => candidate.pool === 'generalCandidates' && eligibleDates.has(candidate.publishedOn))
        .sort(candidateOrder)
        .map(candidateForHandoff),
      futuresCandidates: candidates
        .filter((candidate) => candidate.pool === 'generalCandidates'
          && futuresDates.has(candidate.publishedOn)
          && (!futuresWindow || candidateInFuturesPublicationWindow(candidate, futuresWindow)))
        .sort(candidateOrder)
        .map(candidateForHandoff),
      cryptoCandidates: candidates
        .filter((candidate) => candidate.pool === 'cryptoCandidates')
        .sort(candidateOrder)
        .map(candidateForHandoff)
    };
  };
  const reportProgress = (status = articleReview.status) => {
    if (onProgress) onProgress(buildArtifact(status));
  };

  reportProgress('starting');

  async function fetchOnePath(acquisitionPath, index) {
    const pathEligibleDates = acquisitionPath.pool === 'generalCandidates' ? generalAcquisitionDates : eligibleDates;
    const attempt = {
      id: acquisitionPath.id,
      provider: acquisitionPath.provider,
      pool: acquisitionPath.pool,
      attemptedAt: clock().toISOString(),
      eligibleDates: [...pathEligibleDates].sort(),
      resultCount: 0,
      acceptedCount: 0,
      error: null
    };
    try {
      if (offline) throw new Error('Network disabled for offline test.');
      const result = await fetchPath(acquisitionPath, { eligibleDates: pathEligibleDates, timeoutMs: searchTimeoutMs, env });
      if (!Array.isArray(result?.items)) throw new Error(`${acquisitionPath.provider} result must contain items[].`);
      if (result.error) attempt.error = String(result.error);
      attempt.resultCount = result.items.length;
      for (const item of result.items) {
        const candidate = normalizeProviderCandidate(item, acquisitionPath, pathEligibleDates);
        if (!candidate) continue;
        downloadedByIndex[index].push(candidate);
        attempt.acceptedCount += 1;
      }
    } catch (error) {
      attempt.error = String(error?.message || error);
    }
    attemptsByIndex[index] = attempt;
    reportProgress('acquiring');
  }

  await Promise.all(acquisitionPaths.map((acquisitionPath, index) => fetchOnePath(acquisitionPath, index)));

  const reviewCandidates = deduplicateCandidates(downloadedCandidates()).sort(candidateOrder);
  normalizedDownloaded.push(...reviewCandidates);
  articleReview.eligibleDownloadedCount = reviewCandidates.length;
  articleReview.reviewCandidateCount = reviewCandidates.length;
  articleReview.status = 'reviewing';
  reportProgress();

  // Attempt article context for every downloaded candidate without gating on
  // timestamp verification; unavailable pages remain in the inventory.
  const browserReader = fetchArticle === fetchArticlePage ? createNewsBrowserReader() : null;
  try {
    await mapConcurrent(reviewCandidates, ARTICLE_CONCURRENCY, (candidate) => reviewArticle(candidate, {
      eligibleDates: candidate.pool === 'generalCandidates' ? generalAcquisitionDates : eligibleDates,
      fetchArticle: browserReader
        ? (item, options) => fetchArticlePage(item, { ...options, browserReader })
        : fetchArticle,
      articleTimeoutMs
    }), {
      onSuccess: () => {
        articleReview.reviewedCount += 1;
        if (articleReview.reviewedCount % ARTICLE_CONCURRENCY === 0
          || articleReview.reviewedCount === reviewCandidates.length) {
          reportProgress('reviewing');
        }
      }
    });
  } finally {
    await browserReader?.close();
  }

  articleReview.status = 'complete';
  return buildArtifact('complete');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv();
  const dashboardData = readDashboardData(args.input);
  const artifact = await collectNewsCandidates({
    asOf: args.asOf,
    dashboardData,
    searchTimeoutMs: args.searchTimeoutMs,
    articleTimeoutMs: args.articleTimeoutMs,
    offline: process.env.DASHBOARD_TEST_NO_NETWORK === '1' || process.env.DASHBOARD_TEST_NO_API_CREDENTIALS === '1',
    onProgress: (progressArtifact) => atomicWriteJson(args.output, progressArtifact)
  });
  atomicWriteJson(args.output, artifact);
  const failures = artifact.attempts.filter((attempt) => attempt.error).length;
  process.stdout.write(`News candidates staged: ${artifact.generalCandidates.length} general, ${artifact.futuresCandidates?.length || 0} Futures, ${artifact.cryptoCandidates.length} Crypto; ${failures} acquisition failure(s).\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`fetch_news_candidates failed: ${error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  articleRedirectAllowed,
  candidateForHandoff,
  collectNewsCandidates,
  extractArticleMetadata,
  fetchAcquisitionPath,
  fetchArticlePage,
  fetchYahooReuters,
  fetchMarketaux,
  fetchResponse,
  fetchReutersSitemapLookup,
  normalizeProviderCandidate,
  parseApNewsSitemap,
  parseArgs,
  parseYahooReutersListings,
  parseNewsFeed,
  parseNewsTimestamp,
  parseReutersNewsSitemap,
  parseReutersNewsSitemapIndex,
  priorNewsCandidates,
  sourceForUrl
};
