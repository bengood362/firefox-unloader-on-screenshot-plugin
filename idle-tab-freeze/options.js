const DEFAULTS = {
  idleMinutes: 15,
  unloadMinutes: 60,
  skipPinned: true,
  skipDirtyForms: true,
  excludedHosts: [],
};

const idleMinutes = document.getElementById("idleMinutes");
const unloadMinutes = document.getElementById("unloadMinutes");
const skipPinned = document.getElementById("skipPinned");
const skipDirtyForms = document.getElementById("skipDirtyForms");
const excludedHosts = document.getElementById("excludedHosts");

browser.storage.local.get(DEFAULTS).then((stored) => {
  idleMinutes.value = stored.idleMinutes;
  unloadMinutes.value = stored.unloadMinutes;
  skipPinned.checked = stored.skipPinned;
  skipDirtyForms.checked = stored.skipDirtyForms;
  excludedHosts.value = stored.excludedHosts.join("\n");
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
