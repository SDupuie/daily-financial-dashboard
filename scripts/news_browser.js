// Private signed-out document transport for fetch_news_candidates.js. It returns
// bounded HTML only, writes nothing, and never executes the downloaded page.
function createNewsBrowserReader({ chromium } = {}) {
  let launchPromise;
  let browser;
  let closed = false;
  let closePromise;
  const activeReads = new Set();

  function launch(timeoutMs) {
    if (!launchPromise) {
      launchPromise = Promise.resolve().then(() => {
        if (!chromium) {
          process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
          chromium = require('playwright').chromium;
        }
        return chromium.launch({ headless: true, timeout: timeoutMs });
      }).then(async (launched) => {
        browser = launched;
        // A timed-out caller need not await startup. Closing the reader still
        // disposes of a browser whose launch finishes after that caller leaves.
        if (closed) await launched.close();
        return launched;
      });
    }
    return launchPromise;
  }

  async function read(url, {
    timeoutMs,
    maxHeaderBytes,
    maxBodyBytes,
    maxDecodedBytes,
    maxRedirects,
    allowRedirect,
    stopWhen
  }) {
    if (closed) throw new Error('News browser reader is closed.');
    for (const value of [timeoutMs, maxHeaderBytes, maxBodyBytes, maxDecodedBytes]) {
      if (!Number.isFinite(value) || value <= 0) throw new Error('News browser limits must be positive numbers.');
    }
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || typeof allowRedirect !== 'function'
      || typeof stopWhen !== 'function') throw new Error('Invalid News browser request policy.');

    const deadline = Date.now() + timeoutMs;
    let context;
    let contextClosing = false;
    let session;
    let stream;
    let settled = false;
    let currentUrl = new URL(url).href.split('#', 1)[0];
    let redirects = 0;
    let networkId;
    let encodedBytes = 0;
    const requested = new Set();
    const cleanup = () => {
      // Context closure aborts an outstanding navigation or IO.read. Do not
      // await it in the deadline handler or a stalled protocol call could hang.
      if (context && !contextClosing) {
        contextClosing = true;
        context.close().catch(() => {});
      }
    };
    let resolveResult;
    let rejectResult;
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) rejectResult(error);
      else resolveResult(value);
    };
    const cancel = () => finish(new Error('News browser reader is closed.'));
    activeReads.add(cancel);
    const timer = setTimeout(() => finish(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    const remaining = () => {
      if (settled || Date.now() >= deadline) throw new Error(`Request timed out after ${timeoutMs}ms`);
      return Math.max(1, deadline - Date.now());
    };

    const handlePaused = async (event) => {
      if (settled) return;
      remaining();
      const { requestId, request, responseStatusCode: status } = event;
      const target = new URL(request.url).href.split('#', 1)[0];
      if (event.resourceType !== 'Document' || target !== currentUrl) {
        await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        return;
      }
      if (event.responseErrorReason) throw new Error(`News browser request failed: ${event.responseErrorReason}`);
      if (status === undefined) {
        if (requested.has(target)) throw new Error('Redirect target is outside the request policy.');
        requested.add(target);
        networkId = event.networkId;
        await session.send('Fetch.continueRequest', { requestId });
        return;
      }

      networkId = event.networkId || networkId;
      const headers = event.responseHeaders || [];
      // CDP exposes decoded header entries, not raw HTTP/2 wire headers. This
      // bounds the exposed values; Chromium owns its underlying header parser.
      const headerBytes = headers.reduce((total, { name, value }) => total + Buffer.byteLength(`${name}: ${value}\r\n`), 2);
      if (headerBytes > maxHeaderBytes) throw new Error(`HTTP response headers exceeded ${maxHeaderBytes} bytes`);
      const header = (name) => headers.find((entry) => entry.name.toLowerCase() === name)?.value || '';
      const location = header('location');
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        if (redirects >= maxRedirects) throw new Error(`Too many redirects after ${maxRedirects}`);
        const nextUrl = new URL(location, currentUrl);
        const nextTarget = nextUrl.href.split('#', 1)[0];
        if (nextUrl.username || nextUrl.password || requested.has(nextTarget)
          || !allowRedirect(nextUrl, new URL(currentUrl))) throw new Error('Redirect target is outside the request policy.');
        currentUrl = nextTarget;
        redirects += 1;
        encodedBytes = 0;
        await session.send('Fetch.continueRequest', { requestId });
        return;
      }
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
      const contentType = header('content-type').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        throw new Error(`Unsupported content type ${contentType || 'unknown'}`);
      }

      ({ stream } = await session.send('Fetch.takeResponseBodyAsStream', { requestId }));
      const chunks = [];
      let decodedBytes = 0;
      let nextInspection = 65536;
      while (!settled) {
        remaining();
        const part = await session.send('IO.read', { handle: stream, size: Math.min(65536, maxDecodedBytes - decodedBytes) });
        if (settled) return;
        const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
        const accepted = chunk.subarray(0, maxDecodedBytes - decodedBytes);
        chunks.push(accepted);
        decodedBytes += accepted.length;
        const atLimit = decodedBytes >= maxDecodedBytes;
        const inspect = decodedBytes >= nextInspection || part.eof || atLimit;
        if (inspect) {
          const html = Buffer.concat(chunks, decodedBytes).toString('utf8');
          if (atLimit || part.eof || stopWhen(html)) {
            finish(null, { html, url: currentUrl });
            return;
          }
          nextInspection = decodedBytes + 65536;
        }
      }
    };

    const start = async () => {
      const sharedBrowser = await launch(remaining());
      remaining();
      context = await sharedBrowser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false });
      if (settled) { cleanup(); return; }
      const page = await context.newPage();
      remaining();
      session = await context.newCDPSession(page);
      remaining();
      session.on('Fetch.requestPaused', (event) => { handlePaused(event).catch((error) => finish(error)); });
      // Chromium may not emit encoded progress for every intercepted stream.
      // Enforce its compressed-byte budget whenever these events are available;
      // IO.read independently enforces the decoded-byte prefix in all cases.
      session.on('Network.dataReceived', (event) => {
        if (settled || event.requestId !== networkId) return;
        encodedBytes += event.encodedDataLength;
        if (encodedBytes > maxBodyBytes) finish(new Error(`HTTP response body exceeded ${maxBodyBytes} compressed bytes`));
      });
      await session.send('Network.enable');
      await session.send('Fetch.enable', { patterns: [
        { urlPattern: '*', requestStage: 'Request' },
        { urlPattern: '*', requestStage: 'Response' }
      ] });
      remaining();
      // No response is delivered into the page: reading the intercepted stream
      // ends by closing the context. Its resulting navigation error is expected.
      page.goto(currentUrl, { waitUntil: 'commit', timeout: remaining() }).catch((error) => finish(error));
    };
    start().catch((error) => finish(error));
    try {
      return await result;
    } finally {
      clearTimeout(timer);
      activeReads.delete(cancel);
      if (stream && session) session.send('IO.close', { handle: stream }).catch(() => {});
      cleanup();
    }
  }

  function close() {
    if (!closePromise) {
      closed = true;
      for (const cancel of activeReads) cancel();
      // Do not wait on a hung launch. The launch continuation closes a browser
      // that becomes available later, and its rejection is already observed.
      closePromise = browser ? browser.close().catch(() => {}) : Promise.resolve();
    }
    return closePromise;
  }

  return { read, close };
}

module.exports = { createNewsBrowserReader };
