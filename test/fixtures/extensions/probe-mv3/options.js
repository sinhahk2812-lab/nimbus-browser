chrome.storage.local.get({ count: 0 }).then((stored) => {
  document.getElementById('count').textContent = String(stored.count);
});
