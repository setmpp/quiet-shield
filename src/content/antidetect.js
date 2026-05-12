// Quiet Shield - anti-anti-adblock layer (safe minimum).
// MAIN world, document_start.
//
// Previous versions hooked getBoundingClientRect / offsetHeight / Image /
// performance.getEntries on every page. That broke SPAs (YouTube, Telegram,
// VK, Google apps). This version keeps only the parts that have low risk of
// false positives:
//
//   1. Stubs for known anti-adblock detector libraries.
//   2. No-op shims for adsbygoogle / googletag / pbjs so callbacks fire.
//   3. Popunder guard: drop window.open() / target=_blank to known popup nets.
//   4. DNT = 1.
//   5. Lightweight overlay sweeper for "disable your ad blocker" modals.
//
// Skips entirely on hosts that have no ads but do break easily.

(() => {
  'use strict';

  const host = (location.hostname || '').toLowerCase();
  const SAFE_HOSTS = [
    'youtube.com', 'youtube-nocookie.com', 'youtubekids.com', 'youtu.be',
    'telegram.org', 'web.telegram.org', 't.me',
    'github.com', 'githubusercontent.com', 'githubcopilot.com',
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
  const isSafe = SAFE_HOSTS.some(h => host === h || host.endsWith('.' + h));
  if (isSafe) return;

  const def = (obj, name, value) => {
    try { Object.defineProperty(obj, name, { value, writable: true, configurable: true, enumerable: false }); }
    catch (e) {}
  };

  // ---- 1. Detector library stubs ------------------------------------------
  const makeStub = () => {
    const s = {};
    const chain = () => s;
    s.check = (...a) => { const cb = typeof a[a.length - 1] === 'function' ? a[a.length - 1] : null; if (cb) try { cb(false); } catch (e) {} return false; };
    s.checkAdsLoaded = (cb) => { try { cb && cb(true); } catch (e) {} };
    s.onDetected = chain;
    s.onNotDetected = (cb) => { try { cb && cb(); } catch (e) {} return s; };
    s.on = (detected, cb) => { if (!detected && typeof cb === 'function') try { cb(); } catch (e) {} return s; };
    s.emitEvent = chain; s.clearEvent = chain; s.setOption = chain;
    s.detect = () => true;
    return s;
  };
  const StubCtor = function () { return makeStub(); };
  StubCtor.prototype = makeStub();

  const detectorNames = [
    'fuckAdBlock', 'FuckAdBlock',
    'blockAdBlock', 'BlockAdBlock',
    'sniffAdBlock', 'SniffAdBlock',
    'detectAdBlock', 'DetectAdBlock',
    'AdBlockDetector', 'adBlockDetector',
    'AdBlockDetected',
    'AdBlockGuru', 'adBlockGuru',
    'NoAdBlock', 'noAdBlock',
    'BlockAdBlockChecker',
    'AdBlockAnalyzer',
    'AdblockChecker',
    'Adsbypasser',
    'WAdblockDetector',
    'AdblockKey', 'adblockKey',
  ];
  for (const n of detectorNames) {
    try {
      const v = (n[0] === n[0].toUpperCase()) ? StubCtor : makeStub();
      Object.defineProperty(window, n, { configurable: false, enumerable: false, writable: false, value: v });
    } catch (e) {}
  }
  def(window, 'canRunAds', true);
  def(window, '_ads_loaded', true);
  def(window, 'adblock', false);
  def(window, 'adBlockEnabled', false);
  def(window, 'adsLoaded', true);

  // ---- 2. Ad-SDK no-op shims ----------------------------------------------
  try {
    const passthrough = new Proxy(function () {}, {
      get: () => passthrough, apply: () => passthrough, construct: () => passthrough,
    });
    if (!Array.isArray(window.adsbygoogle)) {
      const arr = [];
      arr.push = function (...args) { return Array.prototype.push.apply(arr, args); };
      def(window, 'adsbygoogle', arr);
    }
    if (!window.googletag) {
      const gt = { cmd: { push: (fn) => { try { fn(); } catch (e) {} } } };
      gt.pubads = () => passthrough;
      gt.defineSlot = () => passthrough;
      gt.display = () => {};
      gt.enableServices = () => {};
      gt.companionAds = () => passthrough;
      gt.content = () => passthrough;
      def(window, 'googletag', gt);
    }
    if (!window.pbjs) {
      def(window, 'pbjs', { que: { push: (fn) => { try { fn(); } catch (e) {} } }, requestBids: () => {}, addAdUnits: () => {} });
    }
  } catch (e) {}

  // ---- 3. Popunder guard --------------------------------------------------
  const POPUP_HOSTS = [
    'popads.net', 'popcash.net', 'propellerads.com', 'onclickads.net', 'adcash.com',
    'adsterra.com', 'clickadu.com', 'hilltopads.net', 'go.onclasrv.com',
    'tsyndicate.com', 'trafficjunky.net', 'exoclick.com', 'juicyads.com',
    'plugrush.com', 'popmyads.com', 'popunder.net', 'popunderjs.com',
    'admngronline.com', 'ad-maven.com', 'clkmon.com', 'rotabanner.com',
    'recreativ.ru', 'luckyads.pro', 'traffichaus.com',
  ];
  const isPopupUrl = (u) => {
    if (!u || typeof u !== 'string') return false;
    try {
      const h = new URL(u, location.href).hostname;
      return POPUP_HOSTS.some(p => h === p || h.endsWith('.' + p));
    } catch { return false; }
  };
  const origOpen = window.open;
  try {
    window.open = function (url, ...rest) {
      if (isPopupUrl(url)) return null;
      return origOpen ? origOpen.call(window, url, ...rest) : null;
    };
    window.open.toString = () => 'function open() { [native code] }';
  } catch (e) {}
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (a && isPopupUrl(a.href)) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);

  // ---- 4. DNT -------------------------------------------------------------
  try { Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true }); } catch (e) {}

  // ---- 5. Anti-adblock overlay sweeper ------------------------------------
  const OVERLAY_SEL = [
    '#adblock-modal', '#adblock-detected', '#adb-modal', '#abp-modal',
    '#adblock-overlay', '#abp-banner', '#abp-detected',
    '.adblock-overlay', '.adblock-modal', '.adblock-detected', '.adblock-warning',
    '.adb-overlay', '.abp-overlay', '.no-adblock', '.anti-adblock', '.uabb-overlay',
    '[class*="adblock-detected" i]', '[id*="adblock-detected" i]',
    '[class*="AdBlockMessage" i]', '[class*="ad-block-detected" i]',
    '[class*="adb-blocker" i]', '[id*="adb-blocker" i]',
    '[class*="adblock-notice" i]', '[id*="adblock-notice" i]',
    '[class*="please-disable" i]', '[id*="please-disable" i]',
    '[class*="disable-adblock" i]', '[id*="disable-adblock" i]',
  ];
  // Common page-blur classes that detectors slap on <html>/<body>.
  const BLUR_CLASSES = [
    'noScroll', 'no-scroll', 'modal-open', 'adblock-active',
    'overflow-hidden', 'is-locked', 'page-blur', 'blurred', 'blur',
    'has-adblock', 'adblock-detected', 'adb-active',
  ];
  const sweep = () => {
    try {
      for (const sel of OVERLAY_SEL) document.querySelectorAll(sel).forEach(n => n.remove());
      const html = document.documentElement;
      const body = document.body;
      for (const el of [html, body]) {
        if (!el) continue;
        if (el.style.overflow === 'hidden') el.style.overflow = '';
        if (el.style.position === 'fixed') el.style.position = '';
        if (el.style.filter && /blur/i.test(el.style.filter)) el.style.filter = '';
        if (el.classList) BLUR_CLASSES.forEach(c => el.classList.remove(c));
      }
    } catch (e) {}
  };

  // Debounced + budgeted sweeper. Chatty SPAs (YouTube, Telegram, Discord)
  // mutate DOM hundreds of times per second; running sweep on each tick is
  // wasteful and traps the observer in our own pageload memory forever.
  // We coalesce bursts via rAF and stop observing after 60s of page idle.
  let scheduled = false;
  let observer = null;
  let stopTimer = 0;
  const DEFER = (cb) => (window.requestAnimationFrame || setTimeout)(cb, 0);
  const rescheduleStop = () => {
    if (stopTimer) clearTimeout(stopTimer);
    stopTimer = setTimeout(() => {
      if (observer) { try { observer.disconnect(); } catch {} observer = null; }
    }, 60000);
  };
  const onMutate = () => {
    rescheduleStop();
    if (scheduled) return;
    scheduled = true;
    DEFER(() => { scheduled = false; sweep(); });
  };
  const startSweep = () => {
    sweep();
    observer = new MutationObserver(onMutate);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    rescheduleStop();
    // Re-arm if anti-adblock injects late (after 60s idle, e.g. on long
    // article reads). Visibility change is a cheap proxy for user activity.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !observer) {
        observer = new MutationObserver(onMutate);
        observer.observe(document.documentElement, { childList: true, subtree: true });
        sweep();
        rescheduleStop();
      }
    });
  };
  if (document.body) startSweep(); else document.addEventListener('DOMContentLoaded', startSweep, { once: true });
})();
