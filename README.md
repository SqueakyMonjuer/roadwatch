# RoadWatch

An iPhone app for Queensland, NSW and Victoria. It warns you about speed, red light, mobile, phone/seatbelt and average-speed cameras, and gives voice turn-by-turn directions. It keeps working with no signal.

It runs two ways. Both use the same code:
- **Website / Home Screen app** (Safari). Warns only while it is on screen.
- **iOS app through AltStore.** Keeps warning and speaking directions with the screen off or while you use another app.

- **Every official camera list** from the three state governments, matched to the map:
  - Fixed cameras are shown as exact points.
  - Mobile, trailer and phone-camera sites only list a road and suburb, so the whole road inside that suburb lights up.
  - About 30 listed sites name only a suburb, or a road that is not on the map. These show as a ring around the suburb, and you get one quiet notice when you drive into it.
- **OpenStreetMap camera positions** make the official points exact and add about 700 cameras the lists miss.
- **Live incidents** from QLDTraffic, Live Traffic NSW and VicTraffic.
- **Traffic cameras** (🎥, the live road pictures) from QLDTraffic and Live Traffic NSW. Tap one to see the current picture. The positions stay on the phone for offline use. These cameras do not fine anyone.
- **Driver reports** (police, mobile camera, crash, hazard…) shared between everyone who uses your copy.
- **Offline per state:** map, directions and search. You choose which states to keep on the phone (about 0.6–0.9 GB each).
- **Directions obey banned turns.** OpenStreetMap turn restrictions ("no right turn", "only straight on", also over several roads) are built into the offline routing graph. Routes also prefer left turns over right turns and avoid U-turns.
- **Spoken warnings and directions** use the iPhone's built-in voices, so they work offline. A sound plays when you're over the limit; limits come from OpenStreetMap.
- **Before each trip** (unless one ran in the last hour, or you're offline) it checks every source. If an official list changed, it rebuilds the data automatically.
- **One-tap handoff** to Google Maps, Waze or Apple Maps.

## How it fits together

```
 GitHub (free)                                   Cloudflare Worker (free)
 ├─ "Camera data + app" workflow, every 6 h      ├─ /sync       pre-trip check of all sources,
 │    official lists → OSM matching → JSON        │              starts a GitHub rebuild if one changed
 │    publishes the app + data to GitHub Pages    ├─ /incidents  QLDTraffic + Live Traffic NSW + VicTraffic
 ├─ "Offline packs" workflow, monthly            ├─ /webcams    traffic camera positions + pictures
 │    map tiles + routing graph + search index    ├─ /reports    shared driver reports (D1 database)
 │    per state → GitHub Release                  └─ /pack/...   pack downloads (adds CORS + resume)
 └─ "iOS app (AltStore)" workflow
      unsigned RoadWatch.ipa → GitHub Release + altstore.json on Pages

 iPhone: everything is stored on the phone.
   Website / Home Screen app  or  RoadWatch iOS app (same web app inside, plus a background engine)
```

## Setup (about 30 minutes, all free)

### 1. GitHub
1. Create a **public** repository, for example `roadwatch`, and upload this folder (or ask Claude to push it).
2. **Settings → Actions → General → Workflow permissions:** choose *Read and write permissions*.
3. **Actions tab → "Offline packs" → Run workflow.** This takes 30–60 minutes and builds the map, directions and search packs. When it finishes it starts **"Camera data + app"**, which publishes the site.
4. **Settings → Pages:** Source *Deploy from a branch*, branch **gh-pages**, folder `/ (root)`. Your app will be at `https://<you>.github.io/roadwatch/`.

### 2. Cloudflare Worker
You need Node.js 18 or newer on a computer.
```bash
cd worker
npm install
npx wrangler login
npx wrangler d1 create roadwatch        # copy the database_id it prints into wrangler.toml
# edit wrangler.toml: GITHUB_REPO, PAGES_URL, ALLOW_ORIGIN
npm run db:init
npx wrangler deploy                      # prints https://roadwatch.<you>.workers.dev
```
Secrets are optional, but each one adds a feature. Set each with `npx wrangler secret put NAME`:

| Secret | What it adds | Where to get it |
|---|---|---|
| `GH_TOKEN` | Rebuilds start as soon as a source changes (otherwise every 6 h) | GitHub → Settings → Developer settings → Fine-grained token, this repo only, *Contents: Read and write* |
| `NSW_API_KEY` | Live Traffic NSW incidents and NSW traffic cameras | Register at https://opendata.transport.nsw.gov.au → log in → *My account → Applications → Add application* → copy the API key. The Live Traffic Hazards and Live Traffic Cameras APIs are open to every key. |
| `VIC_API_KEY` | VicTraffic incidents | Create an account at https://opendata-signup.transport.vic.gov.au/ (needs an email address and an authenticator app). Then log in at https://opendata.transport.vic.gov.au → *My Account → Profile → API tokens* and copy the key. It is made for you automatically and works for every API on the portal. (The old Data Exchange Platform closed on 30 September 2025; its keys no longer work.) |
| `QLD_API_KEY` | Reliable QLDTraffic incidents and QLD traffic cameras. The shared public key in the QLDTraffic spec is over its quota most of the time. | Email **qldtraffic@tmr.qld.gov.au** with your organisation name (your own name is fine), contact person, email address and application name ("RoadWatch, personal"). |
| `SALT` | Anonymises reporters' IP addresses | Any random text |

Then put the Worker address in `app/js/config.js` (`WORKER_URL`) and commit. You can also type it in the app under **Menu → Settings**.

### 3. iPhone
1. Open your Pages address in **Safari**, tap **Share → Add to Home Screen**, and open RoadWatch from the new icon. As a Home Screen app, iOS keeps its downloaded files.
2. Tap **Start** and allow location.
3. **Menu → Offline packs → Get** for each state you want offline. Do this on Wi-Fi.
4. Put the phone in a cradle. Plan a trip with **Where to?**, or just drive: warnings work without a route.

Try it at home: plan a route, then **Menu → Test drive** plays the trip with all warnings.

### 4. iOS app with AltStore (keeps working in the background)
The **"iOS app (AltStore)"** workflow builds the app on a free GitHub Mac runner. It runs by itself when `ios/` or `app/js/` changes; you can also start it from the Actions tab. It publishes `RoadWatch.ipa` as a release and an AltStore source on your Pages site.
1. Install AltStore (or SideStore) on the iPhone as usual.
2. In AltStore: **Sources → +** → `https://<you>.github.io/roadwatch/altstore.json` → install RoadWatch. Or download `RoadWatch.ipa` from the newest `ios-v…` release and open it with AltStore.
3. Open RoadWatch. It loads your Pages site once and then works offline. Allow location and notifications. Get the offline packs as in step 3 (keep the app open while they download).
4. **Menu → Settings → Keep warning in the background** is on by default. With it on, you can lock the phone or switch to Google Maps / Waze / music. RoadWatch keeps speaking camera warnings and directions, music ducks while it speaks, and safety warnings also appear on the lock screen. iOS shows a blue location pill while this runs.

What runs in the background: camera warnings (all types, including incidents and reports fetched before you left the app) and spoken directions for the current route. Rerouting and the speed-limit sound need the app on screen. If you leave the route while the app is behind, it tells you to open RoadWatch.

Free Apple IDs: AltStore must refresh the app every 7 days. It does this by itself when the phone and the AltServer computer are on the same Wi-Fi.

The first CI build has not been run yet. If Xcode reports an error, the log in the Actions tab shows it; send it to Claude to fix.

## Sources and how often they update

| State | Source | How it's read |
|---|---|---|
| QLD | qld.gov.au fixed / red light / point-to-point list | Web page table |
| QLD | Open Data Portal: mobile + trailer sites (last refreshed 2019–2022) | CKAN API |
| QLD | TMR RTI release 5795 (2025): full site register, 4,100+ sites | PDF. Set `RW_QLD_RTI_URL` when a newer release appears |
| NSW | TfNSW Open Data: fixed + red-light cameras with GPS, mobile list | CKAN API |
| NSW | transport.nsw.gov.au current PDF lists (fixed, school-zone fixed, red-light, mobile, average speed) | **Manual**, see below |
| VIC | vic.gov.au approved mobile camera locations (monthly) | Newest .xlsx link on the page |
| VIC | vic.gov.au phone + seatbelt camera locations (monthly) | Newest .xlsx link |
| VIC | DataVic fixed camera locations | CKAN API |
| VIC | Average speed: Victoria publishes no section ends, only that the Hume Freeway and Peninsula Link fixed cameras also enforce average speed. The zone runs from the first official camera site on that road to the last (marked approximate). | Derived from the fixed list |
| All | OpenStreetMap camera nodes and average-speed zones | Geofabrik extract (weekly) |

On the full data, every listed site is placed except one: QLD 4,409 of 4,409, NSW 3,597 of 3,597, VIC 2,768 of 2,769. About 120 positions are approximate (flagged in the app), and 30 are known only to their suburb (shown as a ring). The one site not placed is "Murray Valley Highway, Pederick" (VIC). No place called Pederick could be found on that highway, so it is not guessed. Unplaced sites are listed in `data/missing-<STATE>.json` and under **Menu → Data and sources** in the app.

### Fixing a position yourself
`pipeline/overrides.json` corrects sites that the matcher gets wrong or cannot find. Each entry is keyed by the record id or the exact label shown in the app. It can give exact points (`pts`), a road stretch (`lines`), a `near` point plus `radius` to search around, or a corrected `road` / `places`. The file has examples and help text. Commit it and the next build uses it.

### Manual files (NSW)
transport.nsw.gov.au blocks automated downloads, and the pipeline respects that. Without these files, NSW uses the open-data lists (2021–22). For the current lists:
1. In a browser, download the latest *fixed speed cameras*, *fixed speed cameras – school zones*, *red-light speed cameras*, *average speed cameras* and *mobile speed camera locations* PDFs from transport.nsw.gov.au (Road safety → Speeding → Enforcement cameras). Keep the file names; the pipeline finds each list by name (`crs_fixed_speed_cameras…`, `…school zones…`, `crs_red_light_speed_cameras…`, `crs_average_speed_cameras…`, `crs_mobile_speed_cameras…`). Delete the older file of the same kind.
2. In GitHub, open the `manual/` folder → **Add file → Upload files** → commit. The next build uses them; newest file wins. Do this when NSW updates the lists, a few times a year.

The same folder also works for any other source that starts failing.

## Limits worth knowing
- **The website / Home Screen app stops** when the screen locks or you switch apps, because iOS pauses web apps. Use the AltStore app if you need warnings in the background.
- **Google Maps and Waze** don't publish their camera or police data, and scraping Waze breaks its terms. That's why shared driver reports stand in for it.
- **Phone and seatbelt camera locations** are published only by Victoria. In QLD and NSW they come only from OpenStreetMap and driver reports.
- **Directions:**
  - Turn restrictions are as good as OpenStreetMap's. A test of 120 random Victorian routes found no banned turns (and 40 when the restrictions were switched off). Time-limited bans ("no right turn 7–9 am") are treated as always on.
  - Offline routing works within one downloaded state. Cross-border trips use online routing (OSRM) when there's signal. OSRM's demo server also follows OSM turn restrictions.
- **Traffic cameras:** Victoria does not publish its traffic camera feed, so there are none for VIC.
- **Speed limits** show only where OpenStreetMap has them.
- Lists go out of date, and mobile cameras move. Drive to the limit everywhere.
- **The law:** camera-location apps are legal in all three states, but radar detectors are not. Full licence holders may use a phone for navigation only in a fixed cradle. Learner and P1 drivers (and P2 in some states) may not use a phone at all. Check your state's rules.

## Development
```bash
pip install -r pipeline/requirements.txt
cd pipeline
python run.py osm VIC       # download OSM and build the index for one state
python run.py cameras VIC   # fetch sources, match, write site/data
python run.py packs VIC     # graph, search index, tiles

node test/route.test.mjs build/packs/graph-QLD.bin     # routing check
node test/restrictions.test.mjs build/packs/graph-VIC.bin 120   # no banned turns in random routes (OFF=1 to compare)
npx esbuild app/js/engine.js --bundle --format=iife --outfile=/tmp/engine.js
node test/engine.test.mjs /tmp/engine.js site/data/cameras-QLD.json build/packs/graph-QLD.bin   # iOS background engine
python test/native.py                                  # the web app with a fake iOS bridge
python test/e2e.py                                     # full app in headless Chrome (needs test data)
cd worker && npx wrangler dev & node test/worker.test.mjs
```
App code is plain ES modules in `app/`, with no build step. The iOS app (`ios/`, Swift, built with XcodeGen) shows the same web app and runs `app/js/engine.js` in JavaScriptCore while the web view sleeps. `tools/gen-sw.mjs` refreshes the offline file list (the workflow runs it).

Data licences: © State of Queensland (CC BY 4.0), © Transport for NSW (CC BY 4.0), © State of Victoria (CC BY 4.0), © OpenStreetMap contributors (ODbL), map tiles © Protomaps.
