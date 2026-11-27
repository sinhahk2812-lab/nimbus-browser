const button = document.getElementById('count');

function show(count) {
  button.textContent = 'Clicked ' + count + ' time' + (count === 1 ? '' : 's');
  button.dataset.count = String(count);
}

chrome.storage.local.get({ count: 0 }).then((stored) => show(stored.count));

button.addEventListener('click', async () => {
  const stored = await chrome.storage.local.get({ count: 0 });
  const next = stored.count + 1;
  await chrome.storage.local.set({ count: next });
  show(next);
});

document.getElementById('close').addEventListener('click', () => window.close());
