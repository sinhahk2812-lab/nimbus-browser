const input = document.getElementById('greeting');
const status = document.getElementById('status');

chrome.storage.local.get({ greeting: '' }).then((stored) => {
  input.value = stored.greeting;
  status.textContent = 'loaded';
});

document.getElementById('save').addEventListener('click', async () => {
  await chrome.storage.local.set({ greeting: input.value });
  status.textContent = 'saved';
});
