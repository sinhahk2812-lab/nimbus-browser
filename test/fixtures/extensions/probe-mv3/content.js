/* Content script of the API probe: talks to the service worker and records
   the answers on <html> where the test (or a person, in DevTools) can read them. */
const root = document.documentElement;

chrome.runtime.sendMessage({ type: 'ping' }).then(
  (reply) => { root.dataset.probePing = JSON.stringify(reply); },
  (err) => { root.dataset.probePing = 'error: ' + err.message; }
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'from-popup') return false;
  root.dataset.probeFromPopup = String(message.text);
  sendResponse({ title: document.title, url: location.href });
  return false;
});

if (/[?&]probe=1(&|$)/.test(location.search)) {
  chrome.runtime.sendMessage({ type: 'probe' }).then(
    (result) => { root.dataset.probeResult = JSON.stringify(result); },
    (err) => { root.dataset.probeResult = JSON.stringify({ fatal: err.message }); }
  );
}
