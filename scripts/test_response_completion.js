'use strict';

// Exercise the private production readers against real Node HTTP response
// streams on loopback. No public host or credential is contacted.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const Module = require('module');
const path = require('path');
const { execFile } = require('child_process');

const root = path.resolve(__dirname, '..');
let mode = 'complete';
let statusCode = 200;
let standaloneHolidayRequests = 0;
const server = http.createServer((request, response) => {
  if (request.url === '/standalone-holiday') standaloneHolidayRequests += 1;
  if (mode === 'preHeader') {
    response.socket.destroy();
    return;
  }
  if (mode === 'truncated' || mode === 'headersOnly') {
    response.writeHead(statusCode, { 'Content-Length': '1000', 'Retry-After': '17' });
    if (mode === 'truncated') response.write('{"partial":');
    else response.flushHeaders();
    setTimeout(() => response.destroy(), 5);
    return;
  }
  if (mode === 'idle') return;
  if (mode === 'large') {
    response.writeHead(200);
    response.end(Buffer.alloc(128 * 1024 + 1, 97));
    return;
  }
  if (mode === 'parse') {
    response.writeHead(200);
    response.end('not json');
    return;
  }
  const body = statusCode === 404 ? 'not found' : '{"ok":true}';
  response.writeHead(statusCode, { 'Content-Length': Buffer.byteLength(body), 'Retry-After': '17' });
  response.end(body);
});

function loadTestModule(relativePath, { exports = [], requireOverrides = {}, append = '' } = {}) {
  const filename = path.join(root, relativePath);
  const expose = exports.map((name) => `module.exports.__test_${name} = ${name};`).join('\n');
  const source = `${fs.readFileSync(filename, 'utf8')}\n${append}\n${expose}\n`;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = (request) => Object.prototype.hasOwnProperty.call(requireOverrides, request)
    ? requireOverrides[request]
    : originalRequire(request);
  loaded._compile(source, filename);
  return loaded.exports;
}

function loadPrivateReader(relativePath, exportName) {
  return loadTestModule(relativePath, { append: `module.exports.__responseTestReader = ${exportName};` }).__responseTestReader;
}

function resultWithin(promise, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('reader did not settle')), timeoutMs);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function rejectedWith(promise, message, label) {
  try {
    await promise;
  } catch (error) {
    assert.match(error.message, message, label);
    return error;
  }
  assert.fail(label || 'expected rejection');
}

function requestJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try { resolve({ status: response.statusCode, payload: JSON.parse(body) }); }
        catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execNode(source, args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', source, ...args], { cwd: root, timeout: 10000 }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    });
  });
}

async function verifyLocalRefreshContinuation() {
  const originalCreateServer = https.createServer;
  https.createServer = (_tlsOptions, handler) => http.createServer(handler);
  const testFs = Object.create(fs);
  testFs.readFileSync = (filename, ...args) => ['synthetic-cert', 'synthetic-key'].includes(String(filename))
    ? 'unused-by-loopback-server'
    : fs.readFileSync(filename, ...args);
  const rows = [
    { ticker: 'GOOD', sourceSymbol: 'GOOD', section: 'equity' },
    { ticker: 'BAD', sourceSymbol: 'BAD', section: 'equity' }
  ];
  const makeDependencies = (state) => ({
    readChartableRows: () => rows,
    fetchSeries: async (row) => {
      state.chartCalls += 1;
      await wait(40);
      if (!state.recover || row.ticker === 'BAD') throw new Error(`synthetic failure for ${row.ticker}`);
      return { ticker: row.ticker, sourceSymbol: row.sourceSymbol, bars: [{ date: '2026-12-10', close: 10 }] };
    },
    roundChartPayload: (payload) => payload,
    isoDateFromDate: (date) => date.toISOString().slice(0, 10)
  });
  const state = { recover: true, chartCalls: 0, cryptoCalls: 0 };
  const cryptoStats = {
    fetchCryptoStats: async () => {
      state.cryptoCalls += 1;
      await wait(40);
      if (!state.recover) throw new Error('synthetic crypto failure');
      return { fetchedAt: new Date().toISOString(), stats: [{ sym: 'FNG', price: '50' }], dominance: null, availability: { failures: [] } };
    }
  };
  const loaded = loadTestModule('scripts/local_market_server.js', {
    exports: ['createServer'],
    requireOverrides: {
      fs: testFs,
      './fetch_chart_data': makeDependencies(state),
      './fetch_crypto_stats': cryptoStats
    }
  });
  const server = loaded.__test_createServer({
    host: '127.0.0.1', port: 0, input: path.join(root, 'daily_financial_news.html'),
    cert: 'synthetic-cert', key: 'synthetic-key', days: 5, sourceTimeoutMs: 150, cacheMs: 0, concurrency: 2
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/market-refresh?fresh=1`;
  try {
    const [first, second] = await Promise.all([requestJson(url), requestJson(url)]);
    assert.strictEqual(first.payload.ok, true);
    assert.strictEqual(second.payload.ok, true);
    assert.deepStrictEqual(first.payload.series.map((item) => item.ticker), ['GOOD']);
    assert.ok(first.payload.errors.some((item) => item.ticker === 'BAD'));
    assert.strictEqual(state.chartCalls, 2, 'the two concurrent callers must share one refresh with two ticker calls');
    assert.strictEqual(state.cryptoCalls, 1, 'the two concurrent callers must share one Crypto refresh');

    const failureState = { recover: false, chartCalls: 0, cryptoCalls: 0 };
    const retryServer = loadTestModule('scripts/local_market_server.js', {
      exports: ['createServer'],
      requireOverrides: {
        fs: testFs,
        './fetch_chart_data': makeDependencies(failureState),
        './fetch_crypto_stats': {
          fetchCryptoStats: async () => {
            failureState.cryptoCalls += 1;
            if (!failureState.recover) throw new Error('synthetic crypto failure');
            return { fetchedAt: new Date().toISOString(), stats: [{ sym: 'FNG', price: '50' }], dominance: null, availability: { failures: [] } };
          }
        }
      }
    });
    const retryServerInstance = retryServer.__test_createServer({
      host: '127.0.0.1', port: 0, input: path.join(root, 'daily_financial_news.html'),
      cert: 'synthetic-cert', key: 'synthetic-key', days: 5, sourceTimeoutMs: 150, cacheMs: 0, concurrency: 2
    });
    await new Promise((resolve) => retryServerInstance.listen(0, '127.0.0.1', resolve));
    try {
      const retryUrl = `http://127.0.0.1:${retryServerInstance.address().port}/api/market-refresh?fresh=1`;
      const failed = await requestJson(retryUrl);
      assert.strictEqual(failed.status, 502);
      assert.strictEqual(failed.payload.ok, false);
      failureState.recover = true;
      const recovered = await requestJson(retryUrl);
      assert.strictEqual(recovered.status, 200);
      assert.strictEqual(recovered.payload.ok, true, 'failed inFlight work must clear for a later refresh');
      assert.strictEqual(failureState.cryptoCalls, 2);
      assert.strictEqual(failureState.chartCalls, 4);
    } finally {
      await new Promise((resolve) => retryServerInstance.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    https.createServer = originalCreateServer;
  }
}

async function verifyHolidayFailOpenContinuation() {
  const continuation = new Error('__holiday_check_continued__');
  const existingDashboard = path.join(root, 'daily_financial_news.html');
  const existingCandidateSentinel = path.join(root, 'README.md');
  const loaded = loadTestModule('scripts/run_daily_update.js', {
    exports: ['main'],
    requireOverrides: {
      './market_calendar': { scheduledFullMarketClosure: async () => { throw new Error('synthetic holiday response failure'); } }
    },
    append: `validateScheduledStart = () => true;\nparseArgs = ((original) => (...args) => { const parsed = original(...args); parsed.prepareEditorialDir = 'synthetic-test-only'; return parsed; })(parseArgs);\nprepareEditorialWorkspace = async () => { throw new Error('${continuation.message}'); };`
  });
  const oldArgv = process.argv;
  process.argv = ['node', 'scripts/run_daily_update.js', 'prepare', '--morning', '--scheduled', '--candidate', existingCandidateSentinel];
  try {
    await assert.rejects(loaded.__test_main(), new RegExp(continuation.message));
  } finally {
    process.argv = oldArgv;
  }
}

async function verifyHolidayStandaloneChild(url) {
  const rootLiteral = JSON.stringify(root);
  const moduleAppendLiteral = JSON.stringify(`\nvalidateScheduledStart = () => true;\nparseArgs = ((original) => (...args) => { const parsed = original(...args); parsed.prepareEditorialDir = 'synthetic-test-only'; return parsed; })(parseArgs);\nprepareEditorialWorkspace = async () => { throw new Error('__holiday_child_continued__'); };\nmodule.exports.__test_main = main;\n`);
  const childSource = `
    const fs = require('fs');
    const http = require('http');
    const https = require('https');
    const Module = require('module');
    const path = require('path');
    const root = ${rootLiteral};
    const originalGet = https.get;
    const loopbackUrl = process.argv[1];
    https.get = (_url, options, callback) => http.get(loopbackUrl, options, callback);
    delete process.env.DASHBOARD_TEST_NO_API_CREDENTIALS;
    process.env.FINNHUB_API_KEY = 'SYNTHETIC';
    const filename = path.join(root, 'scripts/run_daily_update.js');
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    const appended = ${moduleAppendLiteral};
    loaded._compile(fs.readFileSync(filename, 'utf8') + appended, filename);
    const oldArgv = process.argv;
    process.argv = ['node', filename, 'prepare', '--morning', '--scheduled', '--candidate', path.join(root, 'README.md')];
    loaded.exports.__test_main().then(() => {
      throw new Error('scheduled preparation did not reach the continuation sentinel');
    }, (error) => {
      if (error.message !== '__holiday_child_continued__') throw error;
      process.stdout.write('HOLIDAY_CONTINUED_WITHOUT_OTHER_CHILD_HANDLES\\n');
    }).finally(() => {
      process.argv = oldArgv;
      https.get = originalGet;
    }).catch((error) => {
      process.stderr.write(String(error.stack || error) + '\\n');
      process.exitCode = 1;
    });
  `;
  mode = 'truncated';
  statusCode = 200;
  standaloneHolidayRequests = 0;
  const standaloneUrl = new URL(url);
  standaloneUrl.pathname = '/standalone-holiday';
  standaloneUrl.search = '';
  const result = await execNode(childSource, [standaloneUrl.toString()]);
  assert.match(result.stdout, /HOLIDAY_CONTINUED_WITHOUT_OTHER_CHILD_HANDLES/);
  assert.strictEqual(standaloneHolidayRequests, 1, `the standalone child must make one loopback request; child stderr: ${result.stderr}`);
  assert.match(result.stderr, /(?:response.*(?:aborted|closed|ended).*completion|aborted)/i);
  assert.doesNotMatch(result.stderr, /FINNHUB_API_KEY is not configured/i);
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${server.address().port}/synthetic`;
  const originalHttpsGet = https.get;
  const originalHttpGet = http.get;
  const observeResponse = (response, callback) => {
    if (mode === 'incompleteEnd') response.prependOnceListener('end', () => { response.complete = false; });
    if (mode === 'responseError') {
      response.once('data', () => response.emit('error', new Error('synthetic response stream error')));
    }
    callback(response);
  };
  http.get = (...args) => {
    const requested = args[0] instanceof URL ? args[0] : new URL(String(args[0]));
    const callbackIndex = typeof args.at(-1) === 'function' ? args.length - 1 : -1;
    if (requested.port !== String(server.address().port) || callbackIndex < 0) return originalHttpGet(...args);
    const callback = args[callbackIndex];
    args[callbackIndex] = (response) => observeResponse(response, callback);
    return originalHttpGet(...args);
  };
  https.get = (_url, options, callback) => {
    if (mode === 'preHeader') return http.get(localUrl, options);
    return originalHttpGet(localUrl, options, (response) => observeResponse(response, callback));
  };
  const cases = [
    ['crypto JSON', 'scripts/fetch_crypto_stats.js', 'fetchJson', (reader) => reader('https://synthetic.invalid/', 150)],
    ['Week Ahead text', 'scripts/fetch_week_ahead.js', 'requestText', (reader) => reader('https://synthetic.invalid/', 150)],
    ['asset JSON', 'scripts/fetch_asset_allocation.js', 'fetchJson', (reader) => reader('https://synthetic.invalid/', 150)],
    ['asset drain', 'scripts/fetch_asset_allocation.js', 'fetchUrl', (reader) => reader(localUrl, 150)],
    ['holiday JSON', 'scripts/market_calendar.js', 'requestJson', (reader) => reader('https://synthetic.invalid/', 150)],
    ['chart text', 'scripts/fetch_chart_data.js', 'fetchText', (reader) => reader('https://synthetic.invalid/', { timeoutMs: 150 })],
    ['Earnings build JSON', 'scripts/earnings_week_build.js', 'fetchJson', (reader) => reader('https://synthetic.invalid/', { timeoutMs: 150 })],
    ['Earnings build text', 'scripts/earnings_week_build.js', 'fetchText', (reader) => reader('https://synthetic.invalid/', { timeoutMs: 150 })],
    ['Earnings refresh JSON', 'scripts/earnings_week.js', 'fetchJson', (reader) => reader('https://synthetic.invalid/', { timeoutMs: 150 })]
  ];

  try {
    const reports = [];
    for (const [name, file, exportName, invoke] of cases) {
      const reader = loadPrivateReader(file, exportName);
      mode = 'complete'; statusCode = 200;
      const complete = await resultWithin(invoke(reader));
      if (name === 'asset drain') assert.strictEqual(complete, undefined);
      else if (name === 'Week Ahead text' || name === 'chart text') assert.strictEqual(complete, '{"ok":true}');
      else if (name.startsWith('Earnings build')) assert.strictEqual(complete.ok, true);
      else if (name === 'Earnings refresh JSON') assert.strictEqual(complete.ok, true);
      else assert.deepStrictEqual(complete, { ok: true });

      if (['crypto JSON', 'asset JSON', 'holiday JSON', 'Earnings build JSON', 'Earnings refresh JSON'].includes(name)) {
        mode = 'parse'; statusCode = 200;
        if (name.startsWith('Earnings')) {
          const malformed = await resultWithin(invoke(reader));
          assert.strictEqual(malformed.ok, false);
          assert.ok(malformed.parseError);
        } else {
          await assert.rejects(resultWithin(invoke(reader)), /JSON/);
        }
      }

      for (const failureMode of ['truncated', 'headersOnly', 'incompleteEnd', 'responseError']) {
        mode = failureMode; statusCode = 200;
        const partial = resultWithin(invoke(reader));
        if (name.startsWith('Earnings build') || name === 'Earnings refresh JSON') {
          const failure = await partial;
          assert.strictEqual(failure.ok, false, `${name} must return a failed diagnostic for ${failureMode}`);
          assert.strictEqual(failure.status, 200);
          assert.ok(failure.parseError || failure.error);
        } else {
          const error = await rejectedWith(partial, /before completion|incomplete|aborted|stream error/i, `${name} must reject ${failureMode}`);
          if (failureMode === 'truncated' && name === 'chart text') {
            assert.strictEqual(error.statusCode, 200);
            assert.strictEqual(error.transient, true);
            assert.strictEqual(error.headers['retry-after'], '17');
          }
          if (failureMode === 'truncated' && name === 'Week Ahead text') {
            assert.strictEqual(error.status, 200);
            assert.strictEqual(error.transient, true);
            assert.strictEqual(error.headers['retry-after'], '17');
          }
        }
      }
      for (const httpStatus of [404, 429]) {
        mode = 'truncated'; statusCode = httpStatus;
        const partial = resultWithin(invoke(reader));
        const diagnostic = name.startsWith('Earnings build') || name === 'Earnings refresh JSON';
        if (diagnostic) {
          const failure = await partial;
          assert.strictEqual(failure.ok, false);
          assert.strictEqual(failure.status, httpStatus);
          assert.strictEqual(failure.headers['retry-after'], '17');
          assert.ok(failure.parseError || failure.error);
        } else if (name === 'chart text') {
          await assert.rejects(partial, (error) => {
            assert.strictEqual(error.statusCode, httpStatus);
            assert.strictEqual(error.headers['retry-after'], '17');
            assert.strictEqual(error.transient, httpStatus === 429);
            return true;
          });
        } else if (name === 'Week Ahead text') {
          await assert.rejects(partial, (error) => {
            assert.strictEqual(error.status, httpStatus);
            assert.strictEqual(error.headers['retry-after'], '17');
            assert.strictEqual(error.transient, httpStatus === 429);
            return true;
          });
        } else {
          await assert.rejects(partial, /before completion|incomplete|aborted/i);
        }
      }
      if (name.startsWith('Earnings')) {
        mode = 'preHeader'; statusCode = 200;
        const failure = await resultWithin(invoke(reader));
        assert.strictEqual(failure.ok, false);
        assert.strictEqual(failure.status, 0);
        assert.deepStrictEqual(failure.headers, {});
      }
      mode = 'idle'; statusCode = 200;
      let idleResult;
      let idleRejected = false;
      try {
        idleResult = await resultWithin(invoke(reader), 900);
      } catch (error) {
        if (error.message === 'reader did not settle') throw error;
        idleRejected = true;
      }
      if (!idleRejected) {
        assert.strictEqual(idleResult?.ok, false, `${name} must report its idle timeout`);
        assert.ok(idleResult.parseError || idleResult.error);
        if (name.startsWith('Earnings')) {
          assert.strictEqual(idleResult.status, 0);
          assert.deepStrictEqual(idleResult.headers, {});
        }
      }
      reports.push(`${name}: complete, body-disconnect, headers-only, incomplete-end, stream-error, 404/429, timeout${name.startsWith('Earnings') ? ', pre-header status 0' : ''}`);
    }

    const weekAhead = loadPrivateReader('scripts/fetch_week_ahead.js', 'requestText');
    mode = 'complete'; statusCode = 404;
    await assert.rejects(resultWithin(weekAhead('https://synthetic.invalid/', 150)), (error) => {
      assert.strictEqual(error.status, 404);
      assert.strictEqual(error.headers['retry-after'], '17');
      assert.strictEqual(error.transient, undefined);
      return /HTTP 404/.test(error.message);
    });
    mode = 'truncated'; statusCode = 429;
    await assert.rejects(resultWithin(weekAhead('https://synthetic.invalid/', 150)), (error) => {
      assert.strictEqual(error.status, 429);
      assert.strictEqual(error.headers['retry-after'], '17');
      assert.strictEqual(error.transient, true);
      return /HTTP 429|before completion|incomplete|aborted/i.test(error.message);
    });
    reports.push('Week Ahead: 404/429 status, headers, retry classification');
    const holiday = loadPrivateReader('scripts/market_calendar.js', 'requestJson');
    mode = 'large'; statusCode = 200;
    await assert.rejects(resultWithin(holiday('https://synthetic.invalid/', 150)), /128 KiB/);
    reports.push('holiday JSON: response byte cap');
    await verifyLocalRefreshContinuation();
    reports.push('local refresh: shared inFlight, ticker isolation, failure reset/recovery');
    await verifyHolidayFailOpenContinuation();
    reports.push('scheduled holiday check: rejection continues into preparation');
    await verifyHolidayStandaloneChild(localUrl);
    reports.push('scheduled holiday check: standalone child exits after rejected HTTP response');
    process.stdout.write(`${reports.join('\n')}\n`);
  } finally {
    https.get = originalHttpsGet;
    http.get = originalHttpGet;
    await new Promise((resolve) => server.close(resolve));
  }
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
