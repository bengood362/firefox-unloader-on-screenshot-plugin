(() => {
  const nonText = new Set([
    "hidden", "submit", "button", "reset", "image", "checkbox", "radio", "file", "range", "color",
  ]);
  let dirty = false;
  for (const el of document.querySelectorAll("textarea")) {
    if (el.value.trim() !== "" && el.value !== el.defaultValue) {
      dirty = true;
      break;
    }
  }
  if (!dirty) {
    for (const el of document.querySelectorAll("input")) {
      if (nonText.has((el.type || "text").toLowerCase())) continue;
      if (el.value.trim() !== "" && el.value !== el.defaultValue) {
        dirty = true;
        break;
      }
    }
  }
  const bgTarget = document.body || document.documentElement;
  const bg = bgTarget ? getComputedStyle(bgTarget).backgroundColor : "";
  return {
    dirty,
    rect: { x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight },
    dpr: window.devicePixelRatio || 1,
    title: document.title,
    bg,
  };
})();
