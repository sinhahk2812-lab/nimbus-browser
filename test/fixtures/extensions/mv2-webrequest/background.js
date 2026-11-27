/* Manifest V2 background page: blocks with chrome.webRequest and answers the
   content script. */
var seen = 0;
var blocked = 0;
var completed = 0;

chrome.webRequest.onBeforeRequest.addListener(function (details) {
  seen += 1;
  if (details.url.indexOf('wr-blocked') !== -1) {
    blocked += 1;
    return { cancel: true };
  }
  return {};
}, { urls: ['http://127.0.0.1/*'] }, ['blocking']);

chrome.webRequest.onCompleted.addListener(function () {
  completed += 1;
}, { urls: ['http://127.0.0.1/*'] });

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== 'mv2-ping') return false;
  sendResponse({
    pong: true,
    from: typeof window === 'object' && typeof document === 'object' ? 'background page' : 'worker',
    seen: seen,
    blocked: blocked,
    completed: completed
  });
  return false;
});
