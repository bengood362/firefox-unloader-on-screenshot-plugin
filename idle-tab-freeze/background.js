const DEFAULT_IDLE_MINUTES = 15;
const DEFAULT_UNLOAD_MINUTES = 60;
const CHECK_INTERVAL_MS = 15_000;
const ORPHAN_SWEEP_DELAY_MS = 120_000;
const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_HASH_TITLE_LEN = 200;
const SNAP_PREFIX = "snap:";
const SNAPSHOT_PAGE_URL = browser.runtime.getURL("snapshot.html");

const DEFAULTS = {
  idleMinutes: DEFAULT_IDLE_MINUTES,
  unloadMinutes: DEFAULT_UNLOAD_MINUTES,
  skipPinned: true,
  skipDirtyForms: true,
  excludedHosts: [],
  excludedUrls: [],
};
const OFF_REASONS = {
  tab: "this tab is excluded",
  excludedUrl: "excluded URL",
  excluded: "excluded site",
  pinned: "pinned tab",
  audible: "playing sound",
  media: "mic, camera, or call active",
  unsupported: "page not supported",
  reload: "reload the tab to enable",
};
const POPUP_TYPES = new Set([
  "getStatus",
  "setExcluded",
  "setUrlExcluded",
  "setTabExcluded",
  "toggleFreeze",
  "snapshotNow",
  "snapshotBackground",
]);

let settings = { ...DEFAULTS };
const tabs = new Map();
const snapshottingTabs = new Set();
const wakingTabs = new Set();
const pendingScroll = new Map();
const activeMediaFrames = new Map();
const neverFreezeTabs = new Set();

const quiet = (promise) => promise.catch(() => {});

browser.storage.local.get(DEFAULTS).then((stored) => {
  settings = { ...DEFAULTS, ...stored };
  updateAllBadges();
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let changed = false;
  for (const [key, change] of Object.entries(changes)) {
    if (key in DEFAULTS) {
      settings[key] = change.newValue ?? DEFAULTS[key];
      changed = true;
    }
  }
  if (changed) updateAllBadges();
});

function isSafeUrl(url) {
  return typeof url === "string" && /^(https?|file):/i.test(url);
}

function parseSnapshotUrl(url) {
  if (typeof url !== "string" || !url.startsWith(`${SNAPSHOT_PAGE_URL}#`)) return null;
  const params = new URLSearchParams(url.slice(SNAPSHOT_PAGE_URL.length + 1));
  const snapId = params.get("id") || "";
  const origUrl = params.get("url") || "";
  const title = (params.get("title") || "").trim();
  if (!snapId && !isSafeUrl(origUrl)) return null;
  return { snapId, url: isSafeUrl(origUrl) ? origUrl : "", title };
}

function makeSnapshotUrl(snapId, origUrl, title = "") {
  const params = new URLSearchParams({ id: snapId, url: origUrl });
  const cleanTitle = typeof title === "string" ? title.trim().slice(0, MAX_HASH_TITLE_LEN) : "";
  if (cleanTitle && cleanTitle !== origUrl) params.set("title", cleanTitle);
  return `${SNAPSHOT_PAGE_URL}#${params.toString()}`;
}

function deleteSnapshotStorage(snapId) {
  if (!snapId) return Promise.resolve();
  return quiet(browser.storage.local.remove(`${SNAP_PREFIX}${snapId}`));
}

function release(frozen) {
  browser.webRequest.onBeforeRequest.removeListener(frozen.listener);
  for (const resolve of frozen.held) resolve({});
  frozen.held.length = 0;
}

async function freeze(tabId) {
  const previous = tabs.get(tabId);
  if (previous?.state === "frozen") return true;
  if (previous?.state === "snapshotted") return false;

  const held = [];
  const listener = (details) => {
    if (details.type === "main_frame") {
      thaw(tabId);
      return {};
    }
    return new Promise((resolve) => held.push(resolve));
  };
  const frozen = { state: "frozen", frozenAt: Date.now(), skipAutoSnapshot: false, held, listener };
  tabs.set(tabId, frozen);
  browser.webRequest.onBeforeRequest.addListener(
    listener,
    { urls: ["<all_urls>"], tabId },
    ["blocking"],
  );

  quiet(browser.tabs.get(tabId).then(updateBadge));
  try {
    await browser.tabs.sendMessage(tabId, { type: "freeze" }, { frameId: 0 });
  } catch {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (tabs.get(tabId) !== frozen) return false;
    // No answer proves the add-on is missing only once the page has loaded. Mid-navigation the
    // new page can't answer yet, so restore the tab and let the next check try again.
    if (tab?.status === "complete") {
      await markInert(tabId);
    } else {
      release(frozen);
      tabs.set(tabId, previous ?? { state: "live", lastActivity: Date.now() });
      if (tab) await updateBadge(tab);
    }
    return false;
  }
  quiet(browser.tabs.sendMessage(tabId, { type: "freeze" }));
  return true;
}

async function snapshotTab(tabId, { checkDirty = true } = {}) {
  if (snapshottingTabs.has(tabId)) return false;
  const entry = tabs.get(tabId);
  if (entry?.state === "snapshotted") return false;

  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab || tab.discarded || !isSafeUrl(tab.url)) return false;
  const origUrl = tab.url;

  snapshottingTabs.add(tabId);
  try {
    let info = await browser.tabs
      .sendMessage(tabId, { type: "prepareSnapshot", checkDirty }, { frameId: 0 })
      .catch(() => null);
    if (!info) {
      const [probed] = await browser.tabs
        .executeScript(tabId, { file: "snapshot-probe.js" })
        .catch(() => []);
      if (!probed) return false;
      info = { ...probed, dirty: Boolean(checkDirty && probed.dirty) };
    }
    if (info.dirty) {
      if (entry?.state === "frozen" || entry?.state === "inert") entry.skipAutoSnapshot = true;
      return false;
    }

    const captureOpts = {
      format: "jpeg",
      quality: 82,
      scale: Math.min(Math.max(Number(info.dpr) || 1, 1), 2),
    };
    if (info.rect?.width > 0 && info.rect?.height > 0) {
      captureOpts.rect = {
        x: Math.max(0, Math.round(info.rect.x)),
        y: Math.max(0, Math.round(info.rect.y)),
        width: Math.round(info.rect.width),
        height: Math.round(info.rect.height),
      };
    }

    let dataUrl;
    try {
      dataUrl = await browser.tabs.captureTab(tabId, captureOpts);
    } catch {
      quiet(browser.tabs.sendMessage(tabId, { type: "cancelSnapshot" }, { frameId: 0 }));
      return false;
    }

    const latestTab = await browser.tabs.get(tabId).catch(() => null);
    if (!latestTab || latestTab.url !== origUrl || tabs.get(tabId) !== entry) {
      quiet(browser.tabs.sendMessage(tabId, { type: "cancelSnapshot" }, { frameId: 0 }));
      return false;
    }

    const snapId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const scrollX = Math.max(0, Math.round(info.rect?.x || 0));
    const scrollY = Math.max(0, Math.round(info.rect?.y || 0));
    const title = latestTab.title || info.title || origUrl;
    const snapRecord = {
      url: origUrl,
      title,
      favIconUrl: latestTab.favIconUrl || "",
      dataUrl,
      scrollX,
      scrollY,
      bg: info.bg || "",
      createdAt: Date.now(),
    };

    await browser.storage.local.set({ [`${SNAP_PREFIX}${snapId}`]: snapRecord });

    if (tabs.get(tabId) !== entry) {
      await deleteSnapshotStorage(snapId);
      quiet(browser.tabs.sendMessage(tabId, { type: "cancelSnapshot" }, { frameId: 0 }));
      return false;
    }

    if (entry?.state === "frozen") release(entry);
    activeMediaFrames.delete(tabId);
    const snapEntry = { state: "snapshotted", snapId, url: origUrl, title, scrollX, scrollY, loaded: false };
    tabs.set(tabId, snapEntry);

    try {
      await browser.tabs.update(tabId, { url: makeSnapshotUrl(snapId, origUrl, title), loadReplace: true });
    } catch {
      await deleteSnapshotStorage(snapId);
      tabs.set(tabId, { state: "live", lastActivity: Date.now() });
      quiet(browser.tabs.get(tabId).then(updateBadge));
      return false;
    }

    quiet(browser.tabs.get(tabId).then(updateBadge));
    return true;
  } finally {
    snapshottingTabs.delete(tabId);
  }
}

async function wakeSnapshot(tabId, fallbackUrl = "") {
  const entry = tabs.get(tabId);
  const tab = await browser.tabs.get(tabId).catch(() => null);
  const parsed = tab ? parseSnapshotUrl(tab.url) : null;
  const snapId = entry?.state === "snapshotted" ? entry.snapId : parsed?.snapId || "";

  let url = entry?.state === "snapshotted" ? entry.url : "";
  let scrollX = entry?.state === "snapshotted" ? entry.scrollX || 0 : 0;
  let scrollY = entry?.state === "snapshotted" ? entry.scrollY || 0 : 0;

  if ((!isSafeUrl(url) || (scrollX === 0 && scrollY === 0)) && snapId) {
    const key = `${SNAP_PREFIX}${snapId}`;
    const stored = await browser.storage.local.get(key).catch(() => ({}));
    if (stored[key]) {
      if (!isSafeUrl(url) && isSafeUrl(stored[key].url)) url = stored[key].url;
      scrollX = stored[key].scrollX || 0;
      scrollY = stored[key].scrollY || 0;
    }
  }
  if (!isSafeUrl(url) && parsed?.url) url = parsed.url;
  if (!isSafeUrl(url) && isSafeUrl(fallbackUrl)) url = fallbackUrl;
  if (!isSafeUrl(url)) return false;

  if (scrollX > 0 || scrollY > 0) {
    pendingScroll.set(tabId, { url, x: scrollX, y: scrollY, setAt: Date.now() });
  }
  wakingTabs.add(tabId);
  tabs.set(tabId, { state: "live", lastActivity: Date.now() });
  await deleteSnapshotStorage(snapId);
  try {
    await browser.tabs.update(tabId, { url, loadReplace: true });
  } catch {
    wakingTabs.delete(tabId);
    pendingScroll.delete(tabId);
    return false;
  }
  quiet(browser.tabs.get(tabId).then((t) => updateBadge(parseSnapshotUrl(t.url) ? { ...t, url } : t)));
  return true;
}

function markInert(tabId) {
  const entry = tabs.get(tabId);
  if (entry?.state === "frozen") release(entry);
  tabs.set(tabId, { state: "inert", lastActivity: Date.now(), skipAutoSnapshot: false });
  return quiet(browser.tabs.get(tabId).then(updateBadge));
}

async function probe(tab) {
  const entry = tabs.get(tab.id);
  if (entry?.state !== "live" || tab.status !== "complete" || tab.discarded || !isSafeUrl(tab.url)) return;
  const answered = await browser.tabs
    .sendMessage(tab.id, { type: "ping" }, { frameId: 0 })
    .then(() => true, () => false);
  if (!answered && tabs.get(tab.id) === entry) await markInert(tab.id);
}

function thaw(tabId) {
  const frozen = tabs.get(tabId);
  if (frozen?.state !== "frozen") return;
  release(frozen);
  tabs.set(tabId, { state: "live", lastActivity: Date.now() });
  quiet(browser.tabs.get(tabId).then(updateBadge));
  quiet(browser.tabs.sendMessage(tabId, { type: "thaw" }));
}

function touch(tabId) {
  const state = tabs.get(tabId)?.state;
  if (state === "frozen") thaw(tabId);
  else if (state !== "inert" && state !== "snapshotted") {
    tabs.set(tabId, { state: "live", lastActivity: Date.now() });
  }
}

function idleMinutes() {
  const minutes = Number(settings.idleMinutes);
  return minutes > 0 ? minutes : DEFAULT_IDLE_MINUTES;
}

function unloadMinutes() {
  const raw = settings.unloadMinutes;
  if (raw === 0 || raw === "0") return 0;
  const minutes = Number(raw);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_UNLOAD_MINUTES;
}

function hostOf(url) {
  return /^https?:/.test(url) ? new URL(url).hostname : "";
}

function matchingRule(host) {
  return settings.excludedHosts.find((h) => host === h || host.endsWith(`.${h}`)) ?? null;
}

function normalizeUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (!/^(https?|file):$/i.test(u.protocol)) return "";
    u.hash = "";
    if (u.protocol === "http:" || u.protocol === "https:") {
      u.hostname = u.hostname.toLowerCase();
    }
    return u.href;
  } catch {
    return "";
  }
}

function urlMatchesRule(normalizedUrl, rule) {
  if (!normalizedUrl || typeof rule !== "string") return false;
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith("*")) {
    const prefix = normalizeUrl(trimmed.slice(0, -1));
    return prefix !== "" && normalizedUrl.startsWith(prefix);
  }
  const normalizedRule = normalizeUrl(trimmed);
  return normalizedRule !== "" && normalizedUrl === normalizedRule;
}

function matchingUrlRule(url) {
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  return settings.excludedUrls.find((rule) => urlMatchesRule(normalized, rule)) ?? null;
}

function hasActiveMedia(tabId) {
  return (activeMediaFrames.get(tabId)?.size ?? 0) > 0;
}

function setFrameMedia(tabId, frameId, active) {
  const wasActive = hasActiveMedia(tabId);
  let frames = activeMediaFrames.get(tabId);
  if (active) {
    if (!frames) {
      frames = new Set();
      activeMediaFrames.set(tabId, frames);
    }
    frames.add(frameId);
  } else if (frames) {
    frames.delete(frameId);
    if (frames.size === 0) activeMediaFrames.delete(tabId);
  }
  const isActive = hasActiveMedia(tabId);
  if (isActive !== wasActive) {
    touch(tabId);
    quiet(browser.tabs.get(tabId).then(updateBadge));
  }
}

function offReason(tab, { ignoreReload = false } = {}) {
  if (!isSafeUrl(tab.url)) return "unsupported";
  if (!ignoreReload && tabs.get(tab.id)?.state === "inert") return "reload";
  if (neverFreezeTabs.has(tab.id)) return "tab";
  if (matchingUrlRule(tab.url)) return "excludedUrl";
  if (matchingRule(hostOf(tab.url))) return "excluded";
  if (tab.pinned && settings.skipPinned) return "pinned";
  if (tab.audible) return "audible";
  if (hasActiveMedia(tab.id)) return "media";
  return null;
}

function updateBadge(tab) {
  const tabId = tab.id;
  const state = tabs.get(tabId)?.state;
  let text = "";
  let color = null;
  let title = `Idle Tab Freeze: freezes after ${idleMinutes()} min without input`;
  if (state === "snapshotted") {
    text = "img";
    color = "#0b9994";
    title = "Idle Tab Freeze: unloaded snapshot (memory freed). Click the page to reload.";
  } else if (state === "frozen") {
    text = "zz";
    color = "#0a84ff";
    title = "Idle Tab Freeze: frozen. Click the page to resume.";
  } else {
    const reason = offReason(tab);
    if (reason) {
      text = "off";
      color = "#8f8f9d";
      title = `Idle Tab Freeze: off for this tab (${OFF_REASONS[reason]})`;
    }
  }
  return Promise.all(
    [
      browser.browserAction.setBadgeText({ text, tabId }),
      browser.browserAction.setBadgeBackgroundColor({ color, tabId }),
      browser.browserAction.setBadgeTextColor({ color: "#ffffff", tabId }),
      browser.browserAction.setTitle({ title, tabId }),
    ].map(quiet),
  );
}

function updateAllBadges() {
  return browser.tabs.query({}).then((all) => Promise.all(all.map((tab) => updateBadge(tab))));
}

async function checkIdle() {
  const now = Date.now();
  const idleMs = idleMinutes() * 60_000;
  const unloadMs = unloadMinutes() * 60_000;

  for (const [tabId, entry] of tabs) {
    if (entry.state === "live") {
      if (now - entry.lastActivity < idleMs) continue;
      let tab;
      try {
        tab = await browser.tabs.get(tabId);
      } catch {
        tabs.delete(tabId);
        continue;
      }
      if (tabs.get(tabId) !== entry) continue;
      if (offReason(tab)) touch(tabId);
      else freeze(tabId);
    } else if (entry.state === "frozen") {
      if (unloadMs <= 0 || entry.skipAutoSnapshot || now - entry.frozenAt < unloadMs) continue;
      let tab;
      try {
        tab = await browser.tabs.get(tabId);
      } catch {
        release(entry);
        tabs.delete(tabId);
        continue;
      }
      if (tabs.get(tabId) !== entry) continue;
      if (offReason(tab)) continue;
      await snapshotTab(tabId, { checkDirty: Boolean(settings.skipDirtyForms) });
    } else if (entry.state === "inert") {
      if (unloadMs <= 0 || entry.skipAutoSnapshot || now - entry.lastActivity < idleMs + unloadMs) continue;
      let tab;
      try {
        tab = await browser.tabs.get(tabId);
      } catch {
        tabs.delete(tabId);
        continue;
      }
      if (tabs.get(tabId) !== entry) continue;
      if (offReason(tab, { ignoreReload: true })) continue;
      await snapshotTab(tabId, { checkDirty: Boolean(settings.skipDirtyForms) });
    }
  }
}

async function hydrateSnapshotTab(tab, parsed) {
  const snapEntry = {
    state: "snapshotted",
    snapId: parsed.snapId,
    url: parsed.url,
    title: parsed.title || tab.title || parsed.url,
    scrollX: 0,
    scrollY: 0,
    loaded: true,
  };
  tabs.set(tab.id, snapEntry);
  if (parsed.snapId) {
    const key = `${SNAP_PREFIX}${parsed.snapId}`;
    const stored = await browser.storage.local.get(key).catch(() => ({}));
    if (stored[key] && tabs.get(tab.id) === snapEntry) {
      if (isSafeUrl(stored[key].url)) snapEntry.url = stored[key].url;
      if (stored[key].title) snapEntry.title = stored[key].title;
      snapEntry.scrollX = stored[key].scrollX || 0;
      snapEntry.scrollY = stored[key].scrollY || 0;
    }
  }
  await updateBadge(tab);
}

async function sweepOrphanSnapshots() {
  const openTabs = await browser.tabs.query({}).catch(() => []);
  if (!openTabs.length) return;
  const activeKeys = new Set();
  for (const tab of openTabs) {
    const parsed = parseSnapshotUrl(tab.url);
    if (parsed?.snapId) activeKeys.add(`${SNAP_PREFIX}${parsed.snapId}`);
  }
  for (const entry of tabs.values()) {
    if (entry?.state === "snapshotted" && entry.snapId) {
      activeKeys.add(`${SNAP_PREFIX}${entry.snapId}`);
    }
  }
  const now = Date.now();
  const all = await browser.storage.local.get(null).catch(() => ({}));
  const orphans = Object.entries(all)
    .filter(([k, v]) => {
      if (!k.startsWith(SNAP_PREFIX) || activeKeys.has(k)) return false;
      const createdAt = Number(v?.createdAt);
      return !Number.isFinite(createdAt) || now - createdAt >= ORPHAN_MIN_AGE_MS;
    })
    .map(([k]) => k);
  if (orphans.length) await browser.storage.local.remove(orphans).catch(() => {});
}

browser.tabs.query({}).then(async (all) => {
  for (const tab of all) {
    const parsed = parseSnapshotUrl(tab.url);
    if (parsed) {
      await hydrateSnapshotTab(tab, parsed);
    } else {
      touch(tab.id);
      probe(tab);
    }
  }
});
// Delay orphan cleanup so Firefox session restore finishes populating tab URLs first.
setTimeout(sweepOrphanSnapshots, ORPHAN_SWEEP_DELAY_MS);
setInterval(checkIdle, CHECK_INTERVAL_MS);

browser.tabs.onCreated.addListener((tab) => {
  const parsed = parseSnapshotUrl(tab.url);
  if (parsed) hydrateSnapshotTab(tab, parsed);
  else touch(tab.id);
});

browser.tabs.onActivated.addListener(({ tabId }) => {
  const entry = tabs.get(tabId);
  if (entry?.state === "inert") {
    entry.lastActivity = Date.now();
    entry.skipAutoSnapshot = false;
  } else if (entry?.state !== "frozen" && entry?.state !== "snapshotted") {
    touch(tabId);
  }
});

browser.tabs.onUpdated.addListener(
  (tabId, changeInfo, tab) => {
    const parsed = parseSnapshotUrl(tab.url);
    if (parsed) {
      if (wakingTabs.has(tabId)) return;
      const cur = tabs.get(tabId);
      if (cur?.state !== "snapshotted" || (parsed.snapId && cur.snapId !== parsed.snapId)) {
        hydrateSnapshotTab(tab, parsed);
      } else {
        cur.loaded = true;
        updateBadge(tab);
      }
      return;
    }
    wakingTabs.delete(tabId);

    const entry = tabs.get(tabId);
    if (entry?.state === "snapshotted") {
      if (!entry.loaded && tab.url === entry.url) return;
      if (!tab.url || tab.url === "about:blank") return;
      deleteSnapshotStorage(entry.snapId);
      tabs.set(tabId, { state: "live", lastActivity: Date.now() });
    } else if (changeInfo.status === "loading" && entry?.state !== "live") {
      // Pages reload themselves (meta refresh, timers), so a load in a live tab is not activity.
      thaw(tabId);
      tabs.set(tabId, { state: "live", lastActivity: Date.now() });
    }

    if (changeInfo.audible !== undefined) {
      if (entry?.state === "live") touch(tabId);
      else if (entry?.state === "inert") entry.lastActivity = Date.now();
    }

    if (changeInfo.status === "complete" && pendingScroll.has(tabId)) {
      const pending = pendingScroll.get(tabId);
      pendingScroll.delete(tabId);
      if (Date.now() - pending.setAt < 60_000) {
        quiet(browser.tabs.sendMessage(tabId, { type: "restoreScroll", x: pending.x, y: pending.y }, { frameId: 0 }));
      }
    }

    updateBadge(tab);
  },
  { properties: ["status", "pinned", "audible", "url"] },
);

browser.tabs.onRemoved.addListener((tabId) => {
  const entry = tabs.get(tabId);
  if (entry?.state === "frozen") release(entry);
  else if (entry?.state === "snapshotted") deleteSnapshotStorage(entry.snapId);
  pendingScroll.delete(tabId);
  wakingTabs.delete(tabId);
  activeMediaFrames.delete(tabId);
  neverFreezeTabs.delete(tabId);
  tabs.delete(tabId);
});

async function handlePopupMessage(msg) {
  const { tabId } = msg;
  let tab = await browser.tabs.get(tabId);
  let entry = tabs.get(tabId);
  const parsed = parseSnapshotUrl(tab.url);
  if (parsed && entry?.state !== "snapshotted" && !wakingTabs.has(tabId)) {
    await hydrateSnapshotTab(tab, parsed);
    entry = tabs.get(tabId);
  }

  const effectiveUrl = entry?.state === "snapshotted" ? entry.url || parsed?.url || "" : tab.url;
  const pageUrl = normalizeUrl(effectiveUrl);
  const host = hostOf(effectiveUrl);
  const siteKey = host.replace(/^www\./, "");

  let woke = false;
  let snapshotBackgroundCount;
  if (msg.type === "setExcluded" && host) {
    if (msg.excluded) {
      if (!matchingRule(host)) {
        settings.excludedHosts = [...settings.excludedHosts, siteKey];
      }
      if (entry?.state === "snapshotted") woke = await wakeSnapshot(tabId);
      else thaw(tabId);
    } else {
      let rule;
      while ((rule = matchingRule(host))) {
        settings.excludedHosts = settings.excludedHosts.filter((h) => h !== rule);
      }
    }
    await browser.storage.local.set({ excludedHosts: settings.excludedHosts });
    await updateAllBadges();
  } else if (msg.type === "setUrlExcluded" && pageUrl) {
    if (msg.excluded) {
      if (!matchingUrlRule(pageUrl)) {
        settings.excludedUrls = [...settings.excludedUrls, pageUrl];
      }
      if (entry?.state === "snapshotted") woke = await wakeSnapshot(tabId);
      else thaw(tabId);
    } else {
      settings.excludedUrls = settings.excludedUrls.filter((rule) => !urlMatchesRule(pageUrl, rule));
    }
    await browser.storage.local.set({ excludedUrls: settings.excludedUrls });
    await updateAllBadges();
  } else if (msg.type === "setTabExcluded" && isSafeUrl(effectiveUrl)) {
    if (msg.excluded) {
      neverFreezeTabs.add(tabId);
      if (entry?.state === "snapshotted") woke = await wakeSnapshot(tabId);
      else thaw(tabId);
    } else {
      neverFreezeTabs.delete(tabId);
    }
    tab = await browser.tabs.get(tabId);
    await updateBadge(woke && isSafeUrl(effectiveUrl) ? { ...tab, url: effectiveUrl } : tab);
  } else if (msg.type === "toggleFreeze") {
    if (entry?.state === "snapshotted") woke = await wakeSnapshot(tabId);
    else if (entry?.state === "frozen") thaw(tabId);
    else await freeze(tabId);
    tab = await browser.tabs.get(tabId);
    await updateBadge(woke && isSafeUrl(effectiveUrl) ? { ...tab, url: effectiveUrl } : tab);
  } else if (msg.type === "snapshotNow") {
    await snapshotTab(tabId, { checkDirty: false });
    tab = await browser.tabs.get(tabId);
    await updateBadge(tab);
  } else if (msg.type === "snapshotBackground") {
    const all = await browser.tabs.query({});
    let count = 0;
    for (const candidate of all) {
      if (candidate.active || candidate.discarded) continue;
      if (tabs.get(candidate.id)?.state === "snapshotted") continue;
      if (offReason(candidate, { ignoreReload: true })) continue;
      const ok = await snapshotTab(candidate.id, { checkDirty: Boolean(settings.skipDirtyForms) });
      if (ok) count++;
    }
    snapshotBackgroundCount = count;
  }

  tab = await browser.tabs.get(tabId);
  entry = tabs.get(tabId);
  if (entry?.state !== "snapshotted") await probe(tab);
  entry = tabs.get(tabId);

  const state = entry?.state;
  if (state === "snapshotted") {
    const snapUrl = entry.url || parseSnapshotUrl(tab.url)?.url || "";
    const snapPageUrl = normalizeUrl(snapUrl);
    const snapHost = hostOf(snapUrl);
    const snapSiteKey = snapHost.replace(/^www\./, "");
    return {
      kind: "snapshotted",
      reason: null,
      host: snapHost,
      rule: matchingRule(snapHost),
      siteKey: snapSiteKey,
      pageUrl: snapPageUrl,
      urlRule: matchingUrlRule(snapPageUrl),
      tabExcluded: neverFreezeTabs.has(tabId),
      idleMinutes: idleMinutes(),
      unloadMinutes: unloadMinutes(),
      ...(snapshotBackgroundCount !== undefined ? { snapshotBackgroundCount } : {}),
    };
  }

  const frozen = state === "frozen";
  const statusTab = (woke || parseSnapshotUrl(tab.url)) && isSafeUrl(effectiveUrl) ? { ...tab, url: effectiveUrl } : tab;
  const reason = frozen ? null : offReason(statusTab);
  return {
    kind: frozen ? "frozen" : reason ? "off" : "live",
    reason,
    host,
    rule: matchingRule(host),
    siteKey,
    pageUrl,
    urlRule: matchingUrlRule(pageUrl),
    tabExcluded: neverFreezeTabs.has(tabId),
    idleMinutes: idleMinutes(),
    unloadMinutes: unloadMinutes(),
    ...(snapshotBackgroundCount !== undefined ? { snapshotBackgroundCount } : {}),
  };
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "activity" && sender.tab) {
    touch(sender.tab.id);
  } else if (msg?.type === "mediaState" && sender.tab) {
    setFrameMedia(sender.tab.id, sender.frameId ?? 0, Boolean(msg.active));
  } else if (msg?.type === "mediaReset" && sender.tab && (sender.frameId ?? 0) === 0) {
    const wasActive = hasActiveMedia(sender.tab.id);
    activeMediaFrames.delete(sender.tab.id);
    if (wasActive) quiet(browser.tabs.get(sender.tab.id).then(updateBadge));
  } else if (msg?.type === "wakeSnapshot" && sender.tab && sender.url?.startsWith(SNAPSHOT_PAGE_URL)) {
    return wakeSnapshot(sender.tab.id, msg.url);
  } else if (POPUP_TYPES.has(msg?.type) && sender.url?.startsWith(browser.runtime.getURL(""))) {
    return handlePopupMessage(msg);
  }
});
