// Quiet Shield - YouTube ad killer.
// Runs in MAIN world on *.youtube.com at document_start.
//
// Strategy:
//   1. Patch JSON.parse / Response.prototype.json to scrub ad slots out of
//      ytInitialPlayerResponse and the /youtubei/v1/player response. The
//      player itself sees the video as ad-free and never schedules pre-roll
//      or mid-roll inserts.
//   2. Skip-button auto-clicker as a safety net for any ad that slips
//      through (e.g. server-side stitched ads).
//   3. Hide companion / banner / masthead ad containers via injected CSS
//      (cosmetic.js does most of this, but keep a YT-tuned fallback so the
//      DOM is clean even if the user disabled cosmetic).

(() => {
  'use strict';
  if (window.__quietShieldYT) return;
  window.__quietShieldYT = true;

  // Honor settings.youtubeKiller (default ON). MAIN-world script can't use
  // chrome.storage directly, so we read it from a tag the cosmetic.js script
  // (ISOLATED world) writes into <html data-quiet-shield-yt="off"> when the
  // user disables it. ISOLATED runs first because both are document_start.
  const flag = document.documentElement.getAttribute('data-quiet-shield-yt');
  if (flag === 'off') return;

  const AD_KEYS = new Set([
    'adPlacements', 'adSlots', 'playerAds', 'adBreakHeartbeatParams',
    'adParams', 'adChoices', 'pyvInfos', 'adsAfter',
  ]);

  function scrub(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 8) return obj;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) scrub(obj[i], depth + 1);
      return obj;
    }
    for (const k of Object.keys(obj)) {
      if (AD_KEYS.has(k)) {
        try { delete obj[k]; } catch { obj[k] = Array.isArray(obj[k]) ? [] : null; }
        continue;
      }
      // playerResponse sometimes nests another playerResponse as a string.
      if (k === 'playerResponse' && typeof obj[k] === 'string') {
        try {
          const inner = JSON.parse(obj[k]);
          scrub(inner, depth + 1);
          obj[k] = JSON.stringify(inner);
        } catch {}
        continue;
      }
      const v = obj[k];
      if (v && typeof v === 'object') scrub(v, depth + 1);
    }
    return obj;
  }

  // ---- 1a. Patch JSON.parse ------------------------------------------------
  const origParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    let v;
    try { v = origParse.call(this, text, reviver); }
    catch (e) { throw e; }
    try { if (v && typeof v === 'object') scrub(v); } catch {}
    return v;
  };

  // ---- 1b. Patch Response.json (used by youtubei /player calls) ------------
  try {
    const origJson = Response.prototype.json;
    Response.prototype.json = function () {
      return origJson.call(this).then((j) => {
        try { if (j && typeof j === 'object') scrub(j); } catch {}
        return j;
      });
    };
  } catch {}

  // ---- 1c. Patch fetch text() so that injected SSR scripts get scrubbed ---
  try {
    const origText = Response.prototype.text;
    Response.prototype.text = function () {
      return origText.call(this).then((t) => {
        // Cheap heuristic: only touch if the ad keys appear at all.
        if (typeof t !== 'string' || t.length > 5e6) return t;
        if (!/adPlacements|playerAds|adSlots/.test(t)) return t;
        try {
          const j = JSON.parse(t);
          scrub(j);
          return JSON.stringify(j);
        } catch { return t; }
      });
    };
  } catch {}

  // ---- 2. Skip-button safety net ------------------------------------------
  const skipSelectors = [
    '.ytp-ad-skip-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-skip-ad-button',
    'button[class*="ytp-ad-skip"]',
    'button[class*="ytp-skip-ad"]',
  ];
  const adOverlaySelectors = [
    '.ytp-ad-overlay-close-button',
    '.ytp-ad-overlay-close-container',
  ];
  const tickSkip = () => {
    try {
      for (const sel of skipSelectors) {
        const b = document.querySelector(sel);
        if (b && b.offsetParent !== null) { b.click(); return; }
      }
      for (const sel of adOverlaySelectors) {
        const b = document.querySelector(sel);
        if (b) b.click();
      }
      // If video is currently in an ad, skip ahead.
      const video = document.querySelector('.html5-main-video');
      const adShowing = document.querySelector('.ad-showing, .ytp-ad-player-overlay, .ytp-ad-text');
      if (video && adShowing && isFinite(video.duration) && video.duration > 0) {
        try { video.currentTime = video.duration; video.muted = true; } catch {}
      }
    } catch {}
  };
  setInterval(tickSkip, 400);
  document.addEventListener('DOMContentLoaded', tickSkip, { once: true });

  // ---- 3. Cosmetic fallback ------------------------------------------------
  const css = `
    ytd-display-ad-renderer,
    ytd-promoted-sparkles-web-renderer,
    ytd-promoted-video-renderer,
    ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
    ytd-ad-slot-renderer,
    ytd-banner-promo-renderer,
    ytd-statement-banner-renderer,
    ytd-in-feed-ad-layout-renderer,
    ytd-merch-shelf-renderer,
    ytd-action-companion-ad-renderer,
    .ytd-search-pyv-renderer,
    .ytp-ad-overlay-slot,
    .ytp-ad-overlay-container,
    #masthead-ad,
    #player-ads,
    ytd-companion-slot-renderer,
    tp-yt-paper-dialog:has(yt-mealbar-promo-renderer)
    { display: none !important; }
  `;
  const inject = () => {
    const t = document.head || document.documentElement;
    if (!t) { requestAnimationFrame(inject); return; }
    const s = document.createElement('style');
    s.textContent = css;
    s.setAttribute('data-quiet-shield-yt', '1');
    t.appendChild(s);
  };
  inject();
})();
