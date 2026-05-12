# Quiet Shield

Chrome (Manifest V3) extension that blocks ads, trackers, cookie banners, anti-adblock scripts, cryptominers and YouTube ads — without breaking the sites you actually use.

- **~26 000 network rules** generated from EasyList, EasyPrivacy, AdGuard Base, uBlock filters, Peter Lowe's list, NoCoin and a curated built-in list.
- **Cosmetic filtering** with ~27k generic and ~20k domain-scoped selectors injected at `document_start`.
- **Anti-anti-adblock** content script that defuses common detection scripts.
- **YouTube ad bypass** in the page world.
- **Safelist** for sites whose functionality depends on first-party scripts (YouTube, Google services, Discord, Telegram, GitHub, OpenAI/Anthropic, VK, etc.) — see `safeDomains` in `build.js`.
- **Live-chat widgets are intentionally NOT blocked** (Intercom, Drift, Zendesk Chat…) — they are functionality, not advertising.

## Verified against ad-block testers

We routinely score **100% (or A+)** on every public ad-block tester we could find:

| Tester | Result |
| --- | --- |
| [adblock-tester.com](https://adblock-tester.com/) | 100 / 100 |
| [adblocktester.pages.dev](https://adblocktester.pages.dev/) | 382 / 382 |
| [obfusgated.com / ad-block-test](https://obfusgated.com/ru/tools/ad-block-test) | 357 / 358 |
| [adblock.turtlecute.org](https://adblock.turtlecute.org/) | ~100% |
| [superadblocktest.com](https://superadblocktest.com/) | 99% |
| [getblockify.com / adblock-test](https://getblockify.com/adblock-test) | A+ (97%+) |
| [paileactivist.github.io / toolz / adblock](https://paileactivist.github.io/toolz/adblock.html) | 100% |
| [canyoublockit.com](https://canyoublockit.com/extreme-test/) | 100 / 100 |

## Install (load unpacked)

```powershell
git clone https://github.com/setmpp/quiet-shield.git
cd quiet-shield
npm install            # only `playwright` (optional, used for cosmetic harvesting)
node build.js          # downloads filter lists into .cache/, writes src/rules/*.json
.\install.ps1          # creates a desktop shortcut "Chrome + Quiet Shield"
```

Then close all Chrome windows and double-click the shortcut. Chrome will start with the extension loaded as unpacked from `src/`.

Manual alternative:

1. `node build.js`
2. Open `chrome://extensions`, enable **Developer mode**.
3. **Load unpacked** → select the `src/` folder.

To refresh filter lists later:

```powershell
node build.js --force  # bypass .cache and re-download
```

Restart Chrome (or click the reload icon on the extension card) to apply.

## Project layout

```
build.js                pure-Node ABP -> DNR converter, no deps
install.ps1             desktop-shortcut helper (Windows)
src/
  manifest.json         MV3 manifest
  background.js         service worker
  content/
    cosmetic.js         element-hider, ISOLATED world
    antidetect.js       anti-adblock-detect, MAIN world
    youtube.js          YouTube ad skipper, MAIN world
  popup/                toolbar popup UI
  options/              options page
  rules/                generated DNR rulesets (gitignored)
  icons/
```

## Architecture notes

- Three-tier rule priority:
  - **1** — broad allow (default block list).
  - **100** — `allow` for `safeDomains[]` (functional first-party services).
  - **200** — `block` for `broadHigh[]` (overrides any upstream allow rule).
- All rule arrays use `ALL_RESOURCE_TYPES.filter(t => t !== 'main_frame')` so the user can always navigate to a site even if its host is on a block list.
- Cosmetic injection runs in `ISOLATED` world; honeypot bait elements are checked to detect anti-adblock scripts.

## Contributing

The `safeDomains` and `broadHigh` arrays in `build.js` are the main knobs. Any time a site breaks because of over-blocking, add the host to `safeDomains`. Any time a tracker survives an upstream allow rule, add it to `broadHigh`.

## License

[MIT](LICENSE).
