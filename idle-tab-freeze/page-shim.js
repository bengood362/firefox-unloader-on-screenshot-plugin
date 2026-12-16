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

  const liveTracks = new Set();
  const peerConnections = new Set();
  const observedTracks = new WeakSet();
  let lastMediaActive = false;

  function hasLiveCapture() {
    for (const track of liveTracks) {
      if (track.readyState !== "live") liveTracks.delete(track);
    }
    return liveTracks.size > 0;
  }

  function hasLiveMediaTrack(list) {
    if (!Array.isArray(list)) return false;
    for (const item of list) {
      const track = item?.track;
      if (track && track.readyState === "live" && (track.kind === "audio" || track.kind === "video")) {
        return true;
      }
    }
    return false;
  }

  function hasActiveRtcCall() {
    for (const pc of peerConnections) {
      if (pc.signalingState === "closed") {
        peerConnections.delete(pc);
        continue;
      }
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      const connected =
        conn === "connected" ||
        conn === "connecting" ||
        ice === "connected" ||
        ice === "completed" ||
        ice === "checking";
      if (!connected) continue;
      if (hasLiveMediaTrack(pc.getSenders?.()) || hasLiveMediaTrack(pc.getReceivers?.())) {
        return true;
      }
    }
    return false;
  }

  function reportMediaState() {
    const active = hasLiveCapture() || hasActiveRtcCall();
    if (active === lastMediaActive) return;
    lastMediaActive = active;
    window.dispatchEvent(new CustomEvent("idle-tab-freeze-media", { detail: active }));
  }

  function watchTrackEnd(track) {
    if (!track || observedTracks.has(track)) return;
    observedTracks.add(track);
    track.addEventListener?.("ended", () => {
      liveTracks.delete(track);
      reportMediaState();
    });
  }

  function trackStream(stream) {
    if (!stream || typeof stream.getTracks !== "function") return;
    for (const track of stream.getTracks()) {
      if (track.readyState === "live") {
        liveTracks.add(track);
        watchTrackEnd(track);
      }
    }
    reportMediaState();
  }

  const mediaDevicesProto = window.MediaDevices?.prototype;
  if (mediaDevicesProto) {
    for (const method of ["getUserMedia", "getDisplayMedia"]) {
      const native = mediaDevicesProto[method];
      if (typeof native !== "function") continue;
      mediaDevicesProto[method] = new Proxy(native, {
        apply(target, thisArg, argList) {
          const promise = Reflect.apply(target, thisArg, argList);
          if (promise && typeof promise.then === "function") {
            promise.then((stream) => trackStream(stream), () => {});
          }
          return promise;
        },
      });
    }
  }

  const trackProto = window.MediaStreamTrack?.prototype;
  if (trackProto && typeof trackProto.stop === "function") {
    trackProto.stop = new Proxy(trackProto.stop, {
      apply(target, thisArg, argList) {
        liveTracks.delete(thisArg);
        const res = Reflect.apply(target, thisArg, argList);
        reportMediaState();
        return res;
      },
    });
  }

  const NativeRTCPeerConnection = window.RTCPeerConnection;
  if (typeof NativeRTCPeerConnection === "function") {
    const rtcProto = NativeRTCPeerConnection.prototype;
    if (typeof rtcProto.addTrack === "function") {
      rtcProto.addTrack = new Proxy(rtcProto.addTrack, {
        apply(target, thisArg, argList) {
          const sender = Reflect.apply(target, thisArg, argList);
          watchTrackEnd(argList[0]);
          reportMediaState();
          return sender;
        },
      });
    }
    if (typeof rtcProto.addTransceiver === "function") {
      rtcProto.addTransceiver = new Proxy(rtcProto.addTransceiver, {
        apply(target, thisArg, argList) {
          const transceiver = Reflect.apply(target, thisArg, argList);
          if (argList[0] && typeof argList[0] === "object") watchTrackEnd(argList[0]);
          reportMediaState();
          return transceiver;
        },
      });
    }
    if (typeof rtcProto.removeTrack === "function") {
      rtcProto.removeTrack = new Proxy(rtcProto.removeTrack, {
        apply(target, thisArg, argList) {
          const res = Reflect.apply(target, thisArg, argList);
          reportMediaState();
          return res;
        },
      });
    }
    if (typeof rtcProto.close === "function") {
      rtcProto.close = new Proxy(rtcProto.close, {
        apply(target, thisArg, argList) {
          peerConnections.delete(thisArg);
          const res = Reflect.apply(target, thisArg, argList);
          reportMediaState();
          return res;
        },
      });
    }

    window.RTCPeerConnection = new Proxy(NativeRTCPeerConnection, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        peerConnections.add(pc);
        for (const ev of ["connectionstatechange", "iceconnectionstatechange", "signalingstatechange"]) {
          pc.addEventListener(ev, reportMediaState);
        }
        pc.addEventListener("track", (e) => {
          watchTrackEnd(e.track);
          reportMediaState();
        });
        return pc;
      },
    });
  }

  window.addEventListener("idle-tab-freeze", (e) => {
    if (e.detail === "freeze") freeze();
    else if (e.detail === "thaw") thaw();
  });
})();
