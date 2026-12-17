
browser.runtime.onMessage.addListener((m, s) => {
  if (m?.__test) {
    const tabId = m.__test.tabId ?? s.tab.id;
    return handlePopupMessage({ ...m.__test, tabId }).then(async status => ({ status, badge: await browser.browserAction.getBadgeText({ tabId }) }));
  }
  if (m?.__testTabs) return browser.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url, audible: t.audible })));
  if (m?.__testPin) return browser.tabs.update(s.tab.id, { pinned: m.__testPin.pinned }).then(() => true);
  if (m?.__testActivate) return browser.tabs.update(m.__testActivate.tabId, { active: true }).then(() => true);
  if (m?.__testReload) return browser.tabs.reload(m.__testReload.tabId).then(() => true);
  if (m?.__testBadge) return browser.browserAction.getBadgeText({ tabId: m.__testBadge.tabId ?? s.tab.id });
  if (m?.__testSnapKeys) return browser.storage.local.get(null).then(all => Object.keys(all).filter(k => k.startsWith('snap:')));
  if (m?.__testDeleteSnaps) return browser.storage.local.get(null).then(all => browser.storage.local.remove(Object.keys(all).filter(k => k.startsWith('snap:'))).then(() => true));
  if (m?.__testSetSettings) return browser.storage.local.set(m.__testSetSettings).then(() => true);
});
browser.runtime.onMessage.addListener(m => {
  if (!m?.__testPopup) return;
  const [view] = browser.extension.getViews({ type: 'popup' });
  if (!view) return Promise.resolve(null);
  const el = id => view.document.getElementById(id);
  if (m.__testPopup.click) el(m.__testPopup.click).click();
  const shown = e => !e.closest('[hidden]');
  return Promise.resolve({ url: view.location.href, host: el('host').textContent, label: el('label').textContent, sentence: el('sentence').textContent,
    excludeLabel: el('excludeLabel').textContent.trim(), excludeChecked: el('exclude').checked, excludeShown: shown(el('exclude')),
    excludeTabChecked: el('excludeTab').checked, excludeTabShown: shown(el('excludeTab')),
    excludeUrlChecked: el('excludeUrl').checked, excludeUrlShown: shown(el('excludeUrl')),
    toggle: el('toggle').textContent, toggleShown: shown(el('toggle')), snapshotShown: shown(el('snapshot')) });
});
