'use strict';

const $ = (id) => document.getElementById(id);
const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));

let currentTab = null;
let currentHost = '';

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;
  try { currentHost = new URL(tab.url).hostname.replace(/^www\./, ''); } catch {}
  $('domain').textContent = currentHost || '(внутренняя страница)';

  const [stats, whitelist, settings] = await Promise.all([
    send({ type: 'getStats', tabId: tab.id }),
    send({ type: 'getWhitelist' }),
    send({ type: 'getSettings' }),
  ]);

  $('tab-count').textContent = stats?.tab ?? 0;
  $('total-count').textContent = stats?.total ?? 0;

  const cosmeticOff = (settings?.cosmeticDisabledHosts || [])
    .some(h => currentHost === h || currentHost.endsWith('.' + h));

  $('enabled').checked  = !!currentHost && !whitelist.includes(currentHost);
  $('enabled').disabled = !currentHost;

  $('cosmetic-host').checked  = !!currentHost && !cosmeticOff;
  $('cosmetic-host').disabled = !currentHost;

  // Default: OFF — matches background's `=== true` check.
  $('cosmetic-generic').checked = settings?.cosmeticGeneric === true;

  let dirty = false;

  $('enabled').addEventListener('change', async () => {
    if (!currentHost) return;
    await send({ type: 'toggleHost', host: currentHost });
    dirty = true;
  });

  $('cosmetic-host').addEventListener('change', async () => {
    if (!currentHost) return;
    await send({ type: 'toggleCosmeticHost', host: currentHost });
    dirty = true;
  });

  $('cosmetic-generic').addEventListener('change', async (e) => {
    const cur = (await send({ type: 'getSettings' })) || {};
    cur.cosmeticGeneric = e.target.checked;
    await send({ type: 'setSettings', settings: cur });
    dirty = true;
  });

  $('reload').addEventListener('click', () => {
    if (currentTab) chrome.tabs.reload(currentTab.id);
    window.close();
  });

  // Auto-reload when the popup closes after any change — keeps the UX from
  // forcing the user to find the reload button manually.
  window.addEventListener('blur', () => {
    if (dirty && currentTab) chrome.tabs.reload(currentTab.id);
  });

  $('open-options').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

init();
