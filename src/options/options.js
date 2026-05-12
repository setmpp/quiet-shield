'use strict';

const $ = (id) => document.getElementById(id);
const send = (msg) => new Promise(r => chrome.runtime.sendMessage(msg, r));

(async function init() {
  const wl = await send({ type: 'getWhitelist' });
  $('whitelist').value = wl.join('\n');
  const settings = (await send({ type: 'getSettings' })) || {};
  $('cosmeticGeneric').checked = settings.cosmeticGeneric === true;
  // youtubeKiller defaults to ON when undefined.
  $('youtubeKiller').checked = settings.youtubeKiller !== false;

  $('save').addEventListener('click', async () => {
    const list = $('whitelist').value
      .split(/\r?\n/)
      .map(s => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''))
      .filter(Boolean);
    await send({ type: 'setWhitelist', list });
    const cur = (await send({ type: 'getSettings' })) || {};
    cur.cosmeticGeneric = $('cosmeticGeneric').checked;
    cur.youtubeKiller = $('youtubeKiller').checked;
    await send({ type: 'setSettings', settings: cur });
    $('status').textContent = 'сохранено';
    setTimeout(() => $('status').textContent = '', 1500);
  });
})();
