// Quiet Shield - cosmetic CSS injector.
// ISOLATED world, document_start. Asks the background for the CSS bundle for
// this hostname (domain-specific filters from EasyList et al) and injects a
// single anonymous <style> tag.
//
// Skips on hosts that have no third-party ads but break easily on generic
// cosmetic rules (Telegram, Google apps, GitHub, AI chats, etc.).

'use strict';

(async () => {
  try {
    const host = (location.hostname || '').toLowerCase();
    if (!host) return;

    // YouTube killer toggle: tag <html> so the MAIN-world youtube.js can
    // see it before it patches JSON.parse. Has to happen ASAP at
    // document_start because youtube.js runs in the same tick.
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtubekids\.com)$/i.test(host)) {
      try {
        const settings = await chrome.runtime.sendMessage({ type: 'getSettings' });
        if (settings && settings.youtubeKiller === false) {
          document.documentElement.setAttribute('data-quiet-shield-yt', 'off');
        }
      } catch {}
    }

    const SAFE_HOSTS = [
      'youtube.com', 'youtube-nocookie.com', 'youtubekids.com', 'youtu.be',
      'telegram.org', 'web.telegram.org', 't.me',
      'github.com', 'githubusercontent.com', 'githubcopilot.com', 'github.io',
      'google.com', 'gmail.com', 'mail.google.com', 'drive.google.com',
      'docs.google.com', 'sheets.google.com', 'slides.google.com',
      'meet.google.com', 'calendar.google.com', 'photos.google.com',
      'maps.google.com', 'translate.google.com',
      'twitter.com', 'x.com',
      'vk.com', 'vk.ru', 'ok.ru', 'mail.ru', 'cloud.mail.ru',
      'discord.com', 'slack.com', 'figma.com', 'notion.so', 'linear.app',
      'chatgpt.com', 'openai.com', 'claude.ai', 'anthropic.com',
      'gemini.google.com', 'perplexity.ai', 'deepseek.com',
      'whatsapp.com', 'web.whatsapp.com',
    ];
    if (SAFE_HOSTS.some(h => host === h || host.endsWith('.' + h))) return;

    const resp = await chrome.runtime.sendMessage({ type: 'getCosmetic', host });
    if (!resp || !resp.css) return;

    let style = null;
    const inject = () => {
      const target = document.head || document.documentElement;
      if (!target) { requestAnimationFrame(inject); return; }
      style = document.createElement('style');
      style.textContent = resp.css;
      style.setAttribute('data-quiet-shield', '1');
      target.appendChild(style);
    };
    inject();

    // Safety net: once the page is parsed, count how many elements got
    // hidden by our rules. If the ratio is absurdly high, the rule list is
    // too aggressive for this page (false positives) and we revert.
    const checkSafety = () => {
      if (!style || !style.sheet) return;
      const total = document.body ? document.body.getElementsByTagName('*').length : 0;
      if (total < 50) return;
      let hidden = 0;
      try {
        // Sample at most 800 hidden elements. If we exceed budget AND share
        // crosses a threshold, the CSS bundle is hurting more than helping.
        const all = document.body.querySelectorAll('*');
        const step = Math.max(1, Math.floor(all.length / 1500));
        for (let i = 0; i < all.length; i += step) {
          const cs = all[i].ownerDocument.defaultView.getComputedStyle(all[i]);
          if (cs && cs.display === 'none') {
            // Only count those that are display:none because of OUR style.
            // Cheap heuristic: element matches at least one of the chunked
            // selector groups in our sheet. Skip the per-rule match (slow);
            // accept the count as upper bound.
            hidden++;
            if (hidden > 800) break;
          }
        }
      } catch { return; }
      const ratio = hidden / Math.max(1, total);
      if (ratio > 0.35 && hidden > 60) {
        // Pull the style out — the page is being mangled.
        try { style.remove(); } catch {}
        console.warn('[Quiet Shield] cosmetic CSS reverted on', host,
                     '— hid', hidden, 'of', total, 'elements (', (ratio * 100).toFixed(0), '%)');
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => setTimeout(checkSafety, 250), { once: true });
    } else {
      setTimeout(checkSafety, 250);
    }
    // SPA / late-rendered pages: re-check after window load + delay. The
    // first check can fire before React/Vue/etc mounted, so the "hidden
    // ratio" looks fine but the page is actually empty. Repeat once.
    window.addEventListener('load', () => setTimeout(checkSafety, 1500), { once: true });
  } catch { /* extension context invalidated, etc. */ }
})();
