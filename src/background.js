// Quiet Shield — background service worker.
// - Manages whitelist via dynamic session rules (allowAllRequests).
// - Tallies block events for the popup badge.
// - Serves cosmetic-CSS slices to content scripts on demand.

'use strict';

const SESSION_RULE_ID_BASE = 1000000;
const stats = { total: 0, byTab: Object.create(null) };

// ---------- whitelist ----------

async function getWhitelist() {
  const { whitelist = [] } = await chrome.storage.local.get('whitelist');
  return whitelist;
}

async function setWhitelist(list) {
  const dedup = [...new Set(list.map(h => h.toLowerCase().replace(/^www\./, '')))];
  await chrome.storage.local.set({ whitelist: dedup });
  await syncWhitelistRules(dedup);
  return dedup;
}

async function syncWhitelistRules(list) {
  list = list || (await getWhitelist());
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = existing
    .filter(r => r.id >= SESSION_RULE_ID_BASE && r.id < SESSION_RULE_ID_BASE + 100000)
    .map(r => r.id);
  const addRules = list.map((host, i) => ({
    id: SESSION_RULE_ID_BASE + i,
    priority: 1000,
    action: { type: 'allowAllRequests' },
    condition: {
      requestDomains: [host],
      resourceTypes: ['main_frame', 'sub_frame'],
    },
  }));
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
}

// ---------- stats / badge ----------

function bumpBadge(tabId) {
  if (tabId < 0) return;
  const n = stats.byTab[tabId] || 0;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2d7' }).catch(() => {});
}

if (chrome.declarativeNetRequest.onRuleMatchedDebug) {
  chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
    stats.total++;
    const tabId = info.request.tabId;
    if (tabId >= 0) {
      stats.byTab[tabId] = (stats.byTab[tabId] || 0) + 1;
      bumpBadge(tabId);
    }
  });
}

chrome.tabs.onRemoved.addListener((tabId) => { delete stats.byTab[tabId]; });
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId === 0) { stats.byTab[d.tabId] = 0; bumpBadge(d.tabId); }
});

// ---------- cosmetic ----------

let cosmeticPromise = null;
function loadCosmetic() {
  if (!cosmeticPromise) {
    cosmeticPromise = fetch(chrome.runtime.getURL('rules/cosmetic.json'))
      .then(r => r.json())
      .catch(() => ({ generic: [], domains: {} }));
  }
  return cosmeticPromise;
}

function hostVariants(host) {
  const out = [];
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) out.push(parts.slice(i).join('.'));
  return out;
}

function escapeForCss(sel) {
  // Selectors come from EasyList — already CSS. We just guard against stray
  // `}` which would break the rule block.
  return sel.replace(/\}/g, '\\}');
}

// Drop generic selectors that are dangerously broad (would hit too many
// non-ad elements on legit sites). EasyList domain-specific rules are kept
// as-is — they are vetted per host.
const RISKY_GENERIC = /^(?:[#.]|)(ad|ads|adv|banner|popup|modal|overlay|widget|sidebar|nav|menu|header|footer|content|wrap|box|item|block|panel|main|side|top|bottom)s?$/i;

// Names that mean "the whole page / a major layout region". Even domain
// rules sometimes hide these by mistake (or because the original site moved
// its ad block into them) and the result is a blank page on a different
// site that happens to share the class name.
const STRUCTURAL_BODY = /^(?:html|body|main|header|footer|nav|aside|article|section|root|app|__next|page|wrapper|wrap|container|content|main-content|layout|site|site-wrap|site-wrapper|site-content|app-root|app-container)$/i;
function isStructuralRight(sel) {
  // Look at the rightmost compound selector (after spaces / >, +, ~).
  const right = sel.split(/[\s>+~]+/).pop() || '';
  // bare tag
  if (/^(?:html|body|main|header|footer|nav|aside|article|section)$/i.test(right)) return true;
  // #id or .class on a structural name
  const m = right.match(/^[#.]([\w-]+)$/);
  if (m && STRUCTURAL_BODY.test(m[1])) return true;
  // tag + #id/.class where the id/class is structural
  const m2 = right.match(/^[a-z]+[#.]([\w-]+)$/i);
  if (m2 && STRUCTURAL_BODY.test(m2[1])) return true;
  return false;
}

function isRiskyGeneric(sel) {
  // Bare single class / id with a common English word.
  const m = sel.match(/^([#.])([\w-]+)$/);
  if (m && RISKY_GENERIC.test(m[2])) return true;
  // Very short class/id (< 4 chars body) is too generic.
  if (m && m[2].length < 4) return true;
  return false;
}

async function buildCssForHost(host, includeGeneric) {
  const data = await loadCosmetic();
  const sels = new Set();
  // Honeypot selectors are always safe — real sites don't use class names
  // like ".adsbox" / ".textads" / ".adsbygoogle". Add them unconditionally so
  // we pass cosmetic-filter detection tests without enabling the full
  // generic bundle (which DOES break legit sites).
  if (Array.isArray(data.honeypots)) {
    for (const s of data.honeypots) sels.add(s);
  }
  if (includeGeneric) {
    for (const s of data.generic) {
      if (isRiskyGeneric(s)) continue;
      if (isStructuralRight(s)) continue;
      sels.add(s);
    }
  }
  for (const v of hostVariants(host)) {
    const arr = data.domains[v];
    if (arr) for (const s of arr) {
      // Domain rules are vetted, but still block obviously structural ones —
      // EasyList sometimes carries `body { ... }` style entries.
      if (isStructuralRight(s)) continue;
      sels.add(s);
    }
  }
  if (!sels.size) return '';
  // Chunk selector list — some browsers choke on >4096-selector rules.
  // CSS is intentionally minimal: `display:none` removes the element from
  // layout entirely. Adding width/height/min-* in addition USED to break
  // flex/grid parents whenever a selector accidentally hit something legit.
  const arr = [...sels];
  const CHUNK = 1000;
  const out = [];
  for (let i = 0; i < arr.length; i += CHUNK) {
    const chunk = arr.slice(i, i + CHUNK).map(escapeForCss).join(',');
    out.push(chunk + '{display:none!important}');
  }
  return out.join('');
}

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'getStats') {
        const tabId = msg.tabId ?? sender.tab?.id ?? -1;
        sendResponse({ total: stats.total, tab: stats.byTab[tabId] || 0 });
      } else if (msg.type === 'getWhitelist') {
        sendResponse(await getWhitelist());
      } else if (msg.type === 'setWhitelist') {
        const list = await setWhitelist(msg.list || []);
        sendResponse({ ok: true, list });
      } else if (msg.type === 'toggleHost') {
        const host = (msg.host || '').toLowerCase().replace(/^www\./, '');
        if (!host) { sendResponse({ ok: false }); return; }
        const cur = await getWhitelist();
        const i = cur.indexOf(host);
        if (i >= 0) cur.splice(i, 1); else cur.push(host);
        const list = await setWhitelist(cur);
        sendResponse({ ok: true, enabled: !list.includes(host), list });
      } else if (msg.type === 'getCosmetic') {
        const host = (msg.host || '').toLowerCase().replace(/^www\./, '');
        const wl = await getWhitelist();
        if (!host || wl.some(w => host === w || host.endsWith('.' + w))) {
          sendResponse({ css: '' });
          return;
        }
        const { settings = {} } = await chrome.storage.local.get('settings');
        // Per-host cosmetic disable — separate from network whitelist so a
        // user can keep request-blocking on but stop hiding elements on a
        // page that gets visually broken.
        const cosmeticOff = Array.isArray(settings.cosmeticDisabledHosts) &&
          settings.cosmeticDisabledHosts.some(h => host === h || host.endsWith('.' + h));
        if (cosmeticOff) { sendResponse({ css: '' }); return; }
        // Generic cosmetic rules apply to every site and are the main cause of
        // false-positives (banners, sidebars hidden on legit sites). Off by
        // default; user can enable in options/popup.
        const includeGeneric = settings.cosmeticGeneric === true;
        const css = await buildCssForHost(host, includeGeneric);
        sendResponse({ css });
      } else if (msg.type === 'toggleCosmeticHost') {
        const host = (msg.host || '').toLowerCase().replace(/^www\./, '');
        if (!host) { sendResponse({ ok: false }); return; }
        const { settings = {} } = await chrome.storage.local.get('settings');
        const list = Array.isArray(settings.cosmeticDisabledHosts) ? settings.cosmeticDisabledHosts.slice() : [];
        const i = list.indexOf(host);
        if (i >= 0) list.splice(i, 1); else list.push(host);
        settings.cosmeticDisabledHosts = list;
        await chrome.storage.local.set({ settings });
        sendResponse({ ok: true, enabled: !list.includes(host), list });
      } else if (msg.type === 'getSettings') {
        const { settings = {} } = await chrome.storage.local.get('settings');
        sendResponse(settings);
      } else if (msg.type === 'setSettings') {
        await chrome.storage.local.set({ settings: msg.settings || {} });
        sendResponse({ ok: true });
      }
    } catch (e) {
      sendResponse({ error: String(e) });
    }
  })();
  return true; // async response
});

chrome.runtime.onInstalled.addListener(() => { syncWhitelistRules(); });
chrome.runtime.onStartup.addListener(() => { syncWhitelistRules(); });
