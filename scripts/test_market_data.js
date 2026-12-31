#!/usr/bin/env node

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const chartData = require('./fetch_chart_data');
const cryptoStats = require('./fetch_crypto_stats');
const {
  buildChartDataFallback,
  buildUnavailableChartData,
  commodityContractCandidates,
  compactChartPayload,
  deriveQuoteRowsFromSeries,
  fetchFuture,
  fetchRealizedPriceOverlays,
  fetchYahooSeries,
  finnhubQuoteBarFromPayload,
  futuresContractCandidates,
  parseYahooSeries,
  priorFuturesContracts,
  quoteRowFromSeries,
  resolveCommodityContract,
  resolveFuturesContract,
  roundChartPayload,
  supportsFinnhubQuote,
  validateChartStagingPayload,
  validateFuturesPayload
} = chartData;
const {
  buildAssetAllocationFallback,
  buildAssetAllocationSummaryFallback,
  fetchPortfolioRows,
  validateAssetAllocationPortfolioPayload,
  validateAssetAllocationSummaryPayload
} = require('./fetch_asset_allocation');
const {
  buildMarketRefresh,
  isAllowedBrowserOrigin,
  latestEmbeddedChartDate,
  localRefreshChartRows,
  parseArgs: parseLocalMarketServerArgs,
  refreshWindow,
  shouldRefreshChartRow
} = require('./local_market_server');

const temporaryDirectories = new Set();

function makeTemporaryDirectory(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.add(dir);
  return dir;
}

function cleanupTemporaryDirectories() {
  for (const dir of [...temporaryDirectories].reverse()) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
}

function chartSeries(overrides = {}) {
  return {
    ticker: 'SPX',
    name: 'S&P 500',
    section: 'tape',
    sourceSymbol: '^GSPC',
    quoteRevision: '2026-07-10T21:00:00.000Z',
    source: 'Yahoo Finance Chart API',
    dataKind: 'ohlc',
    priceOnly: false,
    noVolume: true,
    currency: 'USD',
    exchangeTimezoneName: 'America/New_York',
    quote: {
      behavior: 'session',
      observedAt: '2026-07-10T20:00:00.000Z',
      last: 101,
      previous: 100,
      open: 100,
      high: 102,
      low: 99
    },
    bars: [
      { time: '2026-07-09', open: 100, high: 101, low: 99, close: 100 },
      { time: '2026-07-10', open: 100, high: 102, low: 99, close: 101 }
    ],
    ...overrides
  };
}

function futuresChartPayload(symbol, exchangeName, bars, overrides = {}) {
  const last = bars.at(-1);
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          instrumentType: 'FUTURE',
          exchangeName,
          chartPreviousClose: overrides.previousClose ?? bars[0].close,
          regularMarketPrice: overrides.price ?? last.close,
          regularMarketTime: overrides.time ?? last.timestamp
        },
        timestamp: bars.map((bar) => bar.timestamp),
        indicators: {
          quote: [{
            open: bars.map((bar) => bar.open),
            high: bars.map((bar) => bar.high),
            low: bars.map((bar) => bar.low),
            close: bars.map((bar) => bar.close),
            volume: bars.map((bar) => bar.volume ?? 1)
          }]
        }
      }],
      error: null
    }
  };
}

function futuresQuotePayload(symbol, exchangeName, regularMarketTime, overrides = {}) {
  const payload = futuresChartPayload(symbol, exchangeName, [], {
    price: 101, time: regularMarketTime, previousClose: 90
  });
  // A chart-range close can differ from the contract's actual previous close.
  Object.assign(payload.chart.result[0].meta, { previousClose: 100, ...overrides });
  return payload;
}

function futuresBars(startIso, prices) {
  const start = Date.parse(startIso) / 1000;
  return prices.map((close, index) => ({
    timestamp: start + index * 300,
    open: close - 0.25,
    high: close + 0.5,
    low: close - 0.5,
    close,
    volume: 100 + index
  }));
}

async function testFuturesContractResolutionAndFallback() {
  const spec = {
    symbol: 'ES=F',
    contractRoot: 'ES',
    contractExchange: 'CME',
    label: 'S&P Futures'
  };
  assert.deepEqual(futuresContractCandidates(spec, new Date('2026-01-15T18:00:00Z')), ['ESH26.CME', 'ESM26.CME']);
  assert.deepEqual(futuresContractCandidates(spec, new Date('2026-09-30T18:00:00Z')), ['ESU26.CME', 'ESZ26.CME']);
  assert.deepEqual(futuresContractCandidates(spec, new Date('2026-10-01T18:00:00Z')), ['ESZ26.CME', 'ESH27.CME']);

  const priorOld = futuresBars('2026-07-09T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 112 + index));
  const currentOld = futuresBars('2026-07-10T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 102 + index));
  const priorNext = futuresBars('2026-07-09T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 212 + index));
  const currentNext = futuresBars('2026-07-10T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 202 + index));
  const oldPayload = futuresChartPayload('ESU26.CME', 'CME', [...priorOld, ...currentOld]);
  const nextPayload = futuresChartPayload('ESZ26.CME', 'CME', [...priorNext, ...currentNext]);
  const mixedBars = [
    ...priorOld,
    ...currentOld.slice(0, 11),
    { ...currentOld[11], open: 150, high: 151, low: 149, close: 150 },
    currentNext[12]
  ];
  const mixedAlias = futuresChartPayload('ES=F', 'CME', mixedBars);
  const runAt = new Date('2026-07-10T14:36:00Z');
  const payloads = new Map([
    ['ESU26.CME', oldPayload],
    ['ESZ26.CME', nextPayload]
  ]);
  assert.equal(resolveFuturesContract(mixedAlias, payloads, runAt), '', 'A mixed roll tail must not guess a contract.');

  const responses = new Map([
    ['ES=F|5d', mixedAlias],
    ['ESU26.CME|5d', oldPayload],
    ['ESZ26.CME|5d', nextPayload]
  ]);
  const previousRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(previousRow.raw.contractSymbol, 'ESU26.CME');
  assert.equal(previousRow.raw.price, currentOld.at(-1).close, 'The fallback must use fresh explicit-contract prices.');
  assert.equal(previousRow.raw.referencePrice, priorOld.at(-1).close);

  const malformedAlias = structuredClone(mixedAlias);
  malformedAlias.chart.result[0].timestamp = {};
  responses.set('ES=F|5d', malformedAlias);
  const malformedAliasRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(malformedAliasRow.raw.contractSymbol, 'ESU26.CME', 'Malformed alias bars must use the eligible prior identity.');

  responses.delete('ES=F|5d');
  const aliasFailureRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(aliasFailureRow.raw.contractSymbol, 'ESU26.CME');
  assert.equal(aliasFailureRow.raw.price, currentOld.at(-1).close, 'Alias failure must retain identity while using fresh contract data.');
  const rolledAliasFailureRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESZ26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(rolledAliasFailureRow.raw.contractSymbol, 'ESZ26.CME', 'Alias failure must preserve a previously confirmed next contract.');

  const nextAlias = futuresChartPayload('ES=F', 'CME', [...priorOld, ...currentNext]);
  responses.set('ES=F|5d', nextAlias);
  const matchedRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(matchedRow.raw.contractSymbol, 'ESZ26.CME');
  assert.equal(matchedRow.raw.price, currentNext.at(-1).close);

  const malformedOldPayload = structuredClone(oldPayload);
  malformedOldPayload.chart.result[0].timestamp = {};
  responses.set('ESU26.CME|5d', malformedOldPayload);
  const isolatedCandidateRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, runAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(isolatedCandidateRow.raw.contractSymbol, 'ESZ26.CME', 'One malformed candidate must not discard the valid match.');

  const overnightNext = futuresBars('2026-07-10T07:35:00Z', [301, 302, 303]);
  const overnightOld = futuresBars('2026-07-10T07:35:00Z', [201, 202, 203]);
  assert.equal(resolveFuturesContract(
    futuresChartPayload('ES=F', 'CME', overnightNext),
    new Map([
      ['ESU26.CME', futuresChartPayload('ESU26.CME', 'CME', overnightOld)],
      ['ESZ26.CME', futuresChartPayload('ESZ26.CME', 'CME', overnightNext)]
    ]),
    new Date('2026-07-10T07:55:00Z')
  ), 'ESZ26.CME', 'Overnight bars must resolve without regular-session assumptions.');

  const futuresRows = [
    ['ES=F', 'ESU26.CME', 'CME'],
    ['NQ=F', 'NQU26.CME', 'CME'],
    ['YM=F', 'YMU26.CBT', 'CBT'],
    ['RTY=F', 'RTYU26.CME', 'CME']
  ].map(([symbol, contractSymbol, exchangeName], index) => ({
    ...previousRow,
    symbol,
    label: `Fixture future ${index + 1}`,
    raw: { ...previousRow.raw, contractSymbol, exchangeName }
  }));
  const staging = {
    compiledAt: runAt.toISOString(),
    source: 'Yahoo Finance Chart API',
    mode: 'session',
    futures: futuresRows
  };
  assert.deepEqual(validateFuturesPayload(staging, { expectedMode: 'session' }), []);
  const missingContract = structuredClone(staging);
  delete missingContract.futures[0].raw.contractSymbol;
  assert.match(validateFuturesPayload(missingContract).join('\n'), /contractSymbol/);
}

async function testIndexFuturesQuoteOnly() {
  const specs = [
    ['ES', 'CME'], ['NQ', 'CME'], ['YM', 'CBT'], ['RTY', 'CME']
  ].map(([contractRoot, contractExchange]) => ({
    symbol: `${contractRoot}=F`, contractRoot, contractExchange, label: contractRoot
  }));
  const fetchQuote = (spec, mode, runAt, { alias, first, second } = {}) => {
    const [prior, active] = futuresContractCandidates(spec, runAt);
    const time = runAt.getTime() / 1000 - 600;
    const responses = new Map([
      [spec.symbol, futuresQuotePayload(spec.symbol, spec.contractExchange, time, alias)],
      [prior, futuresQuotePayload(prior, spec.contractExchange, time, first || { previousClose: 99 })],
      [active, futuresQuotePayload(active, spec.contractExchange, time - 300, second)]
    ]);
    return fetchFuture(spec, { mode, delayMs: 0 }, runAt, prior, {
      fetchFuturesPayload: async (symbol) => responses.get(symbol)
    });
  };
  for (const [mode, time] of [['premarket', '12:30'], ['session', '20:30']]) {
    const runAt = new Date(`2026-07-10T${time}:00Z`);
    const futures = [];
    for (const spec of specs) {
      const row = await fetchQuote(spec, mode, runAt);
      assert.equal(row.quoteOnly, true);
      assert.ok(row.chartError);
      assert.deepEqual(row.series, []);
      assert.equal(row.raw.contractSymbol, futuresContractCandidates(spec, runAt)[1]);
      assert.equal(row.raw.regularMarketTime, runAt.getTime() / 1000 - 900);
      assert.equal(row.raw.price, 101);
      assert.deepEqual([row.raw.previousClose, row.raw.referencePrice, row.raw.delta, row.raw.pct], [100, 100, 1, 1]);
      assert.equal(row.value, '+1.00%');
      futures.push(row);
    }
    const withoutClose = await fetchQuote(specs[0], mode, runAt, {
      first: { regularMarketPrice: 99 }, second: { previousClose: undefined }
    });
    assert.deepEqual([withoutClose.raw.previousClose, withoutClose.raw.referencePrice,
      withoutClose.raw.delta, withoutClose.raw.pct], [null, null, null, null]);
    assert.equal(withoutClose.value, '—');
    const staging = { compiledAt: runAt.toISOString(), source: 'Yahoo Finance Chart API', mode, futures };
    assert.deepEqual(validateFuturesPayload(staging), []);
    assert.deepEqual(validateFuturesPayload({ ...staging, futures: [withoutClose, ...futures.slice(1)] }), []);
    const dir = makeTemporaryDirectory('dfd-futures-snapshots-');
    const recover = payload => chartData.recoverFuturesSnapshots(payload, dir);
    const later = new Date(runAt.getTime() + 3 * 3600000);
    const failed = chartData.buildUnavailableFuturesPayload(mode, later);
    const chart = structuredClone(futures[1]);
    delete chart.quoteOnly;
    delete chart.chartError;
    Object.assign(chart.raw, {
      regularMarketTime: Math.min(chart.raw.regularMarketTime, Date.parse('2026-07-10T20:00:00Z') / 1000),
      referenceLabel: mode === 'session' ? '4 PM ET close' : 'prior close', previousClose: 90, sessionOpen: 101
    });
    chart.series = Array.from({ length: 13 }, (_, i) => [chart.raw.regularMarketTime - (12 - i) * 300, 101]);
    const mixed = { ...staging, futures: [withoutClose, chart, ...futures.slice(2)] };
    assert.deepEqual(validateFuturesPayload(mixed), []);
    assert.equal(recover(mixed), mixed);
    const restored = recover(failed);
    assert.deepEqual(validateFuturesPayload(restored), []);
    assert.equal(restored.futures.length, 4);
    for (const [i, row] of restored.futures.entries()) {
      assert.equal(row.snapshotAt, staging.compiledAt);
      assert.equal(row.quoteOnly, true);
      assert.deepEqual(row.series, []);
      assert.equal(row.raw.regularMarketTime, mixed.futures[i].raw.regularMarketTime);
      assert.equal(row.raw.delta, mixed.futures[i].raw.delta);
      assert.equal(row.raw.pct, mixed.futures[i].raw.pct);
    }
    assert.equal(restored.futures[1].raw.referenceLabel, chart.raw.referenceLabel);
    assert.equal(restored.futures[1].raw.referencePrice, 100);
    assert.deepEqual(recover(failed), restored, 'Recovery cannot renew the snapshot.');
    const interrupted = structuredClone(staging);
    const failure = { symbol: 'NQ=F', message: 'offline' };
    interrupted.availability = {
      status: 'partial', reason: 'source_refresh_failed', checkedAt: staging.compiledAt, failures: [failure]
    };
    interrupted.futures[1] = {
      symbol: failure.symbol, label: 'Nasdaq Futures', value: 'Unavailable', body: failure.message,
      availability: { status: 'unavailable', reason: 'source_refresh_failed', checkedAt: staging.compiledAt }
    };
    assert.deepEqual(validateFuturesPayload(interrupted), []);
    const filled = recover(interrupted);
    assert.equal(filled.availability, undefined);
    assert.equal(filled.futures[0], interrupted.futures[0]);
    assert.equal(filled.futures[1].snapshotAt, staging.compiledAt);
    assert.deepEqual(validateFuturesPayload(filled), []);
    assert.equal(recover(staging), staging, 'Fresh quotes take priority.');
    assert.equal(recover(failed).futures[0].raw.delta, 1);
    const opposite = mode === 'session' ? 'premarket' : 'session';
    assert.deepEqual(recover(chartData.buildUnavailableFuturesPayload(opposite, later)).futures, []);
    assert.deepEqual(recover(chartData.buildUnavailableFuturesPayload(mode, new Date('2026-07-13T21:00Z'))).futures, []);
    const file = path.join(dir, `futures_${mode}_snapshots.json`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.snapshots['ES=F'].contractSymbol = 'NQU26.CME';
    saved.snapshots['YM=F'].snapshotAt = '2026-07-14T12:00:00Z';
    fs.writeFileSync(file, JSON.stringify(saved));
    const partial = recover(failed);
    assert.equal(partial.availability.status, 'partial');
    assert.deepEqual(partial.availability.failures.map(item => item.symbol), ['ES=F', 'YM=F']);
    assert.deepEqual(validateFuturesPayload(partial), []);
    fs.writeFileSync(file, '{');
    assert.equal(recover(failed), failed);
    for (const invalid of [
      { ...futures[0], quoteOnly: false },
      { ...futures[0], series: [[runAt.getTime() / 1000, 101]] },
      { ...withoutClose, raw: { ...withoutClose.raw, pct: 0 } }
    ]) {
      assert.ok(validateFuturesPayload({ ...staging, futures: [invalid, ...futures.slice(1)] }).length);
    }
  }

  const runAt = new Date('2026-07-10T12:30:00Z');
  const now = runAt.getTime() / 1000;
  for (const [label, overrides] of [
    ['ambiguous', { first: { previousClose: 100 } }],
    ['different prices', { second: { regularMarketPrice: 102 } }],
    ['different closes', { second: { previousClose: 98 } }],
    ['more than five minutes apart', { second: { regularMarketTime: now - 901 } }],
    ['stale alias', { alias: { regularMarketTime: now - 3601 }, second: { regularMarketTime: now - 3600 } }],
    ['stale contract', { alias: { regularMarketTime: now - 3600 }, second: { regularMarketTime: now - 3601 } }],
    ['future observation', { alias: { regularMarketTime: now + 1 }, second: { regularMarketTime: now + 1 } }],
    ['wrong symbol', { second: { symbol: 'NQZ26.CME' } }],
    ['wrong exchange', { alias: { exchangeName: 'CBT' } }],
    ['wrong instrument', { second: { instrumentType: 'EQUITY' } }],
    ['invalid price', { alias: { regularMarketPrice: 0 }, second: { regularMarketPrice: 0 } }],
    ['string price', { alias: { regularMarketPrice: '101' }, second: { regularMarketPrice: '101' } }],
    ['missing time', { second: { regularMarketTime: undefined } }]
  ]) {
    await assert.rejects(fetchQuote(specs[0], 'premarket', runAt, overrides), label);
  }
  await assert.rejects(fetchQuote(specs[0], 'premarket', new Date('2026-07-10T14:00:00Z')));
  await assert.rejects(fetchQuote(specs[0], 'session', runAt));
  await assert.rejects(fetchQuote(specs[0], 'session', new Date('2026-07-10T22:30:00Z')));

  let outage;
  await chartData.runFutures(['--premarket', '--delay-ms', '0', '--compact'], {
    now: runAt, priorContracts: new Map(),
    fetchFuturesPayload: async (symbol) => { throw new Error(`offline ${symbol}`); },
    writeJson: (_file, payload) => { outage = payload; }
  });
  assert.equal(outage.availability.status, 'unavailable');
  assert.deepEqual(outage.futures, []);
  assert.deepEqual(outage.chartErrors.map((error) => error.symbol), specs.map((spec) => spec.symbol));
  for (const failure of outage.chartErrors) assert.ok(failure.message.includes(`offline ${failure.symbol}`));
}

async function testStaleFuturesContractCannotRetainPriority() {
  const spec = {
    symbol: 'ES=F',
    contractRoot: 'ES',
    contractExchange: 'CME',
    label: 'S&P Futures'
  };
  const stalePrior = futuresBars('2026-09-16T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 90 + index));
  const staleCurrent = futuresBars('2026-09-17T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 100 + index));
  const freshPrior = futuresBars('2026-09-24T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 190 + index));
  const freshCurrent = futuresBars('2026-09-25T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 200 + index));
  const sessionRunAt = new Date('2026-09-25T21:00:00Z');
  const responses = new Map([
    ['ESU26.CME|5d', futuresChartPayload('ESU26.CME', 'CME', [...stalePrior, ...staleCurrent])],
    ['ESZ26.CME|5d', futuresChartPayload('ESZ26.CME', 'CME', [...freshPrior, ...freshCurrent])]
  ]);
  const sessionRow = await fetchFuture(spec, { mode: 'session', delayMs: 0 }, sessionRunAt, 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(sessionRow.raw.contractSymbol, 'ESZ26.CME');
  assert.equal(sessionRow.raw.sessionDate, '2026-09-25');

  const stalePremarket = futuresBars('2026-09-17T10:00:00Z', Array.from({ length: 13 }, (_value, index) => 110 + index));
  const freshPremarket = futuresBars('2026-09-25T10:00:00Z', Array.from({ length: 13 }, (_value, index) => 210 + index));
  responses.set('ESU26.CME|1d', futuresChartPayload('ESU26.CME', 'CME', stalePremarket));
  responses.set('ESZ26.CME|1d', futuresChartPayload('ESZ26.CME', 'CME', freshPremarket, { previousClose: freshPrior.at(-1).close }));
  const premarketRow = await fetchFuture(spec, { mode: 'premarket', delayMs: 0 }, new Date('2026-09-25T12:30:00Z'), 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => responses.get(`${symbol}|${range}`)
  });
  assert.equal(premarketRow.raw.contractSymbol, 'ESZ26.CME');
  assert.equal(new Date(premarketRow.raw.regularMarketTime * 1000).toISOString().slice(0, 10), '2026-09-25');
}

async function testPremarketFuturesUsesOneExplicitContract() {
  const spec = {
    symbol: 'ES=F',
    contractRoot: 'ES',
    contractExchange: 'CME',
    label: 'S&P Futures'
  };
  const oldBars = futuresBars('2026-07-10T10:00:00Z', Array.from({ length: 13 }, (_value, index) => 100 + index));
  const nextBars = futuresBars('2026-07-10T10:00:00Z', Array.from({ length: 13 }, (_value, index) => 200 + index));
  const priorNext = futuresBars('2026-07-09T13:30:00Z', Array.from({ length: 13 }, (_value, index) => 205 + index));
  const responses = new Map([
    ['ES=F|1d', futuresChartPayload('ES=F', 'CME', nextBars)],
    ['ESU26.CME|1d', futuresChartPayload('ESU26.CME', 'CME', oldBars)],
    ['ESZ26.CME|1d', futuresChartPayload('ESZ26.CME', 'CME', nextBars, { previousClose: priorNext.at(-1).close })],
    ['ESZ26.CME|5d', futuresChartPayload('ESZ26.CME', 'CME', [...priorNext, ...nextBars], { previousClose: priorNext.at(-1).close })]
  ]);
  const requests = [];
  const row = await fetchFuture(spec, { mode: 'premarket', delayMs: 0 }, new Date('2026-07-10T12:30:00Z'), 'ESU26.CME', {
    fetchFuturesPayload: async (symbol, range) => {
      requests.push(`${symbol}|${range}`);
      return responses.get(`${symbol}|${range}`);
    }
  });
  assert.equal(row.raw.contractSymbol, 'ESZ26.CME');
  assert.equal(row.raw.referencePrice, priorNext.at(-1).close);
  assert.equal(requests.includes('ESZ26.CME|5d'), true);
  assert.equal(requests.includes('ESU26.CME|5d'), false, 'Premarket must fetch reference history only for the selected contract.');
}

function testPriorFuturesContractIdentity() {
  const dir = makeTemporaryDirectory('dfd-futures-contract-');
  const input = path.join(dir, 'dashboard.html');
  fs.writeFileSync(input, `<script type="application/json" id="dashboard-data">${JSON.stringify({
    futuresModule: {
      futures: [
        { symbol: 'ES=F', raw: { contractSymbol: 'ESZ26.CME' } },
        { symbol: 'YM=F', raw: { contractSymbol: 'invalid' } }
      ]
    }
  })}</script>`);
  const contracts = priorFuturesContracts(input);
  assert.equal(contracts.get('ES=F'), 'ESZ26.CME');
  assert.equal(contracts.get('YM=F'), '');
  assert.deepEqual([...priorFuturesContracts(path.join(dir, 'missing.html')).entries()], []);
}

function assetRows() {
  return ['VTI', 'VEA', 'VWO', 'VNQ', 'DBC', 'GLD', 'IEF', 'BOXX'].map((ticker) => ({
    ticker,
    sleeve: 'Fixture sleeve',
    price: '$100.00',
    monthDivPerShare: '$0.00',
    monthDivPerShareValue: 0,
    dividends: [],
    dailyPriceChange: '+0.00%',
    dailyTR: '+0.00%',
    mtdPriceChange: '+0.00%',
    mtdTR: '+0.00%',
    upcomingCurrentMonthDividends: 'None',
    upcomingCurrentMonthDividendsValue: 0,
    upcomingCurrentMonthDividendEvents: [],
    futureMonthDividends: 'None',
    futureMonthDividendsValue: 0,
    futureMonthDividendEvents: []
  }));
}

function dashboardHtmlForRows(rows, chartData = null) {
  return `<script type="application/json" id="dashboard-data">${JSON.stringify({ tape: { rows } })}</script>
<script type="application/json" id="chart-data">${JSON.stringify(chartData || compactChartPayload({
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [chartSeries()]
  }))}</script>`;
}

function yahooDailyPayload(symbol, sourceBars, overrides = {}) {
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          instrumentType: overrides.instrumentType || 'EQUITY',
          exchangeName: overrides.exchangeName || 'NMS',
          currency: 'USD',
          exchangeTimezoneName: overrides.timeZone || 'America/New_York',
          regularMarketPrice: overrides.last ?? sourceBars.at(-1).close,
          regularMarketTime: overrides.observedAt ?? Date.parse('2026-07-10T20:00:00Z') / 1000
        },
        timestamp: sourceBars.map((bar) => Date.parse(`${bar.time}T12:00:00Z`) / 1000),
        indicators: { quote: [{
          open: sourceBars.map((bar) => bar.open),
          high: sourceBars.map((bar) => bar.high),
          low: sourceBars.map((bar) => bar.low),
          close: sourceBars.map((bar) => bar.close),
          volume: sourceBars.map((bar) => bar.volume ?? 1000)
        }] }
      }],
      error: null
    }
  };
}

function testQuoteMetadataContractAndProviderTimestamps() {
  const bars = [
    { time: '2026-07-09', open: 99, high: 101, low: 98, close: 100 },
    { time: '2026-07-10', open: 100.5, high: 102, low: 99, close: 101 }
  ];
  const yahoo = parseYahooSeries(
    { ticker: 'IBIT', name: 'Bitcoin ETF', section: 'tape', sourceSymbol: 'IBIT' },
    yahooDailyPayload('IBIT', bars, { last: 101.5 }),
    'query1.finance.yahoo.com'
  );
  assert.deepEqual(yahoo.quote, {
    behavior: 'session',
    observedAt: '2026-07-10T20:00:00.000Z',
    last: 101.5,
    previous: 100,
    open: 100.5,
    high: 102,
    low: 99
  });
  const crypto = parseYahooSeries(
    { ticker: 'BTC', name: 'Bitcoin', section: 'tape', sourceSymbol: 'BTC-USD' },
    yahooDailyPayload('BTC-USD', bars, { last: 101.5, timeZone: 'UTC' }),
    'query1.finance.yahoo.com'
  );
  assert.equal(crypto.quote.behavior, 'crypto_utc');
  assert.equal(crypto.quote.previous, 100, 'Crypto compares with the previous UTC daily close, not the current-day open.');
  const withoutTimestamp = yahooDailyPayload('IBIT', bars, { last: 999 });
  delete withoutTimestamp.chart.result[0].meta.regularMarketTime;
  assert.deepEqual(parseYahooSeries(
    { ticker: 'IBIT', name: 'Bitcoin ETF', section: 'tape', sourceSymbol: 'IBIT' },
    withoutTimestamp,
    'query1.finance.yahoo.com'
  ).quote, {
    behavior: 'session', observedAt: '2026-07-10', last: 101, previous: 100, open: 100.5, high: 102, low: 99
  }, 'Missing quote time must retain the actual daily observation, not pair fetch metadata with its price.');
  const future = parseYahooSeries(
    { ticker: 'GC', name: 'Gold', section: 'tape', sourceSymbol: 'GC=F' },
    yahooDailyPayload('GCQ26.CMX', bars, {
      instrumentType: 'FUTURE', exchangeName: 'CMX', last: 101.5,
      observedAt: Date.parse('2026-07-10T01:00:00Z') / 1000
    }),
    'query1.finance.yahoo.com',
    { contractSymbol: 'GCQ26.CMX' }
  );
  assert.equal(future.quote.observedAt, '2026-07-10T01:00:00.000Z');
  assert.equal(future.quote.last, 101.5, 'The full futures session may begin on the prior local calendar date.');

  const finnhubTime = Date.parse('2026-07-10T19:59:30Z') / 1000;
  assert.deepEqual(finnhubQuoteBarFromPayload({ o: 100, h: 102, l: 99, c: 101.5, pc: 100, t: finnhubTime }).quote, {
    behavior: 'session',
    observedAt: '2026-07-10T19:59:30.000Z',
    last: 101.5,
    previous: 100,
    open: 100,
    high: 102,
    low: 99
  });
  assert.equal(finnhubQuoteBarFromPayload({ o: 100, h: 102, l: 99, c: 101.5, pc: null, t: finnhubTime }), null);
  for (const sourceSymbol of ['IBIT', 'ETHA', 'MSTR']) assert.equal(supportsFinnhubQuote({ sourceSymbol }), true);
  for (const sourceSymbol of ['BTC-USD', 'GC=F', 'TREASURY:10Y']) assert.equal(supportsFinnhubQuote({ sourceSymbol }), false);

  const base = chartSeries();
  const payloadFor = (series) => ({
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [series]
  });
  assert.deepEqual(validateChartStagingPayload(payloadFor(base), [{ ticker: 'SPX', sourceSymbol: '^GSPC' }]), []);
  for (const [label, quote, pattern] of [
    ['absent', undefined, /quote must be an object/],
    ['null', null, /quote must be an object/],
    ['wrong primitive', 'bad', /quote must be an object/],
    ['wrong container', [], /quote must be an object/],
    ['bad behavior', { ...base.quote, behavior: 'continuous' }, /behavior is invalid/],
    ['bad time', { ...base.quote, observedAt: 'today' }, /observedAt/],
    ['mismatched date', { ...base.quote, observedAt: '2026-07-09T20:00:00Z' }, /latest chart bar date/],
    ['nonfinite last', { ...base.quote, last: '101' }, /quote.last/],
    ['bad previous', { ...base.quote, previous: '100' }, /quote.previous/],
    ['missing OHL', { ...base.quote, open: undefined }, /quote.open/],
    ['nonpositive price', { ...base.quote, last: 0 }, /must be positive/]
  ]) {
    const candidate = structuredClone(base);
    if (quote === undefined) delete candidate.quote;
    else candidate.quote = quote;
    assert.match(validateChartStagingPayload(payloadFor(candidate), [{ ticker: 'SPX', sourceSymbol: '^GSPC' }]).join('\n'), pattern, label);
  }
  const daily = chartSeries({
    ticker: 'MOVE', sourceSymbol: 'MOVE.INDX', source: 'EODHD EOD API', sourceKey: 'eodhd_eod', fetchedFrom: 'eodhd.com',
    quote: { behavior: 'daily_observation', observedAt: '2026-07-10', last: 101, previous: 100 }
  });
  assert.deepEqual(validateChartStagingPayload(payloadFor(daily), [{ ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' }]), []);
  const badDaily = structuredClone(daily);
  badDaily.quote.open = 101;
  assert.match(validateChartStagingPayload(payloadFor(badDaily), [{ ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' }]).join('\n'), /not supported for daily observations/);
  const timestampedDaily = structuredClone(daily);
  timestampedDaily.quote.observedAt = '2026-07-10T20:00:00Z';
  assert.match(validateChartStagingPayload(payloadFor(timestampedDaily), [{ ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' }]).join('\n'), /ISO date for daily observations/);
  const unavailableFuture = chartSeries({
    ticker: 'GC', sourceSymbol: 'GC=F',
    quote: { behavior: 'futures', observedAt: '2026-07-10', last: 101, previous: null, open: 100, high: 102, low: 99 }
  });
  assert.deepEqual(validateChartStagingPayload(payloadFor(unavailableFuture), [{ ticker: 'GC', sourceSymbol: 'GC=F' }]), []);
  const malformedFuture = structuredClone(unavailableFuture);
  malformedFuture.quote.contractSymbol = 'GCQXX.CMX';
  assert.match(validateChartStagingPayload(payloadFor(malformedFuture), [{ ticker: 'GC', sourceSymbol: 'GC=F' }]).join('\n'), /explicit futures contract/);
}

function testCommodityContractQuoteSelection() {
  assert.deepEqual(commodityContractCandidates('GC=F', new Date('2026-07-10T18:00:00Z')), ['GCQ26.CMX', 'GCV26.CMX', 'GCZ26.CMX']);
  assert.deepEqual(commodityContractCandidates('CL=F', new Date('2026-12-20T18:00:00Z')), ['CLZ26.NYM', 'CLF27.NYM', 'CLG27.NYM', 'CLH27.NYM']);
  const bars = [
    { time: '2026-07-08', open: 100, high: 102, low: 99, close: 101 },
    { time: '2026-07-09', open: 101, high: 103, low: 100, close: 102 },
    { time: '2026-07-10', open: 102, high: 104, low: 101, close: 103 }
  ];
  const alias = yahooDailyPayload('GC=F', bars, { instrumentType: 'FUTURE', exchangeName: 'CMX', last: 103 });
  const current = yahooDailyPayload('GCQ26.CMX', bars, { instrumentType: 'FUTURE', exchangeName: 'CMX', last: 103 });
  const next = yahooDailyPayload('GCV26.CMX', bars.map((bar) => ({ ...bar, close: bar.close + 10, high: bar.high + 10 })), {
    instrumentType: 'FUTURE', exchangeName: 'CMX', last: 113
  });
  assert.equal(resolveCommodityContract(alias, new Map([['GCQ26.CMX', current], ['GCV26.CMX', next]])), 'GCQ26.CMX');
}

async function testCommodityCandidateValidationAndFallback() {
  const row = { ticker: 'GC', name: 'Gold', sourceSymbol: 'GC=F', section: 'tape' };
  const startDate = new Date('2026-07-01T00:00:00Z');
  const endDate = new Date('2026-07-10T21:00:00Z');
  const bars = [
    { time: '2026-07-08', open: 100, high: 102, low: 99, close: 101 },
    { time: '2026-07-09', open: 101, high: 103, low: 100, close: 102 },
    { time: '2026-07-10', open: 102, high: 104, low: 101, close: 103 }
  ];
  const payload = (symbol, values = bars, overrides = {}) => yahooDailyPayload(symbol, values, {
    instrumentType: 'FUTURE', exchangeName: 'CMX', ...overrides
  });
  const fetchCandidate = (preferred, { alternate = payload('GCV26.CMX'), alias = payload('GC=F'), allInvalid = false } = {}) => (
    chartData.fetchSeries(row, { delayMs: 0, yahooRateLimitRetries: 0 }, startDate, endDate, new Map(), {
      priorSeries: { quote: { contractSymbol: 'GCQ26.CMX' } },
      fetchJson: async (url) => {
        const symbol = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
        if (symbol === 'GC=F') return alias;
        if (symbol === 'GCQ26.CMX') {
          if (preferred instanceof Error) throw preferred;
          return preferred;
        }
        if (symbol === 'GCV26.CMX' && !allInvalid) return alternate;
        throw new Error('candidate unavailable');
      }
    })
  );
  const assertValidSelection = (series, contract, previous = 102) => {
    assert.equal(series.quote.contractSymbol, contract);
    assert.equal(series.quote.previous, previous);
    assert.deepEqual(chartData.validateChartSeriesContract({ ...series, quoteRevision: endDate.toISOString() }, row).errors, []);
    assert.equal(series.quoteRevision, undefined, 'The caller must still own the final revision stamp.');
  };
  const fresh = await fetchCandidate(payload('GCQ26.CMX'));
  assertValidSelection(fresh, 'GCQ26.CMX');
  assert.equal(fresh.quote.quoteOnly, undefined);
  assert.equal(fresh.historyStatus, undefined);
  for (const [label, preferred] of [
    ['rejected', new Error('source rejected')],
    ['absent', undefined], ['null', null], ['primitive', 7], ['container', []],
    ['malformed quote member', payload('GCQ26.CMX', bars, { last: 1000 })]
  ]) {
    const selected = await fetchCandidate(preferred);
    assertValidSelection(selected, 'GCV26.CMX');
    assert.equal(selected.quote.last, 103, label);
    assert.equal(selected.quote.open, 102, label);
    assert.equal(selected.quote.high, 104, label);
    assert.equal(selected.quote.low, 101, label);
    assert.equal(selected.quote.observedAt, '2026-07-10T20:00:00.000Z', label);
  }
  const stale = payload('GCQ26.CMX', bars.slice(0, 2), {
    observedAt: Date.parse('2026-07-09T20:00:00Z') / 1000
  });
  assertValidSelection(await fetchCandidate(stale), 'GCV26.CMX');

  // An invalid newer candidate must not set the freshness cutoff for healthy ones.
  const olderBars = bars.slice(0, 2);
  const older = (symbol) => payload(symbol, olderBars, { observedAt: Date.parse('2026-07-09T20:00:00Z') / 1000 });
  assertValidSelection(await fetchCandidate(payload('GCQ26.CMX', bars, { last: 1000 }), {
    alternate: older('GCV26.CMX'), alias: older('GC=F')
  }), 'GCV26.CMX', 101);

  await assert.rejects(fetchCandidate(payload('GCQ26.CMX', bars, { last: 1000 }), { allInvalid: true }),
    /explicit contract quote data was unavailable/);
  // Failure is per acquisition; a subsequent healthy ticker fetch is unaffected.
  assertValidSelection(await fetchCandidate(payload('GCQ26.CMX')), 'GCQ26.CMX');
}

async function testCommodityQuoteOnly() {
  const startDate = new Date('2021-07-10T00:00:00Z');
  const endDate = new Date('2026-07-10T20:30:00Z');
  const time = Date.parse('2026-07-10T20:00:00Z') / 1000;
  const rows = chartData.configuredChartRows();
  const fetchQuote = (row, { priorSeries, daily, alias, first, second } = {}) => {
    const [prior, active] = commodityContractCandidates(row.sourceSymbol, endDate);
    const exchange = active?.split('.')[1];
    const responses = new Map([
      [row.sourceSymbol, futuresQuotePayload(row.sourceSymbol, exchange, time, alias)],
      [prior, futuresQuotePayload(prior, exchange, time, first || { regularMarketPrice: 99 })],
      [active, futuresQuotePayload(active, exchange, time - 60, second)]
    ]);
    return fetchYahooSeries(row, { delayMs: 0, yahooRateLimitRetries: 0 }, startDate, endDate, {
      priorSeries,
      fetchJson: async (url) => {
        const { pathname, searchParams } = new URL(url);
        const symbol = decodeURIComponent(pathname.split('/').at(-1));
        if (daily && symbol === row.sourceSymbol && searchParams.get('interval') === '1d') return daily;
        if (searchParams.get('interval') !== '5m' || searchParams.get('range') !== '1d') {
          throw new Error('fixture daily history unavailable');
        }
        return responses.get(symbol);
      }
    });
  };
  const stage = (series) => ({
    schemaVersion: 1,
    generatedAt: endDate.toISOString(),
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [{ ...series, quoteRevision: endDate.toISOString() }]
  });
  for (const ticker of ['CL', 'GC', 'SI', 'HG', 'BZ', 'NG']) {
    const row = rows.find((item) => item.ticker === ticker);
    const series = await fetchQuote(row);
    assert.equal(series.historyStatus, 'unavailable');
    assert.ok(series.chartError);
    assert.deepEqual(series.bars, []);
    assert.equal(series.quote.quoteOnly, true);
    assert.equal(series.quote.contractSymbol, commodityContractCandidates(row.sourceSymbol, endDate)[1]);
    assert.equal(series.quote.observedAt, '2026-07-10T19:59:00.000Z');
    assert.equal(series.quote.last, 101);
    assert.equal(series.quote.previous, 100);
    for (const key of ['open', 'high', 'low']) assert.ok(!(key in series.quote));
    const payload = stage(series);
    assert.deepEqual(validateChartStagingPayload(payload, [row]), []);
    const compact = compactChartPayload(payload);
    assert.deepEqual(compact.series[0].bars, []);
    assert.deepEqual(compact.series[0].quote, series.quote);
    const tape = quoteRowFromSeries(compact.series[0]);
    assert.deepEqual([tape.last, tape.previous, tape.delta, tape.pct], ['101.00', '100.00', '+1.00', '+1.00%']);
    assert.deepEqual([tape.open, tape.high, tape.low], ['—', '—', '—']);
  }

  const gold = rows.find((row) => row.ticker === 'GC');
  const daily = yahooDailyPayload('GC=F', chartSeries().bars, { instrumentType: 'FUTURE', exchangeName: 'CMX' });
  const fresh = await fetchQuote(gold, { daily });
  assert.equal(fresh.quote.quoteOnly, true);
  assert.equal(fresh.historyStatus, undefined);
  assert.deepEqual(fresh.bars.map((bar) => bar.time), ['2026-07-09', '2026-07-10']);
  assert.deepEqual(validateChartStagingPayload(stage(fresh), [gold]), []);
  const priorSeries = chartSeries({
    ...gold,
    quoteRevision: '2026-07-09T21:00:00.000Z',
    bars: [
      { time: '2026-07-08', open: 95, high: 97, low: 94, close: 96 },
      { time: '2026-07-09', open: 96, high: 98, low: 95, close: 97 }
    ],
    quote: {
      behavior: 'futures', contractSymbol: 'GCQ26.CMX', observedAt: '2026-07-09',
      last: 97, previous: 96, open: 96, high: 98, low: 95
    }
  });
  const retained = await fetchQuote(gold, { priorSeries, second: { previousClose: null } });
  assert.equal(retained.historyStatus, 'retained');
  assert.deepEqual(retained.bars, priorSeries.bars);
  assert.equal(retained.quote.contractSymbol, 'GCV26.CMX');
  assert.equal(retained.quote.last, 101);
  assert.equal(retained.quote.previous, null);
  assert.deepEqual(validateChartStagingPayload(stage(retained), [gold]), []);
  const laterMerge = { ...stage(retained), generatedAt: '2026-07-10T23:00:00Z' };
  assert.deepEqual(validateChartStagingPayload(laterMerge, [gold]), [], 'A focused merge must preserve unchanged quote revisions.');
  const tape = quoteRowFromSeries(retained);
  assert.deepEqual([tape.previous, tape.delta, tape.pct, tape.open, tape.high, tape.low], ['—', '—', '—', '—', '—', '—']);
  const badHistory = await fetchQuote(gold, { priorSeries: { ...priorSeries, bars: priorSeries.bars.slice(0, 1) } });
  assert.equal(badHistory.historyStatus, 'unavailable');
  assert.deepEqual(badHistory.bars, []);
  for (const invalid of [
    { ...retained, historyStatus: 'unavailable' },
    { ...retained, bars: [] },
    { ...retained, quote: { ...retained.quote, open: 100 } },
    { ...retained, quote: { ...retained.quote, observedAt: '2026-07-10T19:29:59Z' } },
    { ...retained, quote: { ...retained.quote, contractSymbol: 'GCQ25.CMX' } },
    { ...retained, quote: { ...retained.quote, contractSymbol: 'GC=F' } }
  ]) {
    assert.ok(validateChartStagingPayload(stage(invalid), [gold]).length);
  }
  for (const overrides of [
    { first: { regularMarketPrice: 101 } },
    { second: { previousClose: 99 } },
    { second: { regularMarketTime: time - 301 } },
    { alias: { regularMarketTime: time - 1801 }, second: { regularMarketTime: time - 1801 } },
    { second: { exchangeName: 'NYM' } }
  ]) {
    await assert.rejects(fetchQuote(gold, { priorSeries, ...overrides }));
  }
  const sol = rows.find((row) => row.ticker === 'SOL');
  const solPayload = yahooDailyPayload('SOL-USD', [], { last: 101, observedAt: time, timeZone: 'UTC' });
  await assert.rejects(fetchYahooSeries(sol, { delayMs: 0 }, startDate, endDate, {
    fetchJson: async () => solPayload
  }), /usable daily OHLC/);
}

function testChartSeriesOwnsDerivedQuoteRows() {
  const series = chartSeries();
  const quote = quoteRowFromSeries(series);
  assert.equal(quote.ticker, 'SPX');
  assert.equal(quote.last, '101.00');
  assert.equal(quote.previous, '100.00');
  assert.equal(quote.delta, '+1.00');
  assert.equal(quote.pct, '+1.00%');
  assert.equal(quote.open, '100.00');
  assert.equal(quote.high, '102.00');
  assert.equal(quote.low, '99.00');
  assert.equal(quote.asOf, '2026-07-10T20:00:00.000Z');
  assert.equal(quote.quoteRevision, series.quoteRevision);

  const cryptoQuote = quoteRowFromSeries(chartSeries({
    ticker: 'BTC', sourceSymbol: 'BTC-USD',
    quote: { behavior: 'crypto_utc', observedAt: '2026-07-10T20:00:00.000Z', last: 101, previous: 100, open: 100, high: 102, low: 99 }
  }));
  assert.deepEqual([cryptoQuote.last, cryptoQuote.previous, cryptoQuote.delta, cryptoQuote.pct], ['$101.00', '$100.00', '+$1.00', '+1.00%']);
  const moveQuote = quoteRowFromSeries(chartSeries({
    ticker: 'MOVE', sourceSymbol: 'MOVE.INDX',
    quote: { behavior: 'daily_observation', observedAt: '2026-07-10', last: 101, previous: 100 }
  }));
  assert.deepEqual([moveQuote.open, moveQuote.high, moveQuote.low], ['—', '—', '—']);
  const yieldQuote = quoteRowFromSeries(chartSeries({
    ticker: 'UST10Y', sourceSymbol: 'TREASURY:10Y', unit: 'percent_yield',
    quote: { behavior: 'daily_observation', observedAt: '2026-07-10', last: 4.25, previous: 4.2 }
  }));
  assert.deepEqual([yieldQuote.last, yieldQuote.previous, yieldQuote.delta, yieldQuote.pct], ['4.25%', '4.20%', '+5 bp', '—']);
  const unavailableComparison = quoteRowFromSeries(chartSeries({ quote: { ...series.quote, previous: null } }));
  assert.deepEqual([unavailableComparison.previous, unavailableComparison.delta, unavailableComparison.pct], ['—', '—', '—']);
  assert.deepEqual(deriveQuoteRowsFromSeries([series, chartSeries({ ticker: 'VCR', sourceSymbol: 'VCR' })]).map((row) => row.ticker), ['SPX', 'VCR']);

  const payload = {
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [series]
  };
  assert.deepEqual(validateChartStagingPayload(payload, [{ ticker: 'SPX', sourceSymbol: '^GSPC' }]), []);
  assert.match(
    validateChartStagingPayload({ ...payload, quoteRows: [quote] }, [{ ticker: 'SPX', sourceSymbol: '^GSPC' }]).join('\n'),
    /quoteRows is no longer stored/
  );
}

function testChartStagingFallbackAndIsolation() {
  const valid = chartSeries();
  const malformed = chartSeries({ ticker: 'VCR', sourceSymbol: 'VCR', bars: [{ time: '2026-07-10', open: 1, high: 1, low: 1, close: 1, volume: 1 }] });
  const payload = {
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    availability: {
      status: 'partial',
      reason: 'source_refresh_failed',
      checkedAt: '2026-07-10T21:00:00.000Z',
      failures: [{ ticker: 'VCR', message: 'malformed bars' }]
    },
    series: [
      valid,
      {
        ...malformed,
        availability: {
          status: 'carried_forward',
          reason: 'source_refresh_failed',
          checkedAt: '2026-07-10T21:00:00.000Z'
        }
      }
    ]
  };
  const errors = validateChartStagingPayload(payload, [
    { ticker: 'SPX', sourceSymbol: '^GSPC' },
    { ticker: 'VCR', sourceSymbol: 'VCR' }
  ]);
  assert.match(errors.join('\n'), /VCR.*must contain at least two daily bars/, 'Malformed carried-forward chart series must not pass staging validation.');
  assert.equal(errors.some((error) => /SPX/.test(error)), false, errors.join('\n'));

  const fallback = buildChartDataFallback(payload, new Date('2026-07-10T22:00:00.000Z'));
  assert.equal(fallback.availability.status, 'unavailable', 'A partial canonical prior cannot satisfy the configured complete chart roster.');
  assert.deepEqual(buildUnavailableChartData(new Date('2026-07-10T22:00:00.000Z')).series, []);
}

async function testCurrentMarketFailuresStayIsolated() {
  const dir = makeTemporaryDirectory('dfd-current-market-isolation-');
  const chartInput = path.join(dir, 'dashboard.html');
  const chartOutput = path.join(dir, 'chart-data.json');
  const priorChartData = {
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [
      chartSeries(),
      chartSeries({ ticker: 'VCR', name: 'VCR', sourceSymbol: 'VCR' })
    ]
  };
  fs.writeFileSync(chartInput, dashboardHtmlForRows([
    { group: 'Equities', name: 'S&P 500', ticker: 'SPX', sourceSymbol: '^GSPC' },
    { group: 'Sectors', name: 'VCR', ticker: 'VCR', sourceSymbol: 'VCR' }
  ], priorChartData));

  await chartData.runChart([
    '--input', chartInput,
    '--output', chartOutput,
    '--as-of', '2026-07-10T21:00:00.000Z',
    '--days', '1826',
    '--delay-ms', '0', '--ticker', 'SPX', '--ticker', 'VCR'
  ], {
    now: new Date('2026-07-10T21:05:00.000Z'),
    fetchSeries: async (row) => row.ticker === 'VCR'
      ? chartSeries({ ticker: 'VCR', name: 'VCR', sourceSymbol: 'VCR', bars: [{ time: '2026-07-10', open: 1, high: 1, low: 1, close: 1, volume: 1 }] })
      : chartSeries({
        quote: { behavior: 'session', observedAt: '2026-07-10T20:00:00.000Z', last: 104, previous: 100, open: 100, high: 105, low: 99 },
        bars: [
          { time: '2026-07-09', open: 100, high: 101, low: 99, close: 100 },
          { time: '2026-07-10', open: 100, high: 105, low: 99, close: 104 }
        ]
      })
  });

  const stagedChartData = JSON.parse(fs.readFileSync(chartOutput, 'utf8'));
  assert.deepEqual(validateChartStagingPayload(stagedChartData, [
    { ticker: 'SPX', sourceSymbol: '^GSPC' },
    { ticker: 'VCR', sourceSymbol: 'VCR' }
  ]), []);
  assert.equal(stagedChartData.series.find((series) => series.ticker === 'SPX').bars.at(-1).close, 104);
  assert.equal(stagedChartData.series.find((series) => series.ticker === 'VCR').bars.at(-1).close, 101);
  assert.equal(stagedChartData.series.find((series) => series.ticker === 'VCR').availability.status, 'carried_forward');
  assert.deepEqual(stagedChartData.availability.failures.map((failure) => failure.ticker), ['VCR']);

  const cryptoInput = path.join(dir, 'crypto-dashboard.html');
  fs.writeFileSync(cryptoInput, `<script type="application/json" id="dashboard-data">${JSON.stringify({
    editionId: '2026-07-10T21:00:00.000Z',
    crypto: {
      statsFetchedAt: '2026-07-10T20:00:00.000Z',
      stats: [
        { sym: 'F&G', name: 'Fear & Greed Index', sub: 'Neutral', price: '50', delta: '+1', chg: '+1', dir: 'up' },
        { sym: 'ALTSEASON', name: 'Altcoin Season Index', sub: 'Bitcoin Season', price: '25', delta: '+1', chg: '/100', dir: 'up' },
        { sym: 'TOTAL', name: 'Crypto Market Cap', sub: 'Expanding', price: '$1.00T', delta: '+$0.01T', chg: '+1.00%', dir: 'up' }
      ],
      dominance: { btc: '55.00%', eth: '10.00%', others: '35.00%' }
    }
  })}</script>`);
  const cryptoPayload = await cryptoStats.fetchCryptoStats({
    input: cryptoInput,
    lookbackDays: 31,
    timeoutMs: 1000
  }, {
    now: new Date('2026-07-10T21:05:00.000Z'),
    collectProvider: async (task) => {
      if (task.key === 'fearGreed') throw new Error('fixture provider failure');
      if (task.key === 'altcoinSeason') {
        return { stat: { sym: 'ALTSEASON', name: 'Altcoin Season Index', sub: 'Altcoin Season', price: '76', delta: '+2', chg: '/100', dir: 'up' } };
      }
      return {
        stat: { sym: 'TOTAL', name: 'Crypto Market Cap', sub: 'Expanding', price: '$1.10T', delta: '+$0.10T', chg: '+10.00%', dir: 'up' },
        dominance: { btc: '54.00%', eth: '11.00%', others: '35.00%' }
      };
    }
  });
  assert.deepEqual(cryptoStats.validateCryptoStatsPayload(cryptoPayload), []);
  assert.equal(cryptoPayload.stats.find((stat) => stat.sym === 'F&G').availability.status, 'carried_forward');
  assert.equal(cryptoPayload.stats.find((stat) => stat.sym === 'ALTSEASON').price, '76');
  assert.equal(cryptoPayload.stats.find((stat) => stat.sym === 'TOTAL').price, '$1.10T');
  assert.deepEqual(cryptoPayload.availability.failures.map((failure) => failure.provider), ['fearGreed']);
}

async function testYahooRetriesHonorExplicitTransientFailures() {
  for (const [error, expectedCalls] of [
    [Object.assign(new Error('HTTP 200: Response aborted'), { statusCode: 200, transient: true }), 2],
    [Object.assign(new Error('HTTP 404: socket hang up'), { statusCode: 404, transient: false }), 1],
    [new Error('socket hang up'), 2]
  ]) {
    let calls = 0;
    await assert.rejects(chartData.fetchYahooJsonWithRetry('https://example.invalid/chart', {
      yahooRateLimitRetries: 1,
      yahooRateLimitDelayMs: 0
    }, {}, {
      fetchJson: async () => {
        calls += 1;
        throw error;
      },
      sleep: async () => {}
    }));
    assert.equal(calls, expectedCalls, error.message);
  }
}

async function testCryptoProviderTransitions() {
  const dir = makeTemporaryDirectory('dfd-crypto-transitions-');
  const input = path.join(dir, 'dashboard.html');
  const priorStats = [
    { sym: 'F&G', name: 'Fear & Greed Index', sub: 'Neutral', price: '50', delta: '+1', chg: '+1', dir: 'up' },
    { sym: 'ALTSEASON', name: 'Altcoin Season Index', sub: 'Neutral', price: '50', delta: '+1', chg: '/100', dir: 'up' },
    { sym: 'TOTAL', name: 'Crypto Market Cap', sub: 'Expanding', price: '1.00T', delta: '+$0.01T', chg: '+1.00%', dir: 'up' }
  ];
  const priorDominance = { btc: '55.00%', eth: '10.00%', others: '35.00%' };
  const writePrior = (stats = priorStats, dominance = priorDominance) => fs.writeFileSync(input,
    `<script type="application/json" id="dashboard-data">${JSON.stringify({
      editionId: '2026-07-10T20:00:00.000Z',
      crypto: { statsFetchedAt: '2026-07-10T20:00:00.000Z', stats, dominance }
    })}</script>`);
  const providers = {
    fearGreed: { data: [{ value: '0', timestamp: 1783717200 }, { value: '1' }] },
    altcoinSeason: { data: { historicalValues: { now: { altcoinIndex: '0', timestamp: 1783717200 }, yesterday: { altcoinIndex: '1' } } } },
    totalMarketCap: { data: { total_market_cap: { usd: '1000000000000' }, market_cap_change_percentage_24h_usd: '0', market_cap_percentage: { btc: '0', eth: '0' }, updated_at: 1783717200 } }
  };
  const fetch = (failure = null, replacement = null) => cryptoStats.fetchCryptoStats({ input }, {
    now: new Date('2026-07-10T21:05:00.000Z'),
    collectProvider: async (task) => {
      if (task.key === failure && replacement === null) throw new Error('fixture provider failure');
      const payload = structuredClone(providers[task.key]);
      if (task.key === failure) replacement(payload);
      return task.normalize(payload);
    }
  });

  writePrior();
  const healthy = await fetch();
  assert.deepEqual(cryptoStats.validateCryptoStatsPayload(healthy), []);
  assert.equal(healthy.stats.find((row) => row.sym === 'F&G').price, '0');
  assert.equal(healthy.stats.find((row) => row.sym === 'ALTSEASON').price, '0');
  assert.deepEqual(healthy.dominance, { btc: '0.00%', eth: '0.00%', others: '100.00%' });

  for (const badValue of [null, '', '  ', {}, true]) {
    for (const [provider, change] of [
      ['fearGreed', (payload) => { payload.data[0].value = badValue; }],
      ['altcoinSeason', (payload) => { payload.data.historicalValues.now.altcoinIndex = badValue; }],
      ['totalMarketCap', (payload) => { payload.data.total_market_cap.usd = badValue; }]
    ]) {
      const result = await fetch(provider, change);
      assert.deepEqual(cryptoStats.validateCryptoStatsPayload(result), []);
      assert.deepEqual(result.availability.failures.map((item) => item.provider), [provider]);
      assert.equal(result.stats.filter((row) => row.availability === undefined).length, 2);
      if (provider === 'totalMarketCap') {
        assert.equal(result.stats.find((row) => row.sym === 'TOTAL').availability.status, 'carried_forward');
        assert.equal(result.dominance.availability.status, 'carried_forward');
      }
    }
  }
  const badDominance = await fetch('totalMarketCap', (payload) => { payload.data.market_cap_percentage.btc = null; });
  assert.equal(badDominance.stats.find((row) => row.sym === 'TOTAL').availability.status, 'carried_forward');
  assert.equal(badDominance.dominance.availability.status, 'carried_forward');

  for (const [label, prior, expected] of [
    ['fresh', priorStats[0], 'carried_forward'],
    ['carried', { ...priorStats[0], availability: { status: 'carried_forward', reason: 'source_refresh_failed', checkedAt: '2026-07-10T20:00:00.000Z' } }, 'carried_forward'],
    ['unavailable', { ...priorStats[0], availability: { status: 'unavailable', reason: 'source_refresh_failed', checkedAt: '2026-07-10T20:00:00.000Z' } }, 'unavailable'],
    ['malformed', { ...priorStats[0], price: 'bad' }, 'unavailable'],
    ['out of range', { ...priorStats[0], price: '101' }, 'unavailable'],
    ['absent', null, 'unavailable']
  ]) {
    writePrior([...priorStats.slice(1), ...(prior ? [prior] : [])]);
    const result = await fetch('fearGreed');
    assert.deepEqual(cryptoStats.validateCryptoStatsPayload(result), [], label);
    assert.equal(result.stats.find((row) => row.sym === 'F&G').availability.status, expected, label);
    assert.equal(result.stats.find((row) => row.sym === 'ALTSEASON').availability, undefined, label);
  }

  writePrior(priorStats, { availability: { status: 'unavailable', reason: 'source_refresh_failed', checkedAt: '2026-07-10T20:00:00.000Z' } });
  const uncoupledPrior = await fetch('totalMarketCap');
  assert.equal(uncoupledPrior.stats.find((row) => row.sym === 'TOTAL').availability.status, 'unavailable');
  assert.equal(uncoupledPrior.dominance.availability.status, 'unavailable');
  writePrior(uncoupledPrior.stats, uncoupledPrior.dominance);
  const repeatedFailure = await fetch('totalMarketCap');
  assert.equal(repeatedFailure.stats.find((row) => row.sym === 'TOTAL').availability.status, 'unavailable');
  assert.equal(repeatedFailure.dominance.availability.status, 'unavailable');

  // Synthetic compatibility cases: these are fallback states, not production incidents.
  const checkedAt = '2026-07-10T21:05:00.000Z';
  const canonicalAt = '2026-07-10T20:00:00.000Z';
  const editionAt = '2026-07-08T18:00:00.000Z';
  const legacyAt = '2026-07-07T17:00:00.000Z';
  const rowAt = '2026-07-09T19:00:00.000Z';
  const providerKeys = ['fearGreed', 'altcoinSeason', 'totalMarketCap'];
  const symbols = priorStats.map((row) => row.sym);
  const carriedAvailability = { status: 'carried_forward', reason: 'source_refresh_failed', checkedAt: canonicalAt, lastValidatedAt: rowAt };
  const cases = [
    { label: 'fresh prior', eligible: symbols },
    { label: 'carried prior with distinct row age', eligible: symbols, rowTime: rowAt,
      stats: priorStats.map((row) => ({ ...row, availability: carriedAvailability })), dominance: { ...priorDominance, availability: carriedAvailability } },
    { label: 'unavailable prior', eligible: [],
      stats: priorStats.map((row) => ({ ...row, availability: { ...carriedAvailability, status: 'unavailable' } })), dominance: { ...priorDominance, availability: { ...carriedAvailability, status: 'unavailable' } } },
    { label: 'absent prior', eligible: [], stats: undefined, dominance: undefined },
    { label: 'null prior', eligible: [], stats: null, dominance: null },
    { label: 'wrong primitive', eligible: [], stats: 'bad', dominance: 'bad' },
    { label: 'wrong container', eligible: [], stats: {}, dominance: [] },
    { label: 'malformed member', eligible: [], stats: [null, false, [], { sym: 'F&G', price: 'bad' }], dominance: { btc: 'bad' } },
    { label: 'out of range', eligible: [], stats: priorStats.map((row) => ({ ...row, price: row.sym === 'TOTAL' ? '-1T' : '101' })), dominance: { btc: '101%', eth: '0%', others: '-1%' } },
    { label: 'bad TOTAL with valid dominance', eligible: ['F&G', 'ALTSEASON'], stats: priorStats.map((row) => row.sym === 'TOTAL' ? { ...row, price: 'bad' } : row) },
    { label: 'valid TOTAL with bad dominance', eligible: ['F&G', 'ALTSEASON'], dominance: { btc: 'bad' } },
    { label: 'both TOTAL inputs invalid', eligible: ['F&G', 'ALTSEASON'], stats: priorStats.map((row) => row.sym === 'TOTAL' ? { ...row, price: 'bad' } : row), dominance: { btc: 'bad' } },
    { label: 'blank row time is omitted', eligible: symbols, rowTime: '',
      stats: priorStats.map((row) => ({ ...row, availability: { ...carriedAvailability, lastValidatedAt: ' ' } })) },
    { label: 'blank canonical time is omitted', eligible: symbols, statsFetchedAt: ' ', partialTime: '', wholeTime: '' },
    { label: 'caller-specific timestamp fallback', eligible: symbols, statsFetchedAt: '', partialTime: editionAt, wholeTime: legacyAt },
    { label: 'only one eligible card', eligible: ['ALTSEASON'], stats: [priorStats[1]], dominance: null }
  ];
  const fresh = priorStats.map((stat, index) => ({
    source: `Fresh ${providerKeys[index]}`,
    stat: { ...stat, price: stat.sym === 'TOTAL' ? '2.00T' : '60' },
    ...(stat.sym === 'TOTAL' ? { dominance: { btc: '54.00%', eth: '11.00%', others: '35.00%' } } : {})
  }));
  const expectedAvailability = (status, time, message) => ({
    status, reason: 'source_refresh_failed', checkedAt,
    ...(time ? { lastValidatedAt: time } : {}),
    ...(message ? { message } : {})
  });
  const expectedFailedStat = (entry, index, canonicalTime, message) => entry.eligible.includes(symbols[index])
    ? { ...priorStats[index], availability: expectedAvailability('carried_forward', entry.rowTime ?? canonicalTime) }
    : { sym: symbols[index], name: priorStats[index].name, sub: 'Unavailable', price: 'Unavailable', delta: 'Unavailable', chg: '', dir: 'flat', availability: expectedAvailability('unavailable', '', message) };
  const expectedFailedDominance = (entry, canonicalTime, message) => entry.eligible.includes('TOTAL')
    ? { ...priorDominance, availability: expectedAvailability('carried_forward', canonicalTime) }
    : { availability: expectedAvailability('unavailable', '', message) };

  for (const entry of cases) {
    const canonical = { statsFetchedAt: canonicalAt, stats: priorStats, dominance: priorDominance };
    for (const key of ['statsFetchedAt', 'stats', 'dominance']) {
      if (Object.hasOwn(entry, key)) canonical[key] = entry[key];
    }
    fs.writeFileSync(input, `<script type="application/json" id="dashboard-data">${JSON.stringify({ editionId: editionAt, crypto: canonical })}</script>`);
    for (const [failedIndices, malformed] of [[[], false], [[0, 1, 2], false], [[0], false], [[2], false], [[2], true]]) {
      const message = malformed ? 'totalMarketCap returned malformed Crypto stat data.' : 'fixture provider failure';
      const partial = await cryptoStats.fetchCryptoStats({ input }, {
        now: new Date(checkedAt),
        collectProvider: async (task) => {
          const index = providerKeys.indexOf(task.key);
          if (failedIndices.includes(index)) {
            if (malformed) return { stat: null };
            throw new Error(message);
          }
          return structuredClone(fresh[index]);
        }
      });
      const canonicalTime = entry.partialTime ?? canonicalAt;
      const stats = symbols.map((_, index) => failedIndices.includes(index)
        ? expectedFailedStat(entry, index, canonicalTime, message) : fresh[index].stat);
      const details = Object.fromEntries(providerKeys.map((key, index) => [key, failedIndices.includes(index)
        ? { source: 'Unavailable', stat: stats[index] } : fresh[index]]));
      assert.deepEqual(partial, {
        fetchedAt: checkedAt, stats,
        dominance: failedIndices.includes(2) ? expectedFailedDominance(entry, canonicalTime, message) : fresh[2].dominance,
        ...details,
        ...(failedIndices.length ? { availability: { ...expectedAvailability('partial'), failures: failedIndices.map((index) => ({ provider: providerKeys[index], message })) } } : {})
      }, `${entry.label}: complete partial envelope, failed providers ${failedIndices}, malformed ${malformed}`);
      assert.deepEqual(cryptoStats.validateCryptoStatsPayload(partial), [], entry.label);
    }
    const canonicalTime = entry.wholeTime ?? canonicalAt;
    const whole = cryptoStats.buildCryptoStatsFallback(canonical, new Date(checkedAt), 'source_refresh_failed', legacyAt);
    assert.deepEqual(whole, {
      fetchedAt: checkedAt,
      stats: entry.eligible.length ? symbols.map((_, index) => expectedFailedStat(entry, index, canonicalTime, 'source_refresh_failed')) : [],
      dominance: expectedFailedDominance(entry, canonicalTime),
      availability: expectedAvailability(entry.eligible.length ? 'carried_forward' : 'unavailable')
    }, `${entry.label}: complete whole-section envelope`);
    assert.deepEqual(cryptoStats.validateCryptoStatsPayload(whole), [], entry.label);
  }

  const nestedPrior = {
    statsFetchedAt: canonicalAt,
    stats: priorStats.map((row) => ({ ...row, audit: { note: 'prior stat' }, availability: carriedAvailability })),
    dominance: { ...priorDominance, audit: { note: 'prior dominance' }, availability: carriedAvailability }
  };
  const unchangedPrior = structuredClone(nestedPrior);
  const firstCarry = cryptoStats.buildCryptoStatsFallback(nestedPrior, new Date(checkedAt));
  const secondAt = '2026-07-11T21:05:00.000Z';
  const secondCarry = cryptoStats.buildCryptoStatsFallback({ ...nestedPrior, stats: firstCarry.stats, dominance: firstCarry.dominance }, new Date(secondAt));
  assert.deepEqual(secondCarry, {
    ...firstCarry,
    fetchedAt: secondAt,
    stats: firstCarry.stats.map((row) => ({ ...row, availability: { ...row.availability, checkedAt: secondAt } })),
    dominance: { ...firstCarry.dominance, availability: { ...firstCarry.dominance.availability, checkedAt: secondAt } },
    availability: { ...firstCarry.availability, checkedAt: secondAt }
  }, 'Repeated failures retain distinct row and canonical validation times.');
  assert.deepEqual(nestedPrior, unchangedPrior);
  assert.notEqual(firstCarry.stats[0], nestedPrior.stats[0]);
  assert.equal(firstCarry.stats[0].audit, nestedPrior.stats[0].audit, 'Stat carry keeps the existing shallow-copy behavior.');
  assert.notEqual(firstCarry.dominance.audit, nestedPrior.dominance.audit, 'Dominance carry keeps the existing deep-copy behavior.');
  fs.writeFileSync(input, `<script type="application/json" id="dashboard-data">${JSON.stringify({ editionId: editionAt, crypto: { ...nestedPrior, stats: firstCarry.stats, dominance: firstCarry.dominance } })}</script>`);
  const repeatedPartial = await cryptoStats.fetchCryptoStats({ input }, {
    now: new Date(secondAt), collectProvider: async () => { throw new Error('fixture repeated failure'); }
  });
  assert.deepEqual(repeatedPartial.stats, secondCarry.stats);
  assert.deepEqual(repeatedPartial.dominance, secondCarry.dominance);
}

function testCompactChartBarsStayTupleEncoded() {
  const compact = compactChartPayload({
    schemaVersion: 1,
    generatedAt: '2026-07-10T21:00:00.000Z',
    range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' },
    series: [chartSeries()]
  });
  assert.equal(compact.barEncoding, 'tuple-v1');
  assert.deepEqual(compact.series[0].bars[0], ['2026-07-09', 100, 101, 99, 100, null]);
  assert.deepEqual(compact.series[0].quote, chartSeries().quote);
  assert.equal(roundChartPayload(compact).series[0].bars[0].close, 100);
  assert.deepEqual(roundChartPayload(compact).series[0].quote, chartSeries().quote);
}

function realizedPriceFixture(asset = 'btc', overrides = {}) {
  return {
    asset,
    source: 'Coin Metrics Community API',
    sourceKey: 'coin_metrics_community',
    observedAt: '2026-07-09',
    freshness: 'fresh',
    checkedAt: '2026-07-10T21:00:00.000Z',
    values: [{ time: '2026-07-08', value: 40 }, { time: '2026-07-09', value: 50 }],
    ...overrides
  };
}

async function testRealizedPriceSourceAndFallbackIsolation() {
  const now = new Date('2026-07-10T21:05:00Z');
  const start = new Date('2026-07-08T00:00:00Z');
  const rows = ['BTC', 'ETH', 'XRP', 'SOL', 'IBIT'].map((ticker) => ({ ticker }));
  const prior = new Map([
    ['ETH', { realizedPrice: realizedPriceFixture('eth') }],
    ['XRP', { realizedPrice: realizedPriceFixture('xrp', { values: [{ time: '2026-07-08', value: '40' }] }) }]
  ]);
  const observations = ['btc', 'eth', 'xrp'].flatMap((asset) => [
    { asset, time: '2026-07-08T00:00:00Z', PriceUSD: '100.123456', CapMVRVCur: '2' },
    { asset, time: '2026-07-09T00:00:00Z', PriceUSD: '120', CapMVRVCur: '3' }
  ]);
  const requests = [];
  const fetch = (payload, sourcePrior = prior) => fetchRealizedPriceOverlays(rows, {}, start, now, sourcePrior, {
    now,
    fetchJson: async (url) => { requests.push(url); return payload; }
  });
  const fresh = await fetch({ data: observations });
  assert.deepEqual([...fresh.keys()], ['BTC', 'ETH', 'XRP'], 'SOL and proxy instruments must not receive overlays.');
  for (const [ticker, overlay] of fresh) {
    assert.equal(overlay.freshness, 'fresh');
    assert.equal(overlay.observedAt, '2026-07-09');
    assert.deepEqual(overlay.values, [{ time: '2026-07-08', value: 50.0617 }, { time: '2026-07-09', value: 40 }]);
    assert.deepEqual(chartData.validateRealizedPriceOverlay(overlay, ticker), []);
  }
  assert.equal(new URL(requests[0]).searchParams.get('end_time'), '2026-07-09', 'Only completed UTC days are requested.');
  assert.equal(new URL(requests[0]).searchParams.get('metrics'), 'PriceUSD,CapMVRVCur');
  const malformed = observations.map((row) => row.asset === 'eth' ? { ...row, CapMVRVCur: null } : row.asset === 'xrp' ? { ...row, PriceUSD: true } : row);
  const isolated = await fetch({ data: malformed });
  assert.equal(isolated.get('BTC').freshness, 'fresh');
  assert.equal(isolated.get('ETH').freshness, 'stale');
  assert.equal(isolated.get('ETH').observedAt, '2026-07-09');
  assert.deepEqual(isolated.get('ETH').values, prior.get('ETH').realizedPrice.values);
  assert.equal(isolated.get('XRP').freshness, 'unavailable');
  assert.deepEqual(isolated.get('XRP').values, []);
  const missing = await fetch({ data: observations.filter((row) => row.asset !== 'eth') });
  assert.equal(missing.get('BTC').freshness, 'fresh');
  assert.equal(missing.get('ETH').freshness, 'stale');
  assert.equal(missing.get('XRP').freshness, 'fresh');
  for (const badValue of [0, -1, 'Infinity', '', {}, undefined]) {
    const bad = await fetch({ data: observations.map((row) => row.asset === 'eth' ? { ...row, CapMVRVCur: badValue } : row) });
    assert.equal(bad.get('ETH').freshness, 'stale');
    assert.equal(bad.get('BTC').freshness, 'fresh');
  }
  for (const badTime of ['2026-07-10T00:00:00Z', '2026-02-30T00:00:00Z', '2026-07-09T01:00:00Z']) {
    const bad = await fetch({ data: observations.map((row) => row.asset === 'eth' ? { ...row, time: badTime } : row) });
    assert.equal(bad.get('ETH').freshness, 'stale');
    assert.equal(bad.get('BTC').freshness, 'fresh');
  }
  const duplicated = await fetch({ data: [...observations, observations[0]] });
  assert.equal(duplicated.get('BTC').freshness, 'unavailable');
  assert.equal(duplicated.get('ETH').freshness, 'fresh');
  const rejected = await fetchRealizedPriceOverlays(rows, {}, start, now, prior, { now, fetchJson: async () => { throw new Error('source rejected'); } });
  assert.equal(rejected.get('ETH').freshness, 'stale');
  assert.equal(rejected.get('BTC').freshness, 'unavailable');
  for (const payload of [null, [], { data: null }, { data: {} }]) {
    const unavailable = await fetch(payload);
    assert.equal(unavailable.get('ETH').freshness, 'stale');
    assert.equal(unavailable.get('BTC').freshness, 'unavailable');
  }
  let pages = 0;
  const paginated = await fetchRealizedPriceOverlays(rows, {}, start, now, prior, { now, fetchJson: async () => {
    pages += 1;
    return pages === 1 ? { data: observations.slice(0, 1), next_page_url: '/v4/timeseries/asset-metrics?next_page_token=next' } : { data: observations.slice(1) };
  } });
  assert.equal(pages, 2);
  assert.equal(paginated.get('BTC').freshness, 'fresh');
  for (const next_page_url of ['https://attacker.example/v4/timeseries/asset-metrics', 'http://community-api.coinmetrics.io/v4/timeseries/asset-metrics', 'https://community-api.coinmetrics.io/wrong']) {
    let contacts = 0;
    const unsafe = await fetchRealizedPriceOverlays(rows, {}, start, now, prior, { now, fetchJson: async () => { contacts += 1; return { data: observations, next_page_url }; } });
    assert.equal(contacts, 1, 'Unsafe pagination must be rejected before a second request.');
    assert.equal(unsafe.get('ETH').freshness, 'stale');
  }
  const compact = compactChartPayload({ series: [chartSeries({ ticker: 'BTC', realizedPrice: realizedPriceFixture('btc', { values: [{ time: '2026-07-08', value: 1.123456 }, { time: '2026-07-09', value: 2.123456 }] }) })] });
  assert.equal(compact.series[0].bars[0].length, 6);
  assert.equal(compact.series[0].realizedPrice.values[0].value, 1.1235);
  const malformedShapes = [null, [], 'bad', realizedPriceFixture('eth'), realizedPriceFixture('btc', { observedAt: '2026-07-08' }), realizedPriceFixture('btc', { checkedAt: '2026-07-10' }), realizedPriceFixture('btc', { freshness: 'unavailable' }), realizedPriceFixture('btc', { values: [{ time: '2026-07-09', value: '2' }, { time: '2026-07-08', value: 2 }] })];
  for (const overlay of malformedShapes) assert.ok(chartData.validateRealizedPriceOverlay(overlay, 'BTC').length);
  for (const checkedAt of [null, undefined, {}, 1, 'bad']) assert.ok(chartData.validateRealizedPriceOverlay(realizedPriceFixture('btc', { checkedAt }), 'BTC').length);
  for (const values of [[null, null], [[], []], ['bad', 'bad']]) {
    const malformedHistory = realizedPriceFixture('btc', { values });
    assert.ok(chartData.validateRealizedPriceOverlay(malformedHistory, 'BTC').length);
    const failed = buildChartDataFallback({ series: [chartSeries({ ticker: 'BTC', realizedPrice: malformedHistory })] }, now);
    assert.equal(failed.availability.status, 'unavailable', 'A narrow supplemental fixture cannot satisfy full-roster canonical fallback.');
    assert.deepEqual(failed.series, []);
  }
  assert.deepEqual(chartData.validateChartSeriesContract(chartSeries()).errors, [], 'Legacy absence remains valid.');
}

async function testRealizedPriceRevisionAndCoreFallback() {
  const dir = makeTemporaryDirectory('dfd-realized-price-');
  const input = path.join(dir, 'dashboard.html');
  const output = path.join(dir, 'chart.json');
  const crypto = (ticker, overlay) => chartSeries({ ticker, name: ticker, sourceSymbol: `${ticker}-USD`, quote: { ...chartSeries().quote, behavior: 'crypto_utc' }, ...(overlay === undefined ? {} : { realizedPrice: overlay }) });
  const priorSeries = [crypto('BTC', null), crypto('ETH', realizedPriceFixture('eth'))];
  fs.writeFileSync(input, dashboardHtmlForRows(['BTC', 'ETH'].map((ticker) => ({ group: 'Crypto', name: ticker, ticker, sourceSymbol: `${ticker}-USD` })), {
    schemaVersion: 1, generatedAt: '2026-07-10T21:00:00.000Z', range: { days: 1826, startDate: '2021-07-10', endDate: '2026-07-10' }, series: priorSeries
  }));
  const now = new Date('2026-07-10T21:05:00Z');
  await chartData.runChart(['--input', input, '--output', output, '--as-of', now.toISOString(), '--days', '1826', '--delay-ms', '0', '--ticker', 'BTC', '--ticker', 'ETH'], {
    now,
    fetchSeries: async () => { throw new Error('core price failure'); },
    fetchJson: async () => ({ data: [
      { asset: 'btc', time: '2026-07-08T00:00:00Z', PriceUSD: '100', CapMVRVCur: '2' },
      { asset: 'btc', time: '2026-07-09T00:00:00Z', PriceUSD: '120', CapMVRVCur: '2' }
    ] })
  });
  const staged = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.deepEqual(validateChartStagingPayload(staged), []);
  const btc = staged.series.find((series) => series.ticker === 'BTC');
  const eth = staged.series.find((series) => series.ticker === 'ETH');
  assert.equal(btc.realizedPrice.freshness, 'fresh', 'Fresh supplement survives failed core fetch and malformed prior supplement.');
  assert.equal(eth.realizedPrice.freshness, 'stale');
  assert.equal(btc.availability.status, 'carried_forward');
  assert.equal(btc.quoteRevision, now.toISOString(), 'Supplemental refresh participates in revision identity.');
  assert.deepEqual(btc.quote, priorSeries[0].quote, 'Supplemental updates preserve source quote observation.');
  assert.deepEqual(btc.bars, priorSeries[0].bars);
  const wholeFallback = buildChartDataFallback(staged, new Date('2026-07-11T12:00:00Z'));
  assert.equal(wholeFallback.availability.status, 'unavailable', 'A focused two-asset input cannot become a partial full-roster fallback.');
  const snapshots = [];
  await chartData.runChart(['--input', input, '--output', output, '--as-of', now.toISOString(), '--days', '1826', '--delay-ms', '0', '--ticker', 'BTC', '--ticker', 'ETH'], {
    now,
    fetchSeries: async (row) => crypto(row.ticker, { values: 'bad fresh supplement' }),
    fetchJson: async () => { throw new Error('supplement failed'); },
    writeJson: (_path, payload) => snapshots.push(structuredClone(payload))
  });
  assert.ok(snapshots.length >= 3);
  for (const snapshot of snapshots) {
    const savedEth = snapshot.series.find((series) => series.ticker === 'ETH');
    assert.equal(savedEth.realizedPrice.freshness, 'stale', 'Progress snapshots preserve validated prior supplement through a fresh core update.');
    assert.deepEqual(savedEth.realizedPrice.values, priorSeries[1].realizedPrice.values);
  }
  assert.equal(snapshots.at(-1).series.find((series) => series.ticker === 'BTC').realizedPrice.freshness, 'unavailable');
  assert.equal(snapshots.at(-1).availability, undefined, 'Supplemental failure does not mark core price history partial.');
}

async function testAssetAllocationPriceFallback() {
  const now = new Date('2026-12-15T02:00:00Z'); // Monday evening in Chicago
  const history = [
    { date: '2026-11-30', close: 100, adjusted_close: 96 },
    { date: '2026-12-11', close: 110, adjusted_close: 100 },
    { date: '2026-12-14', close: 112, adjusted_close: 112 }
  ];
  const calls = [];
  const options = {
    eodhdApiKey: 'private-test-key',
    finnhubApiKey: '',
    async fetchJson(url) {
      const { hostname, pathname, searchParams } = new URL(url);
      const ticker = pathname.split('/').at(-1).split('.')[0];
      calls.push(hostname === 'eodhd.com' ? pathname : `${hostname.split('.')[0]} ${ticker}`);
      if (pathname === '/api/user') return { apiRequests: 10, dailyRateLimit: 20, apiRequestsDate: '2026-12-15' };
      if (pathname.startsWith('/api/eod/')) {
        assert.equal(searchParams.get('to'), '2026-12-14');
        if (ticker === 'DBC') return history.slice(0, -1);
        if (ticker === 'GLD') throw new Error(url);
        if (ticker === 'VNQ') return history.slice(1);
        if (ticker === 'BOXX') return history.map((bar, i) => i === 1 ? { ...bar, close: null } : bar);
        return history;
      }
      if (pathname === '/api/div/VWO.US') return [{ date: '2026-12-01', value: 1, currency: 'USD' }];
      if (ticker === 'VWO') throw new Error('HTTP 503');
      const payload = yahooDailyPayload(ticker, history.map(({ date }) => ({ time: date, close: 50 })), { last: 999 });
      const chart = payload.chart.result[0];
      chart.indicators.adjclose = [{ adjclose: [49, 50, 50] }];
      if (ticker === 'VTI' || (ticker === 'VEA' && hostname.startsWith('query2'))) return payload;
      if (ticker === 'DBC') chart.timestamp.pop();
      else if (hostname.startsWith('query1')) chart.indicators.quote[0].close[2] = null;
      else chart.indicators.adjclose[0].adjclose[2] = null;
      if (ticker === 'IEF' && hostname.startsWith('query1')) {
        chart.events = { dividends: {
          current: { date: Date.parse('2026-12-01') / 1000, amount: 1 },
          upcoming: { date: Date.parse('2026-12-18') / 1000, amount: 2 },
          future: { date: Date.parse('2027-01-04') / 1000, amount: 3 }
        } };
      }
      return payload;
    }
  };
  const portfolio = await fetchPortfolioRows(options, { now });
  assert.deepEqual(validateAssetAllocationPortfolioPayload(portfolio), []);
  const [vti, vea, vwo, vnq, dbc, gld, ief, boxx] = portfolio.rows;
  assert.equal(vti.priceValue, 50, 'Display the close that produced the changes, ignoring unrelated live metadata.');
  assert.equal(vea.priceSource, 'Yahoo query2');
  assert.deepEqual(calls.filter((call) => /VTI|VEA/.test(call)), ['query1 VTI', 'query1 VEA', 'query2 VEA']);
  assert.equal(calls.filter((call) => call === '/api/user').length, 1);
  assert.deepEqual(calls.filter((call) => call.startsWith('/api/div/')), ['/api/div/VWO.US']);
  assert.equal(vwo.monthDivPerShareValue, 1);
  assert.equal(ief.priceSource, 'EODHD');
  assert.equal(ief.priceDate, '2026-12-14');
  assert.match(ief.priceFailures[0], /query1.*close/);
  assert.match(ief.priceFailures[1], /query2.*adjusted_close/);
  assert.deepEqual([ief.price, ief.dailyPriceChange, ief.mtdPriceChange, ief.dailyTR, ief.mtdTR],
    ['$112.00', '+$2.00', '+$12.00', '+12.00%', '+16.67%']);
  assert.deepEqual([ief.monthDivPerShareValue, ief.upcomingCurrentMonthDividendsValue, ief.futureMonthDividendsValue], [1, 2, 3]);
  for (const row of [vnq, dbc, gld, boxx]) assert.equal(row.availability.status, 'unavailable');
  assert.equal(JSON.stringify(portfolio).includes(options.eodhdApiKey), false);

  calls.length = 0;
  const limited = await fetchPortfolioRows({ ...options, fetchJson: async (url) => {
    if (url.includes('/api/user?')) return { apiRequests: 18, dailyRateLimit: 20, apiRequestsDate: '2026-12-15' };
    return options.fetchJson(url);
  } }, { now });
  assert.equal(calls.filter((call) => call.startsWith('/api/eod/')).length, 1, 'Reserve one MOVE call across concurrent failures.');
  assert.equal(limited.rows[0].priceSource, 'Yahoo query1');

  calls.length = 0;
  const intraday = await fetchPortfolioRows(options, { now: new Date('2026-12-14T18:00:00Z') });
  assert.equal(intraday.rows[0].priceDate, '2026-12-14');
  assert.equal(intraday.rows[6].availability.status, 'unavailable');
  assert.equal(calls.some((call) => call.startsWith('/api/')), false, 'No EOD substitutes during the open session.');
}

async function testAssetAllocationHolidayGap() {
  const calls = [];
  const portfolio = await fetchPortfolioRows({
    finnhubApiKey: 'fixture',
    eodhdApiKey: 'fixture',
    async fetchJson(url) {
      const { hostname, pathname } = new URL(url);
      calls.push(hostname);
      if (hostname === 'finnhub.io') return {
        exchange: 'US', timezone: 'America/New_York',
        data: [{ atDate: '2027-01-01', eventName: 'New Year', tradingHour: '' }]
      };
      const payload = yahooDailyPayload(pathname.split('/').at(-1), [
        { time: '2026-12-30', close: 99 }, { time: '2026-12-31', close: 100 }
      ]);
      payload.chart.result[0].indicators.adjclose = [{ adjclose: [99, 100] }];
      return payload;
    }
  }, { now: new Date('2027-01-04T14:00:00Z') });
  assert.equal(portfolio.availability, undefined);
  assert.equal(portfolio.rows[0].priceDate, '2026-12-31');
  assert.equal(portfolio.rows[0].mtdTRValue, 0);
  assert.equal(calls.filter((host) => host === 'finnhub.io').length, 1);
  assert.equal(calls.filter((host) => host !== 'query1.finance.yahoo.com').length, 1);
}

function testAssetAllocationStagingContracts() {
  const portfolio = {
    compiledAt: '2026-07-10T21:00:00.000Z',
    source: 'Fixture portfolio',
    month: '2026-07',
    rows: assetRows()
  };
  assert.deepEqual(validateAssetAllocationPortfolioPayload(portfolio), []);
  assert.deepEqual(validateAssetAllocationPortfolioPayload(buildAssetAllocationFallback(portfolio, {
    month: '2026-07',
    asOf: '2026-07-10',
    checkedAt: new Date('2026-07-10T22:00:00.000Z')
  })), []);

  const unavailableSummary = buildAssetAllocationSummaryFallback({
    asOf: '2026-07-10',
    portfolioMtdReturnValue: 0.0123,
    status: 'available',
    stale: false
  }, { asOf: '2026-08-01' });
  assert.deepEqual(validateAssetAllocationSummaryPayload(unavailableSummary), []);
  assert.equal(unavailableSummary.status, 'unavailable');
}

function testLocalRefreshReadsOnlyEligibleRows() {
  assert.equal(shouldRefreshChartRow({ ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' }), false);
  assert.equal(shouldRefreshChartRow({ ticker: 'CURVE', sourceSymbol: 'TREASURY:CURVE' }), false);
  assert.equal(shouldRefreshChartRow({ ticker: 'SPX', sourceSymbol: '^GSPC' }), true);

  const dir = makeTemporaryDirectory('dfd-local-refresh-');
  const input = path.join(dir, 'dashboard.html');
  fs.writeFileSync(input, dashboardHtmlForRows([
    { group: 'Equities', name: 'S&P 500', ticker: 'SPX', sourceSymbol: '^GSPC' },
    { group: 'Volatility', name: 'MOVE', ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' },
    { group: 'Rates & Credit', name: 'Treasury Curve', ticker: 'CURVE', sourceSymbol: 'TREASURY:CURVE' },
    { group: 'Crypto', name: 'Bitcoin', ticker: 'BTC', sourceSymbol: 'BTC-USD' }
  ]));
  const expectedLocalRows = chartData.configuredChartRows().filter(shouldRefreshChartRow);
  assert.equal(expectedLocalRows.length, 43);
  assert.deepEqual(localRefreshChartRows(input).map((row) => row.ticker), expectedLocalRows.map((row) => row.ticker));

  fs.writeFileSync(input, fs.readFileSync(input, 'utf8')
    .replace('<script type="application/json" id="dashboard-data">', '<script data-fixture="yes" id="dashboard-data" type="application/json">')
    .replace('<script type="application/json" id="chart-data">', '<script id="chart-data" data-fixture="yes" type="application/json">'));
  assert.deepEqual(chartData.readChartableRows(input), chartData.configuredChartRows());
  assert.deepEqual(localRefreshChartRows(input).map((row) => row.ticker), expectedLocalRows.map((row) => row.ticker));

  const equivalentHtml = fs.readFileSync(input, 'utf8');
  fs.writeFileSync(input, `<div id="dashboard-data">shadow</div>\n${equivalentHtml}`);
  assert.throws(() => chartData.readChartableRows(input), /exactly one active #dashboard-data element; found 2/);
  assert.throws(() => localRefreshChartRows(input), /exactly one active #dashboard-data element; found 2/);

  for (const malformed of ['null', '[]', '5', '{"tape":null}', '{"tape":[]}', '{"tape":{}}', '{"tape":{"rows":null}}']) {
    fs.writeFileSync(input, `<script type="application/json" id="dashboard-data">${malformed}</script>`);
    assert.throws(() => chartData.readChartableRows(input), /must be/);
  }
  fs.writeFileSync(input, '<script type="application/json" id="dashboard-data">{"tape":{"rows":[]}}</script>');
  assert.equal(chartData.readChartableRows(input).length, 45, 'An empty actual Tape observation list still uses durable configured identities.');

  fs.writeFileSync(input, `<div id="chart-data">shadow</div>\n${equivalentHtml}`);
  assert.equal(latestEmbeddedChartDate(input), '', 'A shadowed embedded chart block must fail open without setting a refresh date.');
}

function testLocalRefreshWindowAndOriginPolicy() {
  assert.equal(isAllowedBrowserOrigin('https://sdupuie.github.io'), true);
  assert.equal(isAllowedBrowserOrigin('http://127.0.0.1:3000'), true);
  assert.equal(isAllowedBrowserOrigin('https://example.com'), false);
  assert.equal(isAllowedBrowserOrigin('https://sdupuie.github.io.example.com'), false);

  const dir = makeTemporaryDirectory('dfd-refresh-window-');
  const input = path.join(dir, 'dashboard.html');
  fs.writeFileSync(input, dashboardHtmlForRows([{ group: 'Equities', name: 'S&P 500', ticker: 'SPX', sourceSymbol: '^GSPC' }]));
  const parsed = parseLocalMarketServerArgs(['--input', input, '--days', '5', '--port', '2211']);
  assert.equal(parsed.port, 2211);
  assert.equal(refreshWindow(parsed, new Date('2026-07-20T21:00:00.000Z')).days, 5);
}

async function testBuildMarketRefreshNormalizesAndIsolatesFailures() {
  const dir = makeTemporaryDirectory('dfd-refresh-payload-');
  const input = path.join(dir, 'dashboard.html');
  fs.writeFileSync(input, dashboardHtmlForRows([
    { group: 'Equities', name: 'S&P 500', ticker: 'SPX', sourceSymbol: '^GSPC' },
    { group: 'Equities', name: 'VCR', ticker: 'VCR', sourceSymbol: 'VCR' },
    { group: 'Volatility', name: 'MOVE', ticker: 'MOVE', sourceSymbol: 'MOVE.INDX' }
  ]));

  const originalFetchSeries = chartData.fetchSeries;
  const originalFetchCryptoStats = cryptoStats.fetchCryptoStats;
  try {
    chartData.fetchSeries = async (row) => {
      if (row.ticker === 'VCR') throw new Error('fixture chart failure');
      return chartSeries({
        ticker: row.ticker,
        name: row.name,
        sourceSymbol: row.sourceSymbol,
        bars: [
          { time: '2026-07-09', open: 100.11119, high: 101.22229, low: 99.33339, close: 100.44449, volume: 1000.4 },
          { time: '2026-07-10', open: 100.55559, high: 102.66669, low: 99.77779, close: 101.88889, volume: 1100.6 }
        ]
      });
    };
    cryptoStats.fetchCryptoStats = async () => {
      throw new Error('fixture crypto failure');
    };

    const payload = await buildMarketRefresh({
      input,
      days: 5,
      concurrency: 2,
      sourceTimeoutMs: 1000
    });

    assert.deepEqual(payload.series.map((series) => series.ticker),
      chartData.configuredChartRows().filter(shouldRefreshChartRow).filter((row) => row.ticker !== 'VCR').map((row) => row.ticker));
    assert.equal(payload.series[0].bars[0].open, 100.1112);
    assert.equal(payload.series[0].bars[1].volume, 1101);
    assert.equal(payload.sections.chart.ok, true);
    assert.equal(payload.sections.cryptoStats.ok, false);
    assert.equal(payload.partial, true);
    assert.match(payload.errors.map((error) => error.message).join('\n'), /fixture chart failure/);
    assert.match(payload.errors.map((error) => error.message).join('\n'), /fixture crypto failure/);

    cryptoStats.fetchCryptoStats = async () => ({
      fetchedAt: '2026-07-10T21:05:00.000Z',
      stats: [
        { sym: 'F&G', availability: { status: 'carried_forward' } },
        { sym: 'ALTSEASON', price: '76' },
        { sym: 'TOTAL', price: '1.10T' }
      ],
      dominance: { btc: '54.00%', eth: '11.00%', others: '35.00%' },
      availability: { failures: [{ provider: 'fearGreed', message: 'fixture provider failure' }] }
    });
    const partialCrypto = await buildMarketRefresh({ input, days: 5, concurrency: 2, sourceTimeoutMs: 1000 });
    assert.deepEqual(partialCrypto.cryptoStats.stats.map((row) => row.sym), ['ALTSEASON', 'TOTAL']);
    assert.equal(partialCrypto.cryptoStats.dominance.btc, '54.00%');
    assert.equal(partialCrypto.sections.cryptoStats.ok, true);
    assert.equal(partialCrypto.partial, true);
    assert.deepEqual(partialCrypto.errors.filter((error) => error.provider).map((error) => error.provider), ['fearGreed']);

    cryptoStats.fetchCryptoStats = async () => ({
      fetchedAt: '2026-07-10T21:05:00.000Z',
      stats: [{ sym: 'F&G', price: '50' }, { sym: 'ALTSEASON', price: '76' }, { sym: 'TOTAL', availability: { status: 'unavailable' } }],
      dominance: { availability: { status: 'unavailable' } },
      availability: { failures: [{ provider: 'totalMarketCap', message: 'fixture CoinGecko failure' }] }
    });
    const failedTotal = await buildMarketRefresh({ input, days: 5, concurrency: 2, sourceTimeoutMs: 1000 });
    assert.deepEqual(failedTotal.cryptoStats.stats.map((row) => row.sym), ['F&G', 'ALTSEASON']);
    assert.equal(failedTotal.cryptoStats.dominance, null);
    assert.equal(failedTotal.sections.cryptoStats.ok, true);

    cryptoStats.fetchCryptoStats = async () => ({
      fetchedAt: '2026-07-10T21:05:00.000Z',
      stats: ['F&G', 'ALTSEASON', 'TOTAL'].map((sym) => ({ sym, availability: { status: 'unavailable' } })),
      dominance: { availability: { status: 'unavailable' } },
      availability: { failures: [{ provider: 'fearGreed', message: 'fixture failure' }] }
    });
    const allFailed = await buildMarketRefresh({ input, days: 5, concurrency: 2, sourceTimeoutMs: 1000 });
    assert.deepEqual(allFailed.cryptoStats.stats, []);
    assert.equal(allFailed.cryptoStats.dominance, null);
    assert.equal(allFailed.sections.cryptoStats.ok, false);
  } finally {
    chartData.fetchSeries = originalFetchSeries;
    cryptoStats.fetchCryptoStats = originalFetchCryptoStats;
  }
}

async function main() {
  try {
    await testFuturesContractResolutionAndFallback();
    await testIndexFuturesQuoteOnly();
    await testStaleFuturesContractCannotRetainPriority();
    await testPremarketFuturesUsesOneExplicitContract();
    testPriorFuturesContractIdentity();
    testChartSeriesOwnsDerivedQuoteRows();
    testQuoteMetadataContractAndProviderTimestamps();
    testCommodityContractQuoteSelection();
    await testCommodityCandidateValidationAndFallback();
    await testCommodityQuoteOnly();
    testChartStagingFallbackAndIsolation();
    await testCurrentMarketFailuresStayIsolated();
    await testYahooRetriesHonorExplicitTransientFailures();
    await testCryptoProviderTransitions();
    testCompactChartBarsStayTupleEncoded();
    await testRealizedPriceSourceAndFallbackIsolation();
    await testRealizedPriceRevisionAndCoreFallback();
    await testAssetAllocationPriceFallback();
    await testAssetAllocationHolidayGap();
    testAssetAllocationStagingContracts();
    testLocalRefreshReadsOnlyEligibleRows();
    testLocalRefreshWindowAndOriginPolicy();
    await testBuildMarketRefreshNormalizesAndIsolatesFailures();
    process.stdout.write('Market data tests passed.\n');
  } finally {
    cleanupTemporaryDirectories();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
