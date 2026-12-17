import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const srcDir = path.resolve(process.argv[2] ?? '../idle-tab-freeze');
const shotsDir = process.argv[3];
const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const srv = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'text/html');
  if (p === '/plain.html') return res.end(fs.readFileSync(path.join(here, 'site', 'plain.html')));
  res.statusCode = 404;
  res.end('nope');
}).listen(0);
const port = srv.address().port;
const url = host => `http://${host}:${port}/plain.html`;

const build = path.join(here, 'status-build');
fs.rmSync(build, { recursive: true, force: true });
fs.cpSync(srcDir, build, { recursive: true });
fs.appendFileSync(path.join(build, 'background.js'), fs.readFileSync(path.join(here, 'test-hook.js'), 'utf8'));
fs.copyFileSync(path.join(here, 'test-bridge.js'), path.join(build, 'test-bridge.js'));
const manifest = JSON.parse(fs.readFileSync(path.join(build, 'manifest.json'), 'utf8'));
manifest.content_scripts.push({ matches: ['http://127.0.0.1/*', 'http://*.localhost/*'], js: ['test-bridge.js'], run_at: 'document_start' });
fs.writeFileSync(path.join(build, 'manifest.json'), JSON.stringify(manifest, null, 2));

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail: JSON.stringify(detail) });

const colorScheme = process.env.SCHEME === 'dark' ? 0 : 1;
const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: '/Applications/Firefox.app/Contents/MacOS/firefox',
  headless: !process.env.HEADED,
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  extraPrefsFirefox: { 'layout.css.prefers-color-scheme.content-override': colorScheme, 'media.autoplay.default': 0, 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true },
});
const bidi = browser.connection;
const chromeCtx = (await bidi.send('browsingContext.getTree', { 'moz:scope': 'chrome' })).result.contexts.find(c => c.url === 'chrome://browser/content/browser.xhtml').context;
const inChrome = async (fn, ...args) => {
  const r = await bidi.send('script.callFunction', { functionDeclaration: fn.toString(), arguments: args.map(value => ({ type: 'string', value })), target: { context: chromeCtx }, awaitPromise: true });
  if (r.result.type === 'exception') throw new Error(r.result.exceptionDetails.text);
  return JSON.parse(r.result.result.value);
};
const WIDGET = 'idle-tab-freeze_local-browser-action';
const toolbar = () => inChrome(async widget => {
  // In a covered window Firefox left the button stale until something painted it, so paint first.
  await window.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(0, 0, 1, 1), 1, 'white');
  const b = document.querySelector(`#${widget} .unified-extensions-item-action-button`);
  return JSON.stringify({ area: CustomizableUI.getPlacementOfWidget(widget)?.area, badge: b?.getAttribute('badge') || '', tip: b?.getAttribute('tooltiptext') });
}, WIDGET);
const clickToolbarButton = async () => {
  const { x, y } = await inChrome(widget => {
    const r = document.querySelector(`#${widget} .unified-extensions-item-action-button`).getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
  }, WIDGET);
  await bidi.send('input.performActions', { context: chromeCtx, actions: [{ type: 'pointer', id: 'toolbar-mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
};
const ask = (page, req) => page.evaluate(r => window.ask(r), req);
const status = async (page, extra = {}) => ask(page, { __test: { type: 'getStatus', ...extra } });
const send = (page, type, extra = {}) => ask(page, { __test: { type, ...extra } });
const ticksMoving = async page => {
  const a = await page.evaluate(() => window.ticks);
  await sleep(600);
  return (await page.evaluate(() => window.ticks)) > a;
};
const strip = s => ({ kind: s.status.kind, reason: s.status.reason, rule: s.status.rule, siteKey: s.status.siteKey, badge: s.badge });

try {
  const [pre] = await browser.pages();
  await pre.goto(url('127.0.0.1') + '?pre');
  await browser.installExtension(build);

  const a = await browser.newPage();
  await a.goto(url('127.0.0.1'));
  await sleep(300);

  let s = await status(a);
  check('live site: kind live, no badge', s.status?.kind === 'live' && s.status.reason === null && s.badge === '' && s.status.idleMinutes === 15 && s.status.host === '127.0.0.1', s);

  const tabs = await ask(a, { __testTabs: true });
  const preTab = tabs.find(t => t.url.endsWith('?pre'));
  const preBadge = await ask(a, { __testBadge: { tabId: preTab.id } });
  s = await status(a, { tabId: preTab.id });
  check('tab open before install: off/reload, badge off from startup probe', s.status?.kind === 'off' && s.status.reason === 'reload' && preBadge === 'off', { preBadge, ...strip(s) });
  s = await send(a, 'toggleFreeze', { tabId: preTab.id });
  const preTicks = await pre.evaluate(() => window.ticks);
  await sleep(2500);
  const preTicksAfter = await pre.evaluate(() => window.ticks);
  check('freeze request on pre-install tab is refused, background page keeps running', s.status?.kind === 'off' && s.status.reason === 'reload' && s.badge === 'off' && preTicksAfter > preTicks, { ...strip(s), ticks: [preTicks, preTicksAfter] });
  await pre.reload();
  await sleep(500);
  s = await status(a, { tabId: preTab.id });
  check('reloading the pre-install tab turns it on', s.status?.kind === 'live' && s.badge === '', strip(s));
  await a.bringToFront();

  s = await send(a, 'setExcluded', { excluded: true });
  check('exclude site: off/excluded with off badge', s.status?.kind === 'off' && s.status.reason === 'excluded' && s.status.rule === '127.0.0.1' && s.badge === 'off', strip(s));

  await a.reload();
  await sleep(500);
  s = await status(a);
  check('excluded badge survives reload', s.status?.reason === 'excluded' && s.badge === 'off', strip(s));

  s = await send(a, 'toggleFreeze');
  check('manual freeze on excluded site: frozen, zz badge, page stops', s.status?.kind === 'frozen' && s.badge === 'zz' && !(await ticksMoving(a)), strip(s));

  await a.mouse.click(30, 30);
  await sleep(500);
  s = await status(a);
  check('click thaws back to off/excluded badge, page runs', s.status?.kind === 'off' && s.badge === 'off' && (await ticksMoving(a)), strip(s));

  s = await send(a, 'setExcluded', { excluded: false });
  check('un-exclude: live, badge cleared', s.status?.kind === 'live' && s.status.rule === null && s.badge === '', strip(s));

  s = await send(a, 'toggleFreeze');
  const frozenBadge = s.badge;
  s = await send(a, 'setExcluded', { excluded: true });
  check('excluding a frozen tab thaws it', frozenBadge === 'zz' && s.status?.kind === 'off' && s.status.reason === 'excluded' && s.badge === 'off' && (await ticksMoving(a)), { frozenBadge, ...strip(s) });
  await send(a, 'setExcluded', { excluded: false });

  await ask(a, { __testPin: { pinned: true } });
  await sleep(300);
  s = await status(a);
  check('pinned tab: off/pinned badge', s.status?.reason === 'pinned' && s.badge === 'off', strip(s));
  await ask(a, { __testPin: { pinned: false } });
  await sleep(300);
  s = await status(a);
  check('unpinned: live again', s.status?.kind === 'live' && s.badge === '', strip(s));

  const blank = await browser.newPage();
  await a.bringToFront();
  const blankTab = (await ask(a, { __testTabs: true })).find(t => t.url === 'about:blank');
  s = await status(a, { tabId: blankTab.id });
  check('about:blank: off/unsupported badge', s.status?.reason === 'unsupported' && s.badge === 'off', strip(s));
  await blank.close();

  let www, app;
  try {
    www = await browser.newPage();
    await www.goto(url('www.localhost'));
    app = await browser.newPage();
    await app.goto(url('app.localhost'));
  } catch (err) {
    check('subdomain hosts reachable', false, String(err).split('\n')[0]);
  }
  if (app) {
    await www.bringToFront();
    s = await send(www, 'setExcluded', { excluded: true });
    check('www. stripped when excluding', s.status?.rule === 'localhost' && s.status.siteKey === 'localhost', strip(s));
    await app.bringToFront();
    s = await status(app);
    check('subdomain covered by parent rule', s.status?.reason === 'excluded' && s.status.rule === 'localhost' && s.badge === 'off', strip(s));
    s = await send(app, 'setExcluded', { excluded: false });
    const wwwTab = (await ask(app, { __testTabs: true })).find(t => t.url.includes('www.localhost'));
    const wwwBadge = await ask(app, { __testBadge: { tabId: wwwTab.id } });
    check('un-excluding from subdomain removes parent rule and clears other tabs', s.status?.kind === 'live' && s.status.rule === null && wwwBadge === '', { ...strip(s), wwwBadge });
    await www.close();
    await app.close();
  }

  // Per-tab exclusion: only affects that specific tab, not another tab on the same URL/domain
  {
    const tab1 = await browser.newPage();
    const tab2 = await browser.newPage();
    const u1 = url('127.0.0.1') + '?tabonly=1';
    await tab1.goto(u1);
    await tab2.goto(u1);
    let s1 = await send(tab1, 'setTabExcluded', { excluded: true });
    let s2 = await status(tab2);
    check('exclude this tab only: off/tab on tab1, live on sibling tab2 with same URL',
      s1.status?.kind === 'off' && s1.status.reason === 'tab' && s1.status.tabExcluded === true && s1.badge === 'off'
        && s2.status?.kind === 'live' && s2.status.tabExcluded === false && s2.badge === '',
      { s1: strip(s1), s2: strip(s2) });
    // Per-tab exclusion persists across navigation within that tab
    await tab1.goto(url('127.0.0.1') + '?tabonly=navigated');
    await sleep(250);
    s1 = await status(tab1);
    check('per-tab exclusion survives navigation within the same tab',
      s1.status?.kind === 'off' && s1.status.reason === 'tab' && s1.badge === 'off',
      strip(s1));
    s1 = await send(tab1, 'setTabExcluded', { excluded: false });
    check('un-excluding tab restores live state',
      s1.status?.kind === 'live' && s1.status.tabExcluded === false && s1.badge === '',
      strip(s1));
    await tab1.close();
    await tab2.close();
  }

  // Per-URL exclusion: matches same URL (ignoring #hash) across tabs, does NOT exclude other paths/queries on same domain
  {
    const p1 = await browser.newPage();
    const p2 = await browser.newPage();
    const pOther = await browser.newPage();
    const uTarget = url('127.0.0.1') + '?doc=alpha';
    const uOther = url('127.0.0.1') + '?doc=beta';
    await p1.goto(uTarget + '#section-1');
    await p2.goto(uTarget + '#section-2');
    await pOther.goto(uOther);
    const r1 = await send(p1, 'setUrlExcluded', { excluded: true });
    const r2 = await status(p2);
    const rOther = await status(pOther);
    check('exclude this URL: off/excludedUrl on matching URLs (ignoring hash), live on different URL on same domain',
      r1.status?.kind === 'off' && r1.status.reason === 'excludedUrl' && r1.status.urlRule === uTarget && r1.badge === 'off'
        && r2.status?.kind === 'off' && r2.status.reason === 'excludedUrl' && r2.badge === 'off'
        && rOther.status?.kind === 'live' && rOther.status.urlRule === null && rOther.badge === '',
      { r1: strip(r1), r2: strip(r2), rOther: strip(rOther) });
    // Wildcard prefix rule in excludedUrls matches matching prefix only
    await ask(p1, { __testSetSettings: { excludedUrls: [url('127.0.0.1') + '?doc=alp*'] } });
    await sleep(200);
    const w1 = await status(p1);
    const wOther = await status(pOther);
    check('URL prefix wildcard rule (*) matches prefix URLs without affecting other URLs on same host',
      w1.status?.kind === 'off' && w1.status.reason === 'excludedUrl' && w1.status.urlRule === url('127.0.0.1') + '?doc=alp*'
        && wOther.status?.kind === 'live',
      { w1: strip(w1), wOther: strip(wOther) });
    // Un-excluding removes matching URL rule (including wildcard)
    const cleared = await send(p1, 'setUrlExcluded', { excluded: false });
    const cleared2 = await status(p2);
    check('un-excluding URL removes rule and clears sibling tab',
      cleared.status?.kind === 'live' && cleared.status.urlRule === null && cleared.badge === ''
        && cleared2.status?.kind === 'live' && cleared2.badge === '',
      { cleared: strip(cleared), cleared2: strip(cleared2) });
    await p1.close();
    await p2.close();
    await pOther.close();
  }

  await a.bringToFront();
  await a.click('#static');
  await a.evaluate(() => window.audio());
  let audible = false;
  for (let i = 0; i < 20 && !audible; i++) {
    await sleep(250);
    audible = (await ask(a, { __testTabs: true })).find(t => t.url === url('127.0.0.1'))?.audible;
  }
  s = await status(a);
  check('tab playing sound: off/audible badge', audible && s.status?.reason === 'audible' && s.badge === 'off', { audible, ...strip(s) });
  await a.reload();
  await sleep(500);

  // active microphone (getUserMedia): off/media badge, stopping track returns to live
  await a.evaluate(async () => {
    window.__micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  });
  await sleep(250);
  const micOn = strip(await status(a));
  const micTip = (await toolbar()).tip;
  check('active microphone (getUserMedia): off/media badge',
    micOn.kind === 'off' && micOn.reason === 'media' && micOn.badge === 'off' && micTip.includes('mic, camera, or call active'),
    { micOn, micTip });
  await a.evaluate(() => {
    for (const t of window.__micStream.getTracks()) t.stop();
    delete window.__micStream;
  });
  await sleep(250);
  const micOff = strip(await status(a));
  check('stopping microphone track returns tab to live and clears badge',
    micOff.kind === 'live' && micOff.badge === '',
    micOff);

  // active WebRTC audio call without getUserMedia (listen-only Discord VC): off/media badge until pc.close()
  await a.evaluate(async () => {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator();
    osc.connect(dest);
    osc.start();
    const pc1 = new RTCPeerConnection();
    const pc2 = new RTCPeerConnection();
    pc1.onicecandidate = e => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = e => e.candidate && pc1.addIceCandidate(e.candidate);
    for (const track of dest.stream.getTracks()) pc1.addTrack(track, dest.stream);
    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await pc2.setRemoteDescription(offer);
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await pc1.setRemoteDescription(answer);
    await new Promise(resolve => {
      const done = () => {
        if (pc1.connectionState === 'connected' || pc1.iceConnectionState === 'connected' || pc1.iceConnectionState === 'completed') resolve();
      };
      pc1.addEventListener('connectionstatechange', done);
      pc1.addEventListener('iceconnectionstatechange', done);
      done();
    });
    window.__rtcTest = { ctx, osc, pc1, pc2, dest };
  });
  await sleep(300);
  const rtcOn = strip(await status(a));
  check('active WebRTC audio call (RTCPeerConnection): off/media badge',
    rtcOn.kind === 'off' && rtcOn.reason === 'media' && rtcOn.badge === 'off',
    rtcOn);
  await a.evaluate(() => {
    const { ctx, osc, pc1, pc2, dest } = window.__rtcTest;
    pc1.close();
    pc2.close();
    for (const t of dest.stream.getTracks()) t.stop();
    osc.stop();
    ctx.close();
    delete window.__rtcTest;
  });
  await sleep(300);
  const rtcOff = strip(await status(a));
  check('closing WebRTC call returns tab to live and clears badge',
    rtcOff.kind === 'live' && rtcOff.badge === '',
    rtcOff);

  const target = url('127.0.0.1') + '?target';
  const tgt = await browser.newPage();
  await tgt.goto(target);
  await tgt.bringToFront();
  await sleep(300);
  const tgtId = (await ask(tgt, { __testTabs: true })).find(t => t.url === target).id;
  const spoof = await ask(tgt, { type: 'setExcluded', tabId: tgtId, excluded: true });
  const spoofSnap = await ask(tgt, { type: 'snapshotNow', tabId: tgtId });
  const spoofWake = await ask(tgt, { type: 'wakeSnapshot', snapId: 'fake', url: 'https://example.com' });
  s = await status(tgt);
  check('content script sending popup or wake messages gets no reply and changes nothing',
    spoof === undefined && spoofSnap === undefined && spoofWake === undefined && s.status?.kind === 'live' && s.status.rule === null,
    { spoof, spoofSnap, spoofWake, ...strip(s) });

  const popup = click => ask(a, { __testPopup: { click } });
  const until = async (read, pred) => { let v; for (let i = 0; i < 30; i++) { v = await read(); if (pred(v)) return v; await sleep(100); } return v; };
  const shot = async name => {
    if (!shotsDir) return;
    const pngs = await inChrome(async widget => {
      const toPng = bmp => { const c = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0); return c.toDataURL('image/png'); };
      const bar = document.getElementById('nav-bar').getBoundingClientRect();
      const left = Math.max(0, document.getElementById(widget).getBoundingClientRect().right - 420);
      const pngs = { toolbar: toPng(await window.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(left, 0, window.innerWidth - left, bar.bottom), window.devicePixelRatio, 'white')) };
      const pb = document.querySelector('browser.webextension-popup-browser');
      if (pb) { const r = pb.getBoundingClientRect(); pngs.popup = toPng(await pb.browsingContext.currentWindowGlobal.drawSnapshot(new DOMRect(0, 0, r.width, r.height), window.devicePixelRatio, 'white')); }
      return JSON.stringify(pngs);
    }, WIDGET);
    for (const [kind, png] of Object.entries(pngs)) fs.writeFileSync(path.join(shotsDir, `${kind}-${name}-${process.env.SCHEME ?? 'light'}.png`), Buffer.from(png.split(',')[1], 'base64'));
  };

  let t = await until(toolbar, t => t.tip?.includes('freezes after'));
  check('button is placed on the toolbar, not in the Extensions menu', t.area === 'nav-bar', t);
  await clickToolbarButton();
  let v = await until(popup, v => v?.label === 'On');
  check('clicking the toolbar button opens the real popup: On, switch, Freeze now',
    t.badge === '' && t.tip === 'Idle Tab Freeze: freezes after 15 min without input' && v?.url.startsWith('moz-extension://') && v.host === '127.0.0.1' && v.label === 'On'
      && v.sentence === 'Freezes after 15 minutes without input.' && v.excludeLabel === 'Never freeze 127.0.0.1' && v.excludeChecked === false && v.excludeShown && v.toggle === 'Freeze now' && v.toggleShown, { ...v, toolbar: t });
  await shot('live');

  await popup('exclude');
  v = await until(popup, v => v?.label === 'Off');
  t = await until(toolbar, t => t.badge === 'off' && t.tip?.includes('excluded'));
  check('popup switch excludes site: Off, toolbar badge off, tooltip names the reason',
    v.sentence === '127.0.0.1 is on your never-freeze list.' && v.excludeChecked === true && t.badge === 'off' && t.tip === 'Idle Tab Freeze: off for this tab (excluded site)', { ...v, toolbar: t });
  await shot('off');

  await popup('exclude');
  await until(popup, v => v?.label === 'On');
  await popup('excludeTab');
  v = await until(popup, v => v?.label === 'Off' && v?.excludeTabChecked === true);
  t = await until(toolbar, t => t.badge === 'off' && t.tip?.includes('this tab is excluded'));
  const tabSwitchOk = v.sentence === 'This tab is set to never freeze.' && v.excludeTabChecked === true && t.badge === 'off';
  await popup('excludeTab');
  await until(popup, v => v?.label === 'On' && v?.excludeTabChecked === false);

  await popup('excludeUrl');
  v = await until(popup, v => v?.label === 'Off' && v?.excludeUrlChecked === true);
  t = await until(toolbar, t => t.badge === 'off' && t.tip?.includes('excluded URL'));
  const urlSwitchOk = v.sentence === 'This URL is on your never-freeze list.' && v.excludeUrlChecked === true && t.badge === 'off';
  await popup('excludeUrl');
  await until(popup, v => v?.label === 'On' && v?.excludeUrlChecked === false);
  check('popup Never freeze this tab and Never freeze this URL switches work',
    tabSwitchOk && urlSwitchOk, { tabSwitchOk, urlSwitchOk, v, t });
  await popup('toggle');
  v = await until(popup, v => v?.label === 'Frozen');
  t = await until(toolbar, t => t.badge === 'zz' && t.tip?.includes('frozen'));
  const tgtTicks = await tgt.evaluate(() => window.ticks);
  await sleep(600);
  const tgtStopped = (await tgt.evaluate(() => window.ticks)) === tgtTicks;
  const shields = () => tgt.evaluate(() => document.querySelectorAll('idle-tab-freeze-shield').length);
  const shieldsFrozen = await shields();
  check('popup Freeze now: Frozen, Resume button, toolbar badge zz, target page stops',
    v.sentence === 'Nothing new is loading. Click the page to resume.' && v.toggle === 'Resume' && t.badge === 'zz'
      && t.tip === 'Idle Tab Freeze: frozen. Click the page to resume.' && tgtStopped && shieldsFrozen === 1, { ...v, toolbar: t, tgtStopped, shieldsFrozen });
  await shot('frozen');

  await popup('toggle');
  v = await until(popup, v => v?.label === 'On');
  t = await until(toolbar, t => t.badge === '' && t.tip?.includes('freezes after'));
  const shieldsResumed = await shields();
  check('popup Resume: back to On, toolbar badge cleared, shield removed', v.toggle === 'Freeze now' && t.badge === '' && shieldsResumed === 0, { ...v, toolbar: t, shieldsResumed });

  await popup('snapshot');
  v = await until(popup, v => v?.label === 'Snapshotted');
  t = await until(toolbar, t => t.badge === 'img' && t.tip?.includes('unloaded snapshot'));
  const snapKeysNow = await ask(a, { __testSnapKeys: true });
  const tgtTabSnap = (await ask(a, { __testTabs: true })).find(tab => tab.id === tgtId);
  check('popup Snapshot & unload: Snapshotted, Reload page button, img badge, moz-extension snapshot URL',
    v?.host === '127.0.0.1' && v.sentence === 'Unloaded to save memory. Click the page to reload.' && v.toggle === 'Reload page'
      && v.snapshotShown === false && t.badge === 'img' && tgtTabSnap?.url.includes('/snapshot.html#') && snapKeysNow.length === 1,
    { ...v, toolbar: t, snapUrl: tgtTabSnap?.url.replace(/^moz-extension:\/\/[^/]+/, 'moz-extension://<uuid>'), snapKeysNow });
  await shot('snapshotted');

  await popup('toggle');
  v = await until(popup, v => v?.label === 'On');
  t = await until(toolbar, t => t.badge === '' && t.tip?.includes('freezes after'));
  const tgtTabReloaded = await until(async () => (await ask(a, { __testTabs: true })).find(tab => tab.id === tgtId), tab => tab?.url === target);
  const snapKeysAfter = await ask(a, { __testSnapKeys: true });
  check('popup Reload page: restores original URL, back to On, clears img badge and snapshot storage',
    v?.toggle === 'Freeze now' && v.snapshotShown === true && t.badge === '' && tgtTabReloaded?.url === target && snapKeysAfter.length === 0,
    { ...v, toolbar: t, reloadedUrl: tgtTabReloaded?.url, snapKeysAfter });
} catch (err) {
  check('harness ran to completion', false, String(err.stack ?? err).split('\n').slice(0, 3).join(' | '));
} finally {
  await browser.close();
  srv.close();
  fs.rmSync(build, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
}
console.log(`\nstatus: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
