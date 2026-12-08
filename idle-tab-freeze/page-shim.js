(() => {
  let frozen = false;

  const nativeSetTimeout = window.setTimeout;
  const nativeSetInterval = window.setInterval;
  const nativeClearTimeout = window.clearTimeout;
  const nativeClearInterval = window.clearInterval;
  const nativeRaf = window.requestAnimationFrame;
  const nativeCancelRaf = window.cancelAnimationFrame;

  function run(fn, args) {
    try {
      Reflect.apply(fn, window, args);
    } catch (err) {
      reportError(err);
    }
  }

  const timers = new Map();
  const due = new Set();

  function tick(id) {
    const t = timers.get(id);
    if (!t) return;
    if (frozen) {
      due.add(id);
      return;
    }
    if (!t.repeat) timers.delete(id);
    run(t.fn, t.args);
  }

  const wrapScheduler = (native, repeat) =>
    new Proxy(native, {
      apply(target, thisArg, argList) {
        const [fn, delay, ...args] = argList;
        if (typeof fn !== "function") return Reflect.apply(target, thisArg, argList);
        let id;
        id = Reflect.apply(target, thisArg, [() => tick(id), delay]);
        timers.set(id, { fn, args, repeat });
        return id;
      },
    });

  const wrapClear = (native) =>
    new Proxy(native, {
      apply(target, thisArg, argList) {
        timers.delete(argList[0]);
        due.delete(argList[0]);
        return Reflect.apply(target, thisArg, argList);
      },
    });

  window.setTimeout = wrapScheduler(nativeSetTimeout, false);
  window.setInterval = wrapScheduler(nativeSetInterval, true);
  window.clearTimeout = wrapClear(nativeClearTimeout);
  window.clearInterval = wrapClear(nativeClearInterval);

  const frames = new Map();
  const dueFrames = new Set();

  function tickFrame(id, timestamp) {
    const fn = frames.get(id);
    if (!fn) return;
    if (frozen) {
      dueFrames.add(id);
      return;
    }
    frames.delete(id);
    run(fn, [timestamp]);
  }

  window.requestAnimationFrame = new Proxy(nativeRaf, {
    apply(target, thisArg, argList) {
      const [fn] = argList;
      if (typeof fn !== "function") return Reflect.apply(target, thisArg, argList);
      let id;
      id = Reflect.apply(target, thisArg, [(ts) => tickFrame(id, ts)]);
      frames.set(id, fn);
      return id;
    },
  });

  window.cancelAnimationFrame = new Proxy(nativeCancelRaf, {
    apply(target, thisArg, argList) {
      frames.delete(argList[0]);
      dueFrames.delete(argList[0]);
      return Reflect.apply(target, thisArg, argList);
    },
  });

  const NativeWebSocket = window.WebSocket;
  const sockets = new Set();
  const severed = new Map();

  function replay(ws) {
    severed.delete(ws);
    ws.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
  }

  if (typeof NativeWebSocket === "function") {
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        sockets.add(ws);
        const mute = (e) => {
          if (severed.has(ws)) e.stopImmediatePropagation();
        };
        ws.addEventListener("open", mute);
        ws.addEventListener("message", mute);
        ws.addEventListener("error", mute);
        ws.addEventListener("close", (e) => {
          sockets.delete(ws);
          if (!severed.has(ws)) return;
          e.stopImmediatePropagation();
          if (frozen) severed.set(ws, "closed");
          else replay(ws);
        });
        return ws;
      },
    });
  }

  const NativeEventSource = window.EventSource;
  const sources = new Set();
  let closedSources = new Set();

  if (typeof NativeEventSource === "function") {
    window.EventSource = new Proxy(NativeEventSource, {
      construct(target, args, newTarget) {
        const es = Reflect.construct(target, args, newTarget);
        sources.add(es);
        return es;
      },
    });
  }

  function freeze() {
    if (frozen) return;
    frozen = true;
    for (const ws of sockets) {
      if (ws.readyState > NativeWebSocket.OPEN) continue;
      severed.set(ws, "closing");
      NativeWebSocket.prototype.close.call(ws);
    }
    for (const es of sources) {
      if (es.readyState === NativeEventSource.CLOSED) {
        sources.delete(es);
        continue;
      }
      NativeEventSource.prototype.close.call(es);
      closedSources.add(es);
    }
  }

  function thaw() {
    if (!frozen) return;
    frozen = false;
    for (const id of due) nativeSetTimeout(() => tick(id), 0);
    due.clear();
    for (const id of dueFrames) nativeRaf((ts) => tickFrame(id, ts));
    dueFrames.clear();
    for (const [ws, status] of severed) if (status === "closed") replay(ws);
    const toNotify = closedSources;
    closedSources = new Set();
    for (const es of toNotify) es.dispatchEvent(new Event("error"));
  }

  window.addEventListener("idle-tab-freeze", (e) => {
    if (e.detail === "freeze") freeze();
    else if (e.detail === "thaw") thaw();
  });
})();
