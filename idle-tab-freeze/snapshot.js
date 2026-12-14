const params = new URLSearchParams(location.hash.slice(1));
const snapId = params.get("id") || "";
const hashUrl = params.get("url") || "";
const hashTitle = (params.get("title") || "").trim();
const storageKey = snapId ? `snap:${snapId}` : "";

const shot = document.getElementById("shot");
const fallback = document.getElementById("fallback");
const fallbackTitle = document.getElementById("fallback-title");
const fallbackUrl = document.getElementById("fallback-url");

let targetUrl = isSafeUrl(hashUrl) ? hashUrl : "";
let pageTitle = hashTitle;
let waking = false;

function isSafeUrl(url) {
  return typeof url === "string" && /^(https?|file):/i.test(url);
}

function deriveTitleFromUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const segments = parsed.pathname.split("/").filter(Boolean);
    const rawLast = segments.length ? segments[segments.length - 1] : "";
    let last = rawLast;
    try {
      last = decodeURIComponent(rawLast);
    } catch {
      // Keep raw segment if percent-encoding is malformed.
    }
    last = last.replace(/[-_]+/g, " ").trim();
    if (last && last.length <= 120) return host ? `${last} — ${host}` : last;
    return host || url;
  } catch {
    return url;
  }
}

function setFavicon(href) {
  if (typeof href !== "string" || !/^(https?:|data:image\/)/i.test(href)) return;
  const link = document.createElement("link");
  link.rel = "icon";
  link.href = href;
  document.head.append(link);
}

function showFallback(titleText) {
  const displayTitle = (titleText || pageTitle || deriveTitleFromUrl(targetUrl)).trim();
  if (displayTitle) document.title = displayTitle;
  document.documentElement.classList.add("fallback-mode");
  document.body.classList.add("fallback-mode");
  shot.hidden = true;
  fallback.hidden = false;
  fallbackTitle.textContent = displayTitle;
  fallbackUrl.textContent = targetUrl || "";
}

if (pageTitle) document.title = pageTitle;

shot.addEventListener("error", () => {
  showFallback(pageTitle);
});

async function init() {
  if (storageKey) {
    const stored = await browser.storage.local.get(storageKey).catch(() => ({}));
    const snap = stored[storageKey];
    if (snap) {
      if (isSafeUrl(snap.url)) targetUrl = snap.url;
      if (typeof snap.title === "string" && snap.title.trim()) {
        pageTitle = snap.title.trim();
        document.title = pageTitle;
      }
      if (snap.favIconUrl) setFavicon(snap.favIconUrl);
      if (snap.bg && snap.bg !== "rgba(0, 0, 0, 0)" && snap.bg !== "transparent") {
        document.documentElement.style.background = snap.bg;
        document.body.style.background = snap.bg;
      }
      if (typeof snap.dataUrl === "string" && snap.dataUrl.startsWith("data:image/")) {
        shot.src = snap.dataUrl;
        shot.hidden = false;
        return;
      }
    }
  }
  showFallback(pageTitle);
}

async function wake() {
  if (waking || !targetUrl) return;
  waking = true;
  try {
    const ok = await browser.runtime.sendMessage({ type: "wakeSnapshot", snapId, url: targetUrl });
    if (ok) return;
  } catch {
    // Background unavailable; fall back to direct navigation.
  }
  if (storageKey) await browser.storage.local.remove(storageKey).catch(() => {});
  location.replace(targetUrl);
}

// Match frozen tab behavior: only a primary left click (or tap) reloads the page.
window.addEventListener("click", (e) => {
  if (!e.isTrusted || e.button !== 0) return;
  wake();
});

init();
