#!/usr/bin/env node

const assert = require('assert/strict');
const fs = require('fs');
const https = require('https');
const Module = require('module');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');
const {
  EARNINGS_WEEK_SCHEMA_VERSION,
  actualsObservedAtForRow,
  attachReactions,
  buildEarningsNarrativeSidecar,
  buildEarningsPreparationFallback,
  clearEarningsNarrative,
  computeEarningsSourceStatus,
  computeEarningsWeekCounts,
  earningsRowKey,
  emptyEarningsApiUsage,
  isDisplayEligibleEarningsRow,
  metricResult,
  mergeUnchangedEarningsNarrative,
  narrativeEditorialComplete,
  reportWindowArrived,
  resetRepeatedEarningsNarrativeForEditorial,
  resolveEmptyEarningsWeek,
} = require('./earnings_week_contract');
const { addDays, displayDatesForRange } = require('./calendar_contract');
const {
  attachEarningsApiCompanyAuditToSecondaryRecoveryCandidates,
  alphaVantageCalendarFromResponse,
  buildEarningsApiRows,
  buildSecondaryRecoveryCandidates,
  buildZacksRows,
  buildRows,
  calendarVerificationDates,
  earningsApiUsageForBuild,
  ensureFinnhubPrimaryUsable,
  fetchEarningsApiCalendar,
  filterZacksRowsByFinnhubUsListings,
  finnhubUsSymbolsFromResponse,
  finnhubCalendarFromResponse,
  fetchYahooBarsForRows,
  fetchZacksCalendar,
  fetchZacksEventTable,
  parseZacksTable,
  earningsWeekZacksBrowserRuntimeFailureMode,
  earningsWeekUsedBackupAfterZacksBrowserFailure,
  resolveProviderDateConflicts,
  resolvePlaywrightModule,
  zacksBrowserRuntimeFailureKind,
  zacksGateIndicatesBrowserRuntimeFailure,
  verifyEarningsApiRecoveryRows,
  verifyFinnhubScheduleRows,
  zacksGate
} = require('./earnings_week_build');
const {
  applyEarningsNarrative,
  collectRefreshData,
  earningsCalendarFailedAttemptNeedsRetry,
  earningsCalendarNeedsBuild,
  repairRecoveredEarningsSourceAudit,
  refreshEarningsResults,
  refreshTargetRows,
  validateEarningsWeekPayload
} = require('./earnings_week');
const { applyEarningsWeek, isEmptyEarningsRecoveryWeek } = require('./run_daily_update');
const {
  buildEarningsGuidanceEvidenceIndex,
  chooseEarningsFiling,
  chooseExhibitDocuments,
  guidanceSignalsFromText,
  writeEarningsGuidanceEvidence
} = require('./earnings_week_guidance');
const root = path.resolve(__dirname, '..');

function loadWithPrivateExports(filename, names) {
  const sourceText = fs.readFileSync(filename, 'utf8').replace(
    'module.exports = {',
    `module.exports = { ${names.join(', ')},`
  );
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(sourceText, filename);
  return loaded.exports;
}

function profile(symbol, marketCap = 50000000000) {
  return {
    symbol,
    ok: true,
    status: 200,
    responseMs: 1,
    name: `${symbol} Corp`,
    ticker: symbol,
    exchange: 'NASDAQ NMS - GLOBAL MARKET',
    country: 'US',
    currency: 'USD',
    marketCap,
    marketCapMillions: marketCap / 1000000,
    shareOutstanding: 100,
    industry: 'Technology',
    error: ''
  };
}

function usListing(symbol, overrides = {}) {
  return {
    market: 'US',
    symbol,
    displaySymbol: symbol,
    mic: 'XNGS',
    type: 'Common Stock',
    currency: 'USD',
    figi: `FIGI-${symbol}`,
    shareClassFIGI: `SHARE-${symbol}`,
    ...overrides
  };
}

function finnhubRow(symbol, overrides = {}) {
  return {
    symbol,
    reportDate: '2026-01-06',
    reportTiming: 'amc',
    fiscalQuarter: 4,
    fiscalYear: 2025,
    eps: {
      estimate: 1,
      actual: 1.25
    },
    revenue: {
      estimate: 1000000000,
      actual: 1100000000
    },
    ...overrides
  };
}

function earningsApiRow(symbol, overrides = {}) {
  return {
    symbol,
    company: `${symbol} Corp`,
    reportDate: '2026-01-06',
    reportTiming: 'amc',
    eps: {
      estimate: 1,
      actual: 1.1
    },
    revenue: {
      estimate: 1000000000,
      actual: 1200000000
    },
    source: {
      provider: 'earningsapi',
      bucket: 'after',
      row: {}
    },
    ...overrides
  };
}

function alphaVantageRow(symbol, overrides = {}) {
  return {
    symbol,
    company: `${symbol} Corp`,
    reportDate: '2026-01-06',
    reportTiming: 'unknown',
    fiscalQuarterEnding: '2025-12-31',
    fiscalQuarter: 4,
    fiscalYear: 2025,
    eps: {
      estimate: 1,
      actual: null
    },
    revenue: {
      estimate: null,
      actual: null
    },
    source: {
      provider: 'alpha_vantage',
      row: {
        symbol,
        name: `${symbol} Corp`,
        reportDate: '2026-01-06',
        fiscalDateEnding: '2025-12-31',
        estimate: '1',
        currency: 'USD'
      }
    },
    ...overrides
  };
}

function assertThrowsLike(fn, pattern, label) {
  assert.throws(fn, pattern, label);
}

function validateWeekPayload(payload) {
  const errors = validateEarningsWeekPayload(payload);
  if (errors.length) throw new Error(errors.join(' '));
}

function embeddedWeekFixture() {
  // Keep Earnings contract tests independent of the mutable published artifact.
  return deterministicVerifiedWeekFixture();
}

function deterministicVerifiedWeekFixture() {
  // Keep one fully synthetic validator fixture available so this contract test
  // does not depend on whatever live/generated week artifact happens to exist.
  const stagedRows = buildRows([finnhubRow('VERIFY')], [profile('VERIFY')], { usListings: [usListing('VERIFY')] });
  stagedRows[0].sourceAudit.scheduleVerification = {
    status: 'corroborated',
    primaryDate: stagedRows[0].reportDate,
    secondaryDates: [stagedRows[0].reportDate],
    official: null
  };
  const rows = attachReactions(
    stagedRows,
    [{
      symbol: 'VERIFY',
      ok: true,
      status: 200,
      responseMs: 1,
      error: '',
      bars: [{
        date: '2026-01-06',
        close: 100
      }, {
        date: '2026-01-07',
        close: 105
      }]
    }],
    { asOf: '2026-01-07T22:00:00.000Z' }
  );
  rows[0].outcome.interpretation = 'Margin expansion and pricing discipline supported the earnings read.';
  rows[0].outcome.guide = 'FY26 reaffirmed.';
  rows[0].reaction.note = 'Margin expansion and updated guidance supported the post-report read.';

  return {
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: '2026-01-07T22:00:00.000Z',
    range: {
      from: '2026-01-05',
      to: '2026-01-09'
    },
    rows,
    secondaryRecoveryCandidates: [],
    summary: {
      counts: computeEarningsWeekCounts(rows),
      fetches: {}
    },
    narrativeApply: {
      generatedAt: '2026-01-07T22:05:00.000Z',
      narrativeArtifact: 'generated/earnings_narrative.json',
      applied: [{
        symbol: 'VERIFY',
        reportDate: '2026-01-06'
      }]
    }
  };
}

function publishedCanonicalWeekFixture() {
  const week = deterministicVerifiedWeekFixture();
  for (const row of week.rows) delete row.sourceAudit;
  delete week.secondaryRecoveryCandidates;
  delete week.narrativeApply;
  week.summary = { counts: computeEarningsWeekCounts(week.rows) };
  assert.deepEqual(validateEarningsWeekPayload(week, { mode: 'published' }), []);
  return week;
}

function testFinnhubPrimaryAcceptance() {
  assertThrowsLike(
    () => ensureFinnhubPrimaryUsable({ ok: false, rows: [], error: 'HTTP 500' }),
    /Finnhub primary calendar is unavailable/,
    'Finnhub transport failure must remain distinguishable from a valid empty calendar.'
  );
  assert.doesNotThrow(
    () => ensureFinnhubPrimaryUsable({ ok: true, rows: [] }),
    'A structurally valid empty calendar must not fail based on row count.'
  );
  assert.doesNotThrow(
    () => ensureFinnhubPrimaryUsable({
      ok: true,
      rows: [finnhubRow('ONE'), finnhubRow('TWO')]
    }),
    'A sparse but structurally valid calendar must not fail based on a heuristic floor.'
  );
  const args = { displayDates: ['2026-01-06'] };
  const empty = finnhubCalendarFromResponse({
    ok: true,
    status: 200,
    ms: 1,
    data: { earningsCalendar: [] }
  }, args);
  assert.equal(empty.ok, true);
  assert.equal(empty.rowCount, 0);
  const missingCalendar = finnhubCalendarFromResponse({
    ok: true,
    status: 200,
    ms: 1,
    data: { error: 'provider returned no calendar field' }
  }, args);
  assert.equal(missingCalendar.ok, false);
  assert.match(missingCalendar.error, /missing earningsCalendar/);
}

function testMetricComparisonsUseDisplayedPrecision() {
  assert.equal(metricResult(0.33, 0.3329, 'eps'), 'met');
  assert.equal(metricResult(0.34, 0.3329, 'eps'), 'beat');
  assert.equal(metricResult(0.32, 0.3329, 'eps'), 'miss');
  assert.equal(metricResult(2384900000, 2384545147, 'revenue'), 'met');
  assert.equal(metricResult(2390000000, 2384545147, 'revenue'), 'beat');
  assert.equal(metricResult(2370000000, 2384545147, 'revenue'), 'miss');

  const [row] = buildRows([finnhubRow('ROUND', {
    eps: { estimate: 0.3329, actual: 0.33 },
    revenue: { estimate: 2384545147, actual: 2384900000 }
  })], [profile('ROUND')], { usListings: [usListing('ROUND')] });
  assert.equal(row.eps.result, 'met');
  assert.equal(row.revenue.result, 'met');
  assert.equal(row.outcome.overall, 'met');
}

function testActualObservationRule() {
  const metrics = { eps: { actual: 0 }, revenue: { actual: null } };
  const prior = { eps: { actual: 0 }, revenue: { actual: null }, actualsObservedAt: '2026-01-06T15:00:00.000Z' };
  assert.equal(actualsObservedAtForRow(metrics, prior, '2026-01-07T15:00:00.000Z'), prior.actualsObservedAt);
  assert.equal(actualsObservedAtForRow(metrics, null, '2026-01-07T15:00:00.000Z'), '2026-01-07T15:00:00.000Z');
  assert.equal(actualsObservedAtForRow(metrics, null, 'not-a-time'), undefined);
  assert.equal(actualsObservedAtForRow({ eps: { actual: null }, revenue: { actual: null } }, prior, '2026-01-07T15:00:00.000Z'), undefined);
  const [built] = buildRows([finnhubRow('OBSERVED')], [profile('OBSERVED')], {
    usListings: [usListing('OBSERVED')],
    observedAt: '2026-01-07T15:00:00.000Z'
  });
  assert.equal(built.actualsObservedAt, '2026-01-07T15:00:00.000Z');
}

function testUsListingEligibilityUsesExactDirectorySymbol() {
  const directory = finnhubUsSymbolsFromResponse({
    ok: true,
    status: 200,
    ms: 4,
    data: [{
      symbol: 'ADR',
      displaySymbol: 'ADR',
      mic: 'XNGS',
      type: 'ADR',
      currency: 'USD',
      figi: 'ADR-FIGI'
    }, {
      symbol: 'OTCADR',
      displaySymbol: 'OTCADR',
      mic: 'OTCM',
      type: 'ADR',
      currency: 'USD'
    }]
  });
  assert.equal(directory.ok, true);
  const adrListing = directory.listings.find((listing) => listing.symbol === 'ADR');
  const foreignProfile = {
    ...profile('ADR', 500000000000),
    ticker: 'ADR.AS',
    exchange: 'NYSE EURONEXT - EURONEXT AMSTERDAM',
    country: 'NL'
  };
  const [row] = buildRows([finnhubRow('ADR')], [foreignProfile], { usListings: directory.listings });
  assert.equal(row.symbol, 'ADR');
  assert.equal(row.sourceAudit.finnhubProfile.ticker, 'ADR.AS');
  assert.deepEqual(row.sourceAudit.finnhubUsListing, adrListing);
  assert.equal(isDisplayEligibleEarningsRow(row), true, 'Exact U.S. listing evidence must outrank issuer domicile and the profile primary ticker.');

  const candidates = buildSecondaryRecoveryCandidates(
    [],
    [{ date: '2026-01-06', rows: [alphaVantageRow('ADR')] }],
    [foreignProfile],
    directory.listings
  );
  assert.deepEqual(candidates.map((task) => task.symbol), ['ADR']);
  assert.deepEqual(candidates[0].sourceAudit.finnhubUsListing, adrListing);

  const [foreignOnly] = buildRows([finnhubRow('FOREIGN')], [{
    ...profile('FOREIGN'),
    ticker: 'FOREIGN.L',
    exchange: 'LONDON STOCK EXCHANGE',
    country: 'GB'
  }], { usListings: directory.listings });
  assert.equal(isDisplayEligibleEarningsRow(foreignOnly), false, 'A foreign profile without an exact U.S. directory match must stay hidden.');

  const [otc] = buildRows([finnhubRow('OTCADR')], [profile('OTCADR')], { usListings: directory.listings });
  assert.equal(isDisplayEligibleEarningsRow(otc), false, 'An exact OTC directory match must remain ineligible.');

  const [smallCap] = buildRows([finnhubRow('SMALL')], [profile('SMALL', 24999999999)], { usListings: [usListing('SMALL')] });
  assert.equal(isDisplayEligibleEarningsRow(smallCap), false, 'A sub-$25B market-cap row must remain ineligible.');
  assert.equal(verifyFinnhubScheduleRows([smallCap], [], {
    from: '2026-01-05',
    to: '2026-01-09'
  }).rows.length, 0, 'Prepare must not admit primary rows that can never display.');
  assert.equal(verifyEarningsApiRecoveryRows([smallCap], {
    from: '2026-01-05',
    to: '2026-01-09'
  }).rows.length, 0, 'Prepare must not admit recovered rows that can never display.');

  const receiptBound = deterministicVerifiedWeekFixture();
  receiptBound.summary.fetches.finnhubUsSymbols = { ok: true, status: 200, rows: 2, cacheHit: false, error: '' };
  delete receiptBound.rows[0].sourceAudit.finnhubUsListing;
  assert.deepEqual(validateEarningsWeekPayload(receiptBound), []);
}

function testPrimaryScheduleVerification() {
  const range = { from: '2026-01-05', to: '2026-01-09' };
  const baseRows = (symbol) => buildRows(
    [finnhubRow(symbol, { reportDate: '2026-01-06' })],
    [profile(symbol)],
    { usListings: [usListing(symbol)] }
  );
  const matching = verifyFinnhubScheduleRows(baseRows('MATCH'), [{
    date: '2026-01-06', rows: [earningsApiRow('MATCH', { reportDate: '2026-01-06' })]
  }], range);
  assert.equal(matching.rows[0].sourceAudit.scheduleVerification.status, 'corroborated');

  for (const [symbol, secondaryRows] of [
    ['OUTSIDE', [{ date: '2026-01-30', rows: [earningsApiRow('OUTSIDE', { reportDate: '2026-01-30' })] }]],
    ['INWEEK', [{ date: '2026-01-08', rows: [earningsApiRow('INWEEK', { reportDate: '2026-01-08' })] }]],
    ['SINGLE', []],
    ['OUTAGE', [{ date: '2026-01-05', ok: false, status: 429, rows: [] }]]
  ]) {
    const result = verifyFinnhubScheduleRows(baseRows(symbol), secondaryRows, range);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].sourceAudit.scheduleVerification.status, 'primary_only');
    assert.equal(result.rows[0].sourceStatus, 'partial');
  }

  const verificationDates = calendarVerificationDates({ from: range.from, to: range.to });
  assert.equal(verificationDates[0], addDays(range.from, -7));
  assert.equal(verificationDates.at(-1), addDays(range.to, 14));

  const recovery = verifyEarningsApiRecoveryRows([{
    symbol: 'RECOVERY',
    company: 'Recovery Corp',
    country: 'US',
    exchange: 'NASDAQ NMS - GLOBAL MARKET',
    marketCap: 30000000000,
    reportDate: '2026-01-06',
    sourceAudit: { selectedSources: { slate: 'alphaVantageCalendar' } }
  }], range);
  assert.equal(recovery.rows[0].sourceAudit.scheduleVerification.status, 'secondary_only');

  const mismatchedCompanyRows = buildEarningsApiRows([{
    symbol: 'MISSING',
    company: 'Missing Company Row Corp',
    reportDate: '2026-01-06',
    sourceAudit: {
      finnhubProfile: profile('MISSING'),
      alphaVantageCalendar: alphaVantageRow('MISSING')
    }
  }], [{
    symbol: 'MISSING',
    ok: true,
    status: 200,
    rows: [earningsApiRow('MISSING', { reportDate: '2026-01-08' })]
  }]);
  assert.equal(mismatchedCompanyRows.length, 0);
}

function testProviderScheduleRetryAndPreparationFallbacks() {
  const canonical = deterministicVerifiedWeekFixture();
  const retryWeek = structuredClone(canonical);
  retryWeek.generatedAt = '2026-01-05T12:00:00.000Z';
  retryWeek.rows[0].sourceAudit.scheduleVerification = {
    status: 'primary_only',
    primaryDate: retryWeek.rows[0].reportDate,
    secondaryDates: [],
    official: null
  };
  retryWeek.summary.fetches = {
    secondaryCalendar: {
      provider: 'alpha_vantage',
      requests: 1,
      ok: 1,
      skipped: 0,
      rows: 400,
      errors: []
    }
  };
  const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-schedule-retry-'));
  try {
    const retryPath = path.join(retryDir, 'retry-week.json');
    fs.writeFileSync(retryPath, JSON.stringify(retryWeek));
    assert.equal(earningsCalendarNeedsBuild(retryWeek.range, retryPath, new Date('2026-01-06T12:00:00.000Z')), false, 'A successful rollover scan must not repeat solely because primary-only rows remain.');

    retryWeek.summary.fetches.secondaryCalendar.rows = 0;
    fs.writeFileSync(retryPath, JSON.stringify(retryWeek));
    assert.equal(earningsCalendarNeedsBuild(retryWeek.range, retryPath, new Date('2026-01-06T12:00:00.000Z')), true, 'A rollover scan that returned no rows may retry on the next Central-time day.');
    assert.equal(earningsCalendarFailedAttemptNeedsRetry(retryWeek.range, retryPath, new Date('2026-01-06T12:00:00.000Z')), true);

    retryWeek.summary.fetches.secondaryCalendar = {
      provider: 'alpha_vantage',
      requests: 1,
      ok: 0,
      skipped: 0,
      rows: 0,
      errors: [{ date: '2026-01-05', status: 429, error: 'HTTP 429' }]
    };
    fs.writeFileSync(retryPath, JSON.stringify(retryWeek));
    assert.equal(earningsCalendarNeedsBuild(retryWeek.range, retryPath, new Date('2026-01-05T23:00:00.000Z')), false, 'Do not repeat a failed metered scan during the same Central-time day.');
    assert.equal(earningsCalendarFailedAttemptNeedsRetry(retryWeek.range, retryPath, new Date('2026-01-05T23:00:00.000Z')), false);
    assert.equal(earningsCalendarNeedsBuild(retryWeek.range, retryPath, new Date('2026-01-06T12:00:00.000Z')), true, 'A failed rollover scan may retry on the next Central-time day.');
  } finally {
    fs.rmSync(retryDir, { recursive: true, force: true });
  }

  const scheduledRows = buildRows([
    finnhubRow('SCHEDULED', {
      reportDate: '2026-01-08',
      reportTiming: 'bmo',
      eps: { estimate: 1, actual: null },
      revenue: { estimate: 1000000000, actual: null }
    })
  ], [profile('SCHEDULED')], { usListings: [usListing('SCHEDULED')] });
  scheduledRows[0].sourceAudit.scheduleVerification = {
    status: 'corroborated',
    primaryDate: scheduledRows[0].reportDate,
    secondaryDates: [scheduledRows[0].reportDate],
    official: null
  };
  const scheduledCanonicalRows = attachReactions(scheduledRows, [], {
    asOf: canonical.generatedAt
  });
  assert.equal(scheduledCanonicalRows[0].lifecycle, 'scheduled');
  scheduledCanonicalRows[0].outcome.interpretation = 'Consensus estimates remain the key setup before the scheduled report.';
  scheduledCanonicalRows[0].outcome.guide = 'No company guidance update available yet.';
  canonical.rows.push(scheduledCanonicalRows[0]);
  canonical.narrativeApply.applied.push({
    symbol: 'SCHEDULED',
    reportDate: '2026-01-08'
  });
  canonical.summary.counts = computeEarningsWeekCounts(canonical.rows);

  const carriedCheckedAt = '2026-01-08T13:00:00.000Z';
  const compactCanonical = publishedCanonicalWeekFixture();
  const compactScheduled = structuredClone(scheduledCanonicalRows[0]);
  delete compactScheduled.sourceAudit;
  compactCanonical.rows.push(compactScheduled);
  compactCanonical.summary.counts = computeEarningsWeekCounts(compactCanonical.rows);
  const carried = buildEarningsPreparationFallback(compactCanonical, compactCanonical.range, {
    checkedAt: carriedCheckedAt
  });
  assert.equal(carried.mode, 'carried_forward');
  assert.equal(carried.week.rows.length, compactCanonical.rows.length);
  assert.equal(carried.week.generatedAt, carriedCheckedAt);
  assert.equal(carried.week.availability.status, 'carried_forward');
  assert.equal(carried.week.rows.find((row) => row.symbol === 'SCHEDULED').lifecycle, 'awaiting_actual');
  assert.deepEqual(validateEarningsWeekPayload(carried.week, { mode: 'published' }), []);

  const malformedPrior = structuredClone(compactCanonical);
  malformedPrior.summary.counts.total += 1;
  const rejectedPrior = buildEarningsPreparationFallback(malformedPrior, compactCanonical.range, {
    checkedAt: carriedCheckedAt
  });
  assert.equal(rejectedPrior.mode, 'unavailable', 'Published-invalid compact prior data must not be carried forward.');

  const wrongRange = { ...compactCanonical, range: { from: '2026-01-09', to: '2026-01-15' } };
  const unavailablePrior = { ...compactCanonical, availability: { status: 'unavailable' } };
  const malformedContainer = { ...compactCanonical, rows: null };
  for (const prior of [null, undefined, false, [], {}, wrongRange, unavailablePrior, malformedContainer]) {
    assert.equal(buildEarningsPreparationFallback(prior, compactCanonical.range, {
      checkedAt: carriedCheckedAt
    }).mode, 'unavailable', 'Absent, wrong-type, wrong-range, unavailable, and malformed prior states must fail open to unavailable.');
  }

  const unavailable = buildEarningsPreparationFallback(compactCanonical, {
    from: '2026-01-09',
    to: '2026-01-15'
  }, { checkedAt: '2026-01-09T22:00:00.000Z' });
  assert.equal(unavailable.mode, 'unavailable');
  assert.equal(unavailable.week.rows.length, 0);
  assert.equal(unavailable.week.availability.status, 'unavailable');
  validateWeekPayload(unavailable.week);
}

function testEmptyEarningsPublicationRecovery() {
  const prior = publishedCanonicalWeekFixture();
  const source = { ...prior, rows: [prior.rows[0]] };
  const empty = {
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: source.generatedAt,
    range: source.range,
    rows: [],
    summary: { counts: computeEarningsWeekCounts([]) }
  };
  const checkedAt = '2026-01-08T13:00:00.000Z';
  const resolve = (incoming, previous, options = {}) => resolveEmptyEarningsWeek(incoming, empty, previous, {
    checkedAt,
    ...options
  });

  const carried = resolve(source, prior);
  assert.equal(carried.availability.status, 'carried_forward');
  assert.equal(carried.availability.reason, 'empty_earnings_recovery');
  assert.deepEqual(carried.range, source.range);
  assert.equal(carried.rows.length, prior.rows.length);
  assert.equal(carried.generatedAt, checkedAt);
  assert.deepEqual(validateEarningsWeekPayload(carried, { mode: 'published' }), []);
  assert.deepEqual(validateEarningsWeekPayload(prior, { mode: 'published' }), [], 'Recovery must not mutate the canonical input.');

  const unavailablePrior = { ...prior, availability: { status: 'unavailable' } };
  const invalidPrior = structuredClone(prior);
  invalidPrior.rows[0].symbol = 'bad';
  const otherRange = { ...prior, range: { from: '2026-01-09', to: '2026-01-15' } };
  for (const previous of [null, undefined, false, [], {}, { ...prior, rows: [] }, unavailablePrior, invalidPrior, otherRange]) {
    const result = resolve(source, previous);
    assert.equal(result.availability.status, 'unavailable');
    assert.equal(result.availability.reason, 'empty_earnings_recovery');
    assert.deepEqual(result.range, source.range);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(validateEarningsWeekPayload(result, { mode: 'published' }), []);
  }

  const stalePrior = { ...prior, generatedAt: '2026-01-05T12:00:00.000Z' };
  const carriedPrior = { ...prior, availability: { status: 'carried_forward', reason: 'earnings_preparation_failed', checkedAt } };
  for (const previous of [stalePrior, carriedPrior]) {
    assert.equal(resolve(source, previous).availability.status, 'carried_forward');
  }

  const emptySource = { ...source, rows: [] };
  assert.equal(resolve(emptySource, prior), empty, 'A valid empty week remains empty without contradictory row evidence.');
  const legitimateEmptyApply = { earnings: { week: structuredClone(empty) } };
  applyEarningsWeek(legitimateEmptyApply, structuredClone(empty), {
    requireNarrative: false,
    checkedAt,
    previousWeek: prior
  });
  assert.deepEqual(legitimateEmptyApply.earnings.week.rows, [], 'A legitimate empty week remains empty through Apply without sidecar evidence.');
  assert.equal(legitimateEmptyApply.earnings.week.availability, undefined);
  const sidecar = { sourceRange: source.range, sourceGeneratedAt: 'older-artifact', rows: [{ symbol: 'VERIFY' }] };
  assert.equal(resolve(emptySource, prior, { narrativeEvidence: sidecar }).availability.status, 'carried_forward');
  assert.equal(resolve(emptySource, null, { narrativeEvidence: sidecar }).availability.status, 'unavailable');
  assert.equal(resolve(emptySource, prior, { narrativeEvidence: { ...sidecar, sourceRange: otherRange.range } }), empty);
  assert.equal(resolve(emptySource, prior, { narrativeEvidence: { ...sidecar, rows: null } }), empty);

  const filteredSource = deterministicVerifiedWeekFixture();
  filteredSource.rows[0].marketCap = 1;
  const sameRangeData = { earnings: { week: structuredClone(prior) } };
  applyEarningsWeek(sameRangeData, filteredSource, { requireNarrative: false, checkedAt });
  assert.equal(sameRangeData.earnings.week.rows.length, 1);
  assert.equal(isEmptyEarningsRecoveryWeek(sameRangeData.earnings.week), true);

  const nextRangeData = { earnings: { week: structuredClone(otherRange) } };
  applyEarningsWeek(nextRangeData, filteredSource, { requireNarrative: false, checkedAt });
  assert.deepEqual(nextRangeData.earnings.week.range, filteredSource.range);
  assert.equal(nextRangeData.earnings.week.availability.status, 'unavailable');
  assert.equal(isEmptyEarningsRecoveryWeek(nextRangeData.earnings.week), true);

  const narrativePath = path.resolve(root, 'generated/earnings_narrative.json');
  const originalExistsSync = fs.existsSync;
  const originalReadFileSync = fs.readFileSync;
  try {
    fs.existsSync = (filePath) => path.resolve(String(filePath)) === narrativePath || originalExistsSync(filePath);
    fs.readFileSync = (filePath, ...args) => path.resolve(String(filePath)) === narrativePath
      ? JSON.stringify({ sourceRange: otherRange.range, sourceGeneratedAt: 'older-artifact', rows: [{ symbol: 'VERIFY' }] })
      : originalReadFileSync(filePath, ...args);
    const sidecarData = { earnings: { week: structuredClone(prior) } };
    applyEarningsWeek(sidecarData, { ...empty, rows: [] }, {
      requireNarrative: false,
      checkedAt,
      useSidecarEvidence: true
    });
    assert.equal(sidecarData.earnings.week.rows.length, 0, 'A mismatched sidecar must not rescue an empty Apply result.');
    assert.equal(sidecarData.earnings.week.availability, undefined);
  } finally {
    fs.existsSync = originalExistsSync;
    fs.readFileSync = originalReadFileSync;
  }
}

async function testEarningsApiCalendarStopsAfterQuotaResponse() {
  const requested = [];
  const dates = displayDatesForRange('2026-01-05', '2026-01-09');
  const days = await fetchEarningsApiCalendar({}, 'fixture-token', emptyEarningsApiUsage(), dates, async (date) => {
    requested.push(date);
    return { date, ok: false, skipped: false, status: 429, rowCount: 0, rows: [], error: 'HTTP 429' };
  });
  assert.deepEqual(requested, [dates[0]]);
  assert.equal(days.length, 1);
}

function testAlphaVantageCalendarBackupFlow() {
  const dates = ['2026-01-06', '2026-01-07'];
  const args = { from: '2026-01-05', to: '2026-01-09', displayDates: displayDatesForRange('2026-01-05', '2026-01-09') };
  const days = alphaVantageCalendarFromResponse({
    ok: true,
    status: 200,
    ms: 12,
    body: [
      'symbol,name,reportDate,fiscalDateEnding,estimate,currency,timeOfDay',
      'RECOVERAV,"Recover, Alpha Inc",2026-01-06,2025-12-31,1.23,USD,post-market',
      'TIMEFALL,Timing Fallback Inc,2026-01-06,2025-12-31,0.50,USD,post-market',
      'OUTSIDE,Outside Corp,2026-02-01,2025-12-31,0.10,USD,'
    ].join('\n')
  }, args, dates);
  assert.equal(days.length, 2);
  assert.equal(days[0].ok, true);
  assert.equal(days[0].rowCount, 2);
  const parsedRow = days[0].rows.find((row) => row.symbol === 'RECOVERAV');
  assert.equal(parsedRow.company, 'Recover, Alpha Inc');
  assert.equal(parsedRow.reportTiming, 'amc');
  assert.equal(parsedRow.fiscalQuarter, 4);
  assert.equal(parsedRow.fiscalYear, 2025);
  assert.equal(parsedRow.eps.estimate, 1.23);

  const recoveryCandidates = buildSecondaryRecoveryCandidates(
    [finnhubRow('ANCHOR')],
    days,
    [profile('ANCHOR'), profile('RECOVERAV'), profile('TIMEFALL')],
    [usListing('ANCHOR'), usListing('RECOVERAV'), usListing('TIMEFALL')]
  );
  const recovery = recoveryCandidates.find((task) => task.symbol === 'RECOVERAV');
  assert.ok(recovery, 'Alpha-only display candidates should be queued for EarningsAPI company recovery.');
  assert.equal(recovery.sourceAudit.alphaVantageCalendar.company, 'Recover, Alpha Inc');
  assert.equal(recovery.trigger, 'missing_from_finnhub_but_present_in_alphaVantageCalendar');

  const resolution = resolveProviderDateConflicts(
    [finnhubRow('TIMEFALL', { reportTiming: 'unknown' })],
    days
  );
  const builtRows = buildRows(resolution.finnhubRows, [profile('TIMEFALL')], {
    secondaryCalendarDays: resolution.secondaryCalendarDays,
    usListings: [usListing('TIMEFALL')]
  });
  assert.equal(builtRows[0].reportTiming, 'amc');
  assert.equal(builtRows[0].sourceAudit.selectedSources.slate, 'finnhub');
  assert.equal(builtRows[0].sourceAudit.selectedSources.timing, 'alphaVantageCalendar');
  assert.equal(builtRows[0].sourceAudit.alphaVantageCalendar.reportTiming, 'amc');
}

function testSkipEarningsApiDoesNotReadUsageLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earningsapi-skip-'));
  const usageFile = path.join(dir, 'earningsapi_usage.json');
  try {
    fs.writeFileSync(usageFile, '{broken');
    assert.deepEqual(
      earningsApiUsageForBuild({ skipEarningsApi: true, earningsApiUsage: usageFile }),
      emptyEarningsApiUsage()
    );
    assert.deepEqual(
      earningsApiUsageForBuild({ earningsApiUsage: usageFile }),
      emptyEarningsApiUsage()
    );
    assert.equal(fs.readFileSync(usageFile, 'utf8'), '{broken');
    assert.throws(
      () => earningsApiUsageForBuild({ useEarningsApi: true, skipEarningsApi: false, earningsApiUsage: usageFile }),
      /EarningsAPI usage ledger is unreadable/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testRefreshEarningsApiIsOptIn() {
  const source = deterministicVerifiedWeekFixture();
  const row = source.rows[0];
  row.sourceAudit.selectedSources.slate = 'alphaVantageCalendar';
  let calls = 0;
  const data = await collectRefreshData(source, {
    asOf: '2026-01-07T22:00:00.000Z',
    timeoutMs: 1000,
    earningsApiUsage: 'generated/earningsapi_usage.json',
    earningsApiDailyLimit: 100,
    earningsApiReserve: 0
  }, {
    env: { EARNINGSAPI_API_KEY: 'test' },
    readEarningsApiUsage: () => {
      throw new Error('usage ledger should not be read without opt-in');
    },
    fetchEarningsApiCompanyRows: async () => {
      calls += 1;
      throw new Error('EarningsAPI should not be called without opt-in');
    },
    fetchYahooBars: async (symbol) => ({ symbol, ok: false, status: 503, responseMs: 1, error: 'unavailable', bars: [] })
  });
  assert.equal(calls, 0);
  assert.equal(Object.values(data.rowDiagnosticsByKey)[0][0].code, 'budget_unavailable');
}

async function testPaidRefresh429SettlementAndStop() {
  const filename = path.resolve(__dirname, 'earnings_week.js');
  const sourceText = fs.readFileSync(filename, 'utf8').replace(
    'module.exports = {',
    'module.exports = { fetchEarningsApiCompanyRows,'
  );
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(sourceText, filename);
  const originalGet = https.get;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earningsapi-429-'));
  const usageFile = path.join(dir, 'usage.json');
  let networkCalls = 0;
  https.get = (_url, _options, onResponse) => {
    networkCalls += 1;
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = () => request;
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 429;
      response.headers = { 'retry-after': '17' };
      response.complete = false;
      response.setEncoding = () => {};
      response.destroy = () => response;
      onResponse(response);
      process.nextTick(() => {
        response.emit('data', 'rate limited while reading body');
        response.emit('aborted');
      });
    });
    return request;
  };
  try {
    const sourceWeek = deterministicVerifiedWeekFixture();
    sourceWeek.rows = ['PAIDONE', 'PAIDTWO'].map((symbol) => ({
      ...structuredClone(sourceWeek.rows[0]),
      symbol,
      company: `${symbol} Inc`,
      sourceAudit: {
        ...structuredClone(sourceWeek.rows[0].sourceAudit),
        selectedSources: {
          ...sourceWeek.rows[0].sourceAudit.selectedSources,
          slate: 'alphaVantageCalendar'
        }
      }
    }));
    const args = {
      asOf: '2026-01-07T22:00:00.000Z',
      timeoutMs: 1000,
      earningsApiUsage: usageFile,
      earningsApiDailyLimit: 100,
      earningsApiReserve: 0,
      useEarningsApi: true
    };
    const refreshData = await collectRefreshData(sourceWeek, args, {
      env: { EARNINGSAPI_API_KEY: 'synthetic-token' },
      fetchEarningsApiCompanyRows: loaded.exports.fetchEarningsApiCompanyRows,
      fetchYahooBars: async (symbol) => ({ symbol, ok: true, status: 200, responseMs: 1, bars: [] })
    });
    assert.equal(networkCalls, 1, 'HTTP 429 must stop later paid company requests.');
    const usage = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
    const entries = Object.values(usage.days);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].calls, 1, 'The attempted paid request is debited once.');
    assert.equal(entries[0].requests.length, 1, 'The response is recorded on the same request once.');
    assert.equal(entries[0].requests[0].status, 429);
    assert.equal(entries[0].requests[0].retryAfter, '17');
    const failures = Object.values(refreshData.rowDiagnosticsByKey).flat();
    assert.ok(failures.some((failure) => failure.code === 'provider_rate_limited'));
  } finally {
    https.get = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testPaidBuild429ControlsAndAccounting() {
  const filename = path.resolve(__dirname, 'earnings_week_build.js');
  const { fetchEarningsApiCompanies } = loadWithPrivateExports(filename, ['fetchEarningsApiCompanies']);
  const originalGet = https.get;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earningsapi-build-cases-'));
  const cases = [
    { name: 'incomplete 429', status: 429, incomplete: true, expectedCalls: 1 },
    { name: 'complete 429', status: 429, incomplete: false, expectedCalls: 1 },
    { name: 'preheader failure', preHeader: true, expectedCalls: 2 },
    { name: 'incomplete 200', status: 200, incomplete: true, expectedCalls: 2 },
    { name: 'non-429 failure', status: 503, incomplete: false, expectedCalls: 2 }
  ];
  try {
    for (const scenario of cases) {
      const usageFile = path.join(dir, `${scenario.name.replaceAll(' ', '-')}.json`);
      let networkCalls = 0;
      https.get = (_url, _options, onResponse) => {
        networkCalls += 1;
        const request = new EventEmitter();
        request.setTimeout = () => request;
        request.destroy = () => request;
        process.nextTick(() => {
          if (scenario.preHeader) {
            request.emit('error', new Error('socket closed before headers'));
            return;
          }
          const response = new EventEmitter();
          response.statusCode = scenario.status;
          response.headers = scenario.status === 429 ? { 'retry-after': '11' } : {};
          response.complete = !scenario.incomplete;
          response.setEncoding = () => {};
          response.destroy = () => response;
          onResponse(response);
          process.nextTick(() => {
            response.emit('data', '{"error":"synthetic provider response"}');
            response.emit(scenario.incomplete ? 'aborted' : 'end');
          });
        });
        return request;
      };
      const usage = emptyEarningsApiUsage();
      const result = await fetchEarningsApiCompanies([
        { symbol: 'BUILDONE' },
        { symbol: 'BUILDTWO' }
      ], {
        timeoutMs: 1000,
        earningsApiUsage: usageFile,
        earningsApiDailyLimit: 100,
        earningsApiReserve: 0,
        useEarningsApi: true,
        skipEarningsApi: false
      }, 'synthetic-token', usage);
      assert.equal(networkCalls, scenario.expectedCalls, `${scenario.name}: unexpected paid call continuation`);
      const entries = Object.values(usage.days);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].calls, scenario.expectedCalls, `${scenario.name}: each network attempt must be debited once`);
      assert.equal(entries[0].requests.length, scenario.expectedCalls, `${scenario.name}: each response must be recorded once`);
      if (scenario.status === 429) {
        assert.equal(result.length, 1, `${scenario.name}: stop after the account-wide quota response`);
        assert.equal(entries[0].requests[0].status, 429);
        assert.equal(entries[0].requests[0].retryAfter, '11');
      }
      if (scenario.preHeader) assert.equal(entries[0].requests[0].status, 0);
      if (scenario.name === 'incomplete 200') assert.equal(entries[0].requests[0].status, 200);
      if (scenario.name === 'non-429 failure') assert.equal(entries[0].requests[0].status, 503);
    }
  } finally {
    https.get = originalGet;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testSecondaryRecoveryAndRevenueComparison() {
  const anchor = finnhubRow('ANCHOR');
  const recoveredFullCalendar = alphaVantageRow('RECOVERFULL');
  const recoveredEpsOnlyCalendar = alphaVantageRow('RECOVEREPS');
  const profiles = [profile('ANCHOR'), profile('RECOVERFULL'), profile('RECOVEREPS')];
  const secondaryRecoveryCandidates = buildSecondaryRecoveryCandidates(
    [anchor],
    [{ date: anchor.reportDate, rows: [recoveredFullCalendar, recoveredEpsOnlyCalendar] }],
    profiles,
    [usListing('ANCHOR'), usListing('RECOVERFULL'), usListing('RECOVEREPS')]
  );
  const companyFetches = [
    {
      symbol: 'RECOVERFULL',
      ok: true,
      status: 200,
      rows: [earningsApiRow('RECOVERFULL')]
    },
    {
      symbol: 'RECOVEREPS',
      ok: true,
      status: 200,
      rows: [earningsApiRow('RECOVEREPS', {
        revenue: {
          estimate: null,
          actual: 500000000
        }
      })]
    }
  ];
  const recoveredRows = buildEarningsApiRows(secondaryRecoveryCandidates, companyFetches);
  const enrichedSecondaryCandidates = attachEarningsApiCompanyAuditToSecondaryRecoveryCandidates(secondaryRecoveryCandidates, companyFetches);
  const full = recoveredRows.find((row) => row.symbol === 'RECOVERFULL');
  const epsOnly = recoveredRows.find((row) => row.symbol === 'RECOVEREPS');

  assert.deepEqual(
    secondaryRecoveryCandidates.map((task) => task.symbol).sort(),
    ['RECOVEREPS', 'RECOVERFULL'],
    'Finnhub-missing display candidates should be selected for secondary recovery.'
  );
  assert.equal(full.sourceAudit.selectedSources.slate, 'alphaVantageCalendar');
  assert.equal(secondaryRecoveryCandidates.find((task) => task.symbol === 'RECOVERFULL').sourceAudit.alphaVantageCalendar.eps, undefined);
  assert.equal(secondaryRecoveryCandidates.find((task) => task.symbol === 'RECOVERFULL').neededFields.includes('eps.estimate'), true);
  assert.equal(secondaryRecoveryCandidates.find((task) => task.symbol === 'RECOVERFULL').neededFields.includes('epsEstimate'), false);
  assert.deepEqual(enrichedSecondaryCandidates.find((task) => task.symbol === 'RECOVERFULL').sourceAudit.earningsApiCompany.selectedRow, {
    reportDate: '2026-01-06',
    reportTiming: 'amc'
  });
  assert.equal(full.sourceAudit.earningsApiCompany.selectedRow.revenue, undefined);
  assert.equal(full.revenue.estimate, 1000000000);
  assert.equal(full.revenue.actual, 1200000000);
  assert.equal(full.sourceAudit.selectedSources.revenue.estimate, 'earningsApiCompany');
  assert.equal(full.sourceAudit.selectedSources.revenue.actual, 'earningsApiCompany');
  assert.equal(full.revenue.result, 'beat', 'Revenue comparison should be allowed when EarningsAPI supplies estimate and actual.');
  assert.equal(full.outcome.overall, 'beat', 'Full EPS/revenue recovery should not collapse to EPS-only.');

  assert.equal(epsOnly.sourceAudit.selectedSources.revenue.estimate, 'none');
  assert.equal(epsOnly.sourceAudit.selectedSources.revenue.actual, 'earningsApiCompany');
  assert.equal(epsOnly.eps.result, 'beat');
  assert.equal(epsOnly.revenue.result, 'not_compared');
  assert.equal(epsOnly.outcome.overall, 'eps_only_beat', 'EPS-only outcome should appear only when revenue estimate is unavailable.');
}

function zacksTable(headers, rows) {
  return `<table><thead><tr>${headers.map((header) => `<th>${header}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function testZacksPrimaryBuildContract() {
  const headers = ['Symbol', 'Company', 'Market Cap', 'Time', 'Expected', 'Reported', 'Surprise'];
  const eps = parseZacksTable({
    ok: true,
    status: 200,
    responseMs: 1,
    date: '2026-01-06',
    body: zacksTable(headers, [[
      '<a href="/stock/quote/ZZZZ">ZZZZ Quick Quote</a>',
      'Zeta Zacks Corp',
      '$150.25B',
      '06:30',
      '1.25',
      '1.50',
      '20.00%'
    ]])
  }, 'eps');
  const revenue = parseZacksTable({
    ok: true,
    status: 200,
    responseMs: 1,
    date: '2026-01-06',
    body: zacksTable(headers, [[
      '<a href="/stock/quote/ZZZZ">ZZZZ Quick Quote</a>',
      'Zeta Zacks Corp',
      '$150.25B',
      'amc',
      '1,100.00',
      '1,250.50',
      '13.68%'
    ]])
  }, 'revenue');
  const days = [{ date: '2026-01-06', eps, revenue }];
  assert.equal(eps.ok, true);
  assert.equal(revenue.ok, true);
  assert.deepEqual(zacksGate(days, ['2026-01-06']).failures, []);
  const rows = attachReactions(buildZacksRows(days, { observedAt: '2026-01-06T15:00:00.000Z' }), [], { asOf: '2026-01-06T15:00:00.000Z' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, 'ZZZZ');
  assert.equal(rows[0].reportTiming, 'bmo');
  assert.equal(rows[0].actualsObservedAt, '2026-01-06T15:00:00.000Z');
  const providerMarkedDays = structuredClone(days);
  providerMarkedDays[0].eps.rows[0].actualsObservedAt = '2026-01-05T15:00:00.000Z';
  assert.equal(buildZacksRows(providerMarkedDays, { observedAt: '2026-01-06T15:00:00.000Z' })[0].actualsObservedAt, '2026-01-05T15:00:00.000Z');
  providerMarkedDays[0].eps.rows[0].actualsObservedAt = 'invalid-provider-time';
  assert.equal(buildZacksRows(providerMarkedDays, { observedAt: '2026-01-06T15:00:00.000Z' })[0].actualsObservedAt, '2026-01-06T15:00:00.000Z');
  assert.equal(rows[0].marketCap, 150250000000);
  assert.equal(rows[0].revenue.actual, 1250500000);
  assert.equal(rows[0].sourceAudit.zacks.schedule.reportTiming, 'bmo');
  assert.equal(rows[0].sourceAudit.zacks.revenue.raw.Time, 'amc');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0].sourceAudit.zacks.revenue, 'reportTiming'), false);
  assert.equal(rows[0].sourceAudit.selectedSources.slate, 'zacks');
  assert.equal(rows[0].sourceAudit.selectedSources.revenue.actual, 'zacks');
  assert.deepEqual(validateEarningsWeekPayload({
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: '2026-01-06T15:00:00.000Z',
    range: { from: '2026-01-05', to: '2026-01-09' },
    rows,
    summary: { counts: computeEarningsWeekCounts(rows) },
    outputPath: 'generated/earnings_week.json'
  }), []);

  const misaligned = zacksGate([{ date: '2026-01-06', eps, revenue: { ...revenue, rows: [] } }], ['2026-01-06']);
  assert.equal(misaligned.ok, false);
  assert.equal(misaligned.failures.some((failure) => failure.code === 'zacks_revenue_table_unavailable' || failure.code === 'zacks_sales_alignment_failure'), true);

  const liveShape = parseZacksTable({
    ok: true,
    status: 200,
    responseMs: 1,
    date: '2026-07-22',
    body: `<table><thead><tr>${headers.map((header) => `<th>${header}</th>`).join('')}</tr></thead><tbody><tr>
      <th><button rel="SCHW">SCHW Quick Quote</button><a href="//www.zacks.com/stock/quote/SCHW" rel="SCHW">SCHW</a></th>
      <td>Charles Schwab</td>
      <td>178,330.95</td>
      <td>bmo</td>
      <td>1.53</td>
      <td>1.62</td>
      <td>5.88%</td>
    </tr></tbody></table>`
  }, 'eps');
  assert.equal(liveShape.rows[0].symbol, 'SCHW');
  assert.equal(liveShape.rows[0].company, 'Charles Schwab');
  assert.equal(liveShape.rows[0].reportTiming, 'bmo');
  assert.equal(liveShape.rows[0].marketCap, 178330950000);
  assert.equal(liveShape.rows[0].actual, 1.62);
}

function testZacksListingFilterUsesFinnhubDirectory() {
  const headers = ['Symbol', 'Company', 'Market Cap', 'Time', 'Expected', 'Reported', 'Surprise'];
  const symbolCell = (symbol) => `<a href="/stock/quote/${symbol}">${symbol} Quick Quote</a>`;
  const tableRows = [
    [symbolCell('LISTADR'), 'Listed ADR Corp', '$50.00B', 'bmo', '1.00', '--', '--'],
    [symbolCell('OTCADR'), 'OTC ADR Corp', '$60.00B', 'bmo', '1.00', '--', '--'],
    [symbolCell('OTCCOM'), 'OTC Common Corp', '$70.00B', 'bmo', '1.00', '--', '--'],
    [symbolCell('MISSING'), 'Missing Directory Corp', '$80.00B', 'bmo', '1.00', '--', '--']
  ];
  const eps = parseZacksTable({
    ok: true,
    status: 200,
    responseMs: 1,
    date: '2026-01-06',
    body: zacksTable(headers, tableRows)
  }, 'eps');
  const revenue = parseZacksTable({
    ok: true,
    status: 200,
    responseMs: 1,
    date: '2026-01-06',
    body: zacksTable(headers, tableRows.map((row) => [...row.slice(0, 4), '1,000.00', '--', '--']))
  }, 'revenue');
  const rows = buildZacksRows([{ date: '2026-01-06', eps, revenue }], { observedAt: '2026-01-06T15:00:00.000Z' });
  assert.deepEqual(rows.map((row) => row.symbol), ['MISSING', 'OTCCOM', 'OTCADR', 'LISTADR']);

  const result = filterZacksRowsByFinnhubUsListings(rows, {
    ok: true,
    listings: [
      usListing('LISTADR', { type: 'ADR', mic: 'XNYS' }),
      usListing('OTCADR', { type: 'ADR', mic: 'OOTC' }),
      usListing('OTCCOM', { type: 'Common Stock', mic: 'OOTC' })
    ]
  });
  assert.deepEqual(result.rows.map((row) => row.symbol), ['LISTADR']);
  assert.deepEqual(result.rows[0].sourceAudit.finnhubUsListing, usListing('LISTADR', { type: 'ADR', mic: 'XNYS' }));
  assert.equal(result.summary.mode, 'classified');
  assert.equal(result.summary.inputRows, 4);
  assert.equal(result.summary.keptRows, 1);
  assert.equal(result.summary.droppedRows, 3);
  assert.deepEqual(
    result.summary.dropped.map((row) => [row.symbol, row.reason, row.mic || '']),
    [
      ['MISSING', 'missing_exact_finnhub_us_listing', ''],
      ['OTCCOM', 'otc_or_pink_mic', 'OOTC'],
      ['OTCADR', 'otc_or_pink_mic', 'OOTC']
    ]
  );

  const unfiltered = filterZacksRowsByFinnhubUsListings(rows, {
    ok: false,
    listings: [],
    error: 'directory unavailable'
  });
  assert.deepEqual(unfiltered.rows.map((row) => row.symbol), rows.map((row) => row.symbol));
  assert.equal(unfiltered.summary.mode, 'unavailable_unfiltered');
  assert.equal(unfiltered.summary.reason, 'finnhub_us_symbol_directory_unavailable');
}

function unknownTimingReactionRow(actualsObservedAt) {
  return {
    symbol: 'ADR',
    company: 'ADR Fixture PLC',
    exchange: 'NYSE',
    country: 'US',
    currency: 'USD',
    marketCap: 30000000000,
    marketCapDisplay: '$30.00B',
    reportDate: '2026-01-06',
    reportTiming: 'unknown',
    actualsObservedAt,
    fiscalQuarterEnding: '',
    fiscalQuarter: null,
    fiscalYear: null,
    eps: { estimate: 1, actual: 1.1, surprisePercent: 10, result: 'beat', basis: '' },
    revenue: { estimate: 1000000000, actual: 1100000000, surprisePercent: 10, result: 'beat' },
    outcome: { overall: 'beat', guide: '', interpretation: '' },
    reaction: { basis: 'unavailable', percent: null, fromDate: '', fromClose: null, toDate: '', toClose: null, status: 'unavailable', note: '', source: '' },
    sourceStatus: 'partial',
    sourceSummary: { primary: 'zacks', fallbacks: [], reaction: 'none' },
    sourceAudit: {
      zacks: {
        schedule: { symbol: 'ADR', company: 'ADR Fixture PLC', reportDate: '2026-01-06', reportTiming: 'unknown', marketCap: 30000000000 },
        eps: { estimate: 1, actual: 1.1, surprisePercent: 10, raw: {} },
        revenue: { estimate: 1000000000, actual: 1100000000, surprisePercent: 10, raw: {} }
      },
      selectedSources: {
        slate: 'zacks',
        company: 'zacks',
        marketCap: 'zacks',
        timing: 'none',
        eps: { estimate: 'zacks', actual: 'zacks' },
        revenue: { estimate: 'zacks', actual: 'zacks' },
        reaction: 'none'
      }
    }
  };
}

function testUnknownTimingActualObservationDrivesReactionBasis() {
  const bars = [
    { date: '2026-01-05', close: 100 },
    { date: '2026-01-06', close: 110 },
    { date: '2026-01-07', close: 121 }
  ];
  const yahooFetches = [{ symbol: 'ADR', ok: true, status: 200, responseMs: 1, error: '', bars }];
  const sameDay = attachReactions([unknownTimingReactionRow('2026-01-06T15:00:00.000Z')], yahooFetches, { asOf: '2026-01-06T22:00:00.000Z' })[0];
  assert.equal(sameDay.reportTiming, 'unknown');
  assert.equal(sameDay.reaction.basis, 'same_day_close');
  assert.equal(sameDay.reaction.status, 'computed');
  assert.equal(sameDay.reaction.fromDate, '2026-01-05');
  assert.equal(sameDay.reaction.toDate, '2026-01-06');
  assert.ok(Math.abs(sameDay.reaction.percent - 10) < 0.0001);
  assert.deepEqual(validateEarningsWeekPayload({
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: '2026-01-06T22:00:00.000Z',
    range: { from: '2026-01-05', to: '2026-01-09' },
    rows: [sameDay],
    summary: { counts: computeEarningsWeekCounts([sameDay]) },
    outputPath: 'generated/earnings_week.json'
  }), []);

  const nextSession = attachReactions([unknownTimingReactionRow('2026-01-07T13:00:00.000Z')], yahooFetches, { asOf: '2026-01-07T22:00:00.000Z' })[0];
  assert.equal(nextSession.reaction.basis, 'next_session_close');
  assert.equal(nextSession.reaction.status, 'computed');
  assert.equal(nextSession.reaction.fromDate, '2026-01-06');
  assert.equal(nextSession.reaction.toDate, '2026-01-07');
  assert.ok(Math.abs(nextSession.reaction.percent - 10) < 0.0001);
}

async function testZacksEventFetchUsesDirectDateEndpoint() {
  const calls = [];
  const session = {
    context: {
      request: {
        get: async (url, options) => {
          calls.push({ url, options });
          return {
            ok: () => true,
            status: () => 200,
            text: async () => '<table></table>'
          };
        }
      }
    }
  };
  const summer = await fetchZacksEventTable('2026-07-30', 1, { timeoutMs: 20000 }, session);
  const winter = await fetchZacksEventTable('2026-01-06', 9, { timeoutMs: 20000 }, session);
  assert.equal(summer.ok, true);
  assert.equal(winter.ok, true);
  assert.equal(calls.length, 2);
  const summerUrl = new URL(calls[0].url);
  const winterUrl = new URL(calls[1].url);
  assert.equal(summerUrl.searchParams.get('calltype'), 'eventscal');
  assert.equal(summerUrl.searchParams.get('date'), '1785387600');
  assert.equal(summerUrl.searchParams.get('type'), '1');
  assert.equal(winterUrl.searchParams.get('date'), '1767679200');
  assert.equal(winterUrl.searchParams.get('type'), '9');
  assert.equal(calls.every((call) => call.options.headers.Referer.includes('/earnings/earnings-calendar')), true);
  assert.equal(calls.every((call) => !Object.prototype.hasOwnProperty.call(call.options.headers, 'Accept')), true);
}

async function testZacksEventFetchRetriesTransientSessionChallenge() {
  let requestCount = 0;
  const delays = [];
  const session = {
    context: {
      request: {
        get: async () => {
          requestCount += 1;
          const body = requestCount === 1 ? 'Pardon Our Interruption' : '<table></table>';
          return {
            ok: () => true,
            status: () => 200,
            text: async () => body
          };
        }
      }
    }
  };
  const result = await fetchZacksEventTable('2026-07-30', 1, {
    timeoutMs: 20000,
    sleep: async (milliseconds) => delays.push(milliseconds)
  }, session);
  assert.equal(result.ok, true);
  assert.equal(result.body, '<table></table>');
  assert.equal(requestCount, 2);
  assert.deepEqual(delays, [500]);
}

async function testZacksDirectCalendarDoesNotRequirePageControls() {
  const headers = ['Symbol', 'Company', 'Market Cap', 'Time', 'Expected', 'Reported', 'Surprise'];
  const body = zacksTable(headers, [[
    '<a href="/stock/quote/DIRECT">DIRECT Quick Quote</a>',
    'Direct Endpoint Corp',
    '$150.00B',
    'amc',
    '1.00',
    '1.25',
    '25.00%'
  ]]);
  const requestUrls = [];
  let browserClosed = false;
  const page = {
    goto: async () => {},
    evaluate: async () => ({
      title: 'Zacks Earnings Calendar',
      url: 'https://www.zacks.com/earnings/earnings-calendar',
      hasInterruption: false
    })
  };
  const context = {
    request: {
      get: async (url) => {
        requestUrls.push(url);
        return {
          ok: () => true,
          status: () => 200,
          text: async () => body
        };
      }
    },
    newPage: async () => page
  };
  const playwright = {
    chromium: {
      launch: async () => ({
        newContext: async () => context,
        close: async () => {
          browserClosed = true;
        }
      })
    }
  };
  const days = await fetchZacksCalendar({
    playwright,
    displayDates: ['2026-07-30'],
    timeoutMs: 20000
  });
  assert.equal(days.length, 1);
  assert.equal(days[0].eps.ok, true);
  assert.equal(days[0].revenue.ok, true);
  assert.equal(requestUrls.length, 2);
  assert.equal(browserClosed, true);
}

function testZacksBrowserRuntimeDiagnostics() {
  const previousBrowserPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  try {
    const injected = { chromium: { launch: async () => null } };
    assert.equal(resolvePlaywrightModule({ playwright: injected }), injected);
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    try {
      assert.equal(typeof resolvePlaywrightModule().chromium?.launch, 'function');
    } catch (error) {
      assert.match(error.message, /Playwright dependency is unavailable for Zacks browser fetch|Cannot find module/);
    }
    assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, '0');
  } finally {
    if (previousBrowserPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previousBrowserPath;
  }

  const browserMissing = {
    ok: false,
    failures: [{
      code: 'zacks_eps_table_unavailable',
      message: "browserType.launch: Executable doesn't exist at /Users/Scott/Library/Caches/ms-playwright/chromium_headless_shell"
    }]
  };
  assert.equal(zacksGateIndicatesBrowserRuntimeFailure(browserMissing), true);
  assert.equal(zacksBrowserRuntimeFailureKind(browserMissing.failures[0].message), 'browser_missing');
  assert.equal(zacksBrowserRuntimeFailureKind('browserType.launch: Failed to launch browser because Operation not permitted by the managed sandbox.'), 'startup_failed');
  assert.equal(zacksBrowserRuntimeFailureKind('Playwright dependency is unavailable for Zacks browser fetch. Cannot find module playwright.'), 'dependency_missing');
  assert.equal(earningsWeekUsedBackupAfterZacksBrowserFailure({ summary: { providerMode: 'legacy_backup', zacksGate: browserMissing } }), true);
  assert.equal(earningsWeekZacksBrowserRuntimeFailureMode({ summary: { providerMode: 'legacy_backup', zacksGate: browserMissing } }), 'backup');
  assert.equal(earningsWeekZacksBrowserRuntimeFailureMode({
    summary: { providerMode: 'zacks', zacksGate: browserMissing },
    rows: [{ sourceAudit: { resultRefresh: { status: 'partial', failures: [{ provider: 'zacks', message: browserMissing.failures[0].message }] } } }]
  }), 'retained_prior_facts');
  assert.equal(zacksGateIndicatesBrowserRuntimeFailure({
    ok: false,
    failures: [{ code: 'zacks_empty_eligible_slate', message: 'Zacks returned no display-eligible rows after market-cap filtering.' }]
  }), false);
}

function testEarningsGuidanceChoosesSameEventFiling() {
  const filing = chooseEarningsFiling({
    symbol: 'TXN',
    reportDate: '2026-07-22'
  }, {
    accessionNumber: ['older', 'same-day-6k', 'same-day-8k', 'nearby-8k'],
    primaryDocument: ['older.htm', 'foreign.htm', 'txn-20260722.htm', 'nearby.htm'],
    filingDate: ['2026-07-19', '2026-07-22', '2026-07-22', '2026-07-23'],
    acceptanceDateTime: ['20260719170000', '20260722120000', '20260722160500', '20260723160500'],
    form: ['8-K', '6-K', '8-K', '8-K'],
    items: ['7.01,9.01', '', '2.02,9.01', '2.02,9.01']
  });

  assert.equal(filing.accessionNumber, 'same-day-8k');
  assert.equal(filing.primaryDocument, 'txn-20260722.htm');
}

function testEarningsGuidanceExhibitSelectionUsesWrapperLabels() {
  const cases = [
    { symbol: 'TXN', primary: 'txn-20260722.htm', expected: ['q22026txnex99-eredgar.htm'], html: ['q22026txnex99-eredgar.htm'] },
    { symbol: 'NOW', primary: 'now-20260722.htm', expected: ['erq2fy26.htm'], html: ['erq2fy26.htm'] },
    { symbol: 'IBM', primary: 'ibm-20260722.htm', expected: ['ibm-20260722xex991.htm', 'ibm-20260722xex992.htm'], html: ['ibm-20260722xex991.htm', 'ibm-20260722xex992.htm'] },
    { symbol: 'GOOGL', primary: 'goog-20260722.htm', expected: ['googexhibit991q22026.htm'], html: ['googexhibit991q22026.htm'] },
    { symbol: 'T', primary: 't-20260722.htm', expected: ['t-2q2026exhibit991.htm', 't-2q2026exhibit992.htm'], html: ['t-2q2026exhibit991.htm', 't-2q2026exhibit992.htm', 't-2q2026exhibit993.htm'] },
    { symbol: 'PM', primary: 'pm-20260722.htm', expected: ['earningsreleasepm-ex991xq2.htm'], html: ['earningsreleasepm-ex991xq2.htm', 'glossaryselectfininfoandno.htm'] },
    {
      symbol: 'CCI',
      primary: 'cci-20260723.htm',
      expected: ['q22026earningsrelease.htm'],
      html: ['q22026earningsrelease.htm', 'q22026supplement.htm'],
      detailHtml: `
        <tr><td>2</td><td>EARNINGS RELEASE</td><td><a href="q22026earningsrelease.htm">q22026earningsrelease.htm</a></td><td>EX-99.1</td><td>42000</td></tr>
        <tr><td>3</td><td>SUPPLEMENT</td><td><a href="q22026supplement.htm">q22026supplement.htm</a></td><td>EX-99.2</td><td>250000</td></tr>
        <tr><td>4</td><td>EX-99.3</td><td><a href="q22026trendreport_ex993.htm">q22026trendreport_ex993.htm</a></td><td>EX-99.3</td><td>175000</td></tr>
      `
    },
    {
      symbol: 'NTRS',
      primary: 'ntrs-20260723.htm',
      expected: ['q22026earningsreleaseex991.htm'],
      html: ['q22026earningsreleaseex991.htm', 'q22026presentationmateri.htm'],
      detailHtml: `
        <tr><td>2</td><td>EARNINGS RELEASE</td><td><a href="q22026earningsreleaseex991.htm">q22026earningsreleaseex991.htm</a></td><td>EX-99.1</td><td>43000</td></tr>
        <tr><td>3</td><td>PRESENTATION MATERIALS</td><td><a href="q22026presentationmateri.htm">q22026presentationmateri.htm</a></td><td>EX-99.2</td><td>210000</td></tr>
      `
    },
    { symbol: 'SCHW', primary: 'schw-20260721.htm', expected: ['a2q26exhibit991.htm'], html: ['a2q26exhibit991.htm'] },
    {
      symbol: 'NVS',
      primary: 'nvs-20260630.htm',
      expected: ['nvs-20260630-99_1.htm', 'nvs-20260630-99_2.htm'],
      html: ['nvs-20260630-99_1.htm', 'nvs-20260630-99_2.htm'],
      form: '6-K',
      detailHtml: `
        <tr><td>1</td><td>6-K</td><td><a href="nvs-20260630.htm">nvs-20260630.htm</a></td><td>6-K</td><td>9658</td></tr>
        <tr><td>2</td><td>99.1 FINANCIAL REPORT Q2 2026</td><td><a href="nvs-20260630-99_1.htm">nvs-20260630-99_1.htm</a></td><td>EX-99</td><td>147183</td></tr>
        <tr><td>3</td><td>99.2 INTERIM FINANCIAL REPORT</td><td><a href="nvs-20260630-99_2.htm">nvs-20260630-99_2.htm</a></td><td>EX-99</td><td>2280708</td></tr>
        <tr><td>4</td><td>XBRL TAXONOMY EXTENSION SCHEMA DOCUMENT</td><td><a href="nvs-20260630.xsd">nvs-20260630.xsd</a></td><td>EX-101.SCH</td><td>605158</td></tr>
      `
    },
    {
      symbol: 'SAN',
      primary: 'q22026earningspresentati.htm',
      expected: ['q22026earningspresentati.htm'],
      html: [],
      form: '6-K',
      detailHtml: '<tr><td>1</td><td>6-K</td><td><a href="q22026earningspresentati.htm">q22026earningspresentati.htm</a></td><td>6-K</td><td>114916</td></tr>'
    },
    {
      symbol: 'EQNR',
      primary: 'equinorfinancialstatements.htm',
      expected: ['equinorfinancialstatements.htm'],
      html: [],
      form: '6-K',
      detailHtml: `
        <tr><td>1</td><td>EQUINOR SECOND QUARTER 2026 REPORT</td><td><a href="equinorfinancialstatements.htm">equinorfinancialstatements.htm</a></td><td>6-K</td><td>5453289</td></tr>
        <tr><td>12</td><td>GRAPHIC</td><td><a href="crop_tle-dsc00299a.jpg">crop_tle-dsc00299a.jpg</a></td><td>GRAPHIC</td><td>1536550</td></tr>
      `
    }
  ];

  for (const item of cases) {
    const names = [
      `0000000000-26-000001-index-headers.html`,
      `0000000000-26-000001-index.html`,
      item.primary,
      ...item.html,
      'R1.htm'
    ];
    const indexData = {
      directory: {
        item: names.map((name, index) => ({ name, size: String(1000 + index * 500) }))
      }
    };
    const primaryHtml = item.html
      .map((name, index) => `<tr><td>EX-99.${index + 1}</td><td><a href="${name}">${name}</a></td></tr>`)
      .join('\n');
    const selected = chooseExhibitDocuments(indexData, { primaryDocument: item.primary, form: item.form || '8-K' }, primaryHtml, item.detailHtml || '');
    assert.deepEqual(
      selected.map((document) => document.name),
      item.expected,
      `${item.symbol} should select the current earnings release exhibit document(s).`
    );
  }
}

function testEarningsGuidanceExhibitSelectionPrefersDetailTableMetadata() {
  const indexData = {
    directory: {
      item: [
        { name: 'xom-20260501.htm', size: '40000' },
        { name: 'livef8k1q26991.htm', size: '25000' },
        { name: 'livef8k1q26992.htm', size: '95000' },
        { name: 'xom-20260501xbrl.xml', size: '100000' },
        { name: 'xomgraphic.jpg', size: '200000' }
      ]
    }
  };
  const detailHtml = `
    <table>
      <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
      <tr><td>1</td><td>FORM 8-K</td><td><a href="/Archives/edgar/data/34088/000003408826000065/xom-20260501.htm">xom-20260501.htm</a></td><td>8-K</td><td>40000</td></tr>
      <tr><td>2</td><td>NEWS RELEASE</td><td><a href="/Archives/edgar/data/34088/000003408826000065/livef8k1q26991.htm">livef8k1q26991.htm</a></td><td>EX-99.1</td><td>25000</td></tr>
      <tr><td>3</td><td>INVESTOR RELATIONS DATA SUMMARY</td><td><a href="/Archives/edgar/data/34088/000003408826000065/livef8k1q26992.htm">livef8k1q26992.htm</a></td><td>EX-99.2</td><td>95000</td></tr>
      <tr><td>4</td><td>XBRL INSTANCE DOCUMENT</td><td><a href="/Archives/edgar/data/34088/000003408826000065/xom-20260501xbrl.xml">xom-20260501xbrl.xml</a></td><td>XML</td><td>100000</td></tr>
      <tr><td>5</td><td>GRAPHIC</td><td><a href="/Archives/edgar/data/34088/000003408826000065/xomgraphic.jpg">xomgraphic.jpg</a></td><td>GRAPHIC</td><td>200000</td></tr>
    </table>
  `;
  const selected = chooseExhibitDocuments(indexData, { primaryDocument: 'xom-20260501.htm' }, '', detailHtml);

  assert.deepEqual(selected.map((document) => document.name), ['livef8k1q26991.htm']);
  assert.equal(selected[0].source, 'filing_detail_table');
  assert.equal(selected[0].description, 'NEWS RELEASE');
  assert.equal(selected[0].exhibitType, 'EX-99.1');
}

function testEarningsGuidanceSignalsAndIndex() {
  const snippets = guidanceSignalsFromText(`
    The company expects third quarter revenue of $5.1 billion to $5.5 billion and non-GAAP earnings per share of $1.40 to $1.60.
    Management also discussed product demand and cost savings.
  `);
  assert.equal(snippets.length, 1);
  assert.match(snippets[0].text, /expects third quarter revenue/);

  const index = buildEarningsGuidanceEvidenceIndex({
    schemaVersion: 1,
    generatedAt: '2026-07-23T20:00:00.000Z',
    source: 'sec_edgar',
    sourceUse: 'editorial_guidance_evidence',
    summary: { targetCount: 1, available: 1, guidanceSignalCount: 1, byStatus: { available: 1 } },
    rows: [{
      key: 'TXN:2026-07-22',
      symbol: 'TXN',
      reportDate: '2026-07-22',
      status: 'available',
      guidanceSignalCount: 1,
      filingUrl: 'https://www.sec.gov/Archives/example/txn.htm',
      documents: [{
        status: 'available',
        url: 'https://www.sec.gov/Archives/example/q22026txnex99-eredgar.htm'
      }]
    }]
  }, path.join(root, 'generated', 'editorial', 'earnings_week_guidance.json'));
  assert.equal(index.artifact, 'generated/editorial/earnings_week_guidance.json');
  assert.equal(index.rows[0].evidenceRef, 'generated/editorial/earnings_week_guidance.json#TXN:2026-07-22');
  assert.equal(index.rows[0].primaryUrl, 'https://www.sec.gov/Archives/example/q22026txnex99-eredgar.htm');
}

async function testEarningsGuidanceEvidenceIncludesLegacyBackupRows() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earnings-guidance-legacy-'));
  try {
    const output = path.join(dir, 'earnings_week_guidance.json');
    const legacyRow = {
      symbol: 'LEGACY',
      company: 'Legacy Backup Corp',
      marketCap: 30000000000,
      reportDate: '2026-07-22',
      reportTiming: 'bmo',
      eps: { estimate: 1, actual: 1.25 },
      revenue: { estimate: 1000000000, actual: 1200000000 },
      sourceAudit: {
        selectedSources: {
          slate: 'alphaVantageCalendar',
          eps: { estimate: 'earningsApiCompany', actual: 'earningsApiCompany' },
          revenue: { estimate: 'earningsApiCompany', actual: 'earningsApiCompany' }
        },
        finnhubUsListing: { symbol: 'LEGACY', market: 'US', mic: 'XNYS' }
      }
    };
    const week = {
      range: { from: '2026-07-20', to: '2026-07-24' },
      rows: [legacyRow]
    };
    const before = structuredClone(legacyRow);
    const { payload, index } = await writeEarningsGuidanceEvidence(week, output, {
      asOf: '2026-07-23T20:00:00.000Z',
      networkDisabled: true,
      sourceArtifact: 'generated/earnings_week.json'
    });
    assert.equal(payload.sourceUse, 'editorial_guidance_evidence');
    assert.deepEqual(payload.rows.map((row) => row.key), ['LEGACY:2026-07-22']);
    assert.equal(payload.rows[0].status, 'network_disabled');
    assert.deepEqual(index.rows.map((row) => row.key), ['LEGACY:2026-07-22']);
    assert.deepEqual(legacyRow, before, 'SEC guidance evidence must not mutate deterministic provider facts.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => body
  };
}

function secGuidanceFixtureBody(url) {
  if (url.endsWith('/files/company_tickers.json')) {
    return JSON.stringify({
      0: { cik_str: 1234, ticker: 'RETRY', title: 'Retry Corp' }
    });
  }
  if (url.endsWith('/submissions/CIK0000001234.json')) {
    return JSON.stringify({
      filings: {
        recent: {
          accessionNumber: ['0001234567-26-000001'],
          primaryDocument: ['retry-20260722.htm'],
          filingDate: ['2026-07-22'],
          acceptanceDateTime: ['20260722160100'],
          form: ['8-K'],
          items: ['2.02 9.01']
        }
      }
    });
  }
  if (url.endsWith('/index.json')) {
    return JSON.stringify({
      directory: {
        item: [
          { name: 'retry-20260722.htm', size: 10000 },
          { name: 'retry-ex991.htm', size: 25000 }
        ]
      }
    });
  }
  if (url.endsWith('/0001234567-26-000001-index.htm')) {
    return `
      <table>
        <tr><td>1</td><td>8-K</td><td><a href="/Archives/edgar/data/1234/000123456726000001/retry-20260722.htm">retry-20260722.htm</a></td><td>8-K</td><td>10000</td></tr>
        <tr><td>2</td><td>NEWS RELEASE</td><td><a href="/Archives/edgar/data/1234/000123456726000001/retry-ex991.htm">retry-ex991.htm</a></td><td>EX-99.1</td><td>25000</td></tr>
      </table>
    `;
  }
  if (url.endsWith('/retry-20260722.htm')) return '<html><a href="retry-ex991.htm">Exhibit 99.1</a></html>';
  if (url.endsWith('/retry-ex991.htm')) {
    return `
      <html><body>
        Management expects third quarter revenue of $5.1 billion to $5.5 billion and non-GAAP earnings per share of $1.40 to $1.60.
      </body></html>
    `;
  }
  throw new Error(`Unexpected SEC fixture URL: ${url}`);
}

function secGuidanceWeek() {
  return {
    range: { from: '2026-07-20', to: '2026-07-24' },
    rows: [{
      symbol: 'RETRY',
      company: 'Retry Corp',
      marketCap: 50000000000,
      reportDate: '2026-07-22',
      reportTiming: 'amc',
      eps: { estimate: 1, actual: 1.25 },
      revenue: { estimate: 1000000000, actual: 1200000000 },
      sourceAudit: {
        finnhubUsListing: { symbol: 'RETRY', market: 'US', mic: 'XNYS' },
        finnhubProfile: { industry: 'Industrials' }
      }
    }]
  };
}

async function testEarningsGuidanceEvidenceRetriesSecRateLimits() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earnings-guidance-sec-retry-'));
  try {
    const callsByUrl = new Map();
    const delays = [];
    const fetchImpl = async (url) => {
      callsByUrl.set(url, (callsByUrl.get(url) || 0) + 1);
      if (url.endsWith('/files/company_tickers.json') && callsByUrl.get(url) === 1) {
        return response(429, 'Too Many Requests', { 'retry-after': '1' });
      }
      return response(200, secGuidanceFixtureBody(url));
    };

    const { payload } = await writeEarningsGuidanceEvidence(secGuidanceWeek(), path.join(dir, 'earnings_week_guidance.json'), {
      asOf: '2026-07-23T20:00:00.000Z',
      fetchImpl,
      secRetries: 1,
      secRetryDelayMs: 10,
      sleep: async (ms) => delays.push(ms)
    });

    assert.equal(payload.rows[0].status, 'available');
    assert.equal(payload.rows[0].documents[0].status, 'available');
    assert.equal(payload.rows[0].guidanceSignalCount, 1);
    assert.deepEqual(delays, [1000]);
    assert.equal(callsByUrl.get('https://www.sec.gov/files/company_tickers.json'), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testEarningsGuidanceEvidenceKeepsUnavailableAfterSecRateLimitExhaustion() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfd-earnings-guidance-sec-429-'));
  try {
    const submissionsUrl = 'https://data.sec.gov/submissions/CIK0000001234.json';
    const callsByUrl = new Map();
    const delays = [];
    const fetchImpl = async (url) => {
      callsByUrl.set(url, (callsByUrl.get(url) || 0) + 1);
      if (url === submissionsUrl) return response(429, 'Too Many Requests', { 'retry-after': '1' });
      return response(200, secGuidanceFixtureBody(url));
    };

    const { payload } = await writeEarningsGuidanceEvidence(secGuidanceWeek(), path.join(dir, 'earnings_week_guidance.json'), {
      asOf: '2026-07-23T20:00:00.000Z',
      fetchImpl,
      secRetries: 1,
      secRetryDelayMs: 10,
      sleep: async (ms) => delays.push(ms)
    });

    assert.equal(payload.rows[0].status, 'submissions_unavailable');
    assert.equal(payload.rows[0].message, 'HTTP 429');
    assert.equal(payload.rows[0].guidanceSignalCount, 0);
    assert.deepEqual(delays, [1000]);
    assert.equal(callsByUrl.get(submissionsUrl), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testApplyEarningsNarrative() {
  const rows = buildRows(
    [finnhubRow('NARRATIVE')],
    [profile('NARRATIVE')],
    { usListings: [usListing('NARRATIVE')] }
  );
  const source = {
    generatedAt: '2026-01-06T22:00:00.000Z',
    range: {
      from: '2026-01-05',
      to: '2026-01-09'
    },
    rows
  };
  const output = applyEarningsNarrative({
    ...source
  }, {
    schemaVersion: 1,
    sourceArtifact: 'generated/earnings_week.json',
    sourceGeneratedAt: source.generatedAt,
    sourceRange: source.range,
    rows: [{
      symbol: 'NARRATIVE',
      reportDate: '2026-01-06',
      outcome: {
        guide: 'FY guide reiterated.',
        interpretation: 'Margin improvement carried the read.'
      },
      reaction: {
        note: 'Guidance drove the bid.'
      }
    }]
  }, {
    sourceArtifact: 'generated/earnings_week.json',
    narrativeArtifact: 'generated/earnings_narrative.json'
  });
  const row = output.rows[0];

  assert.equal(row.outcome.guide, 'FY guide reiterated.');
  assert.equal(row.outcome.interpretation, 'Margin improvement carried the read.');
  assert.equal(row.reaction.note, 'Guidance drove the bid.');
  assert.equal(row.outcome.guidanceDisposition.status, 'verified');
  assert.equal(row.outcome.interpretationDisposition.status, 'verified');
  assert.equal(row.reaction.commentaryDisposition.status, 'verified');
  assert.deepEqual(output.narrativeApply.applied, [{ symbol: 'NARRATIVE', reportDate: '2026-01-06' }]);
  assert.equal(output.narrativeApply.narrativeArtifact, 'generated/earnings_narrative.json');
  assert.throws(
    () => applyEarningsNarrative(source, {
      schemaVersion: 1,
      sourceArtifact: 'generated/earnings_week.json',
      sourceGeneratedAt: source.generatedAt,
      sourceRange: source.range,
      rows: []
    }, {
      sourceArtifact: 'generated/earnings_week.json'
    }),
    /rows must be a non-empty array/,
    'Empty narrative payload must not silently validate.'
  );
  assert.throws(
    () => applyEarningsNarrative(source, {
      schemaVersion: 1,
      sourceArtifact: 'generated/earnings_week.json',
      sourceGeneratedAt: '2026-01-05T22:00:00.000Z',
      sourceRange: source.range,
      rows: [{
        symbol: 'NARRATIVE',
        reportDate: '2026-01-06'
      }]
    }, {
      sourceArtifact: 'generated/earnings_week.json'
    }),
    /sourceGeneratedAt must match/,
    'Stale narrative payload must not apply.'
  );
}

function testEarningsNarrativeCompletenessIsDeferredToEditorialFinalization() {
  const source = deterministicVerifiedWeekFixture();
  const originalNarrative = {
    outcome: { ...source.rows[0].outcome },
    reaction: { ...source.rows[0].reaction }
  };
  source.rows[0].outcome.interpretation = '';
  source.rows[0].outcome.guide = '';
  source.rows[0].reaction.note = '';
  delete source.narrativeApply;

  assert.deepEqual(validateEarningsWeekPayload(source), [], 'Deterministic staging must accept pending Earnings narrative.');
  assert.deepEqual(validateEarningsWeekPayload(source), []);

  const staged = buildEarningsNarrativeSidecar(source, { rows: [] }, {
    outputPath: 'generated/editorial/earnings_narrative.json'
  }).payload;
  const unavailable = applyEarningsNarrative(source, staged, {
    sourceArtifact: 'generated/earnings_week.json',
    narrativeArtifact: 'generated/editorial/earnings_narrative.json',
    appliedAt: '2026-01-08T22:05:00.000Z'
  });
  assert.deepEqual(validateEarningsWeekPayload(unavailable), []);
  assert.equal(unavailable.rows[0].outcome.interpretationDisposition.status, 'commentary_unavailable');
  assert.equal(unavailable.rows[0].outcome.guidanceDisposition.status, 'unverified');
  assert.equal(unavailable.rows[0].reaction.commentaryDisposition.status, 'commentary_unavailable');
  assert.equal(unavailable.rows[0].outcome.interpretationDisposition.attemptedAt, '2026-01-08T22:05:00.000Z');
  staged.rows[0].outcome.interpretation = originalNarrative.outcome.interpretation;
  staged.rows[0].outcome.interpretationDisposition = { status: 'verified' };
  staged.rows[0].outcome.guide = originalNarrative.outcome.guide;
  staged.rows[0].outcome.guidanceDisposition = { status: 'verified' };
  staged.rows[0].reaction.note = originalNarrative.reaction.note;
  staged.rows[0].reaction.commentaryDisposition = { status: 'verified' };
  const finalized = applyEarningsNarrative(source, staged, {
    sourceArtifact: 'generated/earnings_week.json',
    narrativeArtifact: 'generated/editorial/earnings_narrative.json'
  });

  assert.deepEqual(validateEarningsWeekPayload(finalized), []);

  const pending = structuredClone(source.rows[0]);
  pending.outcome.overall = 'pending';
  pending.lifecycle = 'awaiting_actual';
  pending.reaction = { status: 'pending', note: '' };
  assert.equal(
    narrativeEditorialComplete(pending, { outcome: {}, reaction: {} }),
    false,
    'A visible row awaiting actuals still requires its reviewed pre-release thesis.'
  );
  assert.equal(
    narrativeEditorialComplete(pending, {
      outcome: {
        interpretation: 'Demand and margins remain the key pre-release watch items.',
        interpretationDisposition: { status: 'verified' }
      },
      reaction: {}
    }),
    true,
    'A reviewed pre-release thesis completes the editorial requirement while actuals remain unavailable.'
  );

  const releasedAwaitingClose = {
    ...pending,
    lifecycle: 'released_awaiting_close',
    outcome: { overall: 'mixed' },
    reaction: { status: 'awaiting_close', note: '' }
  };
  assert.equal(
    narrativeEditorialComplete(releasedAwaitingClose, {
      outcome: {
        interpretation: 'Revenue conversion and costs are the key post-release issues.',
        interpretationDisposition: { status: 'verified' }
      },
      reaction: {}
    }),
    false,
    'A released row must not finalize before its earnings-release guidance has been reviewed.'
  );
  assert.equal(
    narrativeEditorialComplete(releasedAwaitingClose, {
      outcome: {
        interpretation: 'Revenue conversion and costs are the key post-release issues.',
        interpretationDisposition: { status: 'verified' },
        guidanceDisposition: {
          status: 'not_provided',
          evidenceSource: 'official_company',
          evidenceUrl: 'https://example.com/earnings-release'
        }
      },
      reaction: {}
    }),
    true,
    'A release-time no-guidance conclusion must be explicitly evidenced before finalization.'
  );
  const reviewedNoGuidance = {
    status: 'not_provided',
    evidenceSource: 'official_company',
    evidenceUrl: 'https://example.com/earnings-release'
  };
  for (const [name, disposition, guide, complete] of [
    ['reviewed official document', reviewedNoGuidance, '', true],
    ['absent', undefined, '', false],
    ['null', null, '', false],
    ['primitive', 'not_provided', '', false],
    ['array', [], '', false],
    ['status only', { status: 'not_provided' }, '', false],
    ['nonofficial source', { ...reviewedNoGuidance, evidenceSource: 'reporting' }, '', false],
    ['missing URL', { ...reviewedNoGuidance, evidenceUrl: '' }, '', false],
    ['non-HTTPS URL', { ...reviewedNoGuidance, evidenceUrl: 'http://example.com/release' }, '', false],
    ['contradictory copy', reviewedNoGuidance, 'Quarterly outlook increased.', false],
    ['unresolved', { status: 'pending_review' }, '', false],
    ['unavailable', { status: 'unverified', reason: 'Release inaccessible', attemptedAt: source.generatedAt }, '', false]
  ]) {
    const narrative = {
      symbol: releasedAwaitingClose.symbol,
      reportDate: releasedAwaitingClose.reportDate,
      outcome: {
        interpretation: 'Revenue conversion and costs are the key post-release issues.',
        interpretationDisposition: { status: 'verified' },
        guide,
        guidanceDisposition: disposition
      },
      reaction: {}
    };
    assert.equal(narrativeEditorialComplete(releasedAwaitingClose, narrative), complete, name);
    const sidecar = buildEarningsNarrativeSidecar({
      ...source,
      rows: [{ ...releasedAwaitingClose, outcome: { ...releasedAwaitingClose.outcome, ...narrative.outcome } }]
    });
    assert.equal(sidecar.missingRows.length, complete ? 0 : 1, `${name}: sidecar completeness agrees`);
  }
}

function testUnavailableNarrativeDispositionsRequireAuditFields() {
  const source = deterministicVerifiedWeekFixture();
  const attemptedAt = '2026-01-08T22:05:00.000Z';
  const unavailable = structuredClone(source);
  unavailable.rows[0].outcome.interpretation = '';
  unavailable.rows[0].outcome.interpretationDisposition = {
    status: 'commentary_unavailable',
    reason: 'not_verified_for_current_run',
    attemptedAt
  };
  unavailable.rows[0].outcome.guide = '';
  unavailable.rows[0].outcome.guidanceDisposition = {
    status: 'unverified',
    reason: 'not_verified_for_current_run',
    attemptedAt
  };
  unavailable.rows[0].reaction.note = '';
  unavailable.rows[0].reaction.commentaryDisposition = {
    status: 'commentary_unavailable',
    reason: 'not_verified_for_current_run',
    attemptedAt
  };
  assert.deepEqual(validateEarningsWeekPayload(unavailable), []);

  const missingInterpretationAudit = structuredClone(unavailable);
  missingInterpretationAudit.rows[0].outcome.interpretationDisposition = { status: 'commentary_unavailable' };
  assert.match(
    validateEarningsWeekPayload(missingInterpretationAudit).join('\n'),
    /interpretationDisposition\.status commentary_unavailable requires blank copy, non-empty reason, and ISO attemptedAt/,
    'Staging validation must reject unavailable interpretation dispositions without audit fields.'
  );

  const missingGuidanceAudit = structuredClone(unavailable);
  missingGuidanceAudit.rows[0].outcome.guidanceDisposition = { status: 'unverified' };
  assert.match(
    validateEarningsWeekPayload(missingGuidanceAudit).join('\n'),
    /guidanceDisposition\.status unverified requires blank copy, non-empty reason, and ISO attemptedAt/,
    'Staging validation must reject unverified guidance dispositions without audit fields.'
  );

  const missingReactionAudit = structuredClone(unavailable);
  missingReactionAudit.rows[0].reaction.commentaryDisposition = { status: 'commentary_unavailable' };
  assert.match(
    validateEarningsWeekPayload(missingReactionAudit).join('\n'),
    /reaction\.commentaryDisposition\.status commentary_unavailable requires blank copy, non-empty reason, and ISO attemptedAt/,
    'Staging validation must reject unavailable reaction dispositions without audit fields.'
  );
}

function testClearEarningsNarrativePreservesOnlyPendingReview() {
  for (const statuses of [
    ['pending_review', 'pending_review', 'pending_review'],
    ['verified', 'verified', 'verified'],
    ['unverified', 'unverified', 'commentary_unavailable'],
    [undefined, undefined, undefined]
  ]) {
    const row = deterministicVerifiedWeekFixture().rows[0];
    const fields = [
      [row.outcome, 'guidanceDisposition'],
      [row.outcome, 'interpretationDisposition'],
      [row.reaction, 'commentaryDisposition']
    ];
    fields.forEach(([owner, field], index) => {
      if (statuses[index]) owner[field] = { status: statuses[index], reason: `Review ${field}` };
      else delete owner[field];
    });
    const before = structuredClone(row);
    const cleared = clearEarningsNarrative(row);
    assert.equal(cleared.outcome.guide, '');
    assert.equal(cleared.outcome.interpretation, '');
    assert.equal(cleared.reaction.note, '');
    const expected = structuredClone(before);
    expected.outcome.guide = '';
    expected.outcome.interpretation = '';
    expected.reaction.note = '';
    for (const [owner, field] of [
      [expected.outcome, 'guidanceDisposition'],
      [expected.outcome, 'interpretationDisposition'],
      [expected.reaction, 'commentaryDisposition']
    ]) {
      if (owner[field]?.status !== 'pending_review') delete owner[field];
    }
    assert.deepEqual(cleared, expected, 'Reset must preserve deterministic values and only pending-review dispositions.');
    assert.deepEqual(row, before, 'Reset must not mutate its input.');
    assert.notEqual(cleared, row);
    assert.notEqual(cleared.eps, row.eps);
    assert.notEqual(cleared.revenue, row.revenue);
    assert.notEqual(cleared.sourceAudit.selectedSources, row.sourceAudit.selectedSources);
    if (statuses[0] === 'pending_review') {
      assert.notEqual(cleared.outcome.guidanceDisposition, row.outcome.guidanceDisposition);
      assert.notEqual(cleared.outcome.interpretationDisposition, row.outcome.interpretationDisposition);
      assert.notEqual(cleared.reaction.commentaryDisposition, row.reaction.commentaryDisposition);
      cleared.outcome.guidanceDisposition.reason = 'Changed guidance review';
      cleared.outcome.interpretationDisposition.reason = 'Changed interpretation review';
      cleared.reaction.commentaryDisposition.reason = 'Changed reaction review';
    }
    cleared.eps.actual = 999;
    cleared.revenue.actual = 999;
    cleared.sourceAudit.selectedSources.slate = 'changed';
    assert.deepEqual(row, before, 'Nested output changes must remain isolated from the source row.');
  }
}

async function testResultRefreshDoesNotRebuildSlate() {
  const rows = buildRows([finnhubRow('REFRESH', {
    reportTiming: 'bmo',
    eps: {
      estimate: 1,
      actual: null
    },
    revenue: {
      estimate: 1000000000,
      actual: null
    }
  })], [profile('REFRESH')], { usListings: [usListing('REFRESH')] });
  const source = {
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: '2026-01-06T12:00:00.000Z',
    range: {
      from: '2026-01-05',
      to: '2026-01-09'
    },
    rows: [{
      ...rows[0],
      outcome: {
        ...rows[0].outcome,
        guide: 'Stale guide.',
        interpretation: 'Stale interpretation.'
      },
      reaction: {
        basis: 'unavailable',
        percent: null,
        fromDate: '',
        fromClose: null,
        toDate: '',
        toClose: null,
        status: 'pending',
        note: 'Stale reaction.',
        source: ''
      },
      sourceAudit: {
        ...rows[0].sourceAudit,
        scheduleVerification: {
          status: 'corroborated',
          primaryDate: rows[0].reportDate,
          secondaryDates: [rows[0].reportDate],
          official: null
        },
        yahoo: {}
      }
    }],
    secondaryRecoveryCandidates: [],
    summary: {
      counts: {
        total: 1,
        verified: 0,
        partial: 1,
        reactionComputed: 0,
        missingTiming: 0,
        missingRevenue: 0,
        missingMarketCap: 0,
        secondaryRecoveryCandidates: 0
      }
    },
    narrativeApply: {
      generatedAt: '2026-01-06T12:30:00.000Z',
      narrativeArtifact: 'generated/earnings_narrative.json',
      applied: [{ symbol: 'REFRESH', reportDate: '2026-01-06' }]
    }
  };
  const untouched = buildRows([finnhubRow('LATER', {
    reportDate: '2026-01-09',
    eps: { estimate: 1, actual: null },
    revenue: { estimate: 1000000000, actual: null }
  })], [profile('LATER')], { usListings: [usListing('LATER')] })[0];
  untouched.outcome.guide = 'Later guidance setup.';
  untouched.outcome.interpretation = 'Later company setup.';
  untouched.outcome.guidanceDisposition = { status: 'verified' };
  untouched.outcome.interpretationDisposition = { status: 'verified' };
  untouched.reaction = {
    ...source.rows[0].reaction,
    note: 'Later reaction context.',
    commentaryDisposition: { status: 'pending_review', reason: 'Awaiting close' }
  };
  source.rows.push(untouched);
  source.rows[0].outcome.guidanceDisposition = { status: 'pending_review', reason: 'Review new guidance' };
  source.rows[0].outcome.interpretationDisposition = { status: 'verified' };
  source.rows[0].reaction.commentaryDisposition = { status: 'commentary_unavailable' };
  source.summary.counts = computeEarningsWeekCounts(source.rows, source.secondaryRecoveryCandidates);
  const sourceBefore = structuredClone(source);
  const refreshData = {
    finnhubRows: [finnhubRow('REFRESH', {
      reportTiming: 'bmo',
      eps: {
        estimate: 1,
        actual: 1.5
      },
      revenue: {
        estimate: 1000000000,
        actual: 1250000000
      }
    })],
    earningsApiCompanyRowsBySymbol: {},
    yahooFetches: [{
      symbol: 'REFRESH',
      ok: true,
      status: 200,
      responseMs: 1,
      error: '',
      bars: [{
        date: '2026-01-05',
        close: 100
      }, {
        date: '2026-01-06',
        close: 110
      }]
    }]
  };
  const awaitingResult = await refreshEarningsResults(source, refreshData, {
    asOf: '2026-01-06T18:00:00.000Z',
    outputPath: 'generated/earnings_week.json'
  });
  const awaitingRow = awaitingResult.payload.rows[0];
  assert.equal(awaitingRow.reaction.status, 'awaiting_close');
  assert.equal(awaitingRow.actualsObservedAt, '2026-01-06T18:00:00.000Z', 'The first actuals observation uses the resolved refresh clock.');
  assert.equal(awaitingRow.lifecycle, 'released_awaiting_close');
  assert.equal(awaitingResult.changedRows, 1);
  assert.equal(awaitingRow.outcome.guide, '', 'Reported actuals must clear prior guidance.');
  assert.deepEqual(awaitingRow.outcome.guidanceDisposition, source.rows[0].outcome.guidanceDisposition);
  assert.equal(Object.hasOwn(awaitingRow.outcome, 'interpretationDisposition'), false);
  assert.equal(Object.hasOwn(awaitingRow.reaction, 'commentaryDisposition'), false);
  assert.deepEqual(awaitingResult.payload.rows[1], untouched, 'A future sibling must retain its full narrative and deterministic state.');
  assert.deepEqual(source, sourceBefore, 'Refreshing changed rows must not mutate the source week.');
  assert.equal(awaitingRow.outcome.interpretation, '', 'Reported actuals must invalidate pre-release commentary before the close response is available.');
  assert.equal(awaitingRow.reaction.note, '', 'Reported actuals must invalidate the prior reaction commentary before the close response is available.');

  const result = await refreshEarningsResults(awaitingResult.payload, refreshData, {
    asOf: '2026-01-06T22:00:00.000Z',
    outputPath: 'generated/earnings_week.json'
  });
  const row = result.payload.rows[0];

  assert.equal(result.refreshedRows, 1);
  assert.equal(row.sourceAudit.selectedSources.slate, 'finnhub');
  assert.equal(row.eps.actual, 1.5);
  assert.equal(row.actualsObservedAt, awaitingRow.actualsObservedAt, 'A same-event correction must retain the first actuals observation.');
  assert.equal(row.revenue.actual, 1250000000);
  assert.equal(row.reaction.status, 'computed');
  assert.equal(row.lifecycle, 'close_available');
  assert.equal(row.sourceStatus, 'verified');
  assert.equal(row.outcome.guide, '');
  assert.deepEqual(result.payload.rows[1], untouched);
  assert.equal(row.outcome.interpretation, '', 'Deterministic refresh must invalidate stale narrative.');
  assert.equal(row.reaction.note, '', 'Deterministic refresh must invalidate stale reaction narrative.');
  assert.equal(Object.prototype.hasOwnProperty.call(result.payload, 'narrativeApply'), false);
  assert.equal(result.payload.secondaryRecoveryCandidates.length, 0, 'Result refresh must not create a new secondary slate.');
}

async function testZacksResultRefreshObservationTimestamp() {
  const asOf = '2026-01-06T18:00:00.000Z';
  const pending = unknownTimingReactionRow();
  delete pending.actualsObservedAt;
  for (const metric of ['eps', 'revenue']) {
    pending[metric] = { ...pending[metric], actual: null, surprisePercent: null, result: 'pending' };
    pending.sourceAudit.zacks[metric] = { ...pending.sourceAudit.zacks[metric], actual: null, surprisePercent: null };
    pending.sourceAudit.selectedSources[metric].actual = 'none';
  }
  pending.outcome.overall = 'pending';
  pending.lifecycle = 'scheduled';
  const source = {
    schemaVersion: EARNINGS_WEEK_SCHEMA_VERSION,
    generatedAt: '2026-01-06T12:00:00.000Z',
    range: { from: '2026-01-05', to: '2026-01-09' },
    rows: [pending],
    summary: { counts: computeEarningsWeekCounts([pending]) },
    outputPath: 'generated/earnings_week.json'
  };
  const sourceBefore = structuredClone(source);
  assert.deepEqual(validateEarningsWeekPayload(source), []);
  for (const providerTime of ['2026-01-06T15:00:00.000Z', 'invalid-provider-time', undefined]) {
    const providerRow = unknownTimingReactionRow(providerTime);
    const result = await refreshEarningsResults(source, { zacksRows: [providerRow] }, { asOf });
    const row = result.payload.rows[0];
    assert.equal(row.eps.actual, 1.1);
    assert.equal(row.revenue.actual, 1100000000);
    assert.equal(row.actualsObservedAt, providerTime === '2026-01-06T15:00:00.000Z' ? providerTime : asOf);
    assert.deepEqual(validateEarningsWeekPayload(result.payload), []);

    const later = await refreshEarningsResults(result.payload, {
      zacksRows: [unknownTimingReactionRow('2026-01-07T15:00:00.000Z')]
    }, { asOf: '2026-01-07T18:00:00.000Z' });
    assert.equal(later.payload.rows[0].actualsObservedAt, row.actualsObservedAt,
      'A later Zacks refresh must preserve the first actuals observation.');
  }
  assert.deepEqual(source, sourceBefore, 'Zacks refresh must not mutate the source week.');
}

async function testManualRecoverySourceAuditRepair() {
  const recovered = deterministicVerifiedWeekFixture();
  delete recovered.rows[0].sourceAudit;
  assert.ok(validateEarningsWeekPayload(recovered).some((error) => error.includes('sourceAudit must be populated')));
  await assert.rejects(
    () => refreshEarningsResults(recovered, {}, { asOf: '2026-01-07T22:00:00.000Z' }),
    /missing sourceAudit\.selectedSources/
  );

  const repaired = repairRecoveredEarningsSourceAudit(recovered);
  assert.equal(repaired.rows[0].sourceAudit.recoveredFrom, 'manual_schedule_review');
  assert.equal(repaired.rows[0].sourceAudit.selectedSources.slate, 'finnhub');
  assert.deepEqual(validateEarningsWeekPayload(repaired), []);
  const refreshed = await refreshEarningsResults(repaired, {
    finnhubRows: [finnhubRow('VERIFY')],
    earningsApiCompanyRowsBySymbol: {},
    yahooFetches: [{
      symbol: 'VERIFY', ok: true, status: 200, responseMs: 1, error: '',
      bars: [{ date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 105 }]
    }]
  }, { asOf: '2026-01-07T22:00:00.000Z' });
  assert.deepEqual(validateEarningsWeekPayload(refreshed.payload), []);
}

async function testYahooReactionFetchesSkipRowsWithoutActualsAndPreserveOrder() {
  const sourceRows = buildRows([
    finnhubRow('SKIP', {
      reportTiming: 'amc',
      eps: { estimate: 1, actual: null },
      revenue: { estimate: 1000000000, actual: null }
    }),
    finnhubRow('OLD', { reportTiming: 'amc' }),
    finnhubRow('FRESH', { reportTiming: 'amc' })
  ], [profile('SKIP'), profile('OLD'), profile('FRESH')], {
    usListings: [usListing('SKIP'), usListing('OLD'), usListing('FRESH')]
  });
  const yahooCalls = [];
  const refreshData = await collectRefreshData({
    range: { from: '2026-01-06', to: '2026-01-10' },
    rows: sourceRows
  }, {
    asOf: '2026-01-07T22:00:00.000Z',
    timeoutMs: 1000,
    earningsApiUsage: 'generated/earningsapi_usage.json',
    earningsApiDailyLimit: 100,
    earningsApiReserve: 0
  }, {
    env: { FINNHUB_API_KEY: 'test' },
    fetchFinnhubCalendarRows: async () => [
      finnhubRow('SKIP', {
        reportTiming: 'amc',
        eps: { estimate: 1, actual: null },
        revenue: { estimate: 1000000000, actual: null }
      }),
      finnhubRow('OLD', { reportTiming: 'amc' }),
      finnhubRow('FRESH', { reportTiming: 'amc' })
    ],
    fetchYahooBars: async (symbol) => {
      yahooCalls.push(symbol);
      return {
        symbol,
        ok: true,
        status: 200,
        responseMs: 1,
        error: '',
        bars: [
          { date: '2026-01-06', close: 100 },
          { date: '2026-01-07', close: 101 }
        ]
      };
    }
  });
  assert.deepEqual(yahooCalls, ['OLD', 'FRESH']);
  assert.deepEqual(refreshData.yahooFetches.map((item) => item.symbol), ['OLD', 'FRESH']);
}

async function testYahooReactionFetchRetriesMissingReactionWindow() {
  async function collectReactionCase({ timing, asOf, barsForCall }) {
    const sourceRows = buildRows([
      finnhubRow('RETRY', { reportTiming: timing })
    ], [profile('RETRY')], {
      usListings: [usListing('RETRY')]
    });
    const source = {
      range: { from: '2026-01-06', to: '2026-01-10' },
      rows: sourceRows
    };
    const calls = [];
    const sleeps = [];
    const refreshData = await collectRefreshData(source, {
      asOf,
      timeoutMs: 1000,
      earningsApiUsage: 'generated/earningsapi_usage.json',
      earningsApiDailyLimit: 100,
      earningsApiReserve: 0
    }, {
      env: { FINNHUB_API_KEY: 'test' },
      sleep: async (delayMs) => sleeps.push(delayMs),
      fetchFinnhubCalendarRows: async () => [
        finnhubRow('RETRY', { reportTiming: timing })
      ],
      fetchYahooBars: async (symbol) => {
        calls.push(symbol);
        return {
          symbol,
          ok: true,
          status: 200,
          responseMs: 1,
          error: '',
          bars: barsForCall(calls.length)
        };
      }
    });
    const refreshed = await refreshEarningsResults(source, refreshData, { asOf });
    return { calls, sleeps, refreshed };
  }

  const bmoRecovered = await collectReactionCase({
    timing: 'bmo',
    asOf: '2026-01-06T22:00:00.000Z',
    barsForCall: (call) => call === 1
      ? [{ date: '2026-01-05', close: 100 }]
      : [{ date: '2026-01-05', close: 100 }, { date: '2026-01-06', close: 110 }]
  });
  assert.deepEqual(bmoRecovered.calls, ['RETRY', 'RETRY']);
  assert.equal(bmoRecovered.sleeps.length, 1);
  assert.equal(bmoRecovered.refreshed.payload.rows[0].reaction.status, 'computed');

  const exhausted = await collectReactionCase({
    timing: 'bmo',
    asOf: '2026-01-06T22:00:00.000Z',
    barsForCall: () => [{ date: '2026-01-05', close: 100 }]
  });
  assert.deepEqual(exhausted.calls, ['RETRY', 'RETRY', 'RETRY', 'RETRY']);
  assert.equal(exhausted.sleeps.length, 3);
  assert.equal(exhausted.refreshed.payload.rows[0].reaction.status, 'awaiting_close');

  const early = await collectReactionCase({
    timing: 'bmo',
    asOf: '2026-01-06T19:00:00.000Z',
    barsForCall: () => [{ date: '2026-01-05', close: 100 }]
  });
  assert.deepEqual(early.calls, ['RETRY']);
  assert.equal(early.sleeps.length, 0);

  const amcRecovered = await collectReactionCase({
    timing: 'amc',
    asOf: '2026-01-07T22:00:00.000Z',
    barsForCall: (call) => call === 1
      ? [{ date: '2026-01-06', close: 100 }]
      : [{ date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 110 }]
  });
  assert.deepEqual(amcRecovered.calls, ['RETRY', 'RETRY']);
  assert.equal(amcRecovered.sleeps.length, 1);
  assert.equal(amcRecovered.refreshed.payload.rows[0].reaction.status, 'computed');
  assert.ok(Math.abs(amcRecovered.refreshed.payload.rows[0].reaction.percent - 10) < 0.000001);
}

function testResultRefreshWaitsForReportWindow() {
  const source = deterministicVerifiedWeekFixture();
  const row = source.rows[0];

  assert.deepEqual(
    refreshTargetRows(source, '2026-01-05T12:00:00.000Z'),
    [],
    'Provider result refresh must wait for the report window.'
  );
  assert.deepEqual(
    refreshTargetRows(source, '2026-01-07T12:00:00.000Z').map((item) => item.symbol),
    [row.symbol],
    'The row becomes eligible after its report window arrives.'
  );
  const unknown = { ...row, reportTiming: 'unknown', eps: { ...row.eps, actual: null }, revenue: { ...row.revenue, actual: null } };
  assert.equal(reportWindowArrived(unknown, '2026-01-06T13:00:00.000Z'), true, 'TIME UNKNOWN rows are eligible on their report date so same-day actuals can be observed.');
}

async function testMixedResultRefreshAppliesSuccessfulRows() {
  const source = deterministicVerifiedWeekFixture();
  const retained = structuredClone(source.rows[0]);
  retained.symbol = 'RETAIN';
  retained.company = 'RETAIN Corp';
  retained.sourceAudit.finnhubProfile = {
    ...retained.sourceAudit.finnhubProfile,
    name: 'RETAIN Corp',
    ticker: 'RETAIN'
  };
  retained.sourceAudit.finnhubUsListing = usListing('RETAIN');
  source.rows.push(retained);
  source.narrativeApply.applied.push({ symbol: 'RETAIN', reportDate: retained.reportDate });
  source.summary.counts = computeEarningsWeekCounts(source.rows, source.secondaryRecoveryCandidates);
  const retainedBefore = structuredClone(retained);

  const result = await refreshEarningsResults(source, {
    finnhubRows: [finnhubRow('VERIFY', {
      eps: { estimate: 1, actual: 2 },
      revenue: { estimate: 1000000000, actual: 1300000000 }
    })],
    earningsApiCompanyRowsBySymbol: {},
    yahooFetches: [{
      symbol: 'VERIFY', ok: true, status: 200, responseMs: 1, error: '',
      bars: [{ date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 110 }]
    }, {
      symbol: 'RETAIN', ok: false, status: 500, responseMs: 1, error: 'Yahoo fixture failed',
      bars: []
    }],
    rowDiagnosticsByKey: {
      [earningsRowKey(retained)]: [{
        provider: 'finnhub',
        code: 'provider_row_unavailable',
        message: 'Finnhub returned no matching fixture row.'
      }, {
        provider: 'yahoo',
        code: 'reaction_unavailable',
        message: 'Yahoo fixture failed.'
      }]
    }
  }, {
    asOf: '2026-01-07T22:00:00.000Z'
  });

  const refreshed = result.payload.rows.find((row) => row.symbol === 'VERIFY');
  const carried = result.payload.rows.find((row) => row.symbol === 'RETAIN');
  assert.equal(refreshed.eps.actual, 2, 'A neighboring row failure must not discard a successful EPS refresh.');
  assert.equal(refreshed.revenue.actual, 1300000000);
  assert.equal(refreshed.outcome.interpretation, '', 'New actual results must invalidate pre-release commentary while the row awaits its reaction close.');
  assert.equal(refreshed.outcome.interpretationDisposition, undefined);
  assert.deepEqual(carried.eps, retainedBefore.eps, 'Only the failed row must retain its prior provider facts.');
  assert.deepEqual(carried.sourceAudit.resultRefresh.failures.map((failure) => failure.provider), ['finnhub', 'yahoo']);
  assert.equal(result.failedRows, 1);
  assert.deepEqual(validateEarningsWeekPayload(result.payload), []);

  const recovered = await refreshEarningsResults(result.payload, {
    finnhubRows: [finnhubRow('RETAIN', {
      eps: { estimate: 1, actual: 1.5 },
      revenue: { estimate: 1000000000, actual: 1250000000 }
    })],
    earningsApiCompanyRowsBySymbol: {},
    yahooFetches: [{
      symbol: 'RETAIN', ok: true, status: 200, responseMs: 1, error: '',
      bars: [{ date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 106 }]
    }],
    rowDiagnosticsByKey: {}
  }, {
    asOf: '2026-01-07T22:10:00.000Z'
  });
  const recoveredRow = recovered.payload.rows.find((row) => row.symbol === 'RETAIN');
  assert.equal(recoveredRow.eps.actual, 1.5);
  assert.equal(recoveredRow.revenue.actual, 1250000000);
  assert.equal(recoveredRow.sourceAudit.resultRefresh, undefined, 'A later successful row refresh must clear stale failure diagnostics.');
  assert.equal(recovered.failedRows, 0);
  assert.deepEqual(validateEarningsWeekPayload(recovered.payload), []);
}

function testCompanyReleaseTasksAreRetiredFromCanonicalWeek() {
  const source = embeddedWeekFixture();
  source.companyReleaseTasks = [{
    id: `${source.rows[0].reportDate}:${source.rows[0].symbol}:company-release`,
    symbol: source.rows[0].symbol,
    reportDate: source.rows[0].reportDate
  }];
  assert.match(
    validateEarningsWeekPayload(source).join(' '),
    /companyReleaseTasks is not part of the canonical Earnings week contract/
  );
}

function testWeekValidatorAcceptsDeterministicVerifiedRow() {
  const source = deterministicVerifiedWeekFixture();

  assert.equal(source.rows[0].sourceStatus, 'verified');
  validateWeekPayload(source);

  source.rows[0].scheduleVerificationStatus = 'primary_only';
  source.rows[0].sourceStatus = computeEarningsSourceStatus(source.rows[0]);
  assert.equal(source.rows[0].sourceStatus, 'partial', 'Top-level unconfirmed schedule status cannot compute as verified.');
  source.summary.counts = computeEarningsWeekCounts(source.rows, source.secondaryRecoveryCandidates);
  validateWeekPayload(source);
}

function testPublishedSummaryValidationIsStrict() {
  const published = publishedCanonicalWeekFixture();

  assert.deepEqual(validateEarningsWeekPayload(published, { mode: 'published' }), []);

  const debugSummary = structuredClone(published);
  debugSummary.summary.providerMode = 'zacks';
  debugSummary.summary.zacksGate = { ok: true };
  assert.match(
    validateEarningsWeekPayload(debugSummary, { mode: 'published' }).join(' '),
    /summary may only contain counts in published dashboard data/
  );

  const staleCounts = structuredClone(published);
  staleCounts.summary.counts = { total: -1 };
  assert.match(
    validateEarningsWeekPayload(staleCounts, { mode: 'published' }).join(' '),
    /summary\.counts must match published earnings rows/
  );

  const missingSummary = structuredClone(published);
  delete missingSummary.summary;
  assert.match(
    validateEarningsWeekPayload(missingSummary, { mode: 'published' }).join(' '),
    /summary must be an object in published dashboard data/
  );
}

function testNewEarningsNarrativeRowsStagePendingEditorialCompletion() {
  const week = {
    generatedAt: '2026-07-09T22:00:00.000Z',
    range: { from: '2026-07-06', to: '2026-07-10' },
    rows: [{
      symbol: 'NEW',
      reportDate: '2026-07-09',
      country: 'US',
      exchange: 'NASDAQ',
      marketCap: 30000000000,
      sourceAudit: { finnhubProfile: { industry: 'Technology' } },
      lifecycle: 'close_available',
      outcome: { overall: 'beat' },
      reaction: { status: 'computed' }
    }]
  };
  const staged = buildEarningsNarrativeSidecar(week, { rows: [] });

  assert.deepEqual(staged.missingRows, [{ symbol: 'NEW', reportDate: '2026-07-09' }]);
  assert.equal(staged.payload.rows.length, 1);
  assert.equal(staged.payload.rows[0].outcome.interpretation, '');
  const awaitingClose = buildEarningsNarrativeSidecar({
    ...week,
    rows: [{ ...week.rows[0], lifecycle: 'released_awaiting_close', reaction: { status: 'awaiting_close' } }]
  }, {
    rows: [{
      ...staged.payload.rows[0],
      outcome: { interpretation: 'Pre-event demand assumptions still frame the setup.', guide: '' },
      reaction: { note: '' }
    }]
  });
  assert.deepEqual(awaitingClose.missingRows, [{ symbol: 'NEW', reportDate: '2026-07-09' }], 'Awaiting-close rows must require release-time guidance review after actuals arrive.');

  const staleNarrative = {
    rows: [{
      ...staged.payload.rows[0],
      postReportRefreshRequired: false,
      outcome: { interpretation: 'Pre-report demand assumptions framed the setup.', guide: 'FY26 outlook reaffirmed.' },
      reaction: { note: 'Pre-report copy should never return after actuals arrive.' }
    }]
  };
  const invalidatedWeek = {
    ...week,
    rows: [{
      ...week.rows[0],
      outcome: { overall: 'mixed', guide: '', interpretation: '' },
      reaction: { status: 'computed', note: '' }
    }]
  };
  const invalidated = buildEarningsNarrativeSidecar(invalidatedWeek, staleNarrative);
  assert.deepEqual(invalidated.missingRows, [{ symbol: 'NEW', reportDate: '2026-07-09' }]);
  assert.equal(invalidated.payload.rows[0].outcome.interpretation, '');
  assert.equal(invalidated.payload.rows[0].postReportRefreshRequired, true);

  const completed = buildEarningsNarrativeSidecar(week, {
    rows: [{
      ...staged.payload.rows[0],
      outcome: { interpretation: 'Demand and margin expansion supported the result.', guide: 'FY26 outlook reaffirmed.' },
      reaction: { note: 'Demand and margin expansion supported the reaction.' }
    }]
  });
  assert.deepEqual(completed.missingRows, []);

  const refreshed = buildEarningsNarrativeSidecar(invalidatedWeek, {
    rows: [{
      ...invalidated.payload.rows[0],
      outcome: { interpretation: 'Margins and the forward outlook became the post-report focus.', guide: 'FY26 outlook reaffirmed.' },
      reaction: { note: 'Updated margin and outlook detail drove the post-report read.' }
    }]
  });
  assert.deepEqual(refreshed.missingRows, []);
  assert.equal(refreshed.payload.rows[0].postReportRefreshRequired, undefined);
  assert.equal(refreshed.payload.rows[0].outcome.interpretation, 'Margins and the forward outlook became the post-report focus.');
}

function testEarningsNarrativeCarryForwardIsRowScoped() {
  const row = (symbol) => ({
    symbol,
    reportDate: '2026-07-14',
    reportTiming: 'bmo',
    lifecycle: 'scheduled',
    eps: { estimate: 1, actual: null, surprisePercent: null, result: 'pending', basis: 'adjusted' },
    revenue: { estimate: 100, actual: null, surprisePercent: null, result: 'pending' },
    outcome: {
      overall: 'pending',
      guide: '',
      interpretation: `${symbol} demand setup`,
      interpretationDisposition: { status: 'verified' }
    },
    reaction: { status: 'pending', note: '' }
  });
  const previous = { rows: [row('AAA'), row('BBB')] };
  const next = structuredClone(previous);
  next.rows.push(row('NEW'));
  for (const item of next.rows) {
    item.outcome.interpretation = '';
    delete item.outcome.interpretationDisposition;
  }
  next.rows[0].eps.estimate = 1.1;
  next.rows[0].eps.actual = 1.2;
  next.rows[0].eps.result = 'beat';
  next.rows[0].outcome.overall = 'beat';
  next.rows[0].outcome.interpretation = 'Stale carried preview';
  next.rows[0].outcome.interpretationDisposition = { status: 'verified' };
  next.rows[1].lifecycle = 'awaiting_actual';
  next.rows[2].outcome.interpretation = 'Unreviewed staging copy';
  next.rows[2].outcome.interpretationDisposition = { status: 'verified' };

  const merged = mergeUnchangedEarningsNarrative(previous, next);
  assert.equal(merged.rows[0].outcome.interpretation, '', 'Changed deterministic facts must invalidate only that row.');
  assert.equal(merged.rows[1].outcome.interpretation, 'BBB demand setup', 'A row awaiting actuals must retain its reviewed pre-release thesis.');
  assert.equal(merged.rows[1].outcome.interpretationDisposition.status, 'verified');
  assert.equal(merged.rows[2].outcome.interpretation, '', 'A new row cannot import verified narrative from deterministic staging.');
  assert.equal(merged.rows[2].outcome.interpretationDisposition, undefined);

  const priorReleased = {
    rows: [{
      ...row('CCC'),
      lifecycle: 'released_awaiting_close',
      eps: { estimate: 1, actual: 1.2, surprisePercent: 20, result: 'beat', basis: 'adjusted' },
      revenue: { estimate: 100, actual: null, surprisePercent: null, result: 'pending' },
      outcome: {
        overall: 'beat',
        guide: '',
        guidanceDisposition: {
          status: 'not_provided',
          evidenceSource: 'official_company',
          evidenceUrl: 'https://investors.example.test/earnings'
        },
        interpretation: 'EPS strength was the verified release takeaway.',
        interpretationDisposition: { status: 'verified' }
      },
      reaction: { status: 'awaiting_close', note: '' }
    }]
  };
  const closeArrived = structuredClone(priorReleased);
  closeArrived.rows[0].lifecycle = 'close_available';
  closeArrived.rows[0].reaction = {
    status: 'computed',
    basis: 'same_day_close',
    percent: 2.5,
    fromDate: '2026-07-14',
    fromClose: 100,
    toDate: '2026-07-14',
    toClose: 102.5,
    note: 'Deterministic staging copy must not be trusted.'
  };
  const mergedClose = mergeUnchangedEarningsNarrative(priorReleased, closeArrived);
  assert.equal(mergedClose.rows[0].outcome.interpretation, 'EPS strength was the verified release takeaway.');
  assert.equal(mergedClose.rows[0].outcome.interpretationDisposition.status, 'verified');
  assert.equal(mergedClose.rows[0].outcome.guidanceDisposition.status, 'not_provided');
  assert.equal(mergedClose.rows[0].reaction.note, '', 'A newly available close reaction must only invalidate reaction commentary.');
  assert.equal(mergedClose.rows[0].reaction.commentaryDisposition, undefined);
}

function testRepeatedEarningsNarrativeResetsSameFieldOnly() {
  const row = (symbol, company, interpretation) => ({
    symbol,
    company,
    exchange: 'NYSE',
    country: 'US',
    currency: 'USD',
    marketCap: 50000000000,
    reportDate: '2026-07-14',
    reportTiming: 'bmo',
    lifecycle: 'scheduled',
    eps: { estimate: 1, actual: null, surprisePercent: null, result: 'pending', basis: 'adjusted' },
    revenue: { estimate: 100, actual: null, surprisePercent: null, result: 'pending' },
    outcome: {
      overall: 'pending',
      guide: '',
      interpretation,
      interpretationDisposition: { status: 'verified' }
    },
    reaction: { status: 'pending', note: '' }
  });
  const week = {
    rows: [
      row('AAA', 'Acme Analytics Inc.', 'Reusable revenue cadence and margin execution remain the key read.'),
      row('BBB', 'Beta Systems Corp.', 'Reusable revenue cadence and margin execution remain the key read.'),
      row('UNQ', 'Unique Holdings Inc.', 'Unique backlog conversion remains the company-specific setup.'),
      {
        ...row('GDA', 'Guide Alpha Inc.', 'Guide Alpha product mix is the setup.'),
        outcome: {
          overall: 'beat',
          interpretation: 'Guide Alpha product mix is the setup.',
          interpretationDisposition: { status: 'verified' },
          guide: 'Management reaffirmed full-year margin and revenue targets.',
          guidanceDisposition: { status: 'verified' }
        }
      },
      {
        ...row('GDB', 'Guide Beta Inc.', 'Guide Beta channel demand is the setup.'),
        outcome: {
          overall: 'beat',
          interpretation: 'Guide Beta channel demand is the setup.',
          interpretationDisposition: { status: 'verified' },
          guide: 'Management reaffirmed full-year margin and revenue targets.',
          guidanceDisposition: { status: 'verified' }
        }
      },
      row('GOOG', 'Alphabet Inc', 'Search monetization, cloud margin, and AI spending discipline drive the read.'),
      row('GOOGL', 'Alphabet Inc', 'Search monetization, cloud margin, and AI spending discipline drive the read.'),
      {
        ...row('SIB', 'Same Issuer Inc', 'Same Issuer subscription retention is the decisive earnings question.'),
        reportDate: '2026-07-21'
      },
      row('SIA', 'Same Issuer Inc', 'Same Issuer subscription retention is the decisive earnings question.')
    ]
  };

  const reset = resetRepeatedEarningsNarrativeForEditorial(week);
  const bySymbol = new Map(reset.rows.map((item) => [item.symbol, item]));
  assert.equal(bySymbol.get('AAA').outcome.interpretation, '');
  assert.equal(bySymbol.get('AAA').outcome.interpretationDisposition.status, 'pending_review');
  assert.equal(bySymbol.get('BBB').outcome.interpretation, '');
  assert.equal(bySymbol.get('UNQ').outcome.interpretationDisposition.status, 'verified');
  assert.equal(bySymbol.get('GDA').outcome.guide, '');
  assert.equal(bySymbol.get('GDA').outcome.guidanceDisposition.status, 'pending_review');
  assert.equal(bySymbol.get('GDA').outcome.interpretation, 'Guide Alpha product mix is the setup.');
  assert.equal(bySymbol.get('GDB').outcome.guide, '');
  assert.equal(bySymbol.get('GOOG').outcome.interpretationDisposition.status, 'verified');
  assert.equal(bySymbol.get('GOOGL').outcome.interpretationDisposition.status, 'verified');
  assert.equal(bySymbol.get('SIA').outcome.interpretationDisposition.status, 'pending_review');
  assert.equal(bySymbol.get('SIB').outcome.interpretationDisposition.status, 'pending_review');
}


async function main() {
  testFinnhubPrimaryAcceptance();
  testMetricComparisonsUseDisplayedPrecision();
  testActualObservationRule();
  testUsListingEligibilityUsesExactDirectorySymbol();
  testPrimaryScheduleVerification();
  testProviderScheduleRetryAndPreparationFallbacks();
  testEmptyEarningsPublicationRecovery();
  await testEarningsApiCalendarStopsAfterQuotaResponse();
  testAlphaVantageCalendarBackupFlow();
  testSkipEarningsApiDoesNotReadUsageLedger();
  await testRefreshEarningsApiIsOptIn();
  await testPaidRefresh429SettlementAndStop();
  await testPaidBuild429ControlsAndAccounting();
  testZacksPrimaryBuildContract();
  testZacksListingFilterUsesFinnhubDirectory();
  testUnknownTimingActualObservationDrivesReactionBasis();
  await testZacksEventFetchUsesDirectDateEndpoint();
  await testZacksEventFetchRetriesTransientSessionChallenge();
  await testZacksDirectCalendarDoesNotRequirePageControls();
  testZacksBrowserRuntimeDiagnostics();
  testEarningsGuidanceChoosesSameEventFiling();
  testEarningsGuidanceExhibitSelectionUsesWrapperLabels();
  testEarningsGuidanceExhibitSelectionPrefersDetailTableMetadata();
  testEarningsGuidanceSignalsAndIndex();
  await testEarningsGuidanceEvidenceIncludesLegacyBackupRows();
  await testEarningsGuidanceEvidenceRetriesSecRateLimits();
  await testEarningsGuidanceEvidenceKeepsUnavailableAfterSecRateLimitExhaustion();
  testSecondaryRecoveryAndRevenueComparison();
  testApplyEarningsNarrative();
  testEarningsNarrativeCompletenessIsDeferredToEditorialFinalization();
  testUnavailableNarrativeDispositionsRequireAuditFields();
  testCompanyReleaseTasksAreRetiredFromCanonicalWeek();
  testWeekValidatorAcceptsDeterministicVerifiedRow();
  testPublishedSummaryValidationIsStrict();
  testResultRefreshWaitsForReportWindow();
  testClearEarningsNarrativePreservesOnlyPendingReview();
  await testResultRefreshDoesNotRebuildSlate();
  await testZacksResultRefreshObservationTimestamp();
  await testManualRecoverySourceAuditRepair();
  await testYahooReactionFetchesSkipRowsWithoutActualsAndPreserveOrder();
  await testYahooReactionFetchRetriesMissingReactionWindow();
  await testMixedResultRefreshAppliesSuccessfulRows();
  testNewEarningsNarrativeRowsStagePendingEditorialCompletion();
  testEarningsNarrativeCarryForwardIsRowScoped();
  testRepeatedEarningsNarrativeResetsSameFieldOnly();
  console.log('Earnings week tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
