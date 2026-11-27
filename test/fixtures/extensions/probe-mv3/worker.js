/* Service worker of the API probe. Every API is tried for real and the outcome
   is reported as data; nothing here assumes an API exists. */

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: ms }), ms))
  ]);
}

function lastErrorOr(value) {
  return chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : value;
}

async function probe(sender) {
  const out = { namespaces: Object.keys(chrome).sort() };
  const run = async (name, fn) => {
    try {
      out[name] = await withTimeout(fn(), 4000);
    } catch (err) {
      out[name] = { error: String(err && err.message ? err.message : err) };
    }
  };
  const tabId = sender.tab ? sender.tab.id : -1;

  await run('storageLocal', async () => {
    await chrome.storage.local.set({ probe: 42 });
    return (await chrome.storage.local.get('probe')).probe === 42 ? 'ok' : 'mismatch';
  });
  await run('storageSession', async () => {
    if (!chrome.storage.session) return 'missing';
    await chrome.storage.session.set({ probe: 1 });
    return (await chrome.storage.session.get('probe')).probe === 1 ? 'ok' : 'mismatch';
  });
  await run('storageSync', async () => {
    if (!chrome.storage.sync) return 'missing';
    await chrome.storage.sync.set({ probe: 2 });
    return (await chrome.storage.sync.get('probe')).probe === 2 ? 'ok' : 'mismatch';
  });
  await run('alarms', () => {
    if (!chrome.alarms) return 'missing';
    return new Promise((resolve) => {
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === 'probe') resolve('fired');
      });
      chrome.alarms.create('probe', { when: Date.now() + 300 });
    });
  });
  await run('contextMenus', () => {
    if (!chrome.contextMenus) return 'missing';
    return new Promise((resolve) => {
      chrome.contextMenus.create({ id: 'probe-item', title: 'Probe menu item', contexts: ['all'] }, () => resolve(lastErrorOr('created')));
    });
  });
  await run('commands', async () => {
    if (!chrome.commands) return 'missing';
    const all = await chrome.commands.getAll();
    return { registered: all.map((command) => command.name + '=' + command.shortcut) };
  });
  await run('notifications', () => {
    if (!chrome.notifications) return 'missing';
    return new Promise((resolve) => {
      chrome.notifications.create('probe', { type: 'basic', iconUrl: 'icon48.png', title: 'Probe', message: 'Hello from the probe' },
        (id) => resolve(lastErrorOr({ created: id })));
    });
  });
  await run('scriptingExecuteScript', async () => {
    if (!chrome.scripting) return 'missing';
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        document.documentElement.dataset.probeScripting = 'ran';
        return document.title;
      }
    });
    return { result: results && results[0] ? results[0].result : null };
  });
  await run('scriptingInsertCSS', async () => {
    if (!chrome.scripting) return 'missing';
    await chrome.scripting.insertCSS({ target: { tabId }, css: 'html { outline-color: rgb(1, 2, 3); }' });
    return 'inserted';
  });
  await run('badge', async () => {
    if (!chrome.action) return 'missing';
    await chrome.action.setBadgeText({ text: '7' });
    return { text: await chrome.action.getBadgeText({}) };
  });
  await run('actionOnClicked', async () => (chrome.action && chrome.action.onClicked ? 'listener can be added' : 'missing'));
  await run('tabs', async () => {
    const all = await chrome.tabs.query({});
    const active = await chrome.tabs.query({ active: true, currentWindow: true });
    return {
      all: all.length,
      active: active.length,
      activeUrls: active.map((tab) => tab.url || ''),
      senderTab: tabId,
      create: typeof chrome.tabs.create,
      remove: typeof chrome.tabs.remove,
      update: typeof chrome.tabs.update,
      reload: typeof chrome.tabs.reload,
      get: typeof chrome.tabs.get,
      sendMessage: typeof chrome.tabs.sendMessage
    };
  });
  await run('tabsGet', async () => {
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url || '', title: tab.title || '' };
  });
  await run('webRequest', async () => {
    if (!chrome.webRequest) return 'missing';
    const counts = { before: 0, completed: 0 };
    const filter = { urls: ['http://127.0.0.1/*'] };
    chrome.webRequest.onBeforeRequest.addListener(() => { counts.before += 1; }, filter);
    chrome.webRequest.onCompleted.addListener(() => { counts.completed += 1; }, filter);
    const origin = sender.tab && sender.tab.url ? new URL(sender.tab.url).origin : sender.origin;
    await fetch(origin + '/plain.txt?from=worker').then((response) => response.text());
    await new Promise((resolve) => setTimeout(resolve, 500));
    return counts;
  });
  await run('i18n', async () => (chrome.i18n ? { language: chrome.i18n.getUILanguage() } : 'missing'));
  out.present = {};
  for (const name of ['windows', 'webNavigation', 'cookies', 'bookmarks', 'history', 'downloads', 'webRequest', 'declarativeNetRequest',
    'sidePanel', 'offscreen', 'identity', 'management', 'permissions', 'tabGroups', 'idle', 'topSites', 'sessions']) {
    out.present[name] = typeof chrome[name] !== 'undefined';
  }
  return out;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ installedAt: Date.now() });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'ping') {
    sendResponse({ pong: true, from: 'service worker', tabId: sender.tab ? sender.tab.id : null });
    return false;
  }
  if (message.type === 'count') {
    chrome.storage.local.get({ count: 0 }).then(async (stored) => {
      const count = stored.count + 1;
      await chrome.storage.local.set({ count });
      sendResponse({ count });
    });
    return true;
  }
  if (message.type === 'probe') {
    probe(sender).then(sendResponse, (err) => sendResponse({ fatal: String(err) }));
    return true;
  }
  return false;
});
