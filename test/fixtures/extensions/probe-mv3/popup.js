const count = document.getElementById('count');
const tabsOut = document.getElementById('tabs');
const replyOut = document.getElementById('reply');

chrome.storage.local.get({ count: 0 }).then((stored) => { count.textContent = String(stored.count); });

document.getElementById('bump').addEventListener('click', async () => {
  const reply = await chrome.runtime.sendMessage({ type: 'count' });
  count.textContent = String(reply.count);
});

document.getElementById('to-tab').addEventListener('click', async () => {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tabsOut.textContent = JSON.stringify({ active: tabs.length, urls: tabs.map((tab) => tab.url || '') });
    if (!tabs.length) {
      replyOut.textContent = JSON.stringify({ error: 'no active tab reported' });
      return;
    }
    const reply = await chrome.tabs.sendMessage(tabs[0].id, { type: 'from-popup', text: 'hello tab' });
    replyOut.textContent = JSON.stringify({ reply, sentTo: tabs[0].url || '' });
  } catch (err) {
    replyOut.textContent = JSON.stringify({ error: String(err && err.message ? err.message : err) });
  }
});

/* tabs.sendMessage with ids taken from a URL query instead of "the active tab" */
document.getElementById('to-web').addEventListener('click', async () => {
  const out = document.getElementById('web-replies');
  try {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
    const replies = [];
    for (const tab of tabs) {
      try {
        replies.push({ url: tab.url || '', reply: await chrome.tabs.sendMessage(tab.id, { type: 'from-popup', text: 'hello web tab' }) });
      } catch (err) {
        replies.push({ url: tab.url || '', error: String(err && err.message ? err.message : err) });
      }
    }
    out.textContent = JSON.stringify(replies);
  } catch (err) {
    out.textContent = JSON.stringify({ error: String(err && err.message ? err.message : err) });
  }
});
