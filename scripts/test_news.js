#!/usr/bin/env node

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const https = require('https');
const Module = require('module');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
  NEWS_COVERAGE_POLICIES,
  NEWS_COVERAGE_REASON,
  allowedNewsDates,
  applyNewsCoverageState,
  applyNewsBaseline,
  candidateInFuturesPublicationWindow,
  canonicalStoryUrl,
  dashboardNewsItems,
  futuresStoryPublicationWindow,
  normalizeStoryTitle,
  sanitizeNewsBaseline,
  sortedDashboardNewsIds,
  storyIdentity,
  validateNewsCoverageState
} = require('./news_contract');
const {
  articleRedirectAllowed,
  collectNewsCandidates,
  extractArticleMetadata,
  fetchAcquisitionPath,
  fetchArticlePage,
  fetchYahooReuters,
  fetchReutersSitemapLookup,
  fetchResponse,
  normalizeProviderCandidate,
  parseApNewsSitemap,
  parseYahooReutersListings,
  parseNewsFeed,
  parseNewsTimestamp,
  parseReutersNewsSitemap,
  parseReutersNewsSitemapIndex
} = require('./fetch_news_candidates');
const {
  APPROVED_NEWS_SOURCES,
  DIRECT_NEWS_FEEDS,
  MARKETAUX_TICKER_NEWS_PATHS,
  newsAcquisitionPaths
} = require('./news_sources');
const { validateScheduledFinalization, validateScheduledStart } = require('./run_daily_update');
const temporaryDirectories = new Set();

function makeTemporaryDirectory(parent, prefix) {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  temporaryDirectories.add(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of temporaryDirectories) fs.rmSync(dir, { recursive: true, force: true });
});

function startHttpServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function story(title, url, extra = {}) {
  return { title, url, ...extra };
}

function testStoryIdentityContract() {
  assert.equal(
    canonicalStoryUrl(' https://Example.COM/markets/story/?utm_source=mail&b=2&a=1#section '),
    'https://example.com/markets/story?a=1&b=2'
  );
  assert.equal(
    canonicalStoryUrl('https://example.com/?fbclid=tracking'),
    'https://example.com/'
  );
  assert.equal(
    canonicalStoryUrl('https://example.com/story?mod=mw_rss_topstories&.tsrc=rss&keep=yes'),
    'https://example.com/story?keep=yes'
  );
  assert.equal(canonicalStoryUrl('not a URL'), '');
  assert.equal(normalizeStoryTitle('  ＭＡＲＫＥＴＳ — Rally!  '), 'markets rally');
  assert.equal(
    storyIdentity(story('Ignored fallback', 'https://EXAMPLE.com/story/?gclid=x')),
    'url:https://example.com/story'
  );
  assert.equal(storyIdentity(story('Fallback   Headline', '')), 'title:fallback headline');
  assert.equal(storyIdentity({}), '');
}

function testDashboardNewsCollections() {
  const market = story('Market', 'https://example.com/market');
  const crypto = story('Crypto', 'https://example.com/crypto');
  const futures = story('Futures', 'https://example.com/futures');
  const data = {
    stories: [market],
    crypto: { notes: [crypto] },
    futuresModule: { stories: [futures] }
  };
  assert.deepEqual(dashboardNewsItems(data), [market, crypto]);
  assert.deepEqual(sortedDashboardNewsIds(data), [storyIdentity(crypto), storyIdentity(market)].sort());

  data.crypto.notes.push({ ...market });
  assert.deepEqual(sortedDashboardNewsIds(data), [storyIdentity(crypto), storyIdentity(market)].sort());
}

function testNewsCoverageState() {
  assert.deepEqual(NEWS_COVERAGE_POLICIES.stories, { label: 'stories', minimum: 9, maximum: 18 });
  assert.deepEqual(NEWS_COVERAGE_POLICIES.cryptoNotes, { label: 'crypto.notes', minimum: 9, maximum: 15 });
  assert.deepEqual(NEWS_COVERAGE_POLICIES.futuresStories, { label: 'futuresModule.stories', minimum: 3, maximum: 3 });
  assert.deepEqual(validateNewsCoverageState(undefined, 9, NEWS_COVERAGE_POLICIES.stories), []);
  assert.deepEqual(validateNewsCoverageState(undefined, 9, NEWS_COVERAGE_POLICIES.cryptoNotes), []);
  assert.deepEqual(validateNewsCoverageState(undefined, 3, NEWS_COVERAGE_POLICIES.futuresStories), []);
  assert.deepEqual(
    validateNewsCoverageState(undefined, 0, NEWS_COVERAGE_POLICIES.futuresStories, { allowIncomplete: true }),
    [],
    'Deterministic staging may remain editorially incomplete.'
  );
  const data = { stories: [], crypto: { notes: [] }, futuresModule: { stories: [] } };
  applyNewsCoverageState(data, { now: new Date('2026-07-10T21:00:00.000Z') });
  assert.deepEqual(data.storiesCoverage, {
    status: 'partial',
    reason: NEWS_COVERAGE_REASON,
    checkedAt: '2026-07-10T21:00:00.000Z'
  });
  assert.deepEqual(validateNewsCoverageState(data.storiesCoverage, 0, NEWS_COVERAGE_POLICIES.stories), []);
  assert.match(
    validateNewsCoverageState({ status: 'complete' }, 8, NEWS_COVERAGE_POLICIES.stories).join(' '),
    /storiesCoverage\.status can be complete/
  );
  assert.match(
    validateNewsCoverageState({ status: 'partial' }, 9, NEWS_COVERAGE_POLICIES.stories).join(' '),
    /must not stay partial.*reason.*checkedAt/
  );
  assert.match(
    validateNewsCoverageState(undefined, 2, NEWS_COVERAGE_POLICIES.cryptoNotes).join(' '),
    /crypto\.notesCoverage must record updater-derived partial coverage/
  );
  assert.deepEqual(validateNewsCoverageState(undefined, 10, NEWS_COVERAGE_POLICIES.stories), []);
  assert.match(
    validateNewsCoverageState(undefined, 19, NEWS_COVERAGE_POLICIES.stories).join(' '),
    /stories must contain no more than 18 items/
  );
  assert.match(
    validateNewsCoverageState(undefined, 16, NEWS_COVERAGE_POLICIES.cryptoNotes).join(' '),
    /crypto\.notes must contain no more than 15 items/
  );
}

function testFuturesPublicationTimestampValidation() {
  const futuresRows = ['ES=F', 'NQ=F', 'YM=F', 'RTY=F']
    .map((symbol) => ({ symbol, raw: { sessionDate: '2026-07-10' } }));
  const sessionWindow = futuresStoryPublicationWindow(
    'Session Futures',
    'malformed-edition-id',
    null,
    futuresRows
  );
  assert.equal(sessionWindow.start.toISOString(), '2026-07-10T13:30:00.000Z');
  assert.equal(sessionWindow.end.toISOString(), '2026-07-10T20:00:00.000Z');
  for (const publishedAt of [
    '2026-07-10T13:30:00.000Z',
    '2026-07-10T18:45:00.000Z',
    '2026-07-10T20:00:00.000Z'
  ]) {
    assert.equal(candidateInFuturesPublicationWindow({ publishedAt, publishedAtVerified: true }, sessionWindow), true);
  }
  for (const publishedAt of [undefined, null, 42, [], {}, '', 'not-a-time', '2026-07-10', '2026-07-10T18:45:00']) {
    assert.equal(candidateInFuturesPublicationWindow({ publishedAt, publishedAtVerified: true }, sessionWindow), false);
  }
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T13:29:59.999Z',
    publishedAtVerified: true
  }, sessionWindow), false);
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T20:00:00.001Z',
    publishedAtVerified: true
  }, sessionWindow), false);
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T18:45:00.000Z'
  }, sessionWindow), false);
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T18:45:00.000Z',
    publishedAtVerified: false
  }, sessionWindow), false);

  const preMarketWindow = futuresStoryPublicationWindow(
    'Pre-Market Futures',
    '2026-07-10T13:00:00.000Z',
    null,
    futuresRows
  );
  assert.equal(preMarketWindow.start.toISOString(), '2026-07-09T22:00:00.000Z');
  assert.equal(preMarketWindow.end.toISOString(), '2026-07-10T13:00:00.000Z');
  for (const publishedAt of [
    '2026-07-09T22:00:00.000Z',
    '2026-07-10T04:00:00-05:00',
    '2026-07-10T13:00:00.000Z'
  ]) {
    assert.equal(candidateInFuturesPublicationWindow({ publishedAt, publishedAtVerified: true }, preMarketWindow), true);
  }
  const postOpenPreMarketWindow = futuresStoryPublicationWindow(
    'Pre-Market Futures',
    '2026-07-10T14:00:00.000Z',
    null,
    futuresRows
  );
  assert.equal(postOpenPreMarketWindow.end.toISOString(), '2026-07-10T13:30:00.000Z');
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T13:30:00.000Z',
    publishedAtVerified: true
  }, postOpenPreMarketWindow), true);
  assert.equal(candidateInFuturesPublicationWindow({
    publishedAt: '2026-07-10T13:30:00.001Z',
    publishedAtVerified: true
  }, postOpenPreMarketWindow), false);
}

function testMondayMorningFreshnessWindow() {
  const saturday = '2026-07-11';
  assert.equal(allowedNewsDates(new Date('2026-07-13T12:44:00.000Z')).has(saturday), false);
  assert.equal(allowedNewsDates(new Date('2026-07-13T12:45:00.000Z')).has(saturday), true);
  assert.equal(allowedNewsDates(new Date('2026-07-13T14:00:00.000Z')).has(saturday), true);
  assert.equal(allowedNewsDates(new Date('2026-07-13T14:01:00.000Z')).has(saturday), false);
}

async function testStockfitProviderRequestHeaders() {
  const apiKey = 'fixture-stockfit-key';
  let request;
  const result = await fetchAcquisitionPath({
    id: 'stockfit-market',
    provider: 'stockfit',
    pool: 'generalCandidates',
    limit: 50
  }, {
    timeoutMs: 1000,
    env: { STOCKFIT_API_KEY: apiKey },
    fetchPage: async (url, options) => {
      request = { url: url.toString(), ...options };
      return { json: async () => ({ news: [] }) };
    }
  });

  assert.deepEqual(result, { items: [] });
  assert.equal(request.url, 'https://api.stockfit.io/v1/api/lookup/news/market?limit=50');
  assert.equal(request.headers.Authorization, `Bearer ${apiKey}`);
  assert.equal(
    request.headers['User-Agent'],
    'Mozilla/5.0 (compatible; DailyFinancialDashboard/1.0; personal news acquisition)'
  );
}

async function testMarketauxTickerAcquisition() {
  const apiKey = 'fixture-marketaux-key';
  const acquisitionPath = MARKETAUX_TICKER_NEWS_PATHS.find((pathEntry) => pathEntry.ticker === 'IBIT');
  const providerItems = [1, 2, 3, 4].map((index) => ({
    title: `IBIT fixture story ${index}`,
    url: `https://financefeeds.com/ibit-fixture-${index}`,
    published_at: '2026-08-19T12:00:00.000Z',
    description: 'Fixture description.',
    source: 'financefeeds.com',
    relevance_score: 40 - index
  }));
  const requests = [];
  const result = await fetchAcquisitionPath(acquisitionPath, {
    eligibleDates: new Set(['2026-08-19']),
    timeoutMs: 1000,
    env: { MARKETAUX_API_KEY: apiKey },
    fetchPage: async (url, options) => {
      const page = Number(new URL(url).searchParams.get('page'));
      requests.push({ url: new URL(url), ...options });
      const data = page === 1 ? providerItems.slice(0, 3) : providerItems.slice(3);
      return { json: async () => ({ meta: { found: 6, returned: data.length, limit: 3, page }, data }) };
    }
  });

  assert.deepEqual(requests.map((request) => request.url.searchParams.get('page')), ['1', '2']);
  assert.ok(requests.every((request) => request.url.searchParams.get('search') === '"IBIT"'));
  assert.ok(requests.every((request) => request.url.searchParams.get('published_after') === '2026-08-19T05:00:00'));
  assert.ok(requests.every((request) => request.headers.Accept === 'application/json'));
  assert.equal(result.items.length, 4);
  assert.equal(result.error, undefined);

  const candidate = normalizeProviderCandidate(result.items[0], acquisitionPath, new Set(['2026-08-19']));
  assert.equal(candidate.sourceId, 'marketaux:financefeeds.com');
  assert.equal(candidate.sourceLabel, 'financefeeds.com');
  assert.deepEqual(candidate.tickerSearchSymbols, ['IBIT']);
  const yahooCandidate = normalizeProviderCandidate({
    ...result.items[0],
    url: 'https://finance.yahoo.com/news/approved-marketaux-fixture'
  }, acquisitionPath, new Set(['2026-08-19']));
  assert.equal(yahooCandidate.sourceId, 'yahoo-finance');
  assert.equal(yahooCandidate.sourceLabel, 'Yahoo Finance');

  for (const url of [
    'https://reader:secret@financefeeds.com/ibit-fixture',
    'https://localhost/ibit-fixture',
    'https://127.0.0.1/ibit-fixture',
    'https://financefeeds.com:8443/ibit-fixture',
    'http://financefeeds.com/ibit-fixture'
  ]) {
    assert.equal(normalizeProviderCandidate({ ...result.items[0], url }, acquisitionPath, new Set(['2026-08-19'])), null);
  }

  const partial = await fetchAcquisitionPath(acquisitionPath, {
    eligibleDates: new Set(['2026-08-19']),
    timeoutMs: 1000,
    env: { MARKETAUX_API_KEY: apiKey },
    fetchPage: async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      if (page === 2) throw new Error('fixture second-page failure');
      return { json: async () => ({ meta: { found: 10, returned: 3, limit: 3, page }, data: providerItems.slice(0, 3) }) };
    }
  });
  assert.equal(partial.items.length, 3);
  assert.match(partial.error, /Marketaux IBIT pagination partial/);

  const cappedRequests = [];
  const capped = await fetchAcquisitionPath(acquisitionPath, {
    eligibleDates: new Set(['2026-08-19']),
    timeoutMs: 1000,
    env: { MARKETAUX_API_KEY: apiKey },
    fetchPage: async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      cappedRequests.push(page);
      const data = [1, 2, 3].map((item) => ({
        title: `Capped Marketaux fixture ${page}-${item}`,
        url: `https://example.com/capped-marketaux-${page}-${item}`,
        published_at: '2026-08-19T12:00:00.000Z'
      }));
      return { json: async () => ({ meta: { found: 100, returned: 3, limit: 3, page }, data }) };
    }
  });
  assert.deepEqual(cappedRequests, [1, 2, 3, 4, 5]);
  assert.equal(capped.items.length, 15);
  assert.equal(capped.error, undefined);
}

async function testMarketauxPaginationResponses() {
  const acquisitionPath = MARKETAUX_TICKER_NEWS_PATHS.find((entry) => entry.ticker === 'IBIT');
  const apiKey = 'fixture-marketaux-key';
  const data = [1, 2, 3].map((index) => ({
    title: `IBIT pagination fixture ${index}`,
    url: `https://financefeeds.com/ibit-pagination-fixture-${index}`,
    published_at: '2026-08-19T12:00:00.000Z'
  }));
  const options = {
    eligibleDates: new Set(['2026-08-19']),
    timeoutMs: 1000,
    env: { MARKETAUX_API_KEY: apiKey }
  };

  // Synthetic API responses exercise normal end-of-results, not live coverage.
  for (const { found, pageSizes } of [
    { found: 100, pageSizes: [1] },
    { found: 0, pageSizes: [0] },
    { found: 6, pageSizes: [0] },
    { found: 100, pageSizes: [3, 1] },
    { found: 6, pageSizes: [3, 0] },
    { found: 6, pageSizes: [3, 3] }
  ]) {
    const requests = [];
    const result = await fetchAcquisitionPath(acquisitionPath, {
      ...options,
      fetchPage: async (url) => {
        const page = Number(new URL(url).searchParams.get('page'));
        requests.push(page);
        const items = data.slice(0, pageSizes[page - 1]);
        return { json: async () => ({ meta: { found, limit: 3, returned: items.length, page }, data: items }) };
      }
    });
    assert.deepEqual(requests, pageSizes.map((_, index) => index + 1));
    assert.equal(result.items.length, pageSizes.reduce((total, size) => total + size, 0));
    assert.equal(result.error, undefined);
  }

  const failures = [
    { name: 'HTTP rate limit', rejection: new Error('HTTP 429'), pattern: /HTTP 429/ },
    { name: 'timeout', rejection: new Error('Request timed out'), pattern: /timed out/ },
    { name: 'invalid JSON', jsonError: new SyntaxError('Invalid fixture JSON'), pattern: /Invalid fixture JSON/ },
    { name: 'API error', change: () => ({ error: { message: `Rejected ${apiKey}` } }), pattern: /Rejected \[redacted\]/ },
    { name: 'absent data', change: (payload) => ({ meta: payload.meta }), pattern: /data\[\]/ },
    { name: 'null data', change: (payload) => ({ ...payload, data: null }), pattern: /data\[\]/ },
    { name: 'wrong data container', change: (payload) => ({ ...payload, data: {} }), pattern: /data\[\]/ },
    { name: 'absent metadata', change: () => ({ data }), pattern: /page metadata/ },
    { name: 'null metadata', change: () => ({ data, meta: null }), pattern: /page metadata/ },
    { name: 'wrong metadata type', change: () => ({ data, meta: 'invalid' }), pattern: /page metadata/ },
    { name: 'wrong page', meta: { page: 99 }, pattern: /page metadata/ },
    { name: 'null found', meta: { found: null }, pattern: /bounded meta.found/ },
    { name: 'invalid limit', meta: { limit: 0 }, pattern: /bounded meta.found/ },
    { name: 'limit exceeds request', meta: { limit: 4 }, pattern: /bounded meta.found/ },
    { name: 'absent returned', meta: { returned: undefined }, pattern: /meta.returned/ },
    { name: 'null returned', meta: { returned: null }, pattern: /meta.returned/ },
    { name: 'wrong returned type', meta: { returned: '3' }, pattern: /meta.returned/ },
    { name: 'returned exceeds limit', meta: { returned: 4 }, pattern: /meta.returned/ },
    { name: 'false short page', meta: { returned: 1 }, pattern: /meta.returned/ }
  ];
  for (const failure of failures) {
    for (const failedPage of [1, 2]) {
      const requests = [];
      const resultPromise = fetchAcquisitionPath(acquisitionPath, {
        ...options,
        fetchPage: async (url) => {
          const page = Number(new URL(url).searchParams.get('page'));
          requests.push(page);
          const payload = { meta: { found: 12, returned: 3, limit: 3, page }, data };
          if (page === failedPage && failure.rejection) throw failure.rejection;
          return { json: async () => {
            if (page !== failedPage) return payload;
            if (failure.jsonError) throw failure.jsonError;
            return failure.change ? failure.change(payload) : { ...payload, meta: { ...payload.meta, ...failure.meta } };
          } };
        }
      });
      if (failedPage === 1) {
        await assert.rejects(resultPromise, failure.pattern, failure.name);
      } else {
        const result = await resultPromise;
        assert.deepEqual(result.items.map((item) => item.url), data.map((item) => item.url), failure.name);
        assert.match(result.error, /Marketaux IBIT pagination partial: page 2:/, failure.name);
        assert.match(result.error, failure.pattern, failure.name);
        assert.equal(result.error.includes(apiKey), false, failure.name);
      }
      assert.deepEqual(requests, failedPage === 1 ? [1] : [1, 2], failure.name);
    }
  }

  const asOf = new Date('2026-08-19T13:00:00.000Z');
  const artifact = await collectNewsCandidates({
    asOf,
    clock: () => asOf,
    env: options.env,
    acquisitionPaths: MARKETAUX_TICKER_NEWS_PATHS.filter((entry) => ['IBIT', 'ETHA'].includes(entry.ticker)),
    fetchPath: (pathEntry, pathOptions) => fetchAcquisitionPath(pathEntry, {
      ...pathOptions,
      fetchPage: async (url) => {
        const page = Number(new URL(url).searchParams.get('page'));
        if (pathEntry.ticker === 'IBIT' && page === 2) throw new Error('HTTP 429');
        const items = data.slice(0, page === 1 ? 3 : 1).map((item) => ({
          ...item,
          title: `${item.title.replace('IBIT', pathEntry.ticker)} page ${page}`,
          url: `${item.url}-${pathEntry.ticker}-${page}`
        }));
        return { json: async () => ({ meta: { found: 6, returned: items.length, limit: 3, page }, data: items }) };
      }
    }),
    fetchArticle: async () => { throw new Error('Fixture article page unavailable.'); }
  });
  const ibit = artifact.attempts.find((attempt) => attempt.id === 'marketaux-ibit');
  const etha = artifact.attempts.find((attempt) => attempt.id === 'marketaux-etha');
  assert.match(ibit.error, /pagination partial: page 2: HTTP 429/);
  assert.equal(ibit.acceptedCount, 3);
  assert.equal(etha.error, null);
  assert.equal(etha.acceptedCount, 4);
  assert.equal(artifact.cryptoCandidates.length, 7);
}

async function testMarketauxTickerPriorCardCarryForward() {
  const asOf = new Date('2026-08-19T13:00:00.000Z');
  const artifact = await collectNewsCandidates({
    asOf,
    acquisitionPaths: [],
    dashboardData: {
      stories: [],
      futuresModule: { stories: [] },
      crypto: { notes: [{
        title: 'Still-fresh IBIT fixture',
        url: 'https://financefeeds.com/still-fresh-ibit-fixture',
        publishedOn: '2026-08-19',
        sourceLabel: 'financefeeds.com',
        tickerSearchSymbols: ['IBIT'],
        tag: 'Crypto',
        body: 'Previously reviewed ticker coverage.'
      }, {
        title: 'Unmarked dynamic fixture',
        url: 'https://unapproved.example/unmarked-fixture',
        publishedOn: '2026-08-19',
        sourceLabel: 'unapproved.example',
        tag: 'Crypto',
        body: 'This must not bypass the ordinary prior-card source gate.'
      }, {
        title: 'Credentialed dynamic fixture',
        url: 'https://reader:secret@unapproved.example/credentialed-fixture',
        publishedOn: '2026-08-19',
        sourceLabel: 'unapproved.example',
        tickerSearchSymbols: ['IBIT'],
        tag: 'Crypto',
        body: 'This must not pass the carried-forward URL gate.'
      }, {
        title: 'Local dynamic fixture',
        url: 'https://localhost/local-fixture',
        publishedOn: '2026-08-19',
        sourceLabel: 'localhost',
        tickerSearchSymbols: ['IBIT'],
        tag: 'Crypto',
        body: 'This must not pass the carried-forward URL gate.'
      }] }
    },
    clock: () => asOf
  });

  assert.equal(artifact.cryptoCandidates.length, 1);
  assert.equal(artifact.cryptoCandidates[0].priorCard, true);
  assert.equal(artifact.cryptoCandidates[0].sourceLabel, 'financefeeds.com');
  assert.deepEqual(artifact.cryptoCandidates[0].tickerSearchSymbols, ['IBIT']);
}

function testCryptoRssSourceManifest() {
  const sources = new Map(APPROVED_NEWS_SOURCES.map((source) => [source.id, source]));
  const feeds = new Map(DIRECT_NEWS_FEEDS.map((feed) => [feed.id, feed]));
  const expected = [{
    id: 'coindesk',
    displayName: 'CoinDesk',
    domains: ['coindesk.com'],
    articleAccess: 'open',
    feedUrl: 'https://feeds.feedburner.com/CoinDesk',
    articleUrl: 'https://www.coindesk.com/markets/fixture-story'
  }, {
    id: 'crypto-news',
    displayName: 'Crypto.news',
    domains: ['crypto.news'],
    articleAccess: 'open',
    feedUrl: 'https://crypto.news/feed/',
    articleUrl: 'https://crypto.news/fixture-story/'
  }, {
    id: 'crypto-slate',
    displayName: 'CryptoSlate',
    domains: ['cryptoslate.com'],
    articleAccess: 'mixed',
    feedUrl: 'https://cryptoslate.com/feed/',
    articleUrl: 'https://cryptoslate.com/fixture-story/'
  }];

  for (const fixture of expected) {
    assert.deepEqual(sources.get(fixture.id), {
      id: fixture.id,
      displayName: fixture.displayName,
      domains: fixture.domains,
      articleAccess: fixture.articleAccess
    });
    const acquisitionPath = feeds.get(fixture.id);
    assert.deepEqual(acquisitionPath, {
      id: fixture.id,
      provider: 'rss',
      pool: 'cryptoCandidates',
      feedUrl: fixture.feedUrl
    });
    const candidate = normalizeProviderCandidate({
      title: `${fixture.displayName} RSS fixture`,
      url: fixture.articleUrl,
      publishedAt: '2026-08-19T12:00:00.000Z'
    }, acquisitionPath, new Set(['2026-08-19']));
    assert.equal(candidate.sourceId, fixture.id);
    assert.equal(candidate.sourceLabel, fixture.displayName);
    assert.equal(candidate.provider, 'rss');
    assert.equal(candidate.pool, 'cryptoCandidates');
  }
}

async function testNewsAcquisitionExclusions() {
  const paths = newsAcquisitionPaths().map((entry) => entry.id);
  for (const removed of ['alpha-financial-markets', 'alpha-blockchain', 'kiplinger', 'investing-company']) {
    assert.equal(paths.includes(removed), false);
  }
  assert.equal(newsAcquisitionPaths().some((entry) => entry.provider === 'alpha-vantage'), false,
    'News collection must not request Alpha Vantage; its key is reserved for the earnings backup.');
  assert.equal(paths.includes('marketscreener-reuters'), false);
  assert.deepEqual(DIRECT_NEWS_FEEDS.find((entry) => entry.id === 'yahoo-reuters'), {
    id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates',
    feedUrl: 'https://finance.yahoo.com/topic/stock-market-news/'
  });
  assert.ok(APPROVED_NEWS_SOURCES.some((source) => source.id === 'marketscreener'),
    'Replacing acquisition must preserve historical MarketScreener article attribution.');
  for (const retained of ['yahoo-reuters', 'investing-market',
    'investing-economy', 'investing-indicators', 'investing-earnings',
    'investing-commodities', 'investing-crypto']) {
    assert.equal(paths.includes(retained), true);
  }
  const asOf = new Date('2026-07-10T21:00:00.000Z');
  const excluded = [
    'https://www.reuters.com/sports/baseball/game-fixture-2026-07-10',
    'https://www.reuters.com/lifestyle/travel-fixture-2026-07-10',
    'https://www.kiplinger.com/investing/fixture'
  ];
  const retained = [
    'https://www.reuters.com/business/sports-company-earnings-2026-07-10',
    'https://www.reuters.com/world/trade-fixture-2026-07-10',
    'https://www.investing.com/news/economy-fixture'
  ];
  const items = [...excluded, ...retained].map((url, index) => ({
    url, title: `Acquisition fixture ${index}`, publishedAt: asOf.toISOString()
  }));
  const fetched = [];
  const artifact = await collectNewsCandidates({
    asOf,
    acquisitionPaths: [{ id: 'fixture-provider', provider: 'rss', pool: 'generalCandidates' }],
    dashboardData: {
      stories: items.map((item) => ({ ...item, publishedOn: '2026-07-10', sourceLabel: 'Fixture' })),
      futuresModule: { stories: [] }, crypto: { notes: [] }
    },
    fetchPath: async () => ({ items }),
    fetchArticle: async (candidate) => {
      fetched.push(candidate.url);
      return { excerpt: 'Fixture article context.', publishedAt: asOf };
    },
    clock: () => asOf
  });
  assert.deepEqual(fetched.sort(), [...retained].sort(), 'Excluded URLs must never reach article retrieval.');
  assert.deepEqual(artifact.generalCandidates.map((item) => item.url).sort(), [...retained].sort(),
    'Excluded providers/categories must not return through prior-card carry-forward.');
  assert.equal(artifact.futuresCandidates.some((item) => excluded.includes(item.url)), false);
}

async function testDeterministicNewsCandidateAcquisition() {
  const asOf = new Date('2026-07-10T21:00:00.000Z');
  const calls = [];
  const acquisitionPaths = newsAcquisitionPaths();
  const dashboardData = {
    stories: [{
      title: 'Still-fresh prior market card',
      url: 'https://www.cnbc.com/prior-market',
      publishedOn: '2026-07-10',
      sourceLabel: 'Fixture News',
      tag: 'Prior',
      body: 'Previously reviewed market copy.'
    }, {
      title: 'Prior Reuters card with syndication date',
      url: 'https://www.reuters.com/markets/us/stale-prior-fixture-2026-07-08',
      publishedOn: '2026-07-10',
      publishedAt: '2026-07-10T18:30:00.000Z',
      sourceLabel: 'Reuters',
      tag: 'Prior',
      body: 'The stored publication date remains authoritative across runs.'
    }, {
      title: 'Fresh prior Reuters card',
      url: 'https://www.reuters.com/markets/us/fresh-prior-fixture-2026-07-10',
      publishedOn: '2026-07-10',
      publishedAt: '2026-07-11T08:30:00.000Z',
      sourceLabel: 'Reuters',
      tag: 'Prior',
      body: 'This card remains fresh by its stored publication date.'
    }],
    futuresModule: { stories: [] },
    crypto: { notes: [] }
  };
  const artifact = await collectNewsCandidates({
    asOf,
    dashboardData,
    acquisitionPaths,
    clock: () => asOf,
    fetchPath: async (acquisitionPath) => {
      calls.push(acquisitionPath.id);
      if (acquisitionPath.id === 'axios') throw new Error('fixture provider failure');
      if (acquisitionPath.id === 'cnbc') return { items: [{
        publishedAt: '2026-07-10T20:00:00.000Z',
        title: 'CNBC direct duplicate fixture',
        url: 'https://www.cnbc.com/2026/07/10/direct-fixture.html'
      }] };
      if (acquisitionPath.id === 'stockfit-market') return { items: [{
        publishedAt: '2026-07-10T20:00:00.000Z',
        title: 'CNBC direct duplicate fixture',
        url: 'https://www.cnbc.com/2026/07/10/direct-fixture.html?utm_source=stockfit'
      }, {
        publishedAt: '2026-07-10T19:30:00.000Z',
        publishedAtVerified: true,
        title: 'Yahoo hosted fixture',
        url: 'https://finance.yahoo.com/news/validated-fixture.html',
        providerSourceName: 'Yahoo Finance'
      }] };
      if (acquisitionPath.id === 'coindesk') return { items: [{
        publishedAt: '2026-07-10T18:00:00.000Z',
        title: 'Crypto direct fixture',
        url: 'https://www.coindesk.com/markets/2026/07/10/crypto-fixture'
      }] };
      return { items: [] };
    },
    fetchArticle: async (candidate) => ({
      finalUrl: candidate.url,
      pageTitle: candidate.title,
      description: 'Fixture description.',
      excerpt: 'Fixture article content.',
      publishedAt: new Date(candidate.publishedAt)
    })
  });

  assert.deepEqual([...calls].sort(), acquisitionPaths.map((entry) => entry.id).sort());
  assert.deepEqual(artifact.attempts.map((attempt) => attempt.id), acquisitionPaths.map((entry) => entry.id));
  assert.equal(artifact.attempts.find((attempt) => attempt.id === 'axios').error, 'fixture provider failure');
  assert.equal(artifact.generalCandidates.filter((candidate) => candidate.sourceId === 'cnbc').length, 1);
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.sourceId === 'cnbc').provider, 'rss');
  const yahooCandidate = artifact.generalCandidates.find((candidate) => candidate.sourceId === 'yahoo-finance');
  assert.equal(yahooCandidate.publishedAtVerified, undefined);
  assert.equal(Object.hasOwn(yahooCandidate, 'publishedAt'), false,
    'Yahoo hosted syndication precision must not enter the AI handoff as original publication time.');
  assert.equal(artifact.generalCandidates.some((candidate) => candidate.priorCard), true);
  assert.equal(artifact.generalCandidates.some((candidate) => candidate.title === 'Prior Reuters card with syndication date'), true);
  assert.equal(Object.hasOwn(
    artifact.generalCandidates.find((candidate) => candidate.title === 'Fresh prior Reuters card'),
    'publishedAt'
  ), false, 'A prior card must not promote stored precision back to verified handoff metadata.');
  assert.equal(artifact.cryptoCandidates.find((candidate) => candidate.sourceId === 'coindesk').sourceLabel, 'CoinDesk');
}

async function testFuturesCandidatesUseDisplayedSessionWindow() {
  const asOf = new Date('2026-07-19T17:00:00.000Z');
  const dashboardData = {
    stories: [],
    futuresModule: {
      sectionTitle: 'Session Futures',
      futures: ['ES=F', 'NQ=F', 'YM=F', 'RTY=F'].map((symbol) => ({ symbol, raw: { sessionDate: '2026-07-17' } })),
      stories: []
    },
    crypto: { notes: [] }
  };
  const artifact = await collectNewsCandidates({
    asOf,
    dashboardData,
    acquisitionPaths: [{ id: 'cnbc', provider: 'rss', pool: 'generalCandidates' }],
    clock: () => asOf,
    fetchPath: async () => ({ items: [{
      publishedAt: '2026-07-17T15:00:00.000Z',
      title: 'Friday session futures fixture',
      url: 'https://www.cnbc.com/2026/07/17/friday-session-futures.html'
    }, {
      publishedAt: '2026-07-18T15:00:00.000Z',
      title: 'Saturday market fixture',
      url: 'https://www.cnbc.com/2026/07/18/saturday-market.html'
    }] }),
    fetchArticle: async (candidate) => ({
      finalUrl: candidate.url,
      pageTitle: candidate.title,
      description: 'Fixture description.',
      excerpt: 'Fixture article content.',
      publishedAt: new Date(candidate.publishedAt)
    })
  });
  assert.deepEqual(artifact.generalCandidates.map((candidate) => candidate.title), ['Saturday market fixture']);
  assert.deepEqual(artifact.futuresCandidates.map((candidate) => candidate.title), ['Friday session futures fixture']);

  const fallbackArtifact = await collectNewsCandidates({
    asOf,
    dashboardData: { ...dashboardData, futuresModule: { sectionTitle: 'Session Futures', futures: [], stories: [] } },
    acquisitionPaths: [{ id: 'cnbc', provider: 'rss', pool: 'generalCandidates' }],
    clock: () => asOf,
    fetchPath: async () => ({ items: [{
      publishedAt: '2026-07-18T15:00:00.000Z',
      title: 'Saturday market fixture',
      url: 'https://www.cnbc.com/2026/07/18/saturday-market.html'
    }] }),
    fetchArticle: async (candidate) => ({
      finalUrl: candidate.url,
      pageTitle: candidate.title,
      description: 'Fixture description.',
      excerpt: 'Fixture article content.',
      publishedAt: new Date(candidate.publishedAt)
    })
  });
  assert.deepEqual(fallbackArtifact.futuresCandidates.map((candidate) => candidate.title), ['Saturday market fixture']);

  const yahooArtifact = await collectNewsCandidates({
    asOf,
    dashboardData: { ...dashboardData, futuresModule: { sectionTitle: 'Session Futures', futures: [], stories: [] } },
    acquisitionPaths: [{ id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates' }],
    clock: () => asOf,
    fetchPath: async () => ({ items: [{
      publishedAt: '2026-07-18T15:00:00.000Z',
      publishedAtVerified: true,
      title: 'Fresh Yahoo Reuters fixture',
      providerSourceName: 'Reuters',
      syndicatedPublishedOn: '2026-07-18',
      url: 'https://www.reuters.com/markets/us/fresh-yahoo-fixture-2026-07-18/',
      articleFetchUrl: 'https://finance.yahoo.com/news/fresh-yahoo-fixture.html'
    }, {
      publishedAt: '2026-07-17T15:00:00.000Z',
      publishedAtVerified: true,
      title: 'Stale Yahoo Reuters fixture',
      providerSourceName: 'Reuters',
      syndicatedPublishedOn: '2026-07-17',
      url: 'https://www.reuters.com/markets/us/stale-yahoo-fixture-2026-07-17/',
      articleFetchUrl: 'https://finance.yahoo.com/news/stale-yahoo-fixture.html'
    }] }),
    fetchArticle: async (candidate) => ({
      finalUrl: candidate.url,
      pageTitle: candidate.title,
      description: 'Fixture description.',
      excerpt: 'Fixture article content.',
      publishedAt: null
    })
  });
  assert.deepEqual(
    yahooArtifact.futuresCandidates,
    yahooArtifact.generalCandidates,
    'Without a derived session window, normally fresh hosted candidates retain the ordinary fallback pool.'
  );
  assert.deepEqual(yahooArtifact.generalCandidates.map((candidate) => candidate.title), ['Fresh Yahoo Reuters fixture']);
  assert.equal(Object.hasOwn(yahooArtifact.generalCandidates[0], 'publishedAt'), false);
}

async function testAllNewsCandidatesReceiveArticleReviewAndProgress() {
  const asOf = new Date('2026-07-10T21:00:00.000Z');
  const reviewed = [];
  const progressArtifacts = [];
  const itemCount = 260;
  const items = Array.from({ length: itemCount }, (_unused, index) => ({
    publishedAt: new Date(Date.parse('2026-07-10T12:00:00.000Z') + index * 1000).toISOString(),
    title: `Review fixture ${String(index).padStart(3, '0')}`,
    url: `https://www.cnbc.com/2026/07/10/review-fixture-${String(index).padStart(3, '0')}.html`
  }));
  const artifact = await collectNewsCandidates({
    asOf,
    dashboardData: { stories: [], futuresModule: { stories: [] }, crypto: { notes: [] } },
    acquisitionPaths: [{ id: 'cnbc', provider: 'rss', pool: 'generalCandidates' }],
    clock: () => asOf,
    fetchPath: async () => ({ items }),
    fetchArticle: async (candidate) => {
      reviewed.push(candidate.title);
      return {
        finalUrl: candidate.url === items[1].url ? `${candidate.url}/different` : candidate.url,
        pageTitle: candidate.title,
        description: 'Fixture description.',
        excerpt: 'Fixture article content.',
        paywalled: false,
        publishedAt: new Date(candidate.publishedAt)
      };
    },
    onProgress: (progressArtifact) => progressArtifacts.push(progressArtifact)
  });

  assert.equal(reviewed.length, itemCount);
  assert.equal(artifact.articleReview.eligibleDownloadedCount, itemCount);
  assert.equal(artifact.articleReview.reviewCandidateCount, itemCount);
  assert.equal(artifact.articleReview.reviewedCount, itemCount);
  assert.equal(artifact.generalCandidates.length, itemCount);
  assert.ok(artifact.generalCandidates.every((candidate) => candidate.article?.excerpt === 'Fixture article content.'));
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.url === items[0].url).article.paywalled, false);
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.url === items[1].url).article.paywalled, null);
  assert.ok(
    progressArtifacts.some((progressArtifact) => progressArtifact.articleReview?.status === 'acquiring'
      && progressArtifact.generalCandidates.length === 0),
    'Progress artifacts must not expose unreviewed feed candidates.'
  );
  assert.ok(
    progressArtifacts.some((progressArtifact) => progressArtifact.articleReview?.status === 'reviewing'
      && progressArtifact.generalCandidates.length === itemCount),
    'The complete metadata inventory must be staged before page enrichment finishes.'
  );
}

function testArticleMetadataExtraction() {
  const longParagraph = `This fixture paragraph contains enough article text to be retained by the mechanical page extractor ${'and extended context '.repeat(330)}.`;
  const metadata = extractArticleMetadata(`<!doctype html>
    <meta property="og:title" content="Fixture &amp; Markets">
    <meta name="description" content="A useful fixture description.">
    <script type="application/ld+json">{
      "@type":"NewsArticle",
      "headline":"Fixture & Markets",
      "url":"https://finance.yahoo.com/news/fixture.html",
      "datePublished":"2026-07-10T12:30:00-04:00",
      "provider":{"@type":"Organization","name":"Reuters","url":"https://www.reuters.com/"}
    }</script>
    <h1>Fixture &amp; Markets</h1><p>${longParagraph}</p>`);
  assert.equal(metadata.pageTitle, 'Fixture & Markets');
  assert.equal(metadata.description, 'A useful fixture description.');
  assert.equal(metadata.publishedAt.toISOString(), '2026-07-10T16:30:00.000Z');
  assert.match(metadata.excerpt, /mechanical page extractor/);
  assert.equal(metadata.excerpt.length, 1000);
  assert.equal(Object.hasOwn(metadata, 'text'), false);
  assert.equal(Object.hasOwn(metadata, 'providerName'), false);
  assert.equal(Object.hasOwn(metadata, 'providerUrl'), false);
  assert.equal(Object.hasOwn(metadata, 'structuredNewsArticles'), false);

  const decryptMetadata = extractArticleMetadata(`<!doctype html>
    <meta property="article:published_time" content="2026-07-23T10:24:09">
    <script type="application/ld+json">{"datePublished":"2026-07-23T11:25:10Z"}</script>
    <p>This fixture paragraph contains enough article text to be retained by the mechanical page extractor.</p>`);
  assert.equal(
    decryptMetadata.publishedAt.toISOString(),
    '2026-07-23T11:25:10.000Z',
    'Offset-bearing page metadata must win over ambiguous datePublished values.'
  );

  const unlabeledTime = extractArticleMetadata(`<!doctype html>
    <meta property="article:modified_time" content="2026-07-23T20:24:09Z">
    <script type="application/ld+json">{"dateModified":"2026-07-23T20:24:09Z"}</script>
    <time datetime="2026-07-23T20:24:09Z">Updated Jul 23, 2026</time>`);
  assert.equal(unlabeledTime.publishedAt, null,
    'Modified and generic time elements must not verify an original publication timestamp.');
}

function testArticleExcerptBoundaries() {
  const first = 'The first synthetic article paragraph describes a concrete market development for review.';
  const last = 'The later synthetic article paragraph supplies further details after a nested layout block. '.repeat(20);
  const excluded = 'EXCLUDED NAVIGATION TEXT '.repeat(60);
  const frame = (body) => `<article><h1>Synthetic extraction example</h1>${body}</article><p>${excluded}</p>`;
  const nested = frame(`<div data-testid="article-body"><p>${first}</p><div class="layout"></div><p>${last}</p></div><p>${excluded}</p>`);
  const fullExcerpt = `${first} ${last}`.trim().slice(0, 1000);
  const cases = [
    ['nested article paragraphs', nested, fullExcerpt],
    ['matching section boundary', frame(`<section class="story-body"><p>${first}</p><section><p>${last}</p></section></section><p>${excluded}</p>`), fullExcerpt],
    ['outside body boundary', frame(`<div class="article-body"><div><p>${first}</p></div></div><p>${excluded}</p>`), first],
    ['quoted tag and comment', frame(`<div class="article-body"><div data-label="a > b, <div>"><p>${first}</p></div><!-- <div> ignored --><p>${last}</p></div>`), fullExcerpt],
    ['streamed unfinished container', `<article><h1>Streamed example</h1><div class="article-body"><p>${first}</p><div></div><p>${last}</p><div data-label="unfinished`, fullExcerpt],
    ['excluded semantic content', frame(`<div class="article-body"><nav><p>${excluded}</p></nav><aside><p>${excluded}</p></aside><script>${excluded}</script><style>${excluded}</style><template><p>${excluded}</p></template><p>${first}</p></div>`), first],
    ['unfinished excluded content', `<article><h1>Streamed example</h1><div class="article-body"><p>${first}</p><script>${excluded}`, first],
    ['plain labeled body', frame(`<div class="article-body">${first}</div>`), first],
    ['article bullet points', frame(`<div class="article-body"><p>${first}</p><ul><li>${last}</li></ul></div>`), fullExcerpt],
    ['short financial bullet', frame(`<div class="article-body"><p>${first}</p><ul><li>Revenue rose 8% to $4.2 billion.</li></ul></div>`), `${first} Revenue rose 8% to $4.2 billion.`],
    ['unfinished first tag', '<article><h1>Incomplete</h1><div class="article-body"><div data-label="unfinished-layout-attribute', ''],
    ['ordinary paragraph fallback', frame(`<p>${first}</p>`), first],
    ['no identifiable prose', '<html><title>Navigation page</title><p>Short menu</p></html>', ''],
    ['structured body priority', `<script type="application/ld+json">${JSON.stringify({ articleBody: first })}</script>${nested}`, first],
    ['malformed structured body fallback', `<script>{"articleBody":"broken\\q"}</script>${nested}`, fullExcerpt]
  ];
  for (const [name, html, expected] of cases) {
    assert.equal(extractArticleMetadata(html).excerpt, expected, name);
  }
}

async function testArticlePaywallFromMetadataRequest() {
  const first = 'The synthetic article begins with a paragraph that describes the first fixture detail.';
  const last = 'The synthetic article ends with a paragraph that describes the last fixture detail.';
  const body = `<p>${first}</p><p>${last}</p>`;
  const page = (access, content = body, extra = {}) => `
    <html><head><script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      datePublished: '2026-07-10T16:30:00Z',
      isAccessibleForFree: access,
      articleBody: `${first} ${last}`,
      ...extra
    })}</script></head>
    <body><article><header><h1>Access fixture</h1></header>${content}</article></body></html>`;
  const fixtures = {
    '/free': [page(true), false],
    '/gated': [page(false), true],
    '/partly-gated': [page(true, body, { hasPart: { isAccessibleForFree: 'false' } }), true],
    '/unmarked': [page(undefined), null],
    '/preview': [page(true, `<p>${first}</p>`), null],
    '/truncated': [page(true).replace('</body></html>', ''), null],
    '/hidden': [page(true, `<div hidden>${body}</div>`), null],
    '/other-schema': [page(false, body, { '@type': 'WebSite' }), null]
  };
  const calls = [];
  const server = await startHttpServer((req, res) => {
    calls.push(req.url);
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(fixtures[req.url][0]);
  });
  try {
    for (const [route, [, expected]] of Object.entries(fixtures)) {
      const url = `${server.baseUrl}${route}`;
      const result = await fetchArticlePage({ url }, { timeoutMs: 1000 });
      assert.equal(result.paywalled, expected, route);
      assert.equal(result.excerpt, `${first} ${last}`);
      assert.equal(result.publishedAt.toISOString(), '2026-07-10T16:30:00.000Z');
    }
    assert.deepEqual(calls, Object.keys(fixtures), 'Access evidence must come from the metadata GET.');
  } finally {
    await closeHttpServer(server.server);
  }
}

async function testCoinDeskArticleBrowserRouting() {
  const url = 'https://www.coindesk.com/markets/fixture-story';
  const prose = 'This is synthetic article evidence for checking browser retrieval and existing metadata extraction. '.repeat(16);
  const html = `<html><head><title>Browser fixture</title><meta property="article:published_time" content="2026-12-11T12:00:00Z"></head><body><article><h1>Browser fixture</h1><p>${prose}</p></article></body></html>`;
  const reads = [];
  const browserReader = {
    async read(requestUrl, options) {
      reads.push(requestUrl);
      assert.equal(options.maxDecodedBytes, 1_000_000);
      assert.equal(options.maxRedirects, 5);
      assert.equal(options.stopWhen(html), true);
      assert.equal(options.stopWhen(html.replace(/<meta[^>]+>/, '')), false);
      assert.equal(options.allowRedirect(new URL('https://www.coindesk.com/markets/redirected')), true);
      assert.equal(options.allowRedirect(new URL(url)), false, 'Do not revisit the initial URL.');
      assert.equal(options.allowRedirect(new URL('https://example.com/story')), false);
      return { html, url: requestUrl };
    }
  };
  const result = await fetchArticlePage({ url }, { timeoutMs: 1000, browserReader });
  assert.equal(result.excerpt.length, 1000);
  assert.equal(result.publishedAt.toISOString(), '2026-12-11T12:00:00.000Z');
  assert.equal(result.finalUrl, url);
  assert.equal(result.paywalled, null);
  assert.deepEqual(reads, [url], 'CoinDesk uses one browser attempt without an HTTP preflight.');
  await assert.rejects(fetchArticlePage({ url: 'https://www.coindesk.com:8443/story' }, {
    timeoutMs: 1000, browserReader
  }), /outside the request policy/);
  const artifact = await collectNewsCandidates({
    asOf: new Date('2026-12-11T14:00:00Z'),
    acquisitionPaths: [{ id: 'coindesk', provider: 'rss', pool: 'cryptoCandidates' }],
    fetchPath: async () => ({ items: [{ title: 'CoinDesk failure fixture', url, publishedAt: '2026-12-11T12:00:00Z', summary: 'Retain provider evidence when browser startup fails.' }] }),
    fetchArticle: (candidate, options) => fetchArticlePage(candidate, {
      ...options, browserReader: { read: async () => { throw new Error('Browser unavailable fixture'); } }
    })
  });
  assert.equal(artifact.cryptoCandidates.length, 1);
  assert.equal(artifact.cryptoCandidates[0].article.accessible, false);
  assert.equal(artifact.cryptoCandidates[0].article.paywalled, null);
  assert.match(artifact.cryptoCandidates[0].article.error, /Browser unavailable fixture/);
}

async function testArticleRequestDoesNotRetry() {
  const calls = [];
  const { server, baseUrl } = await startHttpServer((req, res) => {
    calls.push(req.url);
    if (req.url === '/forbidden') res.writeHead(403);
    else res.writeHead(302, { location: req.url === '/redirect' ? '/return' : '/redirect' });
    res.end();
  });
  const originalRequest = https.request;
  // Use a publisher that normally qualifies for the discovery retry, with a local response.
  https.request = (url, options, callback) => http.request(new URL(url.pathname, baseUrl), options, callback);
  try {
    await assert.rejects(
      fetchArticlePage({ url: 'https://www.axios.com/forbidden' }, { timeoutMs: 1000 }),
      /HTTP 403/
    );
    await assert.rejects(
      fetchArticlePage({ url: 'https://www.axios.com/redirect' }, { timeoutMs: 1000 }),
      /Redirect target is outside the request policy/
    );
    assert.deepEqual(calls, ['/forbidden', '/redirect', '/return']);
  } finally {
    https.request = originalRequest;
    await closeHttpServer(server);
  }
}

function newsModuleWithFakeArticleHelper(respond) {
  const filename = require.resolve('./fetch_news_candidates');
  const isolated = new Module(filename, module);
  isolated.filename = filename;
  isolated.paths = module.paths;
  const originalRequire = isolated.require.bind(isolated);
  const calls = [];
  isolated.require = (name) => name === 'child_process' ? {
    spawn(command, args, options) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const call = { command, args, options, kills: 0 };
      child.kill = () => { call.kills += 1; return true; };
      calls.push(call);
      process.nextTick(() => {
        const response = respond(args[1], call);
        if (!response) return;
        child.stdout.write(`${JSON.stringify({ status: response.status || 200, headers: response.headers || { 'content-type': 'text/html' } })}\n`);
        if (response.body) child.stdout.write(response.body);
        if (response.close !== false) child.emit('close', 0);
      });
      return child;
    }
  } : originalRequire(name);
  isolated._compile(fs.readFileSync(filename, 'utf8'), filename);
  return { news: isolated.exports, calls };
}

async function testInvestingArticleHelperFirstAttempt() {
  const url = 'https://www.investing.com/news/stock-market-news/synthetic-fixture-123';
  const prose = 'This synthetic Investing article supplies market context for the bounded article retrieval check. '.repeat(20);
  const html = `<html><head><title>Investing fixture</title><meta property="article:published_time" content="2026-07-10T19:30:00Z"></head><body><article><h1>Investing fixture</h1><p>${prose}</p></article></body></html>`;
  const { news, calls } = newsModuleWithFakeArticleHelper((requestUrl) => {
    const route = new URL(requestUrl).pathname;
    if (route === '/forbidden') return { status: 403 };
    if (route === '/wrong-type') return { headers: { 'content-type': 'application/json' }, body: '{}' };
    if (route === '/loop') return { status: 302, headers: { location: '/loop' } };
    if (route === '/external') return { status: 302, headers: { location: 'https://www.axios.com/story' } };
    if (route === '/redirect') return { status: 302, headers: { location: url } };
    if (route === '/timeout') return null;
    if (route === '/early-stop') return { body: `${html}${' '.repeat(65536)}`, close: false };
    if (route === '/oversize') return { body: 'x'.repeat(32) };
    return { body: html };
  });
  const originalRequest = https.request;
  let nativeRequests = 0;
  https.request = () => { nativeRequests += 1; throw new Error('Unexpected native HTTPS request'); };
  try {
    const result = await news.fetchArticlePage({ url }, { timeoutMs: 1000 });
    assert.equal(result.excerpt, prose.trim().slice(0, 1000));
    assert.equal(result.publishedAt.toISOString(), '2026-07-10T19:30:00.000Z');
    assert.equal(result.pageTitle, 'Investing fixture');
    assert.equal(result.finalUrl, url);
    assert.equal(calls.length, 1, 'Investing article retrieval starts with one helper request.');
    assert.equal(calls[0].args[1], url);
    assert.ok(Number(calls[0].args[2]) > 0 && Number(calls[0].args[2]) <= 1000);
    assert.deepEqual(calls[0].args.slice(3), ['8000000', '1000000', 'text/html,application/xhtml+xml', '1']);
    assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(calls[0].kills, 1, 'The helper is cleaned up after completion.');

    for (const [route, error] of [
      ['/forbidden', /HTTP 403/],
      ['/wrong-type', /Unsupported content type/],
      ['/loop', /Redirect target is outside the request policy/],
      ['/external', /Redirect target is outside the request policy/]
    ]) {
      const before = calls.length;
      await assert.rejects(news.fetchArticlePage({ url: `https://www.investing.com${route}` }, { timeoutMs: 1000 }), error);
      assert.equal(calls.length, before + 1, `${route} must not trigger a retry or follow a rejected redirect.`);
      assert.equal(calls.at(-1).kills, 1);
    }
    const beforeRedirect = calls.length;
    const redirected = await news.fetchArticlePage({ url: 'https://www.investing.com/redirect' }, { timeoutMs: 1000 });
    assert.equal(redirected.finalUrl, url);
    assert.equal(calls.length, beforeRedirect + 2);
    assert.ok(Number(calls.at(-1).args[2]) <= Number(calls.at(-2).args[2]), 'Redirects share the initial deadline.');

    const stopped = await news.fetchArticlePage({ url: 'https://www.investing.com/early-stop' }, { timeoutMs: 1000 });
    assert.equal(stopped.excerpt.length, 1000);
    assert.equal(calls.at(-1).kills, 1, 'A complete excerpt and date stop and clean up the still-open helper.');
    await assert.rejects(news.fetchArticlePage({ url: 'https://www.investing.com/timeout' }, { timeoutMs: 20 }), /timed out/);
    assert.equal(calls.at(-1).kills, 1, 'A stalled helper is killed at the request deadline.');

    const beforeInvalid = calls.length;
    for (const options of [{ timeoutMs: 0 }, { timeoutMs: 1000, maxBodyBytes: 0 }, { timeoutMs: 1000, maxDecodedBytes: -1 }]) {
      await assert.rejects(news.fetchResponse(url, { ...options, impersonate: true }), /positive/);
    }
    for (const unsafeUrl of ['http://www.investing.com/story', 'https://reader:secret@www.investing.com/story', 'https://www.investing.com:8443/story', 'https://www.cnbc.com/story']) {
      await assert.rejects(news.fetchResponse(unsafeUrl, { timeoutMs: 1000, impersonate: true }), /policy|allowed|supported/i);
    }
    assert.equal(calls.length, beforeInvalid, 'Unsafe URLs and invalid limits must fail before starting the helper.');
    await assert.rejects(news.fetchResponse('https://www.investing.com/oversize', {
      timeoutMs: 1000, impersonate: true, maxDecodedBytes: 16
    }), /exceeded 16 decoded bytes/);
    assert.equal(calls.at(-1).kills, 1);
    assert.equal(nativeRequests, 0, 'Investing uses the helper directly, including failure cases.');
  } finally {
    https.request = originalRequest;
  }
}

function testNewsTimestampParsing() {
  assert.equal(
    parseNewsTimestamp('2026-07-23 13:49:54').toISOString(),
    '2026-07-23T13:49:54.000Z',
    'Offset-less feed timestamps must be treated as GMT.'
  );
  assert.equal(parseNewsTimestamp('Jul 23, 2026 09:49AM ET').toISOString(), '2026-07-23T13:49:00.000Z');
  assert.equal(parseNewsTimestamp('2026-07-23 10:24:09 CDT').toISOString(), '2026-07-23T15:24:09.000Z');
  assert.equal(parseNewsTimestamp('23 Jul 2026 09:49 ET').toISOString(), '2026-07-23T13:49:00.000Z');
  assert.equal(parseNewsTimestamp('Fri, 10 Jul 2026 3:30 PM CT').toISOString(), '2026-07-10T20:30:00.000Z');
  assert.equal(parseNewsTimestamp('Fri, 10 Jul 2026 20:00:00 GMT').toISOString(), '2026-07-10T20:00:00.000Z');
  assert.equal(parseNewsTimestamp('2026-07-23 25:10:00 GMT'), null);
  assert.equal(parseNewsTimestamp('2026-03-08 02:30:00 ET'), null);
  assert.equal(parseNewsTimestamp('2026-02-31 09:49:00'), null);
  assert.equal(parseNewsTimestamp('2026-02-31 09:49:00 GMT'), null);
  assert.equal(parseNewsTimestamp('2026-02-31T09:49:00Z'), null);
  assert.equal(parseNewsTimestamp('2026-02-31T09:49:00-05:00'), null);
  assert.equal(parseNewsTimestamp('Feb 31, 2026 09:49 GMT'), null);
  assert.equal(parseNewsTimestamp('31 Feb 2026 09:49 ET'), null);

  const candidate = normalizeProviderCandidate({
    title: 'Investing no-zone fixture',
    url: 'https://www.investing.com/news/stock-market-news/no-zone-fixture-123',
    publishedAt: '2026-07-23 13:49:54'
  }, { id: 'investing-market', provider: 'rss', pool: 'generalCandidates' }, new Set(['2026-07-23']));
  assert.equal(candidate.publishedAt, '2026-07-23T13:49:54.000Z');

  assert.equal(normalizeProviderCandidate({
    title: 'Malformed provider timestamp fixture',
    url: 'https://www.investing.com/news/stock-market-news/malformed-date-fixture-123',
    publishedAt: '2026-07-23 25:10:00 GMT',
    publishedAtVerified: true
  }, { id: 'investing-market', provider: 'rss', pool: 'generalCandidates' }, new Set(['2026-07-23', '2026-07-24'])), null);

  assert.equal(normalizeProviderCandidate({
    title: 'Impossible provider date fixture',
    url: 'https://www.investing.com/news/stock-market-news/impossible-date-fixture-123',
    publishedAt: '2026-02-31 09:49:00 GMT',
    publishedAtVerified: true
  }, { id: 'investing-market', provider: 'rss', pool: 'generalCandidates' }, new Set(['2026-03-03'])), null);
}

function testRssParsing() {
  const [item] = parseNewsFeed(`<?xml version="1.0"?><rss><channel><item>
    <title><![CDATA[Markets &amp; fixture]]></title>
    <link>https://www.cnbc.com/2026/07/10/rss-fixture.html?utm_source=rss</link>
    <pubDate>Fri, 10 Jul 2026 20:00:00 GMT</pubDate>
    <description><![CDATA[<p>Fixture summary.</p>]]></description>
  </item></channel></rss>`);
  assert.equal(item.title, 'Markets & fixture');
  assert.equal(item.url, 'https://www.cnbc.com/2026/07/10/rss-fixture.html?utm_source=rss');
  assert.equal(item.summary, 'Fixture summary.');

  const [atomItem] = parseNewsFeed(`<?xml version="1.0"?><feed><entry>
    <title>Atom fixture</title>
    <link href="https://www.cnbc.com/2026/07/10/atom-fixture.html" />
    <published>2026-07-10T14:00:00Z</published>
    <updated>2026-07-10T20:00:00Z</updated>
    <summary>Atom summary.</summary>
  </entry></feed>`);
  assert.equal(atomItem.publishedAt, '2026-07-10T14:00:00Z');

  const [updatedOnly] = parseNewsFeed(`<?xml version="1.0"?><feed><entry>
    <title>Updated-only fixture</title>
    <link href="https://www.cnbc.com/2026/07/10/updated-only-fixture.html" />
    <updated>2026-07-10T20:00:00Z</updated>
  </entry></feed>`);
  assert.equal(updatedOnly.publishedAt, '');
}

function testApNewsSitemapParsing() {
  const items = parseApNewsSitemap(`<?xml version="1.0"?>
    <urlset xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
      <url>
        <lastmod>2026-07-10T20:00:00-04:00</lastmod>
        <loc>https://apnews.com/article/markets-fixture-123</loc>
        <news:news>
          <news:publication>
            <news:name>Associated Press</news:name>
            <news:language>eng</news:language>
          </news:publication>
          <news:publication_date>2026-07-10T14:30:00-04:00</news:publication_date>
          <news:title>Markets &amp; AP fixture</news:title>
        </news:news>
      </url>
      <url>
        <loc>https://apnews.com/article/mercados-fixture-456</loc>
        <news:news>
          <news:publication><news:name>Associated Press</news:name><news:language>spa</news:language></news:publication>
          <news:publication_date>2026-07-10T14:45:00-04:00</news:publication_date>
          <news:title>Spanish fixture</news:title>
        </news:news>
      </url>
      <url>
        <loc>https://apnews.com/live/markets-live-fixture</loc>
        <news:news>
          <news:publication><news:name>Associated Press</news:name><news:language>eng</news:language></news:publication>
          <news:publication_date>2026-07-10T15:00:00-04:00</news:publication_date>
          <news:title>Live fixture</news:title>
        </news:news>
      </url>
      <url>
        <loc>https://apnews.com/article/missing-date-fixture-789</loc>
        <news:news>
          <news:publication><news:name>Associated Press</news:name><news:language>eng</news:language></news:publication>
          <news:title>Missing date fixture</news:title>
        </news:news>
      </url>
    </urlset>`);
  assert.deepEqual(items, [{
    title: 'Markets & AP fixture',
    url: 'https://apnews.com/article/markets-fixture-123',
    publishedAt: '2026-07-10T18:30:00.000Z',
    language: 'eng',
    publishedAtVerified: true
  }]);
}

function reutersNewsSitemapEntry({
  title = 'Reuters fixture headline',
  url = 'https://www.reuters.com/markets/us/reuters-fixture-2026-07-10/',
  publishedAt = '2026-07-10T18:30:00.000Z',
  publicationName = 'Reuters',
  language = 'en'
} = {}) {
  return `<url>
    <loc>${url}</loc>
    <news:news>
      <news:publication><news:name>${publicationName}</news:name><news:language>${language}</news:language></news:publication>
      <news:publication_date>${publishedAt}</news:publication_date>
      <news:title><![CDATA[${title}]]></news:title>
    </news:news>
  </url>`;
}

function reutersNewsSitemap(entries) {
  return `<?xml version="1.0"?><urlset xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${entries.join('')}</urlset>`;
}

function yahooReutersRow({
  title = 'Reuters fixture headline',
  url = 'https://finance.yahoo.com/markets/stocks/articles/reuters-fixture-headline.html',
  publishedAt = '2026-07-10T18:30:00+00:00',
  provider = { providerId: 'reuters.com', displayName: 'Reuters' },
  ...attributes
} = {}) {
  return { node: { asset: { __typename: 'Story', title, contentAttributes: {
    provider, pubDate: publishedAt, isHosted: true, canonicalUrl: url,
    summary: 'Synthetic Reuters listing summary.', ...attributes
  } } } };
}

function yahooReutersPage(rows) {
  return `<!doctype html><html><body><script type="application/json" data-sveltekit-fetched data-url="https://nexus-finance-prod.media.yahoo.com/">${JSON.stringify({
    status: 200, body: JSON.stringify({ data: { lightyearList: { main: { edges: rows } } } })
  })}</script></body></html>`;
}

function testReutersNewsSitemapParsing() {
  const index = `<?xml version="1.0"?><sitemapindex>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&amp;from=100</loc></sitemap>
  </sitemapindex>`;
  assert.deepEqual(parseReutersNewsSitemapIndex(index), [
    'https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&size=100',
    'https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&size=100&from=100'
  ], 'Reuters sitemap slices must explicitly request 100 rows so index offsets do not skip records.');
  for (const malformed of [
    undefined,
    null,
    42,
    [],
    {},
    '<urlset></urlset>',
    `<root>${index}</root>`
  ]) {
    assert.throws(() => parseReutersNewsSitemapIndex(malformed), /sitemapindex/);
  }
  for (const malformed of [
    '<sitemapindex></sitemapindex>',
    '<sitemapindex><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&amp;from=100</loc></sitemapindex>'
  ]) {
    assert.throws(
      () => parseReutersNewsSitemapIndex(malformed),
      /malformed sitemap entries/,
      'Empty or structurally incomplete Reuters indexes must fail acquisition.'
    );
  }
  assert.throws(
    () => parseReutersNewsSitemapIndex('<sitemapindex><sitemap><loc>https://evil.example/news.xml</loc></sitemap></sitemapindex>'),
    /invalid page URL/,
    'Computed sitemap targets must remain on the fixed Reuters endpoint.'
  );
  for (const malformedOffsets of [
    '<sitemapindex><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap></sitemapindex>',
    '<sitemapindex><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap><sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&amp;from=200</loc></sitemap></sitemapindex>'
  ]) {
    assert.throws(
      () => parseReutersNewsSitemapIndex(malformedOffsets),
      /duplicate or non-contiguous/,
      'Direct Reuters acquisition must not treat duplicate or gapped index offsets as a complete scan.'
    );
  }

  const entries = parseReutersNewsSitemap(reutersNewsSitemap([
    reutersNewsSitemapEntry(),
    reutersNewsSitemapEntry({
      title: 'Reuters modified-date fixture',
      url: 'https://www.reuters.com/markets/us/reuters-modified-date-fixture-2026-07-09/',
      publishedAt: '2026-07-10T18:30:00.000Z'
    }),
    reutersNewsSitemapEntry({ url: 'https://www.reuters.com/fr/affaires/french-fixture-2026-07-10/' }),
    reutersNewsSitemapEntry({ url: 'https://www.reuters.com/default/legacy-fixture-2024-11-11/', title: 'مثال موروث' }),
    reutersNewsSitemapEntry({ url: 'https://evil.example/reuters-fixture', title: 'External fixture' }),
    reutersNewsSitemapEntry({ url: 'https://www.reuters.com/markets/us/undated-fixture/', title: 'Undated fixture' }),
    reutersNewsSitemapEntry({ publicationName: 'Not Reuters', title: 'Wrong publication fixture' })
  ]));
  assert.deepEqual(entries, [{
    title: 'Reuters fixture headline',
    url: 'https://www.reuters.com/markets/us/reuters-fixture-2026-07-10',
    publishedOn: '2026-07-10',
    language: 'en',
    publicationName: 'Reuters'
  }, {
    title: 'Reuters modified-date fixture',
    url: 'https://www.reuters.com/markets/us/reuters-modified-date-fixture-2026-07-09',
    publishedOn: '2026-07-09',
    language: 'en',
    publicationName: 'Reuters'
  }], 'External, undated, and non-English entries must be isolated without discarding valid Reuters lookup entries.');

  assert.equal(normalizeProviderCandidate({
    title: 'Non-Reuters date-only fixture',
    url: 'https://www.cnbc.com/2026/07/10/date-only-fixture.html',
    publishedOn: '2026-07-10'
  }, {
    id: 'cnbc', provider: 'rss', pool: 'generalCandidates'
  }, new Set(['2026-07-10'])), null, 'A provider candidate without a publication timestamp must be rejected.');
  for (const malformed of [
    undefined,
    null,
    42,
    [],
    {},
    '<sitemapindex></sitemapindex>',
    `<root>${reutersNewsSitemap([reutersNewsSitemapEntry()])}</root>`
  ]) {
    assert.throws(() => parseReutersNewsSitemap(malformed), /urlset/);
  }
  for (const malformed of [
    '<urlset></urlset>',
    `<urlset>${reutersNewsSitemapEntry().replace('</url>', '')}</urlset>`
  ]) {
    assert.throws(
      () => parseReutersNewsSitemap(malformed),
      /malformed or no URL entries/,
      'Empty or structurally incomplete Reuters slices must not pass as successful empty acquisitions.'
    );
  }
  for (const unusable of [
    reutersNewsSitemap([reutersNewsSitemapEntry().replace('</loc>', '')]),
    reutersNewsSitemap([reutersNewsSitemapEntry({ publicationName: 'Not Reuters' })])
  ]) {
    assert.throws(
      () => parseReutersNewsSitemap(unusable),
      /no valid English article entries/,
      'A Reuters slice with zero usable entries must fail instead of reporting a successful empty acquisition.'
    );
  }

}

async function testSharedCryptoPoolPromotion() {
  const eligibleDates = new Set(['2026-07-10']);
  const generalPath = { id: 'ap-public', provider: 'ap-public', pool: 'generalCandidates' };
  const baseItem = {
    url: 'https://apnews.com/article/crypto-routing-fixture',
    publishedAt: '2026-07-10T18:30:00.000Z',
    publishedAtVerified: true
  };
  for (const title of ['Bitcoin adoption expands', 'Stablecoin legislation clears committee']) {
    const candidate = normalizeProviderCandidate({ ...baseItem, title }, generalPath, eligibleDates);
    assert.equal(candidate.pool, 'cryptoCandidates');
    assert.equal(candidate.publishedAtVerified, true);
  }
  for (const title of ['Token award boosts developer usage', 'Wallet maker expands retail distribution']) {
    assert.equal(normalizeProviderCandidate({ ...baseItem, title }, generalPath, eligibleDates).pool, 'generalCandidates');
  }

  const reutersPath = { id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates' };
  const [reutersLookup] = parseReutersNewsSitemap(reutersNewsSitemap([
    reutersNewsSitemapEntry({
      title: 'Bitcoin market structure shifts',
      url: 'https://www.reuters.com/technology/bitcoin-market-structure-2026-07-10/'
    })
  ]));
  const reutersCryptoTitle = {
    title: reutersLookup.title,
    url: reutersLookup.url,
    articleFetchUrl: 'https://finance.yahoo.com/news/bitcoin-market-structure-shifts.html',
    providerSourceName: 'Reuters',
    syndicatedPublishedOn: '2026-07-10',
    publishedAt: '2026-07-10T18:30:00.000Z',
    publishedAtVerified: true
  };
  const artifact = await collectNewsCandidates({
    asOf: new Date('2026-07-10T19:00:00.000Z'),
    dashboardData: { stories: [], futuresModule: { stories: [] }, crypto: { notes: [] } },
    acquisitionPaths: [generalPath, reutersPath],
    clock: () => new Date('2026-07-10T19:00:00.000Z'),
    fetchPath: async (acquisitionPath) => ({
      items: acquisitionPath.id === 'yahoo-reuters' ? [reutersCryptoTitle] : [{
        ...baseItem,
        title: 'Bitcoin adoption expands',
        url: 'https://apnews.com/article/bitcoin-routing-fixture'
      }, {
        ...baseItem,
        title: 'Token award boosts developer usage',
        url: 'https://apnews.com/article/token-routing-fixture'
      }]
    }),
    fetchArticle: async () => {
      throw new Error('Synthetic unavailable article fixture.');
    }
  });
  assert.deepEqual(artifact.generalCandidates.map((candidate) => candidate.title), ['Token award boosts developer usage']);
  assert.deepEqual(
    artifact.cryptoCandidates.map((candidate) => candidate.title).sort(),
    ['Bitcoin adoption expands', 'Bitcoin market structure shifts']
  );
  assert.deepEqual(artifact.futuresCandidates.map((candidate) => candidate.title), ['Token award boosts developer usage']);
}

async function testReutersNewsSitemapFetchIsolation() {
  const requests = [];
  const index = `<?xml version="1.0"?><sitemapindex>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&amp;from=100</loc></sitemap>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml&amp;from=200</loc></sitemap>
  </sitemapindex>`;
  const result = await fetchReutersSitemapLookup({
    timeoutMs: 1000,
    fetchPage: async (url, requestOptions) => {
      requests.push(String(url));
      assert.equal(requestOptions.allowRedirect(new URL(url), new URL(url)), true);
      assert.equal(requestOptions.allowRedirect(new URL('https://evil.example/news.xml'), new URL(url)), false);
      if (String(url).includes('news-sitemap-index')) return { text: async () => index };
      if (String(url).includes('from=100')) {
        return { text: async () => reutersNewsSitemap([reutersNewsSitemapEntry().replace('</loc>', '')]) };
      }
      if (String(url).includes('from=200')) return { url: 'https://evil.example/news.xml', text: async () => reutersNewsSitemap([reutersNewsSitemapEntry()]) };
      return { text: async () => reutersNewsSitemap([reutersNewsSitemapEntry()]) };
    }
  });
  assert.equal(result.pageCount, 3);
  assert.equal(result.failedPageCount, 2);
  assert.match(result.error, /2 of 3 slices failed/);
  assert.equal(result.entries.length, 1, 'One unavailable slice must not discard entries from valid Reuters slices.');
  assert.ok(requests.filter((url) => !url.includes('news-sitemap-index')).every((url) => new URL(url).searchParams.get('size') === '100'));
}

function testYahooReutersListingParsing() {
  const validUrl = 'https://finance.yahoo.com/markets/stocks/articles/reuters-fixture-headline.html';
  const listing = parseYahooReutersListings(yahooReutersPage([
    yahooReutersRow(),
    yahooReutersRow({ title: 'Offset UTC fixture', url: 'https://finance.yahoo.com/news/offset.html', publishedAt: '2026-07-11T01:30:00+02:00' }),
    null, {}, { node: { asset: null } },
    yahooReutersRow({ title: 'Offsetless fixture', publishedAt: '2026-07-10T18:30:00' }),
    yahooReutersRow({ title: 'Missing time fixture', publishedAt: null, modified: '2026-07-10T18:30:00Z', displayTime: '2026-07-10T18:30:00Z' }),
    yahooReutersRow({ title: 'Malformed fixture', publishedAt: 'not-a-date' }),
    yahooReutersRow({ title: 'Unhosted fixture', isHosted: false }),
    ...[null, {}, { providerId: 'reuters.com' }, { displayName: 'Reuters' },
      { providerId: 'other.com', displayName: 'Reuters' },
      { providerId: 'reuters.com', displayName: 'Other' }
    ].map((provider) => yahooReutersRow({ title: 'Unattributed fixture', provider })),
    ...['http://finance.yahoo.com/news/unsafe.html', 'https://finance.yahoo.com.evil.example/news/unsafe.html',
      'https://reader:secret@finance.yahoo.com/news/unsafe.html', 'https://finance.yahoo.com:8443/news/unsafe.html',
      'https://finance.yahoo.com/news/unsafe.html?x=1', 'https://finance.yahoo.com/news/unsafe.html#details',
      'https://finance.yahoo.com/topic/stock-market-news/', 'https://www.reuters.com/markets/us/fixture-2026-07-10/'
    ].map((url) => yahooReutersRow({ title: 'Unsafe article fixture', url }))
  ]));
  assert.deepEqual(listing.items, [{
    title: 'Reuters fixture headline', url: validUrl,
    publishedAt: '2026-07-10T18:30:00.000Z', syndicatedPublishedOn: '2026-07-10',
    providerSourceName: 'Reuters', summary: 'Synthetic Reuters listing summary.'
  }, {
    title: 'Offset UTC fixture', url: 'https://finance.yahoo.com/news/offset.html',
    publishedAt: '2026-07-10T23:30:00.000Z', syndicatedPublishedOn: '2026-07-10',
    providerSourceName: 'Reuters', summary: 'Synthetic Reuters listing summary.'
  }], 'Malformed and unrelated rows must be isolated from valid explicitly attributed Reuters stories.');
  assert.deepEqual(parseYahooReutersListings(yahooReutersPage([])), { items: [] });
  assert.deepEqual(parseYahooReutersListings(yahooReutersPage([yahooReutersRow({ provider: { providerId: 'other.com', displayName: 'Other' } })])), { items: [] });
  for (const malformed of [undefined, null, 42, [], {}, '<html>access denied</html>',
    yahooReutersPage(null), yahooReutersPage({}),
    yahooReutersPage([]).replace('"status":200', '"status":403'),
    yahooReutersPage([]).replace('data-sveltekit-fetched', 'data-unrelated'),
    yahooReutersPage([]).replace('https://nexus-finance-prod.media.yahoo.com/', 'https://evil.example/')]) {
    assert.throws(() => parseYahooReutersListings(malformed), /Yahoo|listing|malformed/i);
  }
  const acquisitionPath = { id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates' };
  const item = { ...listing.items[0], url: 'https://www.reuters.com/markets/us/reuters-fixture-2026-07-10/', articleFetchUrl: validUrl, publishedAtVerified: true };
  const candidate = normalizeProviderCandidate(item, acquisitionPath, new Set(['2026-07-10']));
  assert.equal(candidate.sourceId, 'reuters');
  assert.equal(candidate.sourceLabel, 'Reuters');
  assert.equal(candidate.dateSource, 'hosted_syndication');
  assert.equal(candidate.syndicatedPublishedOn, '2026-07-10');
  assert.equal(candidate.publishedAtVerified, undefined, 'A caller-supplied flag cannot verify hosted precision.');
  assert.equal(candidate.articleFetchUrl, validUrl);
  assert.equal(JSON.stringify(candidate).includes('articleFetchUrl'), false);
  for (const changed of [{ providerSourceName: undefined }, { providerSourceName: 'Yahoo Finance' },
    { articleFetchUrl: 'https://evil.example/news/fixture.html' },
    { url: 'https://evil.example/news/fixture.html' },
    { url: 'https://finance.yahoo.com/topic/stock-market-news/' },
    { url: 'https://www.reuters.com/markets/us/incorrect-original-date-2026-07-09/' },
    { publishedAt: '2026-07-10T18:30:00' }]) {
    assert.equal(normalizeProviderCandidate({ ...item, ...changed }, acquisitionPath, new Set(['2026-07-10'])), null);
  }
  const recomputedDate = normalizeProviderCandidate({ ...item, syndicatedPublishedOn: '2026-07-09' }, acquisitionPath, new Set(['2026-07-10']));
  assert.equal(recomputedDate.syndicatedPublishedOn, '2026-07-10', 'Syndication date is derived from the timestamp rather than trusted caller metadata.');
}

async function testYahooReutersAcquisition() {
  const acquisitionPath = {
    id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates',
    feedUrl: 'https://finance.yahoo.com/topic/stock-market-news/'
  };
  const sitemapIndex = `<?xml version="1.0"?><sitemapindex>
    <sitemap><loc>https://www.reuters.com/arc/outboundfeeds/news-sitemap/?outputType=xml</loc></sitemap>
  </sitemapindex>`;
  const sitemap = reutersNewsSitemap([
    reutersNewsSitemapEntry({ title: 'Unique mapping fixture', url: 'https://www.reuters.com/markets/us/unique-mapping-fixture-2026-07-10/' }),
    reutersNewsSitemapEntry({ title: 'Ambiguous mapping fixture', url: 'https://www.reuters.com/markets/us/ambiguous-mapping-fixture-a-2026-07-10/' }),
    reutersNewsSitemapEntry({ title: 'Ambiguous mapping fixture', url: 'https://www.reuters.com/markets/us/ambiguous-mapping-fixture-b-2026-07-10/' }),
    reutersNewsSitemapEntry({ title: 'Different day fixture', url: 'https://www.reuters.com/markets/us/different-day-fixture-2026-07-09/' }),
    reutersNewsSitemapEntry({ title: 'UTC boundary fixture', url: 'https://www.reuters.com/markets/us/utc-boundary-fixture-2026-07-11/' })
  ]);
  const titles = ['Unique mapping fixture', 'Ambiguous mapping fixture', 'Missing mapping fixture', 'Different day fixture'];
  const rows = titles.map((title, index) => yahooReutersRow({ title, url: `https://finance.yahoo.com/news/mapping-${index}.html` }));
  rows.push(yahooReutersRow({ title: 'UTC boundary fixture', url: 'https://finance.yahoo.com/news/utc-boundary.html', publishedAt: '2026-07-11T01:30:00Z' }));
  const listingRequests = [];
  const fetchPage = async (url, requestOptions) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname.includes('news-sitemap-index')) return { text: async () => sitemapIndex };
    if (requestUrl.hostname === 'www.reuters.com') return { text: async () => sitemap };
    listingRequests.push(String(url));
    assert.equal(String(url), acquisitionPath.feedUrl);
    assert.equal(requestOptions.maxDecodedBytes, 3_000_000);
    assert.equal(requestOptions.allowRedirect(new URL(url)), true);
    for (const redirect of ['https://finance.yahoo.com/topic/stock-market-news/?page=2',
      'https://finance.yahoo.com/news/elsewhere.html', 'https://evil.example/']) {
      assert.equal(requestOptions.allowRedirect(new URL(redirect)), false);
    }
    return { text: async () => yahooReutersPage([...rows, rows[0]]) };
  };
  const result = await fetchYahooReuters(acquisitionPath, {
    eligibleDates: new Set(['2026-07-10']), timeoutMs: 1000, fetchPage
  });
  assert.deepEqual(listingRequests, [acquisitionPath.feedUrl], 'Yahoo listing acquisition makes one fixed-page request.');
  assert.equal(result.items.length, titles.length + 1, 'Duplicate hosted URLs are reviewed once.');
  const byTitle = new Map(result.items.map((item) => [item.title, item]));
  assert.equal(byTitle.get('Unique mapping fixture').url, 'https://www.reuters.com/markets/us/unique-mapping-fixture-2026-07-10');
  assert.equal(byTitle.get('Unique mapping fixture').articleFetchUrl, 'https://finance.yahoo.com/news/mapping-0.html');
  assert.equal(byTitle.get('UTC boundary fixture').url, 'https://www.reuters.com/markets/us/utc-boundary-fixture-2026-07-11',
    'Lookup matching uses UTC publication day even when Chicago freshness still falls on the prior day.');
  for (let index = 1; index < titles.length; index++) {
    assert.equal(byTitle.get(titles[index]).url, `https://finance.yahoo.com/news/mapping-${index}.html`,
      'Ambiguous, absent, or date-mismatched lookup entries must preserve the hosted URL.');
  }
  const unavailableLookup = await fetchYahooReuters(acquisitionPath, {
    eligibleDates: new Set(['2026-07-10']), timeoutMs: 1000,
    fetchPage: async (url) => {
      if (new URL(url).hostname === 'www.reuters.com') throw new Error('lookup fixture unavailable');
      return { text: async () => yahooReutersPage([yahooReutersRow()]) };
    }
  });
  assert.equal(unavailableLookup.items[0].url, 'https://finance.yahoo.com/markets/stocks/articles/reuters-fixture-headline.html');
  assert.match(unavailableLookup.error, /Reuters sitemap lookup unavailable: lookup fixture unavailable/);
  for (const emptyRows of [[], [yahooReutersRow({ provider: { providerId: 'other.com', displayName: 'Other' } })],
    [yahooReutersRow({ publishedAt: '2026-07-08T18:30:00Z' })]]) {
    const emptyRequests = [];
    const empty = await fetchYahooReuters(acquisitionPath, {
      eligibleDates: new Set(['2026-07-10']), timeoutMs: 1000,
      fetchPage: async (url) => {
        emptyRequests.push(String(url));
        assert.equal(String(url), acquisitionPath.feedUrl, 'An empty eligible Reuters listing does not request the optional sitemap lookup.');
        return { text: async () => yahooReutersPage(emptyRows) };
      }
    });
    assert.deepEqual(empty.items, []);
    assert.equal(empty.error, undefined);
    assert.deepEqual(emptyRequests, [acquisitionPath.feedUrl]);
  }
  for (const response of [
    { text: async () => '<html>access denied</html>' },
    { url: 'https://finance.yahoo.com/topic/other/', text: async () => yahooReutersPage(rows) }
  ]) {
    await assert.rejects(fetchYahooReuters(acquisitionPath, {
      eligibleDates: new Set(['2026-07-10']), timeoutMs: 1000,
      fetchPage: async (url, options) => new URL(url).hostname === 'www.reuters.com' ? fetchPage(url, options) : response
    }), /Yahoo|listing|redirect|policy/i);
  }
  const isolated = await collectNewsCandidates({
    asOf: new Date('2026-07-10T21:00:00Z'),
    acquisitionPaths: [acquisitionPath, { id: 'cnbc', provider: 'rss', pool: 'generalCandidates' }],
    fetchPath: async (pathConfig) => {
      if (pathConfig.id === 'yahoo-reuters') throw new Error('Yahoo listing fixture unavailable');
      return { items: [{ title: 'Unaffected publisher fixture', url: 'https://www.cnbc.com/2026/07/10/fixture.html', publishedAt: '2026-07-10T18:00:00Z' }] };
    }, fetchArticle: async () => ({ excerpt: 'Unaffected synthetic article context.' })
  });
  assert.match(isolated.attempts[0].error, /Yahoo listing fixture unavailable/);
  assert.equal(isolated.generalCandidates[0].title, 'Unaffected publisher fixture');
}

async function testYahooArticleFetchUrlLifecycle() {
  const acquisitionPath = { id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates' };
  const articleUrl = 'https://finance.yahoo.com/news/hidden-fetch-url-fixture.html';
  const prose = 'This synthetic Reuters article provides enough financial context for mechanical article review. '.repeat(15);
  const calls = [];
  const { server, baseUrl } = await startHttpServer((req, res) => {
    calls.push(req.url);
    res.setHeader('Content-Type', 'text/html');
    res.end(`<article><h1>Hidden fetch URL fixture</h1><meta property="article:published_time" content="2026-07-10T19:30:00Z"><script type="application/ld+json">{"isAccessibleForFree":true}</script><div class="article-body"><p>${prose}</p></div></article>`);
  });
  const originalRequest = https.request;
  https.request = (url, options, callback) => {
    assert.equal(url.hostname, 'finance.yahoo.com', 'Article retrieval must use the hosted copy rather than the mapped Reuters URL.');
    return http.request(new URL(url.pathname, baseUrl), options, callback);
  };
  try {
    const artifact = await collectNewsCandidates({
      asOf: new Date('2026-07-10T21:00:00.000Z'),
      dashboardData: { futuresModule: {
        sectionTitle: 'Session Futures',
        futures: ['ES=F', 'NQ=F', 'YM=F', 'RTY=F'].map((symbol) => ({ symbol, raw: { sessionDate: '2026-07-10' } }))
      } },
      acquisitionPaths: [acquisitionPath],
      fetchPath: async () => ({ items: [{
        title: 'Hidden fetch URL fixture', url: 'https://www.reuters.com/markets/us/reuters-fixture-2026-07-10/',
        articleFetchUrl: articleUrl, providerSourceName: 'Reuters',
        publishedAt: '2026-07-10T18:30:00Z', syndicatedPublishedOn: '2026-07-10', publishedAtVerified: true
      }] }),
      fetchArticle: (candidate, options) => {
        assert.equal(Object.keys(candidate).includes('articleFetchUrl'), false);
        assert.equal(candidate.articleFetchUrl, articleUrl);
        return fetchArticlePage(candidate, options);
      }
    });
    assert.deepEqual(calls, ['/news/hidden-fetch-url-fixture.html'], 'One article GET supplies text, publication metadata, and access evidence.');
    const candidate = artifact.generalCandidates[0];
    assert.equal(candidate.sourceLabel, 'Reuters');
    assert.equal(candidate.dateSource, 'hosted_syndication');
    assert.equal(candidate.syndicatedPublishedOn, '2026-07-10');
    assert.equal(candidate.article.excerpt, prose.trim().slice(0, 1000));
    assert.equal(candidate.article.paywalled, null, 'A readable Yahoo copy cannot verify access to the Reuters destination.');
    assert.equal(candidate.publishedAtVerified, undefined);
    assert.equal(Object.hasOwn(candidate, 'publishedAt'), false, 'Hosted page precision must not become original publication time.');
    assert.equal(JSON.stringify(artifact).includes('articleFetchUrl'), false);
    assert.equal(artifact.futuresCandidates.length, 0);
  } finally {
    https.request = originalRequest;
    await closeHttpServer(server);
  }
}

async function testCryptoSlateArticleFetchUrlLifecycle() {
  const acquisitionPath = { id: 'crypto-slate', provider: 'rss', pool: 'cryptoCandidates' };
  const dates = new Set(['2026-07-10']);
  const publishedUrl = 'https://cryptoslate.com/synthetic-bitcoin-article/';
  const canonicalUrl = publishedUrl.slice(0, -1);
  const item = { title: 'Bitcoin synthetic retrieval fixture', url: publishedUrl, publishedAt: '2026-07-10T18:30:00Z' };
  const normalized = normalizeProviderCandidate(item, acquisitionPath, dates);
  assert.equal(normalized.url, canonicalUrl);
  assert.equal(normalized.articleFetchUrl, publishedUrl);
  assert.equal(Object.keys(normalized).includes('articleFetchUrl'), false);
  assert.equal(JSON.stringify(normalized).includes('articleFetchUrl'), false);
  assert.equal(Object.hasOwn(normalizeProviderCandidate({ ...item, url: canonicalUrl }, acquisitionPath, dates), 'articleFetchUrl'), false);
  const ordinary = normalizeProviderCandidate({ ...item, url: 'https://www.axios.com/synthetic-article/' }, acquisitionPath, dates);
  assert.equal(ordinary.url, 'https://www.axios.com/synthetic-article');
  assert.equal(Object.hasOwn(ordinary, 'articleFetchUrl'), false, 'Other publisher URL handling remains unchanged.');
  for (const url of ['http://cryptoslate.com/story/', 'https://reader:secret@cryptoslate.com/story/', 'https://cryptoslate.com:8443/story/']) {
    assert.equal(normalizeProviderCandidate({ ...item, url }, acquisitionPath, dates), null);
  }

  const sharedTitle = 'Bitcoin shared headline synthetic fixture';
  const apUrl = 'https://apnews.com/article/synthetic-bitcoin-fixture';
  const prose = 'This synthetic publisher article contains enough context to verify metadata and excerpt retrieval. '.repeat(16);
  const calls = [];
  const candidates = [];
  const { server, baseUrl } = await startHttpServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<html><head><meta property="article:published_time" content="2026-07-10T19:30:00Z"><script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', isAccessibleForFree: true, articleBody: prose.trim() })}</script></head><body><article><h1>Synthetic article</h1><p>${prose}</p></article></body></html>`);
  });
  const originalRequest = https.request;
  https.request = (url, options, callback) => {
    calls.push(url.href);
    return http.request(new URL(url.pathname, baseUrl), options, callback);
  };
  try {
    const artifact = await collectNewsCandidates({
      asOf: new Date('2026-07-10T21:00:00Z'),
      acquisitionPaths: [acquisitionPath,
        { id: 'stockfit', provider: 'stockfit', pool: 'generalCandidates' },
        { id: 'ap-public', provider: 'ap-public', pool: 'generalCandidates' }],
      fetchPath: async (config) => ({ items: config.id === 'crypto-slate' ? [
        { ...item, url: canonicalUrl },
        { ...item, title: sharedTitle, url: 'https://cryptoslate.com/other-synthetic-bitcoin-article/' }
      ] : config.id === 'stockfit' ? [item] : [{ ...item, title: sharedTitle, url: apUrl }] }),
      fetchArticle: (candidate, options) => {
        candidates.push(candidate);
        assert.equal(JSON.stringify(candidate).includes('articleFetchUrl'), false);
        if (candidate.url === canonicalUrl) assert.equal(candidate.articleFetchUrl, publishedUrl,
          'Same-URL deduplication retains the original fetch path from the lower-priority duplicate.');
        else {
          assert.equal(candidate.url, apUrl);
          assert.equal(Object.hasOwn(candidate, 'articleFetchUrl'), false,
            'A title-only duplicate must not transfer a different publisher fetch URL to the winner.');
        }
        return fetchArticlePage(candidate, options);
      },
      onProgress: (progress) => assert.equal(JSON.stringify(progress).includes('articleFetchUrl'), false)
    });
    assert.deepEqual(calls.sort(), [publishedUrl, apUrl].sort(), 'Each winner makes one GET to its own published URL.');
    assert.equal(artifact.cryptoCandidates.length, 2);
    const cryptoSlate = artifact.cryptoCandidates.find((candidate) => candidate.url === canonicalUrl);
    assert.equal(cryptoSlate.article.excerpt, prose.trim().slice(0, 1000));
    assert.equal(cryptoSlate.publishedAt, '2026-07-10T19:30:00.000Z');
    assert.equal(cryptoSlate.article.finalUrl, canonicalUrl);
    assert.equal(cryptoSlate.article.paywalled, null, 'Access stays unknown when the retrieved URL differs from the reader URL.');
    assert.equal(artifact.cryptoCandidates.find((candidate) => candidate.url === apUrl).article.paywalled, false);
    assert.ok(candidates.every((candidate) => !Object.hasOwn(candidate, 'articleFetchUrl')), 'Private fetch URLs are deleted after review.');
    assert.equal(JSON.stringify(artifact).includes('articleFetchUrl'), false);

    let failedCandidate;
    const failed = await collectNewsCandidates({
      asOf: new Date('2026-07-10T21:00:00Z'), acquisitionPaths: [acquisitionPath],
      fetchPath: async () => ({ items: [item] }),
      fetchArticle: async (candidate) => { failedCandidate = candidate; throw new Error('Synthetic article failure'); }
    });
    assert.equal(Object.hasOwn(failedCandidate, 'articleFetchUrl'), false, 'Failure also clears the private fetch URL.');
    assert.equal(failed.cryptoCandidates[0].article.accessible, false);
  } finally {
    https.request = originalRequest;
    await closeHttpServer(server);
  }
}

function testArticleRedirectPolicy() {
  const candidateUrl = 'https://www.cnbc.com/2026/07/10/fixture.html';
  assert.equal(articleRedirectAllowed(candidateUrl, new URL('https://api.cnbc.com/article/fixture')), true);
  assert.equal(articleRedirectAllowed(candidateUrl, new URL('http://www.cnbc.com/article/fixture')), false);
  assert.equal(articleRedirectAllowed(candidateUrl, new URL('https://www.cnbc.com:8443/article/fixture')), false);
  assert.equal(articleRedirectAllowed(candidateUrl, new URL('https://cnbc.com.evil.example/article/fixture')), false);
  assert.equal(articleRedirectAllowed(candidateUrl, new URL('https://example.com/article/fixture')), false);
  const dynamicUrl = 'https://financefeeds.com/ibit-fixture';
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://www.financefeeds.com/ibit-fixture-final')), true);
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://news.financefeeds.com/ibit-fixture-final')), false);
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://financefeeds.com.evil.example/ibit-fixture-final')), false);
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://reader:secret@financefeeds.com/ibit-fixture-final')), false);
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://financefeeds.com:8443/ibit-fixture-final')), false);
  assert.equal(articleRedirectAllowed(dynamicUrl, new URL('https://127.0.0.1/ibit-fixture-final')), false);
  assert.equal(articleRedirectAllowed('https://127.0.0.1/ibit-fixture', new URL('https://127.0.0.1/ibit-fixture-final')), false);
  const approvedMarketauxUrl = 'https://finance.yahoo.com/news/ibit-fixture';
  assert.equal(articleRedirectAllowed(approvedMarketauxUrl, new URL('https://news.finance.yahoo.com/news/ibit-fixture-final')), true);
}

async function testNewsFetchResponseTransport() {
  const targetRequests = [];
  const target = await startHttpServer((req, res) => {
    targetRequests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('redirect ok');
  });
  const server = await startHttpServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.local');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/gzip' });
      res.end();
      return;
    }
    if (url.pathname === '/cross-origin') {
      res.writeHead(302, { location: `${target.baseUrl}/target` });
      res.end();
      return;
    }
    if (url.pathname === '/credential-redirect') {
      res.writeHead(302, { location: `${server.baseUrl.replace('http://', 'http://user:pass@')}/gzip` });
      res.end();
      return;
    }
    if (url.pathname.startsWith('/redirect-loop/')) {
      const count = Number(url.pathname.split('/').pop() || 0);
      res.writeHead(302, { location: `/redirect-loop/${count + 1}` });
      res.end();
      return;
    }
    if (url.pathname.startsWith('/deadline-redirect/')) {
      const count = Number(url.pathname.split('/').pop() || 0);
      setTimeout(() => {
        res.writeHead(302, { location: count < 3 ? `/deadline-redirect/${count + 1}` : '/deadline-final' });
        res.end();
      }, 25);
      return;
    }
    if (url.pathname === '/deadline-final') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('deadline ok');
      return;
    }
    if (url.pathname === '/huge-header') {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-fixture': 'x'.repeat(70_000) });
      res.end('header');
      return;
    }
    if (url.pathname === '/gzip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync('compressed fixture'));
      return;
    }
    if (url.pathname === '/gzip-expanded') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync('x'.repeat(1000)));
      return;
    }
    if (url.pathname === '/over-limit') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(17));
      return;
    }
    if (url.pathname === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('late');
      }, 100);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const redirected = await fetchResponse(`${server.baseUrl}/redirect`, { timeoutMs: 1000, headers: { Accept: 'text/plain' } });
    assert.equal(redirected.url, `${server.baseUrl}/gzip`);
    assert.equal(await redirected.text(), 'compressed fixture');

    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/over-limit`, { timeoutMs: 1000, maxDecodedBytes: 16, headers: { Accept: 'text/plain' } }),
      /exceeded 16 decoded bytes/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/gzip`, { timeoutMs: 1000, maxBodyBytes: 4, headers: { Accept: 'text/plain' } }),
      /exceeded 4 compressed bytes/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/gzip-expanded`, { timeoutMs: 1000, maxDecodedBytes: 16, headers: { Accept: 'text/plain' } }),
      /larger than 16 bytes|unexpected end|decompression failed|exceeded 16 decoded bytes/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/redirect-loop/0`, { timeoutMs: 1000, headers: { Accept: 'text/plain' } }),
      /Too many redirects after 5/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/credential-redirect`, { timeoutMs: 1000, headers: { Accept: 'text/plain' } }),
      /outside the request policy/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/slow`, { timeoutMs: 20, headers: { Accept: 'text/plain' } }),
      /Request timed out/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/deadline-redirect/0`, { timeoutMs: 70, headers: { Accept: 'text/plain' } }),
      /Request timed out/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/huge-header`, { timeoutMs: 1000, headers: { Accept: 'text/plain' } }),
      /Header overflow|Parse Error|HPE_HEADER_OVERFLOW/
    );
    await assert.rejects(
      () => fetchResponse(`${server.baseUrl}/cross-origin`, {
        timeoutMs: 1000,
        headers: { Accept: 'text/plain', Authorization: 'Bearer fixture-secret' }
      }),
      /outside the request policy/
    );
    assert.equal(targetRequests.length, 0);

    await fetchResponse(`${server.baseUrl}/cross-origin`, {
      timeoutMs: 1000,
      headers: { Accept: 'text/plain', Authorization: 'Bearer fixture-secret' },
      allowRedirect: (nextUrl) => nextUrl.origin === target.baseUrl
    });
    assert.equal(targetRequests[0].authorization, undefined);
  } finally {
    await closeHttpServer(server.server);
    await closeHttpServer(target.server);
  }
}

async function testNewsTransportFailureIsolation() {
  const server = await startHttpServer((req, res) => {
    if (req.url === '/bad') {
      res.writeHead(302, { location: 'http://[invalid' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/xml' });
    res.end(`<?xml version="1.0"?>
      <urlset xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
        <url>
          <loc>https://apnews.com/article/isolation-fixture-123</loc>
          <news:news>
            <news:publication><news:name>Associated Press</news:name><news:language>eng</news:language></news:publication>
            <news:publication_date>2026-07-10T14:30:00-04:00</news:publication_date>
            <news:title>Isolation fixture</news:title>
          </news:news>
        </url>
      </urlset>`);
  });
  try {
    const asOf = new Date('2026-07-10T21:00:00.000Z');
    const articleCalls = [];
    const artifact = await collectNewsCandidates({
      asOf,
      acquisitionPaths: [
        { id: 'bad-ap', provider: 'ap-public', pool: 'generalCandidates', feedUrl: `${server.baseUrl}/bad` },
        { id: 'good-ap', provider: 'ap-public', pool: 'generalCandidates', feedUrl: `${server.baseUrl}/good` }
      ],
      searchTimeoutMs: 1000,
      clock: () => asOf,
      fetchArticle: async (candidate) => {
        articleCalls.push(candidate.url);
        throw new Error('Fixture article page unavailable.');
      }
    });
    assert.equal(artifact.generalCandidates.length, 1);
    assert.equal(artifact.generalCandidates[0].title, 'Isolation fixture');
    assert.deepEqual(articleCalls, ['https://apnews.com/article/isolation-fixture-123']);
    assert.equal(artifact.generalCandidates[0].article.accessible, false);
    assert.equal(artifact.generalCandidates[0].article.paywalled, null);
    assert.match(artifact.attempts.find((attempt) => attempt.id === 'bad-ap').error, /Invalid URL/);
    assert.equal(artifact.attempts.find((attempt) => attempt.id === 'good-ap').error, null);
  } finally {
    await closeHttpServer(server.server);
  }
}

async function testApPublicAcquisitionUsesOneSitemapFetch() {
  const calls = [];
  const server = await startHttpServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { 'content-type': 'text/xml' });
    res.end(`<?xml version="1.0"?>
      <urlset xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
        <url>
          <loc>https://apnews.com/article/markets-fixture-123</loc>
          <news:news>
            <news:publication><news:name>Associated Press</news:name><news:language>eng</news:language></news:publication>
            <news:publication_date>2026-07-10T14:30:00-04:00</news:publication_date>
            <news:title>Markets fixture</news:title>
          </news:news>
        </url>
      </urlset>`);
  });
  try {
    const result = await fetchAcquisitionPath({
      id: 'ap-public',
      provider: 'ap-public',
      pool: 'generalCandidates',
      feedUrl: `${server.baseUrl}/news-sitemap-content.xml`
    }, { timeoutMs: 1000 });
    assert.equal(calls.length, 1, 'AP public acquisition should fetch only the sitemap.');
    assert.deepEqual(result.items, [{
      title: 'Markets fixture',
      url: 'https://apnews.com/article/markets-fixture-123',
      publishedAt: '2026-07-10T18:30:00.000Z',
      language: 'eng',
      publishedAtVerified: true
    }]);
  } finally {
    await closeHttpServer(server.server);
  }
}

async function testHostedCandidatesReceiveContextWithoutChangingProvenance() {
  const asOf = new Date('2026-07-10T21:00:00.000Z');
  const hostedItems = Array.from({ length: 260 }, (_unused, index) => ({
    publishedAt: new Date(Date.parse('2026-07-10T12:00:00.000Z') + index * 1000).toISOString(),
    title: `Hosted Reuters fixture ${String(index).padStart(3, '0')}`,
    url: `https://www.reuters.com/markets/us/hosted-reuters-fixture-${String(index).padStart(3, '0')}-2026-07-10/`,
    articleFetchUrl: `https://finance.yahoo.com/news/hosted-reuters-fixture-${String(index).padStart(3, '0')}.html`,
    providerSourceName: 'Reuters',
    syndicatedPublishedOn: '2026-07-10',
    publishedAtVerified: true
  }));
  const cryptoItem = {
    publishedAt: '2026-07-10T20:00:00.000Z',
    title: 'Independent crypto fixture',
    url: 'https://www.coindesk.com/markets/2026/07/10/independent-crypto-fixture/'
  };
  const reviewed = [];

  const artifact = await collectNewsCandidates({
    asOf,
    dashboardData: { stories: [], futuresModule: { stories: [] }, crypto: { notes: [] } },
    acquisitionPaths: [
      { id: 'yahoo-reuters', provider: 'yahoo-reuters', pool: 'generalCandidates' },
      { id: 'coindesk', provider: 'rss', pool: 'cryptoCandidates' }
    ],
    clock: () => asOf,
    fetchPath: async (acquisitionPath) => ({ items: acquisitionPath.id === 'yahoo-reuters' ? hostedItems : [cryptoItem] }),
    fetchArticle: async (candidate) => {
      reviewed.push(candidate.title);
      if (candidate.title === 'Hosted Reuters fixture 001') throw new Error('Fixture page unavailable.');
      return {
        finalUrl: candidate.url,
        pageTitle: candidate.title,
        description: 'Fixture description.',
        excerpt: 'Fixture article content.',
        publishedAt: candidate.title === 'Hosted Reuters fixture 000'
          ? new Date('2026-07-08T12:00:00.000Z')
          : new Date(candidate.publishedAt)
      };
    }
  });

  assert.equal(reviewed.length, hostedItems.length + 1);
  assert.ok(reviewed.includes(cryptoItem.title));
  assert.equal(artifact.articleReview.eligibleDownloadedCount, hostedItems.length + 1);
  assert.equal(artifact.articleReview.reviewCandidateCount, hostedItems.length + 1);
  assert.equal(artifact.articleReview.reviewedCount, hostedItems.length + 1);
  assert.equal(artifact.generalCandidates.length, hostedItems.length);
  assert.equal(artifact.futuresCandidates.length, hostedItems.length);
  assert.equal(artifact.cryptoCandidates.length, 1);
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.title === 'Hosted Reuters fixture 000').publishedOn,
    '2026-07-10', 'A conflicting hosted page date must not replace the accepted listing date.');
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.title === 'Hosted Reuters fixture 000').article.excerpt,
    'Fixture article content.');
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.title === 'Hosted Reuters fixture 001').article.accessible,
    false, 'A failed page must not remove its candidate.');
  assert.equal(artifact.generalCandidates.find((candidate) => candidate.title === 'Hosted Reuters fixture 259').article.excerpt,
    'Fixture article content.');
  assert.equal(artifact.cryptoCandidates[0].article.excerpt, 'Fixture article content.');
  assert.ok(artifact.generalCandidates.every((candidate) => candidate.sourceLabel === 'Reuters'));
  assert.ok(artifact.generalCandidates.every((candidate) => candidate.dateSource === 'hosted_syndication'));
  assert.ok(artifact.generalCandidates.every((candidate) => candidate.publishedAtVerified === undefined));
  assert.ok(artifact.generalCandidates.every((candidate) => !Object.hasOwn(candidate, 'publishedAt')));
}

async function testUpdatedOnlyFeedsDoNotCreatePublishedCandidates() {
  const asOf = new Date('2026-07-10T21:00:00.000Z');
  const artifact = await collectNewsCandidates({
    asOf,
    dashboardData: { stories: [], futuresModule: { stories: [] }, crypto: { notes: [] } },
    acquisitionPaths: [{ id: 'fixture-rss', provider: 'rss', pool: 'generalCandidates' }],
    clock: () => asOf,
    fetchPath: async () => ({ items: parseNewsFeed(`<?xml version="1.0"?><feed><entry>
      <title>Updated-only fixture</title>
      <link href="https://www.cnbc.com/2026/07/10/updated-only-fixture.html" />
      <updated>2026-07-10T20:00:00Z</updated>
    </entry></feed>`) }),
    fetchArticle: async () => {
      throw new Error('updated-only candidate should not reach article review');
    }
  });
  assert.equal(artifact.generalCandidates.length, 0, 'Feed updated timestamps must not masquerade as original publication time.');
}

function testBaselineSanitization() {
  assert.deepEqual(sanitizeNewsBaseline(null), {
    lastScheduledUpdateAt: null,
    lastScheduledWindow: null,
    previousPublishedStoryIds: [],
    currentPublishedStoryIds: []
  });
  assert.deepEqual(sanitizeNewsBaseline({
    lastScheduledUpdateAt: 42,
    lastScheduledWindow: '2026-07-06:morning',
    previousPublishedStoryIds: ['url:b', 'url:a', 'url:a', null],
    currentPublishedStoryIds: 'invalid'
  }), {
    lastScheduledUpdateAt: null,
    lastScheduledWindow: '2026-07-06:morning',
    previousPublishedStoryIds: ['url:a', 'url:b'],
    currentPublishedStoryIds: []
  });
}

function testManualBaselineTransition() {
  const morningStory = story('Morning', 'https://example.com/morning');
  const currentStory = story('Current', 'https://example.com/current');
  const incomingStory = story('Incoming', 'https://example.com/incoming');
  const previousData = {
    masthead: { edition: 'Morning Edition', date: 'Monday, July 6, 2026' },
    stories: [currentStory, { title: '', url: 'not a URL' }],
    crypto: { notes: [] },
    newsBaseline: {
      lastScheduledUpdateAt: '2026-07-06T12:00:00.000Z',
      lastScheduledWindow: '2026-07-06:morning',
      previousPublishedStoryIds: [storyIdentity(morningStory)],
      currentPublishedStoryIds: [storyIdentity(currentStory)]
    }
  };
  const data = {
    masthead: { edition: 'Morning Edition', date: 'Monday, July 6, 2026' },
    stories: [currentStory, incomingStory],
    crypto: { notes: [] }
  };
  applyNewsBaseline(data, previousData);
  assert.equal(data.stories.some((item) => Object.keys(item).some((key) => key.startsWith('isNew'))), false);
  assert.deepEqual(data.newsBaseline, {
    lastScheduledUpdateAt: '2026-07-06T12:00:00.000Z',
    lastScheduledWindow: '2026-07-06:morning',
    previousPublishedStoryIds: [storyIdentity(morningStory)],
    currentPublishedStoryIds: [storyIdentity(currentStory), storyIdentity(incomingStory)].sort()
  });

  const newEditionData = {
    masthead: { edition: 'Weekend Edition', date: 'Saturday, July 11, 2026' },
    stories: [currentStory, incomingStory],
    crypto: { notes: [] }
  };
  applyNewsBaseline(newEditionData, previousData);
  assert.deepEqual(newEditionData.newsBaseline.previousPublishedStoryIds, [storyIdentity(currentStory)]);

  const malformedEditionData = {
    masthead: { edition: 42, date: null },
    stories: [currentStory, incomingStory],
    crypto: { notes: [] }
  };
  applyNewsBaseline(malformedEditionData, previousData);
  assert.deepEqual(malformedEditionData.newsBaseline.previousPublishedStoryIds, [storyIdentity(currentStory)]);

  const currentFallbackData = {
    masthead: { edition: 'Morning Edition', date: 'Monday, July 6, 2026' },
    stories: [currentStory, incomingStory],
    crypto: { notes: [] }
  };
  applyNewsBaseline(currentFallbackData, {
    masthead: { edition: 'Morning Edition', date: 'Monday, July 6, 2026' },
    stories: [currentStory],
    crypto: { notes: [] },
    newsBaseline: { ...previousData.newsBaseline, currentPublishedStoryIds: 'invalid' }
  });
  assert.deepEqual(currentFallbackData.newsBaseline, {
    lastScheduledUpdateAt: null,
    lastScheduledWindow: null,
    previousPublishedStoryIds: [],
    currentPublishedStoryIds: [storyIdentity(currentStory), storyIdentity(incomingStory)].sort()
  });
}

function testScheduledBaselineTransition() {
  const existingMarket = story('Existing Market', 'https://example.com/market/existing');
  const newMarket = story('New Market', 'https://example.com/market/new');
  const existingCrypto = story('Existing Crypto', 'https://example.com/crypto/existing');
  const newCrypto = story('New Crypto', 'https://example.com/crypto/new');
  const previousIds = [storyIdentity(existingMarket), storyIdentity(existingCrypto)].sort();
  const previousData = {
    masthead: { edition: 'Afternoon Edition', date: 'Sunday, July 5, 2026' },
    stories: [existingMarket],
    crypto: { notes: [existingCrypto] },
    newsBaseline: {
      lastScheduledUpdateAt: '2026-07-05T12:00:00.000Z',
      lastScheduledWindow: '2026-07-05:afternoon',
      previousPublishedStoryIds: [],
      currentPublishedStoryIds: previousIds
    }
  };
  const data = {
    masthead: { edition: 'Morning Edition', date: 'Monday, July 6, 2026' },
    stories: [existingMarket, newMarket],
    crypto: { notes: [existingCrypto, newCrypto] }
  };
  applyNewsBaseline(data, previousData, {
    scheduled: true,
    scheduledWindow: 'morning',
    now: new Date('2026-07-06T12:00:00.000Z')
  });
  assert.equal(data.stories.some((item) => Object.keys(item).some((key) => key.startsWith('isNew'))), false);
  assert.equal(data.crypto.notes.some((item) => Object.keys(item).some((key) => key.startsWith('isNew'))), false);
  assert.deepEqual(data.newsBaseline.previousPublishedStoryIds, previousIds);
  assert.deepEqual(data.newsBaseline.currentPublishedStoryIds, sortedDashboardNewsIds(data));
  assert.equal(data.newsBaseline.lastScheduledUpdateAt, '2026-07-06T12:00:00.000Z');
  assert.equal(data.newsBaseline.lastScheduledWindow, '2026-07-06:morning');

  const afternoon = {
    masthead: { edition: 'Afternoon Edition', date: 'Monday, July 6, 2026' },
    stories: [existingMarket],
    crypto: { notes: [] }
  };
  applyNewsBaseline(afternoon, previousData, {
    scheduled: true,
    scheduledWindow: 'afternoon',
    now: new Date('2026-07-07T01:00:00.000Z')
  });
  assert.equal(afternoon.newsBaseline.lastScheduledWindow, '2026-07-06:afternoon');

  const repeatedEdition = {
    masthead: { ...previousData.masthead },
    stories: [existingMarket, newMarket],
    crypto: { notes: [existingCrypto] }
  };
  applyNewsBaseline(repeatedEdition, previousData, {
    scheduled: true,
    scheduledWindow: 'afternoon',
    now: new Date('2026-07-05T21:00:00.000Z')
  });
  assert.deepEqual(repeatedEdition.newsBaseline.previousPublishedStoryIds, []);
  assert.deepEqual(repeatedEdition.newsBaseline.currentPublishedStoryIds, sortedDashboardNewsIds(repeatedEdition));

  assert.throws(
    () => applyNewsBaseline({ stories: [], crypto: { notes: [] } }, previousData, {
      scheduled: true,
      scheduledWindow: 'overnight',
      now: new Date('2026-07-06T12:00:00.000Z')
    }),
    /requires a staged Morning Edition or Afternoon Edition dashboard/
  );
}

function testScheduledStartAndFinalizationGuards() {
  const dir = makeTemporaryDirectory(os.tmpdir(), 'dfd-scheduled-guard-');
  const dashboardFile = path.join(dir, 'dashboard.html');
  const baseline = {
    lastScheduledUpdateAt: '2026-07-08T21:00:00.000Z',
    lastScheduledWindow: '2026-07-08:afternoon',
    previousPublishedStoryIds: [],
    currentPublishedStoryIds: []
  };
  fs.writeFileSync(dashboardFile, `<script type="application/json" id="dashboard-data">${JSON.stringify({ newsBaseline: baseline })}</script>`);
  assert.throws(
    () => validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-09T12:44:00.000Z')),
    /outside its America\/Chicago update window/
  );
  assert.equal(
    validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-09T12:45:00.000Z')),
    '2026-07-09:morning'
  );
  assert.equal(
    validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-09T14:00:00.000Z')),
    '2026-07-09:morning'
  );
  assert.throws(
    () => validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-09T14:01:00.000Z')),
    /outside its America\/Chicago update window/
  );
  assert.throws(
    () => validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-11T12:45:00.000Z')),
    /only permit weekday starts/
  );
  assert.equal(
    validateScheduledFinalization(dashboardFile, 'morning', new Date('2026-07-09T14:30:00.000Z')),
    '2026-07-09:morning',
    'A scheduled run that started correctly may finalize after the wall-clock window closes.'
  );
  baseline.lastScheduledWindow = '2026-07-09:morning';
  fs.writeFileSync(dashboardFile, `<script type="application/json" id="dashboard-data">${JSON.stringify({ newsBaseline: baseline })}</script>`);
  assert.throws(
    () => validateScheduledStart(dashboardFile, 'morning', new Date('2026-07-09T13:00:00.000Z')),
    /Scheduled run refused: 2026-07-09:morning already completed/
  );
  assert.throws(
    () => validateScheduledFinalization(dashboardFile, 'morning', new Date('2026-07-09T14:30:00.000Z')),
    /Scheduled run refused: 2026-07-09:morning already completed/
  );
}


async function main() {
  testStoryIdentityContract();
  testDashboardNewsCollections();
  testNewsCoverageState();
  testFuturesPublicationTimestampValidation();
  testMondayMorningFreshnessWindow();
  await testStockfitProviderRequestHeaders();
  await testMarketauxTickerAcquisition();
  await testMarketauxPaginationResponses();
  await testMarketauxTickerPriorCardCarryForward();
  testCryptoRssSourceManifest();
  testArticleMetadataExtraction();
  testArticleExcerptBoundaries();
  await testArticlePaywallFromMetadataRequest();
  await testCoinDeskArticleBrowserRouting();
  await require('./test_news_browser').runNewsBrowserTests();
  await testArticleRequestDoesNotRetry();
  await testInvestingArticleHelperFirstAttempt();
  testNewsTimestampParsing();
  testRssParsing();
  testApNewsSitemapParsing();
  testReutersNewsSitemapParsing();
  testYahooReutersListingParsing();
  await testSharedCryptoPoolPromotion();
  await testReutersNewsSitemapFetchIsolation();
  await testYahooReutersAcquisition();
  await testYahooArticleFetchUrlLifecycle();
  await testCryptoSlateArticleFetchUrlLifecycle();
  testArticleRedirectPolicy();
  await testNewsFetchResponseTransport();
  await testNewsTransportFailureIsolation();
  await testApPublicAcquisitionUsesOneSitemapFetch();
  await testHostedCandidatesReceiveContextWithoutChangingProvenance();
  await testUpdatedOnlyFeedsDoNotCreatePublishedCandidates();
  await testDeterministicNewsCandidateAcquisition();
  await testNewsAcquisitionExclusions();
  await testFuturesCandidatesUseDisplayedSessionWindow();
  await testAllNewsCandidatesReceiveArticleReviewAndProgress();
  testBaselineSanitization();
  testManualBaselineTransition();
  testScheduledBaselineTransition();
  testScheduledStartAndFinalizationGuards();
  process.stdout.write('News tests passed.\n');
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
