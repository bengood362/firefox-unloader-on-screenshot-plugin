import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const [mode = 'ext', srcDir] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const hits = {};
const reloadTimes = [];
const srv = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  hits[p] = (hits[p] ?? 0) + 1;
  if (p === '/reloader.html') reloadTimes.push(Date.now());
  if (mode === 'ext' && p.startsWith('/opts/')) {
    const name = p.slice('/opts/'.length);
    res.setHeader('content-type', name.endsWith('.js') ? 'text/javascript' : 'text/html');
    if (name === 'stub.js') return res.end(`window.browser = { storage: { local: {
      get: d => Promise.resolve({ ...d, ...JSON.parse(localStorage.getItem('s') || '{}') }),
      set: o => { localStorage.setItem('s', JSON.stringify({ ...JSON.parse(localStorage.getItem('s') || '{}'), ...o })); return Promise.resolve(); } } } };`);
    let body = fs.readFileSync(path.join(srcDir, name), 'utf8');
    if (name === 'options.html') body = body.replace('<script src="options.js">', '<script src="stub.js"></script><script src="options.js">');
    return res.end(body);
  }
  if (p === '/sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const t = setInterval(() => res.write('data: x\n\n'), 100);
    return req.on('close', () => clearInterval(t));
  }
  const file = { '/': 'index.html', '/app.js': 'app.js', '/frame.html': 'frame.html', '/frame.js': 'frame.js', '/refresh.html': 'refresh.html', '/reloader.html': 'reloader.html' }[p];
  if (file) {
    res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.setHeader('cache-control', 'no-store');
    if (p === '/') res.setHeader('content-security-policy', "script-src 'self'");
    return res.end(fs.readFileSync(path.join(here, 'site', file)));
  }
  res.setHeader('cache-control', 'no-store');
  res.end(p === '/held' ? 'ok' : String(hits[p]));
}).listen(0);
const port = srv.address().port;
const wss = new WebSocketServer({ server: srv, path: '/ws' });
let wsConnections = 0;
wss.on('connection', ws => {
  wsConnections++;
  const t = setInterval(() => ws.readyState === 1 && ws.send('m'), 100);
  ws.on('close', () => clearInterval(t));
});

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail: JSON.stringify(detail) });

const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: '/Applications/Firefox.app/Contents/MacOS/firefox',
  headless: !process.env.HEADED,
});
try {
  if (mode === 'ext') {
    const build = path.join(here, 'test-build');
    fs.rmSync(build, { recursive: true, force: true });
    fs.cpSync(srcDir, build, { recursive: true });
    const bg = path.join(build, 'background.js');
    const src = fs.readFileSync(bg, 'utf8');
    const patched = src
      .replace(/^const DEFAULT_IDLE_MINUTES = .*$/m, 'const DEFAULT_IDLE_MINUTES = 0.1;')
      .replace(/^const CHECK_INTERVAL_MS = .*$/m, 'const CHECK_INTERVAL_MS = 250;');
    if (patched === src || !patched.includes('= 0.1;') || !patched.includes('= 250;')) throw new Error('could not patch test constants');
    fs.writeFileSync(bg, patched);
    await browser.installExtension(build);
  } else if (mode === 'realtime') {
    await browser.installExtension(path.resolve(srcDir));
  }

  const refreshPage = await browser.newPage();
  await refreshPage.goto(`http://127.0.0.1:${port}/refresh.html`);
  const reloaderPage = await browser.newPage();
  await reloaderPage.goto(`http://127.0.0.1:${port}/reloader.html`);
  const page = await browser.newPage();
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/`);
  const at = ms => sleep(Math.max(0, t0 + ms - Date.now()));
  const freezeAt = mode === 'realtime' ? 15 * 60_000 + 15_000 : 6_250;
  const afterFreeze = ms => at(freezeAt + ms);
  const frame = async () => {
    for (let i = 0; i < 20; i++) {
      const f = page.frames().find(fr => fr.url().includes('/frame.html'));
      if (f) return f;
      await sleep(100);
    }
    throw new Error('iframe not found');
  };
  const sample = async () => ({
    ...(await page.evaluate(() => ({ ...stats, closes: [...stats.closes], ticksText: document.getElementById('ticks').textContent, staticText: document.getElementById('static').textContent }))),
    fticks: await (await frame()).evaluate(() => window.fticks),
    serverPolls: hits['/poll'] ?? 0,
    wsConnections,
  });

  await at(1500);
  const A = await sample();
  check('live: interval, timeout chain, rAF, fetch poll, websocket, iframe all running',
    A.ticks > 5 && A.chain > 5 && A.frames > 5 && A.polls > 2 && A.wsMsgs > 3 && A.fticks > 5, A);
  check('live: EventSource streaming', A.sseMsgs > 3, { sseMsgs: A.sseMsgs });
  check('throwing timer callback still reaches window.onerror exactly once', A.errors === 1, { errors: A.errors });

  await afterFreeze(2250);
  const B = await sample();
  const refreshB = hits['/refresh.html'];
  await afterFreeze(4250);
  const C = await sample();
  const reloadsC = hits['/reloader.html'];
  const same = k => B[k] === C[k];
  check('frozen: setInterval stopped', same('ticks'), [B.ticks, C.ticks]);
  check('frozen: setTimeout chain stopped', same('chain'), [B.chain, C.chain]);
  check('frozen: requestAnimationFrame stopped', same('frames'), [B.frames, C.frames]);
  check('frozen: no poll requests reached the server', same('serverPolls'), [B.serverPolls, C.serverPolls]);
  check('frozen: no websocket messages delivered', same('wsMsgs'), [B.wsMsgs, C.wsMsgs]);
  check('frozen: cross-origin iframe timers stopped', same('fticks'), [B.fticks, C.fticks]);
  check('frozen: no EventSource messages delivered', same('sseMsgs'), [B.sseMsgs, C.sseMsgs]);
  check('frozen: page shows no close event yet (no reconnect banner trigger)', C.closes.length === 0, C.closes);
  check('frozen: UI text kept', C.staticText === 'Static text that must survive the freeze.' && C.ticksText === String(C.ticks), { staticText: C.staticText, ticksText: C.ticksText });

  const shieldState = await page.evaluate(() => {
    const top = document.elementFromPoint(400, 3), mid = document.elementFromPoint(...(r => [r.x + r.width / 2, r.y + r.height / 2])(document.getElementById('static').getBoundingClientRect()));
    const el = document.querySelector('idle-tab-freeze-shield');
    const r = el?.getBoundingClientRect();
    const cs = el && getComputedStyle(el);
    return { topHit: top?.localName, midHit: mid?.localName, count: document.querySelectorAll('idle-tab-freeze-shield').length,
      rect: r && [r.x, r.y, r.width, r.height], viewport: [0, 0, document.documentElement.clientWidth, document.documentElement.clientHeight],
      cursor: cs?.cursor, bg: cs?.backgroundImage };
  });
  const frameShields = await (await frame()).evaluate(() => document.querySelectorAll('idle-tab-freeze-shield').length);
  check('frozen: one transparent striped shield covers the viewport, arrow cursor, none in the iframe',
    shieldState.topHit === 'idle-tab-freeze-shield' && shieldState.midHit === 'idle-tab-freeze-shield' && shieldState.count === 1 && frameShields === 0
      && JSON.stringify(shieldState.rect) === JSON.stringify(shieldState.viewport) && shieldState.cursor === 'default'
      && shieldState.bg?.includes('rgb(129, 216, 208)') && shieldState.bg.includes('rgb(255, 214, 10)'), { ...shieldState, frameShields });

  await page.evaluate(() => { window.heldResult = null; fetch('/held').then(r => r.text()).then(t => { window.heldResult = t; }); });
  await afterFreeze(5750);
  const heldWhileFrozen = await page.evaluate(() => window.heldResult);
  check('frozen: new request held, never reaches server', heldWhileFrozen === null && !hits['/held'], { heldWhileFrozen, serverHeldHits: hits['/held'] ?? 0 });

  await afterFreeze(7750);
  check('frozen: meta refresh in background tab cancelled', mode === 'realtime' ? hits['/refresh.html'] === refreshB : hits['/refresh.html'] === 1, { refreshLoads: hits['/refresh.html'] });
  check('a page that reloads itself every 2 s still freezes when idle', reloadsC > 1 && hits['/reloader.html'] === reloadsC, { reloads: [reloadsC, hits['/reloader.html']], secondsAfterStart: reloadTimes.map(t => +((t - t0) / 1000).toFixed(1)) });

  const ticksAfter = {};
  const ticksNow = () => page.evaluate(() => stats.ticks);
  await reloaderPage.bringToFront();
  await page.bringToFront();
  await sleep(500);
  ticksAfter.switchTab = await ticksNow();
  await page.mouse.move(40, 40);
  await page.mouse.move(120, 90);
  await sleep(500);
  ticksAfter.mouseMove = await ticksNow();
  const scrollYs = { start: await page.evaluate(() => scrollY) };
  await page.mouse.wheel({ deltaY: 300 });
  await sleep(500);
  ticksAfter.wheel = await ticksNow();
  scrollYs.wheel = await page.evaluate(() => scrollY);
  await page.keyboard.press('ArrowDown');
  await sleep(500);
  ticksAfter.keypress = await ticksNow();
  scrollYs.keypress = await page.evaluate(() => scrollY);
  check('frozen: switching to the tab, moving the mouse, scrolling and typing do not resume it, and the page scrolls',
    Object.values(ticksAfter).every(t => t === C.ticks) && scrollYs.wheel > scrollYs.start && scrollYs.keypress > scrollYs.wheel, { frozenTicks: C.ticks, ticksAfter, scrollYs });

  const pollsBeforeThaw = hits['/poll'] ?? 0;
  await page.evaluate(() => document.body.addEventListener('click', () => { window.bodyClicks = (window.bodyClicks || 0) + 1; }));
  await page.mouse.click(300, 30);
  await sleep(1500);
  const D = await sample();
  const afterWake = await page.evaluate(() => ({ bodyClicks: window.bodyClicks || 0, shields: document.querySelectorAll('idle-tab-freeze-shield').length }));
  check('thaw: the waking click does not reach the page and removes the shield', afterWake.bodyClicks === 0 && afterWake.shields === 0, afterWake);
  check('thaw on a click in the page: timers, rAF, iframe resume',
    D.ticks > C.ticks && D.chain > C.chain && D.frames > C.frames && D.fticks > C.fticks, { ticks: [C.ticks, D.ticks], chain: [C.chain, D.chain], frames: [C.frames, D.frames], fticks: [C.fticks, D.fticks] });
  check('thaw: held request released and resolved', (await page.evaluate(() => window.heldResult)) === 'ok' && hits['/held'] === 1, { serverHeldHits: hits['/held'] });
  check('thaw: websocket reported abnormal close and app reconnected',
    D.closes.some(c => c.code === 1006 && c.wasClean === false) && D.wsOpens >= 2 && D.wsConnections >= 2 && D.wsMsgs > C.wsMsgs, { closes: D.closes, wsOpens: D.wsOpens, wsConnections: D.wsConnections, wsMsgs: [C.wsMsgs, D.wsMsgs] });
  check('thaw: EventSource reported closed and app reopened it', D.sseClosedErrors >= 1 && D.sseOpens >= 2 && D.sseMsgs > C.sseMsgs,
    { sseClosedErrors: D.sseClosedErrors, sseOpens: D.sseOpens, sseMsgs: [C.sseMsgs, D.sseMsgs] });
  const thawPolls = D.serverPolls - pollsBeforeThaw;
  check('thaw: polling resumed without a burst of queued requests', thawPolls >= 3 && thawPolls <= 12, { pollsIn1500ms: thawPolls });

  await page.mouse.click(300, 30);
  const nextClick = await page.evaluate(() => window.bodyClicks || 0);
  check('thaw: the next click reaches the page', nextClick === 1, { bodyClicks: nextClick });

  if (mode !== 'realtime') {
    await sleep(8000);
    const E = await sample();
    await sleep(1500);
    const F = await sample();
    check('refreezes after another idle period', E.ticks === F.ticks && E.serverPolls === F.serverPolls, { ticks: [E.ticks, F.ticks], polls: [E.serverPolls, F.serverPolls] });
  }

  if (mode === 'ext') {
    const opts = await browser.newPage();
    await opts.goto(`http://127.0.0.1:${port}/opts/options.html`);
    await sleep(500);
    const read = () => opts.evaluate(() => [...document.querySelectorAll('input, textarea')].map(el => el.type === 'checkbox' ? el.checked : el.value));
    const initial = await read();
    await opts.evaluate(() => {
      const nums = document.querySelectorAll('input[type=number]');
      nums[0].value = '30';
      nums[0].dispatchEvent(new Event('input', { bubbles: true }));
      nums[0].dispatchEvent(new Event('change', { bubbles: true }));
      nums[1].value = '90';
      nums[1].dispatchEvent(new Event('input', { bubbles: true }));
      nums[1].dispatchEvent(new Event('change', { bubbles: true }));
      const ta = document.querySelector('textarea');
      ta.value = 'Example.COM\n\n  slack.com ';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(500);
    await opts.reload();
    await sleep(500);
    const after = await read();
    const stored = await opts.evaluate(() => JSON.parse(localStorage.getItem('s')));
    check('options (real page, stubbed storage): defaults shown, edits saved normalized and reloaded',
      initial[0] === '15' && initial[1] === '60' && initial[2] === true && initial[3] === true
        && after[0] === '30' && after[1] === '90' && after[4] === 'example.com\nslack.com'
        && stored.idleMinutes === 30 && stored.unloadMinutes === 90
        && JSON.stringify(stored.excludedHosts) === '["example.com","slack.com"]', { initial, after, stored });
  }
} catch (err) {
  check('harness ran to completion', false, String(err).split('\n')[0]);
} finally {
  await browser.close();
  srv.close();
  wss.close();
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
}
console.log(`\n${mode}: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
