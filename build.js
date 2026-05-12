// Quiet Shield — build pipeline.
// Downloads upstream filter lists and converts them into MV3
// declarativeNetRequest JSON rulesets + a packed cosmetic database.
//
// Pure Node, zero deps. Run: `node build.js` (add --force to refetch).

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { pipeline } = require('stream/promises');

const ROOT = __dirname;
const CACHE = path.join(ROOT, '.cache');
const OUT_RULES = path.join(ROOT, 'src', 'rules');
const FORCE = process.argv.includes('--force');

// Chrome's GUARANTEED_MINIMUM_STATIC_RULES is 30,000 across ALL enabled
// rulesets. We split that budget across upstream lists, with EasyList /
// EasyPrivacy getting the largest slice because they cover the most traffic.
const BUDGETS = {
  easylist:     6500,
  easyprivacy:  5500,
  easylist_ru:  4000,
  annoyances:   2500,
  cookies:      1200,
  adguard_base: 3500,
  ublock_filt:  2000,
  peter_lowe:    700,
  nocoin:        400,
};

const MAX_REGEX_PER_LIST = 100; // Chrome global cap across all rulesets is 1000.
const MAX_REGEX_PATTERN_LEN = 180;

const YT_DOMAIN_RE = /(youtube\.com|youtube-nocookie\.com|youtubekids\.com|youtu\.be|ytimg\.com|googlevideo\.com|ggpht\.com|yt3\.ggpht|youtubei|ytstatic)/i;

function touchesYoutube(ir) {
  if (!ir) return false;
  if (ir.pattern && YT_DOMAIN_RE.test(ir.pattern)) return true;
  const o = ir.options;
  if (!o) return false;
  for (const d of o.domains) if (YT_DOMAIN_RE.test(d)) return true;
  for (const d of o.excludedDomains) if (YT_DOMAIN_RE.test(d)) return true;
  return false;
}

function isSafeRegexForDnr(re) {
  // Chrome applies a compiled-memory limit for regexFilter; keep only simple,
  // short expressions to avoid runtime skips on extension load.
  if (!re) return false;
  if (re.length > MAX_REGEX_PATTERN_LEN) return false;
  // Same as urlFilter: regexFilter must be ASCII or Chrome refuses the
  // whole ruleset.
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7F]/.test(re)) return false;
  // Reject ridiculously short patterns. EasyList contains lines like
  // `/a/$third-party` and `/js/$domain=...` which are technically valid ABP
  // regexes but would match an enormous fraction of all URLs once their
  // domain= modifier is dropped (or the host falls outside the list's
  // intended scope). 6 chars is enough for `/api/` / `/log\b` style terms
  // and rejects single-letter junk.
  if (re.length < 6) return false;
  // Bare alphanumeric strings (`abcdef`) match every URL containing that
  // substring — useless for blocking. Require at least one regex metachar
  // so the rule is at least somewhat targeted.
  if (!/[\\[\]?+^$.]/.test(re)) return false;
  if (/\(\?[=!<]/.test(re) || /\\\d/.test(re)) return false;
  if (/[(){}|]/.test(re)) return false;
  if (/\[[^\]]{20,}\]/.test(re)) return false;

  const plusCount = (re.match(/\+/g) || []).length;
  const starCount = (re.match(/\*/g) || []).length;
  if (plusCount > 2 || starCount > 3) return false;

  return true;
}

// Reject DNR urlFilter patterns that strip down to fewer than 4 meaningful
// chars after removing wildcard / anchor metas. Without this, junk patterns
// like `//`, `^`, `*`, `||` (left over from malformed ABP lines) end up in
// rulesets and block every request on every site.
function isSafeUrlFilter(p) {
  if (!p) return false;
  if (p.length > 500) return false;
  // Chrome rejects the whole ruleset if any urlFilter contains non-ASCII
  // characters (cyrillic, IDN punycode source form, etc.). DNR demands
  // ASCII-encoded filters; a single bad rule like `||сбербанк.рф^` makes
  // Chrome refuse to load the manifest with
  //   "Rule with id N cannot have non-ascii characters as part of urlFilter".
  // We could try to punycode the host, but ABP filters often mix host +
  // path patterns and naive punycoding breaks them. Safest is to drop.
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7F]/.test(p)) return false;
  // Chrome rejects urlFilter starting with `||*` ("||" anchors to a host
  // boundary, the next char must be a literal). Same goes for `|*` /
  // standalone `*...`. Drop these to avoid manifest load failure.
  if (/^\|\|\*/.test(p)) return false;
  if (/^\|\*/.test(p)) return false;
  // `*` cannot appear adjacent to `^` boundary tokens in some Chrome
  // versions either; the safest blacklist is patterns that begin with
  // a wildcard altogether.
  if (p.startsWith('*')) return false;
  const stripped = p.replace(/[*^|]/g, '');
  if (stripped.length < 4) return false;
  return true;
}

const LISTS = [
  { id: 'easylist',     url: 'https://easylist.to/easylist/easylist.txt',                                              cosmetic: true,  budget: BUDGETS.easylist,    allowRegex: true },
  { id: 'easylist_ru',  url: 'https://easylist-downloads.adblockplus.org/ruadlist+easylist.txt',                       cosmetic: true,  budget: BUDGETS.easylist_ru, allowRegex: false },
  { id: 'easyprivacy',  url: 'https://easylist.to/easylist/easyprivacy.txt',                                           cosmetic: false, budget: BUDGETS.easyprivacy, allowRegex: true },
  { id: 'annoyances',   url: 'https://easylist-downloads.adblockplus.org/fanboy-annoyance.txt',                        cosmetic: true,  budget: BUDGETS.annoyances,  allowRegex: true },
  { id: 'cookies',      url: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',                                  cosmetic: true,  budget: BUDGETS.cookies,     allowRegex: true },
  { id: 'adguard_base', url: 'https://filters.adtidy.org/extension/ublock/filters/2_without_easylist.txt',             cosmetic: true,  budget: BUDGETS.adguard_base,allowRegex: true },
  // uBlock Origin's own filter set (badware + privacy + quick fixes).
  { id: 'ublock_filt',  url: 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt',      cosmetic: true,  budget: BUDGETS.ublock_filt, allowRegex: true },
  // Peter Lowe's ad-and-tracking server list (network only, very high quality).
  { id: 'peter_lowe',   url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext', cosmetic: false, budget: BUDGETS.peter_lowe, allowRegex: false },
  { id: 'nocoin',       url: 'https://raw.githubusercontent.com/hoshsadiq/adblock-nocoin-list/master/nocoin.txt',      cosmetic: false, budget: BUDGETS.nocoin,      allowRegex: false },
];

const POPUP_DOMAINS = [
  'popads.net','popcash.net','propellerads.com','onclickads.net','adcash.com',
  'adsterra.com','clickadu.com','hilltopads.net','mgid.com','revcontent.com',
  'taboola.com','outbrain.com','go.onclasrv.com','onclkds.com','tsyndicate.com',
  'go2cloud.org','go2affise.com','trafficjunky.net','exoclick.com','juicyads.com',
  'plugrush.com','trafficfactory.biz','popmyads.com','popunder.net','popunderjs.com',
  'zedo.com','admngronline.com','ad-maven.com','adskeeper.com','clkmon.com',
  'rotabanner.com','traffichaus.com','luckyads.pro','recreativ.ru',
];

function log(...a) { console.log('[build]', ...a); }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

function download(url, dest, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'quiet-shield-build/1.1' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (!redirectsLeft) return reject(new Error('too many redirects'));
        return resolve(download(res.headers.location, dest, redirectsLeft - 1));
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      pipeline(res, fs.createWriteStream(dest)).then(resolve, reject);
    });
    req.on('error', reject);
    req.setTimeout(45000, () => req.destroy(new Error('timeout')));
  });
}

async function getList(list) {
  ensureDir(CACHE);
  const cached = path.join(CACHE, list.id + '.txt');
  if (!FORCE && fs.existsSync(cached)) {
    const ageDays = (Date.now() - fs.statSync(cached).mtimeMs) / 86400000;
    if (ageDays < 7) {
      log(`cache hit: ${list.id} (${ageDays.toFixed(1)}d old)`);
      return fs.readFileSync(cached, 'utf8');
    }
  }
  log(`download: ${list.url}`);
  try {
    await download(list.url, cached);
    return fs.readFileSync(cached, 'utf8');
  } catch (e) {
    if (fs.existsSync(cached)) {
      log(`download failed (${e.message}), using stale cache for ${list.id}`);
      return fs.readFileSync(cached, 'utf8');
    }
    throw e;
  }
}

const RESOURCE_MAP = {
  script: 'script', image: 'image', stylesheet: 'stylesheet', object: 'object',
  'object-subrequest': 'object', xmlhttprequest: 'xmlhttprequest',
  subdocument: 'sub_frame', document: 'main_frame', websocket: 'websocket',
  media: 'media', font: 'font', ping: 'ping', beacon: 'ping',
  webrtc: 'other', other: 'other',
};

const ALL_RESOURCE_TYPES = [
  'main_frame','sub_frame','stylesheet','script','image','font','object',
  'xmlhttprequest','ping','csp_report','media','websocket','webtransport',
  'webbundle','other',
];

function parseAbp(rawLine) {
  const line = rawLine.trim();
  if (!line) return null;
  if (line.startsWith('!') || line.startsWith('[')) return null;

  if (/^[^,]*?#@?#/.test(line) || /^[^,]*?#\?#/.test(line) || /^[^,]*?#\$#/.test(line)) {
    return { kind: 'cosmetic', raw: line };
  }

  let s = line;
  let isException = false;
  if (s.startsWith('@@')) { isException = true; s = s.slice(2); }

  let pattern = s;
  let optionsStr = '';
  // ABP regex syntax is `/REGEX/` or `/REGEX/$opts` — the closing `/` must
  // be IMMEDIATELY followed by end-of-string or `$`. Old code used
  // `lastIndexOf('/')` and silently dropped everything after it, so a
  // perfectly normal substring rule like `/analytics.*/event?` was
  // converted into a runaway regex `analytics.*` that matched a huge
  // fraction of all URLs (Twitter inbox, Habr stats, AliExpress analytics
  // chunk, etc.). Detect regex strictly.
  const isRegexLine = /^\/.+\/(\$|$)/.test(s);
  if (isRegexLine) {
    const dollar = s.indexOf('$', 1);
    if (dollar !== -1 && s[dollar - 1] === '/') {
      pattern = s.slice(0, dollar);
      optionsStr = s.slice(dollar + 1);
    } else {
      pattern = s;
    }
  } else {
    const dollar = s.indexOf('$');
    if (dollar !== -1) { pattern = s.slice(0, dollar); optionsStr = s.slice(dollar + 1); }
  }

  const options = {
    resourceTypes: new Set(),
    excludedResourceTypes: new Set(),
    domains: [],
    excludedDomains: [],
    thirdParty: undefined,
    important: false,
    popup: false,
    unsupported: false,
    matchCase: false,
  };

  if (optionsStr) {
    for (const part of optionsStr.split(',')) {
      let opt = part.trim();
      if (!opt) continue;
      const negate = opt.startsWith('~');
      if (negate) opt = opt.slice(1);

      if (opt === 'third-party' || opt === '3p') options.thirdParty = !negate;
      else if (opt === 'first-party' || opt === '1p') options.thirdParty = negate;
      else if (opt === 'important') options.important = true;
      else if (opt === 'popup') options.popup = true;
      else if (opt === 'all') { /* default */ }
      else if (opt === 'match-case') options.matchCase = true;
      else if (opt.startsWith('domain=')) {
        for (const d of opt.slice(7).split('|')) {
          if (!d) continue;
          if (d.startsWith('~')) options.excludedDomains.push(d.slice(1).toLowerCase());
          else options.domains.push(d.toLowerCase());
        }
      } else if (RESOURCE_MAP[opt]) {
        if (negate) options.excludedResourceTypes.add(RESOURCE_MAP[opt]);
        else options.resourceTypes.add(RESOURCE_MAP[opt]);
      } else {
        options.unsupported = true;
      }
    }
  }

  if (options.unsupported) return null;
  if (!pattern) return null;

  return { kind: 'network', pattern, isException, options, raw: line };
}

function toDnr(ir, id) {
  const o = ir.options;
  const cond = {};

  if (ir.pattern.startsWith('/') && ir.pattern.endsWith('/') && ir.pattern.length > 2) {
    const re = ir.pattern.slice(1, -1);
    if (!isSafeRegexForDnr(re)) return null;
    cond.regexFilter = re;
  } else {
    if (!isSafeUrlFilter(ir.pattern)) return null;
    cond.urlFilter = ir.pattern;
  }

  if (!o.matchCase) cond.isUrlFilterCaseSensitive = false;

  if (o.thirdParty === true) cond.domainType = 'thirdParty';
  else if (o.thirdParty === false) cond.domainType = 'firstParty';

  if (o.domains.length) cond.initiatorDomains = o.domains.slice(0, 200);
  if (o.excludedDomains.length) cond.excludedInitiatorDomains = o.excludedDomains.slice(0, 200);

  if (o.resourceTypes.size) cond.resourceTypes = [...o.resourceTypes];
  else if (o.excludedResourceTypes.size) cond.excludedResourceTypes = [...o.excludedResourceTypes];
  else if (!ir.isException) cond.resourceTypes = ALL_RESOURCE_TYPES.filter(t => t !== 'main_frame');

  let priority = 1;
  if (ir.isException) priority = 2;
  if (o.important) priority = ir.isException ? 4 : 3;

  return { id, priority, action: { type: ir.isException ? 'allow' : 'block' }, condition: cond };
}

function parseCosmetic(line) {
  const m = line.match(/^([^#]*)##([^#].*)$/);
  if (!m) return null;
  const sel = m[2].trim();
  if (!sel) return null;
  if (sel.startsWith('+js(') || sel.startsWith('script:')) return null;
  if (/(:has\(|:has-text\(|:matches-css\(|:xpath\(|:upward\(|:nth-ancestor\(|:not\([^)]*:)/i.test(sel)) return null;
  if (sel.includes('{') || sel.includes('}')) return null;
  const domainPart = m[1].trim();
  if (!domainPart) return { domains: null, selector: sel };
  const domains = domainPart.split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
  const clean = [];
  for (const d of domains) {
    if (d.startsWith('~')) return null;
    if (d.endsWith('.*')) continue;
    clean.push(d);
  }
  if (!clean.length) return null;
  return { domains: clean, selector: sel };
}

function processList(list, text, idBase) {
  const dnr = [];
  const cosmetic = [];
  let regexCount = 0;
  const allowRegex = list.allowRegex !== false;
  let nextId = idBase;
  const lines = text.split(/\r?\n/);

  for (const raw of lines) {
    const ir = parseAbp(raw);
    if (!ir) continue;
    if (touchesYoutube(ir)) continue;
    if (ir.kind === 'cosmetic') {
      if (list.cosmetic) {
        const c = parseCosmetic(ir.raw);
        if (c) cosmetic.push(c);
      }
      continue;
    }
    if (ir.options.popup) continue;
    if (dnr.length >= list.budget) continue;
    const rule = toDnr(ir, nextId);
    if (!rule) continue;
    if (rule.condition.regexFilter) {
      if (!allowRegex) continue;
      if (regexCount >= MAX_REGEX_PER_LIST) continue;
      regexCount++;
    }
    dnr.push(rule);
    nextId++;
  }

  return { dnr, cosmetic };
}

function packCosmetic(allCosmetic) {
  const genericSet = new Set();
  const byDomain = new Map();
  for (const c of allCosmetic) {
    if (!c.domains) genericSet.add(c.selector);
    else for (const d of c.domains) {
      if (!byDomain.has(d)) byDomain.set(d, new Set());
      byDomain.get(d).add(c.selector);
    }
  }
  // Honeypot/baited classes that real sites never use, but adblock-detection
  // tests (and many shady ad embeds) inject. EasyList intentionally omits
  // them as plain selectors because uBO ships them via its scriptlet engine.
  // We add them straight to the generic CSS bundle.
  const HONEYPOTS = [
    '.adsbox', '.ad-box', '.ad_box', '.adbox', '.ads-box', '.ads_box', '#adsbox',
    '.textads', '.text-ads', '.text-ad', '.text_ad', '.text_ads',
    '#textads', '#text-ads', '#text-ad',
    '.banner_ads', '.banner-ads', '.bannerads',
    '.ad-banner', '.ad_banner', '#ad-banner', '#ad_banner',
    '#ad-container', '#ad_container', '.ad-container', '.ad_container',
    '.adsbygoogle', 'ins.adsbygoogle',
    '.google-ad', '.google_ad', '#google-ad', '#google_ad',
    '.ad-zone', '.ad_zone', '.adzone',
    '.ad-unit', '.ad_unit', '.adunit',
    '.ad-space', '.ad_space',
    '.afs_ads', '.adSocial', '.ADBox', '.AdBox',
    '.adbox-wrapper', '.ad-placement',
  ];
  for (const s of HONEYPOTS) genericSet.add(s);
  const generic = [...genericSet].slice(0, 60000);
  const domains = {};
  for (const [d, set] of byDomain) domains[d] = [...set].slice(0, 4000);
  return { generic, domains, honeypots: HONEYPOTS };
}

function buildBuiltin(idBase) {
  let id = idBase;
  const rules = [];
  const broad = [
    'doubleclick.net','googlesyndication.com','googleadservices.com',
    'googletagservices.com','googletagmanager.com','google-analytics.com',
    'adservice.google.com','pagead2.googlesyndication.com',
    'amazon-adsystem.com','adsystem.amazon.com','clarity.ms','bat.bing.com',
    'connect.facebook.net','facebook.com/tr',
    'scorecardresearch.com','quantserve.com','criteo.com','criteo.net',
    // Sentry / Bugsnag CDNs and ingest endpoints — not in default EasyList
    // because they're "legitimate" error trackers, but they fingerprint
    // sessions and the user opted into a strict blocker.
    'sentry-cdn.com','browser.sentry-cdn.com','js.sentry-cdn.com',
    'ingest.sentry.io','ingest.us.sentry.io','ingest.de.sentry.io',
    'd2wy8f7a9ursnm.cloudfront.net','notify.bugsnag.com','sessions.bugsnag.com',
    'rubiconproject.com','pubmatic.com','openx.net','adnxs.com','adsrvr.org',
    'casalemedia.com','3lift.com','indexww.com','sharethrough.com',
    'taboola.com','outbrain.com','mgid.com','revcontent.com','smartadserver.com',
    'an.yandex.ru','yandex.ru/an/','yandex.ru/ads/','mc.yandex.ru',
    'top-fwz1.mail.ru','rs.mail.ru','ad.mail.ru','ads.adfox.ru','adfox.ru',
    'rambler.ru/counter','counter.rambler.ru',
    'hotjar.com','segment.io','segment.com','mixpanel.com','fullstory.com',
    'mouseflow.com','smartlook.com','newrelic.com/nr-data','optimizely.com',
    'coinhive.com','coin-hive.com','jsecoin.com','crypto-loot.com','minero.cc',
    // OEM / mobile telemetry endpoints. Most adblock testers probe these.
    // Apple
    'iadsdk.apple.com','metrics.icloud.com','metrics.mzstatic.com',
    'api-adservices.apple.com','books-analytics-events.apple.com',
    'weather-analytics-events.apple.com','notes-analytics-events.apple.com',
    // Samsung
    'samsungads.com','smetrics.samsung.com','analytics-api.samsunghealthcn.com',
    // Xiaomi
    'data.mistat.xiaomi.com','data.mistat.india.xiaomi.com',
    'data.mistat.rus.xiaomi.com','tracking.rus.miui.com','api.ad.xiaomi.com',
    // Realme
    'iot-eu-logser.realme.com','iot-logser.realme.com',
    'bdapi-ads.realmemobile.com','bdapi-in-ads.realmemobile.com',
    // Oppo
    'adsfs.oppomobile.com','adx.ads.oppomobile.com','data.ads.oppomobile.com',
    'ck.ads.oppomobile.com',
    // Huawei
    'metrics.data.hicloud.com','metrics2.data.hicloud.com','grs.hicloud.com',
    'logservice.hicloud.com','logservice1.hicloud.com','logbak.hicloud.com',
    // TikTok / ByteDance
    'ads-api.tiktok.com','analytics.tiktok.com','ads-sg.tiktok.com',
    'analytics-sg.tiktok.com','business-api.tiktok.com','log.byteoversea.com',
    // Reddit / Pinterest tracking
    'events.reddit.com','events.redditmedia.com',
    'log.pinterest.com','trk.pinterest.com',
    // Unity
    'auction.unityads.unity3d.com','webview.unityads.unity3d.com',
    'config.unityads.unity3d.com','adserver.unityads.unity3d.com',
    // S3-hosted ad scripts
    'analyticsengine.s3.amazonaws.com','analytics.s3.amazonaws.com',
    'adtago.s3.amazonaws.com','advice-ads.s3.amazonaws.com',
    // Adcolony
    'ads30.adcolony.com','adc3-launch.adcolony.com',
    'events3alt.adcolony.com','wd.adcolony.com',
    // Yandex extras (the broad ad subdomains we previously missed)
    'adfstat.yandex.ru','adfox.yandex.ru','appmetrica.yandex.ru',
    'metrika.yandex.ru',
    // obfusgated.com tester additions (May 2026)
    // Display ad networks / SSPs / DSPs
    '2giga.link','a.lenovo.com','aan.amazon.com','ad.linksynergy.com',
    'adlog.vivo.com','ads-api.vivo.com','ads.huawei.com','ads.roku.com',
    'ads.tiktok.com','ads.tremorhub.com','ads.vizio.com','tremorhub.com',
    'apex.go.sonobi.com','cdn.kargo.com','cdn.teads.tv','d.applovin.com',
    'd.reddit.com','fw.adsafeprotected.com','pixel.adsafeprotected.com',
    'g.jwpsrv.com','init.supersonicads.com','outcome-ssp.supersonicads.com',
    'mssl.fwmrm.net','metrics.brightcove.com','ms.applovin.com',
    'rt.applovin.com','tvpixel.com','unityads.unity3d.com','us.info.lgsmartad.com',
    'info.lgsmartad.com','us.ibs.lgappstv.com','propellerclick.com',
    'static.media.net','statdynamic.com',
    // Affiliate / partner networks
    'api.impact.com','api.partnerstack.com','api.refersion.com',
    'api.viglink.com','cdn.viglink.com','redirect.viglink.com',
    'click.linksynergy.com','track.linksynergy.com',
    'shareasale-analytics.com','t.skimresources.com',
    // Analytics / telemetry / tracking pixels
    'analytics.adobe.io','bam.nr-data.net','sc-analytics.appspot.com',
    'sc-static.net','snap.licdn.com','px.srvcs.tumblr.com',
    'pippio.com','tapad.com','idsync.rlcdn.com','bidswitch.net',
    'capi.connatix.com','cd.connatix.com','insightexpressai.com',
    'ct.pinterest.com','bluekai.com',
    // Fingerprinting / fraud / device-id
    'api.fpjs.io','fingerprint.com','cdn.siftscience.com','cdn.dynamicyield.com',
    // Cookie / consent management (tester explicitly probes these)
    'cdn.cookielaw.org','consent.cookiebot.com','consentcdn.cookiebot.com',
    'consent.trustarc.com','geolocation.onetrust.com','sdk.privacy-center.org',
    'cdn.permutive.com',
    // Mobile SDK telemetry
    'app.adjust.com','api2.branch.io','firebase-settings.crashlytics.com',
    'api.fyber.com','api.vungle.com','prod.uidapi.com',
    // OEM telemetry (extra subdomains)
    'sdkconfig.ad.xiaomi.com','sdkconfig.ad.intl.xiaomi.com','tracking.miui.com',
    'nmetrics.samsung.com','xp.apple.com',
    'device-metrics-us.amazon.com','device-metrics-us-2.amazon.com',
    // Microsoft telemetry
    'telemetry.microsoft.com','vortex.data.microsoft.com',
    'watson.telemetry.microsoft.com','settings-win.data.microsoft.com',
    // Email / drift
    'js.driftt.com','trackcmp.net',
    // Misc cryptominers / popunders
    'crypto-loot.org',
    // obfusgated round 2: remaining adtech / SSPs / DSPs
    'ad.gt','ads.snapchat.com','snapchat.com','d.adroll.com','adroll.com',
    'contextweb.com','id5-sync.com','ironsource.mobi','novosoft.us.com',
    'partnerstack.com','s.innovid.com','innovid.com','ssl.p.jwpcdn.com',
    'sync.kargo.com','static.ads-twitter.com','ads-twitter.com',
    // Analytics / SDK telemetry
    'app-measurement.com','cdn.heapanalytics.com','heapanalytics.com',
    'sdk.us.heap-api.com','heap-api.com','control.kochava.com','kochava.com',
    'mon.byteoversea.com','go.skimresources.com',
    // Microsoft telemetry extra
    'vortex-win.data.microsoft.com',
    // obfusgated round 3: ad networks / SSPs / DSPs / cryptominers
    'ads.microsoft.com','bingads.microsoft.com',
    'appsflyer.com','bnc.lt','c.adsco.re','www.adscore.com','adscore.com',
    'crwdcntrl.net','is.com','munchkin.marketo.net','onetag-sys.com',
    's.skimresources.com','skimresources.com','shareasale.com',
    'spotxchange.com','sync.mathtag.com','mathtag.com','wzrkt.com',
    // Cryptominers
    'www.coinimp.com','coinimp.com',
    // Analytics
    'api.amplitude.com','amplitude.com',
    // obfusgated round 4: leftovers from "Available" list
    'liftoff.io','indexexchange.com','cdn.indexexchange.com',
    'smartyads.com','gumgum.com','c.gumgum.com',
    'teads.tv','a.teads.tv','cdn.teads.tv',
    'pangleglobal.com','doubleverify.com','cdn.doubleverify.com',
    'chartboost.com','live.chartboost.com',
    'quantcast.com','singular.net','clevertap-prod.com',
    'greatis.com','open.oneplus.net','ngfts.lge.com',
    'smartclip.net','smartclip.com',
    'privacy-mgmt.com','cdn.privacy-mgmt.com',
    'usercentrics.eu','app.usercentrics.eu',
    'tkqlhce.com','www.tkqlhce.com',
    'track.hubspot.com',
    'mads-eu.amazon.com',
    'pixel.quora.com',
    // adblocktester.pages.dev round 5
    'c.bing.com','udc.yahoo.com',
    'lijit.com','vap.lijit.com','gslbeacon.lijit.com','ce.lijit.com',
    'sstats.adobe.com','plausible.io',
    'mon.tiktokv.com','tiktokv.com',
    'analytics.pinterest.com','alb.reddit.com','q.quora.com',
    'app.adjust.world','adjust.world',
    'cdn-settings.appsflyersdk.com','appsflyersdk.com',
    'cdn.branch.io',
    'inner-active.mobi','cdn2.inner-active.mobi','sdk-events.inner-active.mobi',
    'rayjump.com','net.rayjump.com','setting.rayjump.com','detect.rayjump.com',
    'sentry.io','ingest.sentry.io',
    'browser-intake-datadoghq.com','rum.browser-intake-datadoghq.com',
    'browser-intake-us5-datadoghq.com',
    'rollbar.com','api.rollbar.com','raygun.io','api.raygun.io',
    'webgains.com','track.webgains.com','prf.hn',
    'tradedoubler.com','imp.tradedoubler.com','clk.tradedoubler.com','t.tradedoubler.com',
    'samsungacr.com','log-config.samsungacr.com',
    'inmobicdn.net','i.l.inmobicdn.net',
    // round 6: getblockify.com tester leftovers (93% → 100%)
    // Ad networks / SSPs
    'stackadapt.com','htlbid.com','advertising.yahoo.com',
    'advertising-api-eu.amazon.com','fls-na.amazon.com',
    // Product analytics
    'cloudflareinsights.com','static.cloudflareinsights.com',
    'posthog.com','app.posthog.com','eu.posthog.com','us.i.posthog.com',
    'rudderstack.com','cdn.rudderlabs.com',
    'snowplowanalytics.com',
    // Social
    'widgets.pinterest.com','qevents.quora.com',
    // OEM
    'advertising.apple.com','browser.events.data.msn.com',
    // Consent
    'osano.com','cmp.osano.com',
    // Affiliate
    'pepperjamnetwork.com','t.pepperjamnetwork.com',
    'redirectingat.com','go.redirectingat.com',
    'refersion.com',
    // A/B testing & feature flags (telemetry only)
    'dynamicyield.com','st.dynamicyield.com',
    'launchdarkly.com','events.launchdarkly.com','clientstream.launchdarkly.com',
    // Email/push trackers (only specific tracker subdomains, NOT root mailchimp.com)
    'click.mailchimp.com',
    'onesignal.com','cdn.onesignal.com','api.onesignal.com',
    'klaviyo.com','static.klaviyo.com','a.klaviyo.com',
    // NOTE: intercom.io НЕ блокируем — это live-чат поддержки на сайтах,
    // его блок ломает реальный функционал общения с владельцами сайта.
    // Video ad servers
    'fwmrm.net','fwmmm.net','prd.jwpltx.com','jwpltx.com',
    // round 7: getblockify Mobile/Audio/Programmatic leftovers
    // AdMob (Google mobile ads — НЕ блочим корневой google, только admob)
    'admob.com','e.admob.com','admob-cn.com',
    // Spotify Ads (НЕ блочим spotify.com — это музыка, только ad-субдомены)
    'ads-fa.spotify.com','audio-ad-segments.spotify.com',
    'audio-fa.scdn.co','adeventtracker.spotify.com',
    'pubsub.spotify.com','spclient.wg.spotify.com/ads',
    // Triton Digital (audio ad delivery)
    'tritondigital.com','cmod.tritondigital.com','listen.tritondigital.com',
    'np.tritondigital.com','playerservices.live.streamtheworld.com/ondemand/ars',
    'cdn-tritondigital-com.akamaized.net',
    // Nativo (programmatic native ads)
    'nativo.com','s.ntv.io','b.nativo.net','postrelease.com',
    // round 9: paileactivist/d3ward fork tester leftovers
    'affiliationjs.s3.amazonaws.com',
    'fastclick.com','fastclick.net','media.fastclick.net',
    'amazonaax.com','amazonclix.com',
    'appmetrica.yandex.com','yandexadexchange.net','analytics.mobile.yandex.net',
    'adsdk.yandex.ru',
    'data.mistat.intl.xiaomi.com','tracking.intl.miui.com','tracking.india.miui.com',
    'metrics1.data.hicloud.com','metrics5.data.hicloud.com','metrics-dra.dt.hicloud.com',
    'business.samsungusa.com',
    'securemetrics.apple.com','supportmetrics.apple.com',
    // Baidu — only ad/tracking subdomains, NOT baidu.com search
    'eclick.baidu.com','pos.baidu.com','hm.baidu.com','cpro.baidu.com',
    // Naver/Daum — ad subdomains only
    'wcs.naver.net','display.ad.daum.net','track.tiara.daum.net',
    // Tencent/Alibaba — ad/tracking subdomains only
    'acjs.aliyun.com','pingjs.qq.com','e.qq.com',
    // Misc
    'vk-ads.com','cookiepro.com','cookie-cdn.cookiepro.com',
    // YouTube/Google tracking pixels (per user request — block YT trackers too)
    // NOTE: these are only telemetry/redirect endpoints, NOT video playback.
  ];

  // Same pattern but priority 200, used for ad/tracking subdomains that
  // live under a hostname we explicitly allow in `safeDomains` (priority
  // 100). Without the higher priority the allow rule wins and the
  // subdomain leaks through.
  const broadHigh = [
    'ads.youtube.com',
    'pagead2.googlesyndication.com','afs.googlesyndication.com',
    'pagead2.googleadservices.com','adservice.google.com',
    'analytics.google.com','click.googleanalytics.com',
    'pixel.facebook.com','an.facebook.com',
    'analytics.yahoo.com','geo.yahoo.com','udcm.yahoo.com',
    'analytics.query.yahoo.com','partnerads.ysm.yahoo.com',
    'log.fc.yahoo.com','gemini.yahoo.com','adtech.yahooinc.com',
    'partnerads-test.ysm.yahoo.net','www.adtech.yahooinc.com',
    'analytics.pointdrive.linkedin.com','ads-api.twitter.com',
    // obfusgated.com tester additions: subdomains under safeDomains
    'i.instagram.com','tr.facebook.com','www.facebook.com',
    'ads-api.x.com',
    // YouTube/Google tracking subdomains under safeDomains (user opted in)
    's.youtube.com','redirector.googlevideo.com','youtubei.googleapis.com',
    'play.google.com',
    // X/Twitter ad endpoints
    'ads.x.com',
    // obfusgated round 4: subdomains of safeDomains that bleed through
    'tagmanager.google.com','imasdk.googleapis.com','dai.google.com',
    'analytics.twitter.com','ads.vk.com','ad.mail.ru','top-fwz1.mail.ru',
    // Facebook/Instagram graph endpoints (not in safe but broad rule unreliable)
    'graph.facebook.com','graph.instagram.com',
    // Hosts where broad priority 1 rule didn't actually block in tests —
    // promote to priority 200 so safeDomains/EasyList allow rules can't win.
    'applovin.com','vungle.com',
    'siftscience.com','permutive.com','thetradedesk.com',
    'rlcdn.com','api.rlcdn.com',
    'vid.connatix.com','impact.com','pixel.quora.com',
    // round 5: more mail.ru subdomain
    'rs.mail.ru',
    // round 6: subdomains of safeDomains that bleed through on getblockify
    'analytics.x.com',
    'fundingchoicesmessages.google.com',
    // round 8: AdMob — promote to high priority so EasyList allow-rules don't win
    'admob.com','www.admob.com','apps.admob.com','app.admob.com','e.admob.com',
    'googleads4.g.doubleclick.net','mediavisor.doubleclick.net',
    'admob.google.com','admob-cn.com',
    // round 9: paileactivist tester — ad subdomains under safeDomains
    'ads.google.com','advertising.twitter.com','ads.reddit.com',
  ];
  for (const d of broad) {
    rules.push({
      id: id++, priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: '||' + d + (d.includes('/') ? '' : '^'),
        resourceTypes: ALL_RESOURCE_TYPES.filter(t => t !== 'main_frame'),
        isUrlFilterCaseSensitive: false,
      },
    });
  }

  // Generic banner / ad asset path patterns. Catch e.g.
  // adblock-tester.com/banners/pr_advertising_ads_banner.png that EasyList
  // misses because the host isn't in any block list.
  const pathPatterns = [
    '_ads_banner.', '/ads_banner.', 'pr_advertising_', '/banners/ad',
    '/ad_banner.', 'advertising_banner', '/advert/banner',
    // PropellerAds / OnClickA known endpoint paths. Their hostnames rotate
    // (random gibberish .com), but these script names are stable.
    '/ojo.js', '/apu.php', '/asnd.php', '/pfe/current/',
    // Generic ad-script names that adblock testers (and many ad networks)
    // serve from arbitrary hosts.
    '/ads.js', '/pagead.js', '/adsense.js', '/advert.js',
    '/widget/ads.js', '/js/ads.js',
    '/advertisement.js', '/analytics.js',
    // Yandex ad/metrika paths (don't block yandex.ru host wholesale)
    'yandex.ru/adv/', 'yandex.ru/an/', 'yandex.ru/ads/',
    // VK tracker pixel paths (keep vk.com itself working)
    'vk.com/rtrg', 'vk.com/js/api/openapi',
  ];
  for (const p of pathPatterns) {
    rules.push({
      id: id++, priority: 1,
      action: { type: 'block' },
      condition: {
        urlFilter: p,
        resourceTypes: ['image', 'script', 'object', 'media', 'xmlhttprequest', 'sub_frame'],
        isUrlFilterCaseSensitive: false,
      },
    });
  }

  // Path patterns that need to override safeDomains (priority 200).
  // E.g. vk.com/rtrg — vk.com is allow-listed at priority 100, so the
  // priority-1 path rule above never wins for that host.
  const highPathPatterns = [
    'vk.com/rtrg', 'vk.com/js/api/openapi',
  ];
  for (const p of highPathPatterns) {
    rules.push({
      id: id++, priority: 200,
      action: { type: 'block' },
      condition: {
        urlFilter: p,
        resourceTypes: ['image', 'script', 'object', 'media', 'xmlhttprequest', 'sub_frame'],
        isUrlFilterCaseSensitive: false,
      },
    });
  }

  // High-priority block rules that override safeDomains allow rules
  // (priority 100). Apply ALL_RESOURCE_TYPES so XHR/fetch/script all get hit.
  for (const d of broadHigh) {
    rules.push({
      id: id++, priority: 200,
      action: { type: 'block' },
      condition: {
        urlFilter: '||' + d + '^',
        resourceTypes: ALL_RESOURCE_TYPES.filter(t => t !== 'main_frame'),
        isUrlFilterCaseSensitive: false,
      },
    });
  }

  // Hard allow-list for sites we never want to interfere with. priority 100
  // beats every list rule, so even if EasyList accidentally matches a CDN
  // hostname here, our rule wins.
  const safeDomains = [
    'youtube.com', 'youtube-nocookie.com', 'youtubekids.com', 'youtu.be',
    'ytimg.com', 'googlevideo.com', 'ggpht.com',
    'telegram.org', 't.me', 'web.telegram.org',
    'github.com', 'githubusercontent.com', 'githubcopilot.com',
    'google.com', 'gstatic.com', 'googleapis.com', 'googleusercontent.com',
    'gmail.com', 'mail.google.com', 'drive.google.com',
    'docs.google.com', 'sheets.google.com', 'slides.google.com',
    'meet.google.com', 'calendar.google.com', 'photos.google.com',
    'maps.google.com', 'translate.google.com',
    'twitter.com', 'x.com', 'twimg.com',
    'vk.com', 'vk.ru', 'userapi.com', 'vkuser.net',
    'ok.ru', 'mycdn.me',
    'mail.ru', 'cloud.mail.ru',
    'discord.com', 'discordapp.com', 'discordapp.net',
    'slack.com', 'figma.com', 'notion.so', 'linear.app',
    'chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com',
    'claude.ai', 'anthropic.com',
    'gemini.google.com', 'perplexity.ai', 'deepseek.com',
    'whatsapp.com', 'whatsapp.net',
  ];
  for (const d of safeDomains) {
    rules.push({
      id: id++, priority: 100,
      action: { type: 'allow' },
      condition: {
        urlFilter: '||' + d + '^',
        resourceTypes: ALL_RESOURCE_TYPES,
        isUrlFilterCaseSensitive: false,
      },
    });
  }
  return rules;
}

function buildPopups(idBase) {
  let id = idBase;
  const rules = [];
  for (const d of POPUP_DOMAINS) {
    rules.push({
      id: id++, priority: 2,
      action: { type: 'block' },
      condition: {
        urlFilter: '||' + d + '^',
        resourceTypes: ['main_frame','sub_frame','script','xmlhttprequest','image'],
        isUrlFilterCaseSensitive: false,
      },
    });
  }
  return rules;
}

(async () => {
  ensureDir(OUT_RULES);
  const allCosmetic = [];
  let totalDnr = 0;

  for (const list of LISTS) {
    let text;
    try { text = await getList(list); }
    catch (e) { log(`SKIP ${list.id}: ${e.message}`); fs.writeFileSync(path.join(OUT_RULES, list.id + '.json'), '[]'); continue; }
    const { dnr, cosmetic } = processList(list, text, 1);
    allCosmetic.push(...cosmetic);
    fs.writeFileSync(path.join(OUT_RULES, list.id + '.json'), JSON.stringify(dnr));
    totalDnr += dnr.length;
    log(`${list.id}: ${dnr.length} network rules, ${cosmetic.length} cosmetic (budget ${list.budget})`);
  }

  const builtin = buildBuiltin(1);
  fs.writeFileSync(path.join(OUT_RULES, 'builtin.json'), JSON.stringify(builtin));
  log(`builtin: ${builtin.length} rules`);

  const popups = buildPopups(1);
  fs.writeFileSync(path.join(OUT_RULES, 'popups.json'), JSON.stringify(popups));
  log(`popups: ${popups.length} rules`);

  const cosmeticPacked = packCosmetic(allCosmetic);
  fs.writeFileSync(path.join(OUT_RULES, 'cosmetic.json'), JSON.stringify(cosmeticPacked));
  log(`cosmetic: ${cosmeticPacked.generic.length} generic + ${Object.keys(cosmeticPacked.domains).length} domains`);

  const grandTotal = totalDnr + builtin.length + popups.length;
  log(`done. total network rules: ${grandTotal}`);
  if (grandTotal > 30000) log(`WARN: total ${grandTotal} > 30000 — Chrome may refuse to enable all rulesets.`);
})().catch(err => { console.error(err); process.exit(1); });
