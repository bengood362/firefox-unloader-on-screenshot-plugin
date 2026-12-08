window.addEventListener('message', e => {
  if (e.source !== window || typeof e.data !== 'string' || !e.data.startsWith('__req:')) return;
  const { id, req } = JSON.parse(e.data.slice(6));
  const reply = body => window.postMessage('__res:' + JSON.stringify({ id, ...body }), '*');
  browser.runtime.sendMessage(req).then(r => reply({ r }), err => reply({ err: String(err) }));
});
