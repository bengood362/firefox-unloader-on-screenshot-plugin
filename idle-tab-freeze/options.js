const DEFAULTS = {
  idleMinutes: 15,
  unloadMinutes: 60,
  skipPinned: true,
  skipDirtyForms: true,
  excludedHosts: [],
  excludedUrls: [],
};

const idleMinutes = document.getElementById("idleMinutes");
const unloadMinutes = document.getElementById("unloadMinutes");
const skipPinned = document.getElementById("skipPinned");
const skipDirtyForms = document.getElementById("skipDirtyForms");
const excludedHosts = document.getElementById("excludedHosts");
const excludedUrls = document.getElementById("excludedUrls");

function normalizeUrlRule(line) {
  const trimmed = line.trim();
  if (!trimmed) return "";
  const isPrefix = trimmed.endsWith("*");
  const candidate = isPrefix ? trimmed.slice(0, -1) : trimmed;
  try {
    const u = new URL(candidate);
    if (!/^(https?|file):$/i.test(u.protocol)) return "";
    u.hash = "";
    if (u.protocol === "http:" || u.protocol === "https:") {
      u.hostname = u.hostname.toLowerCase();
    }
    return isPrefix ? `${u.href}*` : u.href;
  } catch {
    return "";
  }
}

browser.storage.local.get(DEFAULTS).then((stored) => {
  idleMinutes.value = stored.idleMinutes;
  unloadMinutes.value = stored.unloadMinutes;
  skipPinned.checked = stored.skipPinned;
  skipDirtyForms.checked = stored.skipDirtyForms;
  excludedHosts.value = stored.excludedHosts.join("\n");
  excludedUrls.value = stored.excludedUrls.join("\n");
});

idleMinutes.addEventListener("change", () => {
  if (idleMinutes.checkValidity()) browser.storage.local.set({ idleMinutes: Number(idleMinutes.value) });
});

unloadMinutes.addEventListener("change", () => {
  if (unloadMinutes.checkValidity()) browser.storage.local.set({ unloadMinutes: Number(unloadMinutes.value) });
});

skipPinned.addEventListener("change", () => {
  browser.storage.local.set({ skipPinned: skipPinned.checked });
});

skipDirtyForms.addEventListener("change", () => {
  browser.storage.local.set({ skipDirtyForms: skipDirtyForms.checked });
});

excludedHosts.addEventListener("change", () => {
  const hosts = excludedHosts.value
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  browser.storage.local.set({ excludedHosts: hosts });
});

excludedUrls.addEventListener("change", () => {
  const urls = excludedUrls.value
    .split("\n")
    .map(normalizeUrlRule)
    .filter(Boolean);
  browser.storage.local.set({ excludedUrls: urls });
});
