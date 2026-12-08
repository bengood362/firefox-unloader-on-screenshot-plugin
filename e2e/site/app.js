window.stats = { ticks: 0, chain: 0, frames: 0, polls: 0, wsOpens: 0, wsMsgs: 0, closes: [] };
document.getElementById('f').src = `http://localhost:${location.port}/frame.html`;
setInterval(() => { stats.ticks++; document.getElementById('ticks').textContent = stats.ticks; }, 50);
(function chain() { stats.chain++; setTimeout(chain, 50); })();
(function frame() { stats.frames++; requestAnimationFrame(frame); })();
setInterval(() => fetch('/poll').then(r => r.text()).then(() => stats.polls++), 200);
(function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => stats.wsOpens++;
  ws.onmessage = () => stats.wsMsgs++;
  ws.onclose = e => { stats.closes.push({ code: e.code, wasClean: e.wasClean }); setTimeout(connect, 100); };
})();
Object.assign(stats, { errors: 0, sseOpens: 0, sseMsgs: 0, sseClosedErrors: 0 });
window.onerror = () => { stats.errors++; };
setTimeout(() => { throw new Error('expected test error'); }, 10);
(function sse() {
  const es = new EventSource('/sse');
  es.onopen = () => stats.sseOpens++;
  es.onmessage = () => stats.sseMsgs++;
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) { stats.sseClosedErrors++; setTimeout(sse, 100); } };
})();
