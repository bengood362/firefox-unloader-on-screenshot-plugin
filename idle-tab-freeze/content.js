(() => {
  // Firefox also injects into tabs that were already open when the add-on loaded. The page
  // shim arrived after the page set up its timers, so freezing that page would be partial.
  if (window === window.top && document.readyState !== "loading") return;

  const ACTIVITY_THROTTLE_MS = 15_000;

  let frozen = false;
  let shield = null;
  let mediaActive = false;
  let lastSent = 0;
  let lastScreenX;
  let lastScreenY;
  const pausedMedia = new Set();
  const editedElements = new WeakSet();
  const NON_TEXT_INPUTS = new Set([
    "hidden", "submit", "button", "reset", "image", "checkbox", "radio", "file", "range", "color",
  ]);

  function signal(detail) {
    window.dispatchEvent(new CustomEvent("idle-tab-freeze", { detail }));
  }

  function sendActivity() {
    lastSent = Date.now();
    browser.runtime.sendMessage({ type: "activity" }).catch(() => {});
  }

  const SHIELD_CSS = [
    "all: initial",
    "display: block",
    "position: fixed",
    "inset: 0",
    "z-index: 2147483647",
    "cursor: default",
    "user-select: none",
    "background: repeating-linear-gradient(-45deg, #81d8d0 0 10px, #ffd60a 10px 20px) top / 100% 8px no-repeat",
  ].map((d) => `${d} !important`).join("; ");

  function addShield() {
    if (window !== window.top || !document.body) return;
    shield = document.createElement("idle-tab-freeze-shield");
    shield.style.cssText = SHIELD_CSS;
    // The shield covers the page, so the waking click lands on it and not on a link underneath.
    shield.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      thaw();
      sendActivity();
    });
    document.documentElement.append(shield);
  }

  function freeze() {
    if (frozen) return;
    frozen = true;
    // The page shim must be frozen before stop() so handlers fired by the abort re-arm nothing.
    signal("freeze");
    window.stop();
    for (const media of document.querySelectorAll("video, audio")) {
      if (media.paused) continue;
      media.pause();
      pausedMedia.add(media);
    }
    addShield();
  }

  function thaw() {
    if (!frozen) return;
    frozen = false;
    signal("thaw");
    shield?.remove();
    shield = null;
    for (const media of pausedMedia) media.play().catch(() => {});
    pausedMedia.clear();
  }

  function onActivity(e) {
    if (!e.isTrusted) return;
    if (frozen) {
      // Only a primary click (mouse, touch or pen) wakes a frozen page. Scrolling, typing and
      // mouse moves are how you look at or pass over a page without wanting it to load again.
      // Sending activity for them would thaw the tab through the background script.
      // Where there is a shield, it owns waking.
      if (!shield && e.type === "pointerdown" && e.button === 0) {
        thaw();
        sendActivity();
      }
      return;
    }
    if (e.type === "mousemove") {
      const moved = e.screenX !== lastScreenX || e.screenY !== lastScreenY;
      lastScreenX = e.screenX;
      lastScreenY = e.screenY;
      // Gecko synthesizes mousemove when layout shifts under a resting cursor.
      if (!moved) return;
    }
    if (Date.now() - lastSent >= ACTIVITY_THROTTLE_MS) {
      sendActivity();
    }
  }

  function hasDirtyForm() {
    for (const el of document.querySelectorAll("textarea")) {
      if (el.value.trim() !== "" && (el.value !== el.defaultValue || editedElements.has(el))) {
        return true;
      }
    }
    for (const el of document.querySelectorAll("input")) {
      if (NON_TEXT_INPUTS.has((el.type || "text").toLowerCase())) continue;
      if (el.value.trim() !== "" && (el.value !== el.defaultValue || editedElements.has(el))) {
        return true;
      }
    }
    for (const el of document.querySelectorAll('[contenteditable]:not([contenteditable="false"])')) {
      if (editedElements.has(el) && (el.textContent || "").trim() !== "") return true;
    }
    return false;
  }

  function prepareSnapshot(checkDirty) {
    if (checkDirty && hasDirtyForm()) return { dirty: true };
    if (shield) {
      shield.remove();
      shield = null;
    }
    const bgTarget = document.body || document.documentElement;
    const bg = bgTarget ? getComputedStyle(bgTarget).backgroundColor : "";
    return {
      dirty: false,
      rect: { x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight },
      dpr: window.devicePixelRatio || 1,
      title: document.title,
      bg,
    };
  }

  function cancelSnapshot() {
    if (frozen && !shield) addShield();
  }

  function restoreScroll(x, y) {
    const targetX = Number(x) || 0;
    const targetY = Number(y) || 0;
    window.scrollTo(targetX, targetY);
    setTimeout(() => {
      if (Math.abs(window.scrollX - targetX) > 4 || Math.abs(window.scrollY - targetY) > 4) {
        window.scrollTo(targetX, targetY);
      }
    }, 150);
  }

  window.addEventListener("input", (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    const editable = e.target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])');
    if (editable) editedElements.add(editable);
  }, { capture: true, passive: true });

  if (window === window.top) {
    browser.runtime.sendMessage({ type: "mediaReset" }).catch(() => {});
  }

  window.addEventListener("idle-tab-freeze-media", (e) => {
    const active = Boolean(e.detail);
    if (active === mediaActive) return;
    mediaActive = active;
    browser.runtime.sendMessage({ type: "mediaState", active }).catch(() => {});
  });

  window.addEventListener("pagehide", () => {
    if (!mediaActive) return;
    mediaActive = false;
    browser.runtime.sendMessage({ type: "mediaState", active: false }).catch(() => {});
  });

  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "mousemove"]) {
    window.addEventListener(type, onActivity, { capture: true, passive: true });
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "ping") return Promise.resolve(true);
    if (msg?.type === "freeze") {
      freeze();
      return Promise.resolve();
    }
    if (msg?.type === "thaw") thaw();
    if (msg?.type === "prepareSnapshot" && window === window.top) {
      return Promise.resolve(prepareSnapshot(Boolean(msg.checkDirty)));
    }
    if (msg?.type === "cancelSnapshot" && window === window.top) {
      cancelSnapshot();
      return Promise.resolve();
    }
    if (msg?.type === "restoreScroll" && window === window.top) {
      restoreScroll(msg.x, msg.y);
      return Promise.resolve();
    }
  });
})();
