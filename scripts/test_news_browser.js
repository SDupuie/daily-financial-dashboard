const assert = require('assert/strict');
const { EventEmitter } = require('events');
const { createNewsBrowserReader } = require('./news_browser');

const ARTICLE_URL = 'https://www.coindesk.com/markets/fixture';
const POLICY = {
  timeoutMs: 1000,
  maxHeaderBytes: 65536,
  maxBodyBytes: 8_000_000,
  maxDecodedBytes: 1_000_000,
  maxRedirects: 5,
  allowRedirect: (next, current) => next.origin === current.origin,
  stopWhen: (html) => html.includes('[enough]') && html.includes('[published]')
};

// A protocol fixture, not a live publisher or a browser. It supplies only the
// events/commands exercised by the transport so byte and failure paths stay deterministic.
function fakeChromium(plans = [{}], launchImplementation) {
  const calls = { launches: 0, browserCloses: 0, contexts: [], requests: [], blocked: [] };
  const browser = {
    async close() { calls.browserCloses += 1; },
    async newContext(options) {
      const plan = plans[calls.contexts.length] || {};
      const record = { options, closes: 0, reads: 0, bytes: 0, commands: [] };
      calls.contexts.push(record);
      const session = new EventEmitter();
      let navigationReject;
      let url;
      let route;
      let stage;
      let requestId;
      let offset = 0;
      let sequence = 0;
      const emitRequest = (target) => {
        url = target;
        route = plan.routes?.[new URL(url).pathname] || plan;
        stage = 'request';
        requestId = `request-${sequence++}`;
        calls.requests.push(url);
        session.emit('Fetch.requestPaused', {
          requestId, networkId: 'network', resourceType: 'Document', request: { url }
        });
      };
      session.send = async (method, params) => {
        record.commands.push({ method, params });
        if (method === 'Fetch.failRequest') {
          calls.blocked.push(params.requestId);
        } else if (method === 'Fetch.continueRequest') {
          if (stage === 'request') {
            stage = 'response';
            queueMicrotask(() => {
              if (plan.subresource) session.emit('Fetch.requestPaused', {
                requestId: 'image', resourceType: 'Image', request: { url: 'https://assets.example/fixture.png' }
              });
              session.emit('Fetch.requestPaused', {
                requestId, networkId: 'network', resourceType: 'Document', request: { url },
                responseStatusCode: route.status || 200,
                responseHeaders: route.headers || [{ name: 'Content-Type', value: 'text/html' }]
              });
            });
          } else {
            const location = route.headers.find((header) => header.name.toLowerCase() === 'location').value;
            queueMicrotask(() => emitRequest(new URL(location, url).href));
          }
        } else if (method === 'Fetch.takeResponseBodyAsStream') {
          offset = 0;
          return { stream: 'body' };
        } else if (method === 'IO.read') {
          record.reads += 1;
          if (route.readError) throw new Error(route.readError);
          const body = Buffer.from(route.html || 'Synthetic article fixture.');
          const chunk = body.subarray(offset, offset + Math.min(params.size, route.chunkBytes || Infinity));
          offset += chunk.length;
          record.bytes += chunk.length;
          session.emit('Network.dataReceived', {
            requestId: 'network', encodedDataLength: route.encodedChunkBytes ?? chunk.length
          });
          return { data: chunk.toString('base64'), base64Encoded: true, eof: offset >= body.length };
        }
        return {};
      };
      const context = {
        async close() { record.closes += 1; navigationReject?.(new Error('Fixture context closed.')); },
        async newCDPSession() { return session; },
        async newPage() {
          return {
            goto(target) {
              if (plan.gotoError) return Promise.reject(new Error(plan.gotoError));
              queueMicrotask(() => emitRequest(target));
              return new Promise((_resolve, reject) => { navigationReject = reject; });
            }
          };
        }
      };
      return context;
    }
  };
  const chromium = { async launch(options) {
    calls.launches += 1;
    assert.equal(options.headless, true);
    assert.ok(options.timeout > 0);
    return launchImplementation ? launchImplementation(browser) : browser;
  } };
  return { chromium, calls, browser };
}

async function withFixture(plan, check) {
  const fixture = fakeChromium([plan]);
  const reader = createNewsBrowserReader({ chromium: fixture.chromium });
  try { await check(reader, fixture.calls); }
  finally { await reader.close(); }
  assert.equal(fixture.calls.browserCloses, 1);
  assert.ok(fixture.calls.contexts.every((context) => context.closes >= 1));
}

async function runNewsBrowserTests() {
  await withFixture({ html: '<html>Signed-out synthetic fixture.</html>', subresource: true }, async (reader, calls) => {
    assert.deepEqual(await reader.read(ARTICLE_URL, POLICY), { html: '<html>Signed-out synthetic fixture.</html>', url: ARTICLE_URL });
    assert.deepEqual(calls.blocked, ['image']);
    assert.deepEqual(calls.contexts[0].options, { javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false });
  });

  await withFixture({ html: '[enough][published]'.padEnd(200_000, 'x') }, async (reader, calls) => {
    const page = await reader.read(ARTICLE_URL, POLICY);
    assert.equal(Buffer.byteLength(page.html), 65536);
    assert.equal(calls.contexts[0].bytes, 65536, 'Stop without downloading the remaining document once both results exist.');
  });
  await withFixture({ html: '[enough]'.padEnd(100_000, 'x') + '[published]' + 'x'.repeat(100_000) }, async (reader, calls) => {
    const page = await reader.read(ARTICLE_URL, POLICY);
    assert.ok(page.html.includes('[published]'), 'Enough prose alone must not hide later publication metadata.');
    assert.equal(calls.contexts[0].bytes, 131072);
  });
  await withFixture({ html: 'é'.repeat(600_000), chunkBytes: 997 }, async (reader, calls) => {
    const page = await reader.read(ARTICLE_URL, POLICY);
    assert.equal(Buffer.byteLength(page.html), 1_000_000);
    assert.equal(page.html, 'é'.repeat(500_000), 'Chunk boundaries must not corrupt UTF-8 characters.');
    assert.equal(calls.contexts[0].bytes, 1_000_000);
  });

  const redirect = (location) => ({ status: 302, headers: [{ name: 'Location', value: location }] });
  await withFixture({ routes: { '/markets/fixture': redirect('/final'), '/final': { html: 'Final fixture.' } } }, async (reader, calls) => {
    assert.equal((await reader.read(ARTICLE_URL, POLICY)).url, 'https://www.coindesk.com/final');
    assert.deepEqual(calls.requests, [ARTICLE_URL, 'https://www.coindesk.com/final']);
  });
  for (const location of ['https://other.example/forbidden', 'https://user:secret@www.coindesk.com/forbidden']) {
    await withFixture(redirect(location), async (reader, calls) => {
      await assert.rejects(reader.read(ARTICLE_URL, POLICY), /outside the request policy/);
      assert.deepEqual(calls.requests, [ARTICLE_URL], 'Reject the target before it receives a request.');
    });
  }
  await withFixture({ routes: { '/markets/fixture': redirect('/again'), '/again': redirect('/markets/fixture') } }, async (reader, calls) => {
    await assert.rejects(reader.read(ARTICLE_URL, POLICY), /outside the request policy/);
    assert.equal(calls.requests.length, 2, 'Do not request a redirect-loop URL twice.');
  });
  await withFixture(redirect('/again'), async (reader, calls) => {
    await assert.rejects(reader.read(ARTICLE_URL, { ...POLICY, maxRedirects: 0 }), /Too many redirects after 0/);
    assert.equal(calls.requests.length, 1);
  });

  for (const [plan, pattern] of [
    [{ status: 403 }, /HTTP 403/],
    [{ headers: [{ name: 'content-type', value: 'application/json' }] }, /Unsupported content type/],
    [{ headers: [{ name: 'x-fixture', value: 'x'.repeat(65536) }] }, /headers exceeded 65536/],
    [{ readError: 'Fixture stream unavailable.' }, /Fixture stream unavailable/],
    [{ gotoError: 'Fixture navigation unavailable.' }, /Fixture navigation unavailable/],
    [{ encodedChunkBytes: 8_000_001 }, /exceeded 8000000 compressed bytes/]
  ]) {
    await withFixture(plan, async (reader, calls) => {
      await assert.rejects(reader.read(ARTICLE_URL, POLICY), pattern);
      assert.equal(calls.requests.length <= 1, true, 'An unsuccessful article must not be retried.');
    });
  }

  const shared = fakeChromium([{}, {}]);
  const sharedReader = createNewsBrowserReader({ chromium: shared.chromium });
  await Promise.all([sharedReader.read(ARTICLE_URL, POLICY), sharedReader.read(ARTICLE_URL, POLICY)]);
  assert.equal(shared.calls.launches, 1);
  assert.equal(shared.calls.contexts.length, 2);
  await sharedReader.close();
  await sharedReader.close();
  assert.equal(shared.calls.browserCloses, 1);
  await assert.rejects(sharedReader.read(ARTICLE_URL, POLICY), /reader is closed/);

  const failed = fakeChromium([], () => { throw new Error('Fixture Chromium unavailable.'); });
  const failedReader = createNewsBrowserReader({ chromium: failed.chromium });
  await assert.rejects(failedReader.read(ARTICLE_URL, POLICY), /Fixture Chromium unavailable/);
  await assert.rejects(failedReader.read(ARTICLE_URL, POLICY), /Fixture Chromium unavailable/);
  assert.equal(failed.calls.launches, 1, 'Cache startup failure rather than retrying every article.');
  await failedReader.close();

  let completeLaunch;
  const late = fakeChromium([], (browser) => new Promise((resolve) => { completeLaunch = () => resolve(browser); }));
  const lateReader = createNewsBrowserReader({ chromium: late.chromium });
  await assert.rejects(lateReader.read(ARTICLE_URL, { ...POLICY, timeoutMs: 15 }), /Request timed out after 15ms/);
  await lateReader.close();
  completeLaunch();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.calls.browserCloses, 1, 'Dispose of a browser that finishes launch after its deadline.');
  assert.equal(late.calls.contexts.length, 0);
}

module.exports = { runNewsBrowserTests };

if (require.main === module) runNewsBrowserTests().then(() => {
  process.stdout.write('News browser transport tests passed.\n');
}).catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
