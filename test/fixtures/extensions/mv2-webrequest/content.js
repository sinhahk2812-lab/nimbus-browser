/* Asks the background page how many requests it has seen and blocked. The test
   page sets data-fetch-done once its own requests have finished. */
(function () {
  var root = document.documentElement;
  function ask() {
    chrome.runtime.sendMessage({ type: 'mv2-ping' }, function (reply) {
      root.dataset.mv2Ping = chrome.runtime.lastError ? 'error: ' + chrome.runtime.lastError.message : JSON.stringify(reply);
    });
  }
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    if (root.dataset.fetchDone || tries > 40) {
      clearInterval(timer);
      ask();
    }
  }, 100);
})();
