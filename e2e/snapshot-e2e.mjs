import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const srcDir = path.resolve(process.argv[2] ?? '../idle-tab-freeze');
const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LONG_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Scrolled Article — Snapshot Test</title>
<style>body{margin:0;background:#f7f5f0;font:16px/1.6 system-ui,sans-serif;height:4800px;position:relative;}
#marker{position:absolute;top:2400px;left:40px;padding:24px;background:#16191d;color:#fff;font-size:28px;}
#ticks{position:fixed;bottom:12px;right:12px;background:#fff;padding:4px 8px;border:1px solid #ccc;}</style></head>
<body><div style="padding:40px">Top of page</div><div id="marker">SCROLL TARGET 2400PX</div><div id="ticks">0</div>
<script>window.ticks=0;setInterval(()=>{window.ticks++;document.getElementById('ticks').textContent=window.ticks;},50);
window.ask=req=>new Promise((res,rej)=>{const id=Math.random().toString(36).slice(2);
const on=e=>{if(e.source!==window||typeof e.data!=='string'||!e.data.startsWith('__res:'))return;
const m=JSON.parse(e.data.slice(6));if(m.id!==id)return;window.removeEventListener('message',on);
m.err?rej(new Error(m.err)):res(m.r);};window.addEventListener('message',on);
window.postMessage('__req:'+JSON.stringify({id,req}),'*');});</script></body></html>`;

const FORM_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Draft Form Page</title></head>
<body style="padding:40px;font:16px system-ui,sans-serif;"><textarea id="draft" rows="4" cols="40"></textarea>
<script>window.ticks=0;setInterval(()=>{window.ticks++;},50);</script></body></html>`;

const PLAIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Helper Tab</title></head>
<body>Helper<script>window.ask=req=>new Promise((res,rej)=>{const id=Math.random().toString(36).slice(2);
const on=e=>{if(e.source!==window||typeof e.data!=='string'||!e.data.startsWith('__res:'))return;
const m=JSON.parse(e.data.slice(6));if(m.id!==id)return;window.removeEventListener('message',on);
m.err?rej(new Error(m.err)):res(m.r);};window.addEventListener('message',on);
window.postMessage('__req:'+JSON.stringify({id,req}),'*');});</script></body></html>`;

let longLoads = 0;
const srv = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'text/html');
  if (p === '/long') { longLoads++; return res.end(LONG_PAGE); }
  if (p === '/form') return res.end(FORM_PAGE);
  if (p === '/helper') return res.end(PLAIN_PAGE);
  res.statusCode = 404;
  res.end('nope');
}).listen(0);
const port = srv.address().port;

const build = path.join(here, 'snap-build');
fs.rmSync(build, { recursive: true, force: true });
fs.cpSync(srcDir, build, { recursive: true });
const bgPath = path.join(build, 'background.js');
const bgSrc = fs.readFileSync(bgPath, 'utf8');
const patched = bgSrc
  .replace(/^const DEFAULT_IDLE_MINUTES = .*$/m, 'const DEFAULT_IDLE_MINUTES = 0.05;')
  .replace(/^const DEFAULT_UNLOAD_MINUTES = .*$/m, 'const DEFAULT_UNLOAD_MINUTES = 0.05;')
  .replace(/^const CHECK_INTERVAL_MS = .*$/m, 'const CHECK_INTERVAL_MS = 250;');
if (!patched.includes('DEFAULT_IDLE_MINUTES = 0.05;') || !patched.includes('DEFAULT_UNLOAD_MINUTES = 0.05;')) {
  throw new Error('could not patch snapshot test constants');
}
fs.writeFileSync(bgPath, patched + fs.readFileSync(path.join(here, 'test-hook.js'), 'utf8'));
fs.copyFileSync(path.join(here, 'test-bridge.js'), path.join(build, 'test-bridge.js'));
const manifest = JSON.parse(fs.readFileSync(path.join(build, 'manifest.json'), 'utf8'));
manifest.content_scripts.push({ matches: ['http://127.0.0.1/*'], js: ['test-bridge.js'], run_at: 'document_start' });
fs.writeFileSync(path.join(build, 'manifest.json'), JSON.stringify(manifest, null, 2));

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail: JSON.stringify(detail) });

const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: '/Applications/Firefox.app/Contents/MacOS/firefox',
  headless: !process.env.HEADED,
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  extraPrefsFirefox: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true },
});

const until = async (fn, pred, maxMs = 10_000) => {
  const deadline = Date.now() + maxMs;
  let val;
  while (Date.now() < deadline) {
    val = await fn();
    if (pred(val)) return val;
    await sleep(150);
  }
  return val;
};

try {
  // Open a tab BEFORE installing the extension (simulates already-open Notion tabs)
  const [preTabPage] = await browser.pages();
  const preUrl = `http://127.0.0.1:${port}/long?preinstall`;
  await preTabPage.goto(preUrl);
  await preTabPage.evaluate(() => window.scrollTo(0, 1800));
  const preScroll = await preTabPage.evaluate(() => window.scrollY);

  await browser.installExtension(build);

  const helper = await browser.newPage();
  await helper.goto(`http://127.0.0.1:${port}/helper`);
  const ask = req => helper.evaluate(r => window.ask(r), req);
  await ask({ __testPin: { pinned: true } });

  // 0. Pre-install tab can be snapshotted immediately via Snapshot all background tabs WITHOUT reloading first
  const preTabInfo = (await ask({ __testTabs: true })).find(t => t.url === preUrl);
  const preStatusBefore = await ask({ __test: { type: 'getStatus', tabId: preTabInfo.id } });
  const bgRes = await ask({ __test: { type: 'snapshotBackground', tabId: preTabInfo.id } });
  await sleep(400);
  const preTabAfter = (await ask({ __testTabs: true })).find(t => t.id === preTabInfo.id);
  const preBadgeAfter = await ask({ __testBadge: { tabId: preTabInfo.id } });
  check('already-open (pre-install) tab snapshots via Snapshot all background tabs without reloading first',
    preStatusBefore.status?.reason === 'reload' && bgRes.status?.snapshotBackgroundCount === 1
      && preTabAfter?.url.includes('/snapshot.html#') && preBadgeAfter === 'img',
    { preStatusBefore: preStatusBefore.status?.reason, count: bgRes.status?.snapshotBackgroundCount, url: preTabAfter?.url.replace(/^moz-extension:\/\/[^/]+/, 'moz-extension://<uuid>'), preBadgeAfter });

  // Clicking the snapshotted pre-install tab reloads it, restores scroll, and activates the add-on automatically
  await ask({ __testActivate: { tabId: preTabInfo.id } });
  await sleep(250);
  await Promise.all([
    preTabPage.waitForNavigation({ waitUntil: 'load', timeout: 8000 }),
    preTabPage.mouse.click(200, 150, { button: 'left' }),
  ]);
  await sleep(400);
  const preRestoredScroll = await preTabPage.evaluate(() => window.scrollY);
  const preStatusLive = await ask({ __test: { type: 'getStatus', tabId: preTabInfo.id } });
  check('waking a snapshotted pre-install tab restores scroll and turns the add-on live',
    preTabPage.url() === preUrl && Math.abs(preRestoredScroll - preScroll) < 50 && preStatusLive.status?.kind === 'live',
    { preScroll, preRestoredScroll, kind: preStatusLive.status?.kind });
  await preTabPage.close();
  await helper.bringToFront();

  // 1. Scrolled page: freeze at 3s -> auto-snapshot at 6s -> non-click inputs ignored -> click reloads + restores scroll
  const page = await browser.newPage();
  const longUrl = `http://127.0.0.1:${port}/long`;
  await page.goto(longUrl);
  await page.evaluate(() => window.scrollTo(0, 2400));
  const initialScroll = await page.evaluate(() => window.scrollY);
  await sleep(3500);
  const frozenShield = await page.evaluate(() => document.querySelectorAll('idle-tab-freeze-shield').length);
  check('scrolled tab freezes after idleMinutes', frozenShield === 1 && initialScroll >= 2300, { frozenShield, initialScroll });

  const snapTab = await until(
    async () => (await ask({ __testTabs: true })).find(t => t.url.includes('/snapshot.html#')),
    Boolean,
    8000,
  );
  await sleep(400);
  const snapKeys = await ask({ __testSnapKeys: true });
  const snapDom = await page.evaluate(() => {
    const img = document.getElementById('shot');
    const stripe = document.getElementById('stripe');
    const scs = stripe && getComputedStyle(stripe);
    const bcs = getComputedStyle(document.body);
    return {
      url: location.href.replace(/^moz-extension:\/\/[^/]+/, 'moz-extension://<uuid>'),
      title: document.title,
      imgVisible: img && !img.hidden,
      imgW: img?.naturalWidth || 0,
      imgH: img?.naturalHeight || 0,
      stripeH: stripe?.getBoundingClientRect().height || 0,
      stripeBg: scs?.backgroundImage || '',
      cursor: bcs.cursor,
    };
  });
  check('frozen tab auto-snapshots to extension JPEG with Tiffany/yellow stripe, title, arrow cursor',
    Boolean(snapTab) && snapKeys.length === 1 && snapDom.imgVisible && snapDom.imgW > 200 && snapDom.imgH > 200
      && snapDom.title === 'Scrolled Article — Snapshot Test' && snapDom.stripeH === 8
      && snapDom.stripeBg.includes('rgb(129, 216, 208)') && snapDom.stripeBg.includes('rgb(255, 214, 10)')
      && snapDom.cursor === 'default',
    { snapDom, snapKeys });

  // Reloading a snapshotted tab keeps its screenshot and title intact
  await ask({ __testReload: { tabId: snapTab.id } });
  await sleep(600);
  const reloadedDom = await page.evaluate(() => {
    const img = document.getElementById('shot');
    const fb = document.getElementById('fallback');
    return {
      hasTitleParam: new URLSearchParams(location.hash.slice(1)).get('title'),
      title: document.title,
      imgVisible: img && !img.hidden && img.naturalWidth > 200,
      fallbackHidden: fb?.hidden === true,
    };
  });
  check('reloading a snapshotted tab keeps screenshot and encodes title in hash',
    reloadedDom.hasTitleParam === 'Scrolled Article — Snapshot Test'
      && reloadedDom.title === 'Scrolled Article — Snapshot Test'
      && reloadedDom.imgVisible && reloadedDom.fallbackHidden,
    reloadedDom);

  // Switch away and back, move mouse, wheel, keypress, right-click, middle-click -> MUST NOT reload
  const loadsBeforePeek = longLoads;
  await helper.bringToFront();
  await sleep(250);
  await ask({ __testActivate: { tabId: snapTab.id } });
  await sleep(250);
  await page.mouse.move(50, 50);
  await page.mouse.move(180, 120);
  await page.mouse.wheel({ deltaY: 200 });
  await page.keyboard.press('ArrowDown');
  await page.mouse.click(200, 150, { button: 'right' });
  await sleep(150);
  await page.keyboard.press('Escape');
  await page.mouse.click(200, 150, { button: 'middle' });
  await sleep(600);
  const stillSnap = await page.evaluate(() => location.href.includes('/snapshot.html#'));
  check('peeking at snapshot (tab switch, hover, wheel, keys, right/middle click) does not reload',
    stillSnap && longLoads === loadsBeforePeek, { stillSnap, loads: [loadsBeforePeek, longLoads] });

  // Left-click wakes snapshot -> reloads real URL, restores scroll, cleans storage
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'load', timeout: 8000 }),
    page.mouse.click(200, 150, { button: 'left' }),
  ]);
  await sleep(400);
  const restoredScroll = await page.evaluate(() => window.scrollY);
  const ticks1 = await page.evaluate(() => window.ticks);
  await sleep(300);
  const ticks2 = await page.evaluate(() => window.ticks);
  const snapKeysAfterWake = await ask({ __testSnapKeys: true });
  check('left click reloads real URL, restores scroll position, resumes scripts, cleans storage',
    page.url() === longUrl && longLoads === loadsBeforePeek + 1 && Math.abs(restoredScroll - initialScroll) < 50
      && ticks2 > ticks1 && snapKeysAfterWake.length === 0,
    { url: page.url(), initialScroll, restoredScroll, ticks: [ticks1, ticks2], snapKeysAfterWake });
  await page.close();

  // 2. Dirty form protection: typed textarea skips auto-snapshot while remaining frozen
  const formPage = await browser.newPage();
  const formUrl = `http://127.0.0.1:${port}/form`;
  await formPage.goto(formUrl);
  await formPage.click('#draft');
  await formPage.keyboard.type('unsent draft text');
  await helper.bringToFront();
  await sleep(7500);
  const formState = await formPage.evaluate(() => ({
    url: location.href,
    shields: document.querySelectorAll('idle-tab-freeze-shield').length,
    value: document.getElementById('draft')?.value,
  }));
  check('tab with typed form draft freezes but skips auto-snapshot and keeps draft intact',
    formState.url === formUrl && formState.shields === 1 && formState.value === 'unsent draft text',
    formState);
  await formPage.close();

  // 3. Closing a snapshotted tab removes its storage key
  const closePage = await browser.newPage();
  await closePage.goto(`http://127.0.0.1:${port}/long?closeme`);
  await helper.bringToFront();
  const closeSnap = await until(
    async () => (await ask({ __testTabs: true })).find(t => t.url.includes('/snapshot.html#') && t.url.includes('closeme')),
    Boolean,
    9000,
  );
  const keysWhileOpen = await ask({ __testSnapKeys: true });
  await closePage.close();
  await sleep(400);
  const keysAfterClose = await ask({ __testSnapKeys: true });
  check('closing a snapshotted tab deletes its stored snapshot',
    Boolean(closeSnap) && keysWhileOpen.length >= 1 && keysAfterClose.length === 0,
    { keysWhileOpen, keysAfterClose });

  // 3b. Missing storage fallback shows original page title in both tab bar and page heading, and clicking still wakes
  const fbPage = await browser.newPage();
  const fbUrl = `http://127.0.0.1:${port}/long?fallbacktest`;
  await fbPage.goto(fbUrl);
  await helper.bringToFront();
  const fbSnap = await until(
    async () => (await ask({ __testTabs: true })).find(t => t.url.includes('/snapshot.html#') && t.url.includes('fallbacktest')),
    Boolean,
    9000,
  );
  await ask({ __testDeleteSnaps: true });
  await ask({ __testActivate: { tabId: fbSnap.id } });
  await ask({ __testReload: { tabId: fbSnap.id } });
  await sleep(600);
  const fbDom = await fbPage.evaluate(() => ({
    docTitle: document.title,
    badge: document.getElementById('fallback-badge')?.textContent?.trim(),
    heading: document.getElementById('fallback-title')?.textContent?.trim(),
    url: document.getElementById('fallback-url')?.textContent?.trim(),
    fallbackVisible: !document.getElementById('fallback')?.hidden,
    shotHidden: document.getElementById('shot')?.hidden === true,
  }));
  check('fallback unloaded page displays original title in tab title and heading',
    fbDom.fallbackVisible && fbDom.shotHidden
      && fbDom.docTitle === 'Scrolled Article — Snapshot Test'
      && fbDom.heading === 'Scrolled Article — Snapshot Test'
      && fbDom.badge === 'Tab unloaded to save memory'
      && fbDom.url === fbUrl,
    fbDom);
  await Promise.all([
    fbPage.waitForNavigation({ waitUntil: 'load', timeout: 8000 }),
    fbPage.mouse.click(200, 150, { button: 'left' }),
  ]);
  check('clicking fallback unloaded page reloads the original URL', fbPage.url() === fbUrl, { url: fbPage.url() });
  await fbPage.close();
  await helper.bringToFront();

  // 3c. Tab with active microphone (e.g. Discord voice call) never auto-freezes or auto-snapshots
  const callPage = await browser.newPage();
  const callUrl = `http://127.0.0.1:${port}/long?voicecall`;
  await callPage.goto(callUrl);
  await callPage.evaluate(async () => {
    window.__callStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  });
  await helper.bringToFront();
  await sleep(7500);
  const callState = await callPage.evaluate(() => ({
    url: location.href,
    shields: document.querySelectorAll('idle-tab-freeze-shield').length,
    ticks1: window.ticks,
  }));
  await sleep(1200);
  const callTicks2 = await callPage.evaluate(() => window.ticks);
  check('tab with active microphone never auto-freezes or auto-snapshots while in background',
    callState.url === callUrl && callState.shields === 0 && callTicks2 > callState.ticks1,
    { ...callState, ticks2: callTicks2 });
  await callPage.evaluate(() => {
    for (const t of window.__callStream.getTracks()) t.stop();
  });
  await callPage.close();

  // 3d. Tabs excluded per-tab or per-URL never auto-freeze or auto-snapshot while other tabs on same domain still do
  const tabExPage = await browser.newPage();
  const urlExPage = await browser.newPage();
  const tabExUrl = `http://127.0.0.1:${port}/long?ex=tab`;
  const urlExUrl = `http://127.0.0.1:${port}/long?ex=url`;
  await tabExPage.goto(tabExUrl);
  await urlExPage.goto(urlExUrl);
  const allTabsNow = await ask({ __testTabs: true });
  const tabExId = allTabsNow.find(t => t.url === tabExUrl).id;
  const urlExId = allTabsNow.find(t => t.url === urlExUrl).id;
  await ask({ __test: { type: 'setTabExcluded', tabId: tabExId, excluded: true } });
  await ask({ __test: { type: 'setUrlExcluded', tabId: urlExId, excluded: true } });
  await helper.bringToFront();
  await sleep(7500);
  const exStates = {
    tabEx: await tabExPage.evaluate(() => ({ url: location.href, shields: document.querySelectorAll('idle-tab-freeze-shield').length })),
    urlEx: await urlExPage.evaluate(() => ({ url: location.href, shields: document.querySelectorAll('idle-tab-freeze-shield').length })),
  };
  check('tab excluded via per-tab or per-URL rule never auto-freezes or auto-snapshots',
    exStates.tabEx.url === tabExUrl && exStates.tabEx.shields === 0
      && exStates.urlEx.url === urlExUrl && exStates.urlEx.shields === 0,
    exStates);
  await ask({ __test: { type: 'setUrlExcluded', tabId: urlExId, excluded: false } });
  await tabExPage.close();
  await urlExPage.close();

  // 4. unloadMinutes = 0 disables auto-snapshot while keeping freeze active
  await ask({ __testSetSettings: { unloadMinutes: 0 } });
  const noUnload = await browser.newPage();
  const noUnloadUrl = `http://127.0.0.1:${port}/long?nounload`;
  await noUnload.goto(noUnloadUrl);
  await helper.bringToFront();
  await sleep(7500);
  const noUnloadState = await noUnload.evaluate(() => ({
    url: location.href,
    shields: document.querySelectorAll('idle-tab-freeze-shield').length,
  }));
  check('unloadMinutes = 0 keeps frozen tab in memory without auto-snapshotting',
    noUnloadState.url === noUnloadUrl && noUnloadState.shields === 1,
    noUnloadState);
} catch (err) {
  check('snapshot harness ran to completion', false, String(err.stack ?? err).split('\n').slice(0, 3).join(' | '));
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
console.log(`\nsnapshot: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
