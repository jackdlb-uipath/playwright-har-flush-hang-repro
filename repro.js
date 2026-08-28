// Repro: recordHar's flush hangs forever when a response's raw headers never
// arrive, so context.close() never resolves.
//
//   npm i ws
//   node repro.js                      # both events withheld
//   REPRO_MODE=extra    node repro.js  # only responseReceivedExtraInfo withheld
//   REPRO_MODE=finished node repro.js  # only loadingFinished withheld
//
// Exit code 1 = hung (bug present), 0 = closed.
//
// The trigger in the wild is the browser advertising hasExtraInfo on a response
// and then going quiet. That is timing-dependent and hard to provoke on demand,
// so this replays the resulting CDP stream instead: it launches Chromium with a
// debugging port, proxies the CDP websocket, and drops the events the browser
// withheld -- for one request only, identified by URL.
//
// Nothing here patches Playwright internals; it drives a normal
// chromium.connectOverCDP() session, so it runs against any build.

const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
// Works with either package; playwright-core is what the analysis refers to,
// but `playwright` is the more common install and pulls it in.
const { chromium } = (() => {
  for (const id of ['playwright', 'playwright-core']) {
    try {
      return require(id);
    } catch {}
  }
  throw new Error("install dependencies first: npm install");
})();

// All ports are allocated by the OS: fixed ports collide with whatever else is
// listening, and the failure then looks like the bug rather than a port clash.
const CUTOFF_MS = 22000;
const TARGET = '/target.js';
const MODE = process.env.REPRO_MODE || 'both';

const pageServer = http.createServer((req, res) => {
  if (req.url.startsWith(TARGET)) {
    // A completely normal, fully delivered response. The hang comes from the
    // censored events, not from the server withholding anything.
    const body = 'self.__t = 1;\n';
    res.writeHead(200, {
      'content-type': 'application/javascript',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
    });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
  res.end('<!doctype html><meta charset="utf-8"><title>repro</title><body>hi</body>');
});

const censor = { armed: false, dropped: 0, requestId: null };

function shouldDrop(msg) {
  if (!censor.armed || !msg.method)
    return false;
  const p = msg.params || {};
  // Scoped to one requestId: a global censor stalls unrelated requests and the
  // repro would then pass or fail for the wrong reason.
  if (!p.requestId || p.requestId !== censor.requestId)
    return false;
  const isExtra = msg.method === 'Network.responseReceivedExtraInfo';
  const isFinished = msg.method === 'Network.loadingFinished';
  if (MODE === 'extra')
    return isExtra;
  if (MODE === 'finished')
    return isFinished;
  return isExtra || isFinished;
}

function startProxy(upstreamUrl) {
  const wss = new WebSocketServer({ port: 0, perMessageDeflate: false });
  wss.on('connection', client => {
    const upstream = new WebSocket(upstreamUrl, { perMessageDeflate: false });
    const pending = [];
    upstream.on('open', () => {
      for (const m of pending.splice(0))
        upstream.send(m);
    });
    client.on('message', data => {
      const m = data.toString();
      if (upstream.readyState === WebSocket.OPEN)
        upstream.send(m);
      else
        pending.push(m);
    });
    upstream.on('message', data => {
      const text = data.toString();
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        if (client.readyState === WebSocket.OPEN)
          client.send(text);
        return;
      }
      const p = msg.params || {};
      if (censor.armed && msg.method === 'Network.requestWillBeSent' &&
          p.request && typeof p.request.url === 'string' && p.request.url.includes(TARGET))
        censor.requestId = p.requestId;
      if (shouldDrop(msg)) {
        censor.dropped++;
        return; // the browser never sent it
      }
      if (client.readyState === WebSocket.OPEN)
        client.send(text);
    });
    const bye = () => {
      try { client.close(); } catch {}
      try { upstream.close(); } catch {}
    };
    client.on('close', bye);
    upstream.on('close', bye);
    client.on('error', bye);
    upstream.on('error', bye);
  });
  return wss;
}

// Chromium writes the chosen port and websocket path to DevToolsActivePort in
// the profile dir once it is listening. Reading that is more reliable than
// polling an HTTP endpoint, and works with --remote-debugging-port=0.
// 60s because a cold first launch after a browser download can be slow, and a
// premature timeout here reads as "the repro is broken".
function browserWsUrl(userDataDir) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 60000;
    const poll = () => {
      try {
        const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
        if (port && wsPath) {
          resolve(`ws://127.0.0.1:${port.trim()}${wsPath.trim()}`);
          return;
        }
      } catch {}
      if (Date.now() > deadline)
        reject(new Error('browser never wrote DevToolsActivePort'));
      else
        setTimeout(poll, 200);
    };
    poll();
  });
}

(async () => {
  await new Promise(r => pageServer.listen(0, '127.0.0.1', r));
  const pagePort = pageServer.address().port;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'har-hang-'));
  const proc = spawn(chromium.executablePath(), [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--disable-gpu',
  ], { stdio: 'ignore' });

  let browser, wss;
  try {
    wss = startProxy(await browserWsUrl(userDataDir));
    browser = await chromium.connectOverCDP(`ws://127.0.0.1:${wss.address().port}`);

    const context = await browser.newContext({
      recordHar: { path: path.join(os.tmpdir(), 'har-hang.har') },
    });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${pagePort}/`, { waitUntil: 'load' });
    await page.waitForTimeout(300);

    // Arm, then issue exactly one request. Two-phase because
    // requestWillBeSentExtraInfo can arrive BEFORE requestWillBeSent, so a
    // requestId learned from requestWillBeSent is not yet known when the
    // extra-info would need suppressing.
    censor.armed = true;
    await page.evaluate(target => {
      const s = document.createElement('script');
      s.src = target + '?censored=1';
      document.body.appendChild(s);
    }, TARGET);

    // Wait for the censoring to actually happen rather than guessing with a
    // fixed sleep: closing before the target request has been issued makes the
    // run pass for the wrong reason.
    const expected = MODE === 'both' ? 2 : 1;
    const deadline = Date.now() + 10000;
    while (censor.dropped < expected && Date.now() < deadline)
      await page.waitForTimeout(100);

    if (censor.dropped < expected) {
      console.log(`INCONCLUSIVE: censored ${censor.dropped}/${expected} events; the run proved nothing`);
      process.exit(2);
    }

    // Let HarTracer see the response and register its raw-header barriers.
    // Closing the instant the event is censored races that and closes cleanly
    // because no barrier exists yet.
    await page.waitForTimeout(1000);

    const started = Date.now();
    let outcome = 'closed';
    try {
      await Promise.race([
        context.close(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('CUTOFF')), CUTOFF_MS)),
      ]);
    } catch (err) {
      outcome = err.message === 'CUTOFF' ? 'HUNG' : `error:${err.message}`;
    }

    console.log(`RESULT mode=${MODE} outcome=${outcome} closeMs=${Date.now() - started} droppedEvents=${censor.dropped}`);
    process.exitCode = outcome === 'HUNG' ? 1 : 0;
  } finally {
    try { if (browser) await browser.close(); } catch {}
    try { if (wss) wss.close(); } catch {}
    proc.kill('SIGKILL');
    pageServer.close();
  }
  process.exit(process.exitCode);
})().catch(err => {
  console.error('repro failed:', (err && err.stack) || err);
  process.exit(2);
});
