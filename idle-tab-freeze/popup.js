const host = document.getElementById("host");
const dot = document.getElementById("dot");
const label = document.getElementById("label");
const sentence = document.getElementById("sentence");
const excludeTab = document.getElementById("excludeTab");
const excludeTabLabel = document.getElementById("excludeTabLabel");
const excludeUrl = document.getElementById("excludeUrl");
const excludeUrlLabel = document.getElementById("excludeUrlLabel");
const exclude = document.getElementById("exclude");
const excludeLabel = document.getElementById("excludeLabel");
const toggle = document.getElementById("toggle");
const snapshot = document.getElementById("snapshot");
const snapshotBg = document.getElementById("snapshotBg");
const settings = document.getElementById("settings");

let tabId;

function describe({ kind, reason, rule, idleMinutes: n }) {
  if (kind === "live") return ["On", `Freezes after ${n} ${n === 1 ? "minute" : "minutes"} without input.`];
  if (kind === "frozen") return ["Frozen", "Nothing new is loading. Click the page to resume."];
  if (kind === "snapshotted") return ["Snapshotted", "Unloaded to save memory. Click the page to reload."];
  return {
    tab: ["Off", "This tab is set to never freeze."],
    excludedUrl: ["Off", "This URL is on your never-freeze list."],
    excluded: ["Off", `${rule} is on your never-freeze list.`],
    pinned: ["Off", "Pinned tabs are never frozen. You can change this in Settings."],
    audible: ["Off", "Tabs playing sound are never frozen."],
    media: ["Off", "Tabs using your microphone, camera, screen share, or an active call are never frozen."],
    unsupported: ["Not available", "Firefox doesn't let add-ons run on this page."],
    reload: ["Not active yet", "Reload to enable freeze, or snapshot now to free memory."],
  }[reason];
}

function render(status) {
  host.textContent = status.host || "This page";
  dot.dataset.kind = status.kind;
  [label.textContent, sentence.textContent] = describe(status);

  const supported = status.reason !== "unsupported";

  const showTabSwitch = supported && status.pageUrl !== "";
  excludeTabLabel.hidden = excludeTab.hidden = !showTabSwitch;
  excludeTab.checked = Boolean(status.tabExcluded);

  const showUrlSwitch = supported && status.pageUrl !== "";
  excludeUrlLabel.hidden = excludeUrl.hidden = !showUrlSwitch;
  excludeUrl.checked = status.urlRule !== null;

  const showSiteSwitch = supported && status.host !== "";
  excludeLabel.hidden = exclude.hidden = !showSiteSwitch;
  exclude.checked = status.rule !== null;
  excludeLabel.lastElementChild.textContent = `Never freeze ${status.rule ?? status.siteKey}`;

  toggle.hidden = status.reason === "unsupported" || status.reason === "reload";
  if (status.kind === "snapshotted") toggle.textContent = "Reload page";
  else if (status.kind === "frozen") toggle.textContent = "Resume";
  else toggle.textContent = "Freeze now";

  snapshot.hidden = status.reason === "unsupported" || status.kind === "snapshotted";
  if (status.snapshotBackgroundCount !== undefined) {
    const n = status.snapshotBackgroundCount;
    snapshotBg.textContent = n === 0
      ? "No eligible background tabs"
      : `Snapshotted ${n} ${n === 1 ? "tab" : "tabs"}`;
  }
}

async function send(message) {
  excludeTab.disabled = excludeUrl.disabled = exclude.disabled = toggle.disabled = snapshot.disabled = snapshotBg.disabled = true;
  try {
    render(await browser.runtime.sendMessage({ ...message, tabId }));
  } finally {
    excludeTab.disabled = excludeUrl.disabled = exclude.disabled = toggle.disabled = snapshot.disabled = snapshotBg.disabled = false;
  }
}

excludeTab.addEventListener("change", () => send({ type: "setTabExcluded", excluded: excludeTab.checked }));
excludeUrl.addEventListener("change", () => send({ type: "setUrlExcluded", excluded: excludeUrl.checked }));
exclude.addEventListener("change", () => send({ type: "setExcluded", excluded: exclude.checked }));
toggle.addEventListener("click", () => send({ type: "toggleFreeze" }));
snapshot.addEventListener("click", () => send({ type: "snapshotNow" }));
snapshotBg.addEventListener("click", () => send({ type: "snapshotBackground" }));
settings.addEventListener("click", () => {
  browser.runtime.openOptionsPage();
  window.close();
});

browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  tabId = tab.id;
  return send({ type: "getStatus" });
});
