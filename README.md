# adsb-monitor + SkyAware card

**A dashboard for your PiAware / ADS-B receiver, with phone alerts and coverage history: in Home Assistant, or on
its own in any browser.**

Two pieces that work together:

- **`skyaware-card`**: a Home Assistant Lovelace card with eight tabs. A live map with range rings and altitude-coloured
  trails, a sortable aircraft list, a flight page (route, progress, estimated arrival, photo, live data), a
  **cockpit view** (the selected aircraft's view over Google's photorealistic 3D world, banking with the aircraft;
  optional, needs a free Cesium ion token), a coverage polar chart, alert settings, and your original SkyAware page.
- **`adsb-monitor`**: a small always-on Node service (no dependencies) that watches your receiver 24/7. It records
  coverage, sends alerts to your phone (through Home Assistant and/or [ntfy](https://ntfy.sh)), proxies SkyAware with
  CORS so the card also works away from home over a VPN, and **serves the same dashboard by itself**: no Home
  Assistant needed (see [Without Home Assistant](#without-home-assistant)).

> [!IMPORTANT]
> **The card alone** (installable from HACS) gives you the Map, Aircraft, Flight and SkyAware tabs, straight from
> your PiAware. **Coverage history, phone alerts, the PiAware status lights and access away from home** need
> **adsb-monitor**, a small background service you run yourself. It needs Node.js 22+ on any always-on Linux machine
> on your network (the PiAware Pi itself works), kept running with pm2 or systemd. HACS can't install it for you;
> see [Install → 1. The monitor](#1-the-monitor).

![Map tab: live aircraft with range rings, altitude-coloured trails and a selected flight](docs/map.png)

![Satellite view: a departure climbing out of Halifax for Ottawa, with the Swissair 111 landmark off the coast](docs/satellite.png)

![Cockpit tab: Delta 113, Rome to Boston, an A330-300 at 36,000 ft coming in over the Nova Scotia coast on Google's photorealistic 3D tiles, with JetBlue 2260 ahead and the HUD's heading tape, ground speed and altitude](docs/cockpit.jpg)

![Follow view, Side angle: WestJet 43, Dublin to Halifax on a 737 MAX 8, descending through 4,950 ft over Nova Scotia, drawn with Flightradar24's 737-800 model](docs/follow.jpg)

![Follow view from above: Porter 205, an Embraer E195-E2 (C-GKXK), over the lakes and woods of Nova Scotia, drawn with Flightradar24's E190 model](docs/follow-porter.jpg)

![HUD on final: Air Canada Rouge 2064, an A319 from Toronto, 4 nm out on runway 32 at Halifax Stanfield, with the flight path vector on the threshold, ILS-style glideslope and localizer diamonds (130 ft high, 0.14 nm right), speed and altitude tapes, the autopilot's selected altitude, baro setting and vertical speed](docs/hud.jpg)

![Listen panel on the Map tab: live airband from a Pi-SDR receiver, scanning Approach, Tower, Ground, Terminal and ATIS, with Halifax Approach on 119.2 lit and playing, and the squelch at 10 dB with its open light](docs/listen.jpg)

| Map filter | Jump to aircraft (from the list's 📍) |
|---|---|
| ![Map filter: chosen classes and airlines only, with counts and logos](docs/map-filter.png) | ![The map centred and zoomed on an aircraft picked from the Aircraft list](docs/locate.png) |

| Flight status | Light theme |
|---|---|
| ![Flight tab: route, progress, estimated arrival and live data](docs/flight.png) | ![Map tab in Home Assistant's light theme](docs/map-light.png) |

| Coverage | Aircraft | Alerts |
|---|---|---|
| ![Coverage tab: polar range chart by altitude band](docs/coverage.png) | ![Aircraft tab: sortable list with routes and types](docs/aircraft.png) | ![Alerts tab: what to alert on, flights to watch, recent alerts](docs/alerts.png) |

## Three ways to use it
| | In Home Assistant | As a Home Assistant add-on | On its own |
|---|---|---|---|
| **For** | any HA install | **HA OS** (or Supervised): everything on the HA box | anyone, no HA needed |
| **Open it** | a dashboard view with the `custom:skyaware-card` card | **Planes** in HA's sidebar (and the card, if you like) | **`http://<monitor>:7100/`** in any browser, or *Add to Home screen* on a phone |
| **Install** | the card from HACS (or by hand) + the monitor | add [`jchisholm59/ha-addons`](https://github.com/jchisholm59/ha-addons) to the Add-on Store, install **ADS-B Monitor** | the monitor: `git clone` + **`./install.sh`** (Node.js 22+, no dependencies) |
| **Settings** | the monitor's `.env` | the add-on's Configuration tab | `.env` (asked for by `install.sh`) |
| **Phone alerts** | HA companion app, through a webhook automation | the same | the free [ntfy](https://ntfy.sh) app (or both) |
| **3D view** token | pasted once, kept in your HA profile | the same | pasted once per browser |

Same card, same features every way: the monitor serves it with a small stand-in for the bits it normally takes from
Home Assistant. Details in [Without Home Assistant](#without-home-assistant) and the
[add-on's documentation](https://github.com/jchisholm59/ha-addons/blob/main/adsb-monitor/DOCS.md).

**The add-on in one click:** [![Add the repository to my Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fjchisholm59%2Fha-addons)
This adds the add-on repository to your Home Assistant (the first time, it asks for your Home Assistant's address);
then find **ADS-B Monitor** in the Add-on Store and **Install**.

## Features

### The card
- **Map**: aircraft drawn as jet / light aircraft / helicopter silhouettes, rotated to their track and coloured
  by altitude like SkyAware (MLAT positions outlined in blue). Range rings, callsign and altitude/speed labels, and
  trails pre-filled from SkyAware's history. Drag, wheel, pinch and double-click to zoom; follow a selected aircraft;
  draw its route as a great circle to its airports; overlay your 30-day coverage outline; switch between the plain map and **satellite** imagery. A **filter** button shows
  only chosen classes (e.g. just military and helicopters) and/or chosen airlines among the flights in view
  (Air Canada, WestJet, United…, with logos and counts); a pill at the top says how many are shown and clears it. Dark or light basemap
  follows your HA theme (Esri gray canvas, or Esri satellite imagery; no API key needed).
- **Aircraft**: summary tiles (count, msg/s, nearest, farthest, highest, fastest) and a table sortable by any
  column: flight, class, route, type, registration, squawk, altitude, vertical rate, speed, track, distance, RSSI,
  messages, last seen. Each aircraft gets a class tag, **Commercial, Military, Helicopter, Private, Unclassified or
  Unknown**, and chips with counts filter the list by class. The tag also shows in the map popup and on the Flight
  tab. Tap a row for its Flight page, or its 📍 pin to jump to it on the map (centred, zoomed in, selected).
  - Military comes from the monitor's database (or military address blocks and callsigns without it); helicopter
    from ADS-B category A7 or the database. Military aircraft are tagged with their **service and roundel** where
    it can be told (RCAF, RAF, USAF, USN, USMC, RAAF, GAF, FAF…): from the registered owner, the callsign (HUSK/CFC →
    RCAF, RCH → USAF, CNV → USN…), or the address block and serial format (US `92-3292` → USAF, `170018` → USN). The
    roundel also appears next to the callsign on the map, and phone alerts name the service ("RCAF aircraft nearby").
  - Private: the callsign is a registration (N123AB, CGABC…), or it's a light/small aircraft.
  - Commercial: an airline-style callsign (ACA612), or, with no callsign yet, an airline owner or a large/heavy jet.
- **Flight**: photo, callsign and IATA flight number, airline and logo, type, registration and owner. Origin →
  destination with a progress bar, distance flown and to go, **estimated arrival time**, and flight phase (climbing,
  cruising, descending, on approach). Live altitude, vertical rate, speed, track, distance and bearing from you,
  squawk, autopilot (selected altitude, heading, QNH, modes) and signal. Altitude and speed charts. Links to
  FlightAware, Flightradar24, ADS-B Exchange and Planespotters. A bell button: **Alert me when it lands**.
- **Cockpit**: sit in the selected aircraft. Its view out of the windscreen over Google's photorealistic 3D world
  (CesiumJS, loaded only when you open the tab), driven by your receiver's live data: the camera follows the reported
  track, climbs and descends with the flight path, and **banks in turns** (from the aircraft's reported roll when it
  sends one, else from the turn rate worked out from its changing track, so turns onto base and final bank smoothly). Between reports it flies on at the reported speed and eases onto each new fix,
  so the view never jumps. Other traffic shows as altitude-coloured points with callsign and altitude. A HUD with
  callsign, route, type and registration, a heading tape, ground speed, altitude and vertical speed. Drag to look
  around, wheel to zoom, ◀ ▶ to hop between aircraft. **Follow view** shows the aircraft itself in 3D, as FlightRadar24's
  3D view does, using Flightradar24's own aircraft models for its type (about 35 airliners, regionals, bizjets, light
  aircraft and a helicopter; [GPL-2.0, from FlightGear](https://github.com/Flightradar24/fr24-3d-models), loaded from
  jsDelivr, not part of this repo): drag to circle it, wheel or pinch to zoom, **View** for Behind, Side, Front, Above or Auto (changing
  angles), and the camera swings round behind it in turns. **Smooth** (on by default) plays it 3 s behind live along
  its real path between position reports instead of estimating ahead. Needs a free
  [Cesium ion](https://ion.cesium.com/) token: paste it into the tab once (it's saved to your Home Assistant profile).
  Wants a decent GPU; fine on desktops and phones.
  A **HUD** style (on by default) draws it like an airliner's head-up display: horizon and pitch ladder rolling with
  the bank, a flight path vector, speed and altitude tapes, the heading, and the autopilot's selected altitude and
  heading, baro setting and modes when the aircraft sends them (most do).
  **Approach mode** switches on by itself when the aircraft is on final to a runway near you: the extended centreline
  and the 3° glidepath appear in the 3D view, and the HUD gets ILS-style glideslope and localizer diamonds (real ILS
  scaling) with the runway, distance to the threshold, and how far high or low and left or right it is. Runway data
  comes from [OurAirports](https://ourairports.com/data/) (free, fetched at most monthly). It's computed from the
  aircraft's reported position, not a real ILS signal.
- **Local Airport**: a running log of every arrival at and departure from your local airport that the receiver sees
  (flights whose route starts or ends there, and anything seen landing or taking off there): flight number, airline,
  where from / to, aircraft type, registration, runway and time. View it by hour, day, month or year (tap a bar to
  zoom in, ‹ › to go back), with airlines, flights, airports and types listed busiest first, and filter by airline,
  direction, or any flight number, airport, type or registration. **Schedule** works out the regular flights from the
  last eight weeks: each airline's timetable here with the usual time, days of the week, how reliably it runs and when
  it's next expected. Needs adsb-monitor (it logs around the clock, in `data/airport-<ICAO>.jsonl`). The owner picks
  the airport from the ones nearest the receiver (or `AIRPORT` in `.env`); set `TZ` to the airport's time zone.
  With a free [OpenSky Network](https://opensky-network.org) account (`OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET`),
  it also fills in the 90 days before it started logging from OpenSky's archive (marked ◦), so the schedule is there
  from day one.
- **Coverage**: polar chart of the farthest position heard in each 5° of bearing, for three altitude bands, over
  today / 7 days / 30 days / all time, with records and per-day charts.
- **Alerts**: everything below, as switches, plus a test button and the alert log.
- **SkyAware**: your original SkyAware page, embedded.
- **Listen** (optional, with a [Pi-SDR](https://github.com/jchisholm59/Pi-SDR) receiver): live airband audio in the
  browser, from a panel on the Map tab that moves into the Cockpit. A button per channel (Approach, Tower, Ground...)
  lights up the moment that channel is talking; **Scan** follows whoever is talking, **Lock** or a tap stays on one,
  **SQL** is the squelch, and **⊘** keeps a channel (ATIS) out of the scan. Follow an aircraft down in the Cockpit
  while hearing it cleared to land. See `sdr` in [Configuration](#configuration).
- Emergency squawks (7500 / 7600 / 7700) show as a red pill in the header and a red ring on the map once confirmed;
  amber with a "?" until then.

### The monitor
- **Phone alerts** (as sticky notifications through Home Assistant):
  - **Emergency squawks**: 7700, 7600 or 7500, or an ADS-B emergency status, at any distance. A squawk must be
    confirmed: either by the matching ADS-B emergency status, or by holding for 60 s while 20+ more messages arrive.
    A single corrupted Mode S reply often decodes as 7500, and dump1090 keeps showing it until a clean one replaces
    it. The card shows unconfirmed ones in amber with a "?" instead of red.
  - **Military aircraft nearby**: uses the military flag in
    [wiedehopf/tar1090-db](https://github.com/wiedehopf/tar1090-db) (downloaded weekly), plus known military ICAO
    address blocks and callsign prefixes.
  - **Helicopters nearby**: ADS-B category A7, or an aircraft type whose ICAO class is a helicopter.
  - **A watched flight landing at your airport**: first "on approach" (within 20 nm, below 6,000 ft, descending)
    with an estimated landing time, then "landed", which replaces it on the phone. Type a ticket-style flight
    number (AC612) or a callsign (ACA612), or tap the bell on the Flight tab. If your receiver loses the plane low
    on short final, which is common, it counts as landed 90 s later.
  - **Every arrival** (off by default; a switch in the Alerts tab): each flight as it **lines up on final** to one of
    your airport's runways, "🛬 BMA801 on final RWY 32 · YHZ" with type, registration, route, distance, altitude and
    estimated landing time, then **"landed"**, which replaces it on the phone. "On final" uses the airport's real
    runways (OurAirports, cached monthly): within 12 nm (adjustable) of a threshold and short of it, tracking within
    20° of the runway, within 1.5 nm of the extended centreline, below 5,000 ft above it and not climbing, so it fires
    when the aircraft has rolled out on final, not while it's still manoeuvring. Watched flights are left to their
    own alerts. Busy airports make a lot of these, so they respect quiet hours.
  - **Overhead**: a military aircraft or helicopter passing within 3 nm alerts again ("RCAF helicopter overhead"),
    even if it already alerted when it was farther out, at most once an hour per aircraft. Not when its first alert
    was already from that close.
  - Alerts include a photo (Planespotters) and route when available. You can set a per-aircraft cooldown (2 h by
    default) and quiet hours; quiet hours (which also cover arrivals) never hold back emergencies or watched flights.
- **Airport log**: every arrival at and departure from your local airport that the receiver sees, kept for good, for
  the card's [Local Airport tab](#local-airport-traffic-and-schedule); optionally with months of history from OpenSky.
- **Coverage history**: the farthest position per 5° bearing and altitude band, per day (kept 60 days) and all
  time, with the flight that set each record. A position only counts if it agrees with the aircraft's previous one,
  so CPR decoding glitches and MLAT jumps don't inflate your range.
- **Proxy**: `/skyaware/*` and PiAware's `/status.json` with CORS headers, for the card's status lights and for
  use away from home.

## How it fits together

```mermaid
flowchart LR
  P[PiAware / SkyAware<br>aircraft.json] -->|every 2 s| M[adsb-monitor<br>Node, pm2]
  P -->|LAN| C[skyaware-card<br>in Home Assistant]
  M -->|coverage, settings,<br>alert log, proxy| C
  M -->|webhook| H[HA automation<br>ADS-B alerts]
  H -->|sticky notification| Phone
```

## Requirements
- A PiAware feeder, or any **dump1090-fa** with **SkyAware** (it serves `data/aircraft.json` with
  `Access-Control-Allow-Origin: *`). Tested with PiAware / SkyAware 11.1.
- **Home Assistant**, for the card and for notifications (the companion app on your phone), **or** neither: the
  monitor serves the dashboard itself and can send notifications through ntfy (see below).
- For the monitor: **Node.js 22+** on any always-on Linux box (the PiAware Pi itself works), kept running by pm2
  or systemd. Raspberry Pi OS's own `nodejs` package is often older; install 22 from
  [NodeSource](https://github.com/nodesource/distributions) or with nvm. It uses ~150 MB of RAM and little CPU.
- Optional, for **Listen**: a [Pi-SDR](https://github.com/jchisholm59/Pi-SDR) receiver (an SDRplay RSPduo on a
  Raspberry Pi, with an airband antenna) on your network.
- HA served over plain `http` on your LAN. If your HA is `https`, the card can't call `http` addresses (mixed
  content), so put the monitor behind https too.

## Install

### 1. The monitor
**Quick:** clone it and run the installer. It checks Node.js 22+, installs pm2 if needed, asks for the main settings
(PiAware address, your airport, ntfy and/or HA webhook), writes them to `.env`, and starts the monitor under pm2 so it survives reboots:
```bash
git clone https://github.com/jchisholm59/adsb-monitor.git
cd adsb-monitor && ./install.sh
```
Run it as yourself, not with `sudo`: it asks for your password only if installing pm2 needs it (a distribution's
Node.js keeps global npm packages in a root-owned folder). Addresses can be typed with or without `http://`.
Run `./install.sh` again any time to change those settings. **On HA OS**, use the add-on instead (see
[Three ways to use it](#three-ways-to-use-it)).

**Updating** an installed copy: don't clone again (git refuses, since the folder exists) and don't delete it
(that throws away your settings and `data/`). Pull the new version in place and restart:
```bash
cd adsb-monitor && git pull && ./install.sh --yes
```
`.env` and `data/` aren't in git, so they're kept; `--yes` reuses your settings without asking. (By hand:
`git pull && pm2 restart adsb-monitor`.) If `git pull` complains about local changes, you edited a tracked file:
`git stash`, pull, then `git stash pop`.

**By hand**, if you prefer:
```bash
git clone https://github.com/jchisholm59/adsb-monitor.git
cd adsb-monitor
cp .env.example .env
nano .env                         # PIAWARE, AIRPORT, HA_WEBHOOK (see below)
npm i -g pm2                      # if you don't have it
pm2 start ecosystem.config.js && pm2 save
curl http://localhost:7100/api/status
```
It must keep running (it's what records coverage and sends alerts), so use pm2 as above, or a systemd service:
```ini
# /etc/systemd/system/adsb-monitor.service
[Unit]
Description=adsb-monitor
After=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/adsb-monitor
ExecStart=/usr/bin/node server.js
Restart=always

[Install]
WantedBy=multi-user.target
```
`sudo systemctl enable --now adsb-monitor`. Data lives in `data/`. That's settings, coverage and the alert log, plus the
downloaded aircraft database (~8 MB, refreshed weekly) and your airport.

### 2. The card
**With HACS:** search HACS for **SkyAware Card** and download it. HACS adds the resource for you. (If it isn't listed
yet: HACS → ⋮ → Custom repositories → add `https://github.com/jchisholm59/adsb-monitor`, type *Dashboard*, then
download it.)

**By hand:**
1. Copy `dist/skyaware-card.js`, `dist/skyaware-cockpit.js` and the `dist/cesium/` folder to `/config/www/` on Home
   Assistant (the cockpit file and CesiumJS are loaded by the card when its Cockpit tab opens; they aren't resources of
   their own).
2. Settings → Dashboards → ⋮ → Resources → Add: `/local/skyaware-card.js`, type *JavaScript module*.
   (After updating the file, change it to `/local/skyaware-card.js?v=2`, `?v=3`… so browsers reload it.)

**Then** add a view (a *Panel* view gives the map the whole screen) with:
   ```yaml
   type: custom:skyaware-card
   urls:                              # your PiAware; first that answers is used
     - http://192.168.1.50
     - http://100.64.0.10:7100        # optional: the monitor's proxy over Tailscale/VPN, for away from home
   monitor:                           # adsb-monitor (optional, for Coverage / Alerts)
     - http://192.168.1.20:7100
     - http://100.64.0.10:7100
   cesium_token: eyJ...               # optional: or just paste the token into the Cockpit tab (saved to your HA profile)
   ```
   For the Cockpit tab, create the token with only the `assets:read` scope and restrict its *Allowed URLs* to your
   Home Assistant addresses: anyone who can open the dashboard can read it. CesiumJS (several MB) ships with the card
   (`dist/cesium/`) and only loads when you open the tab.

### 3. Phone alerts
1. In Home Assistant, create an automation from [`ha-automation.yaml`](ha-automation.yaml). Pick a long random
   webhook ID and put in your phone's notify action (`notify.mobile_app_<your_phone>`).
2. In the monitor's `.env`: `HA_WEBHOOK=http://<your-ha>:8123/api/webhook/<that id>`, then
   `pm2 restart adsb-monitor --update-env`.
3. Optionally add [`alert-dismiss.yaml`](alert-dismiss.yaml) too. The example makes alerts **persistent** on the phone
   (they stay until you tap **Dismiss**; **Open** goes to the dashboard) and sends a plain copy to a Wear OS watch, since
   Android doesn't pass persistent notifications on to the watch. Without that automation the Dismiss button does
   nothing, so drop `persistent` if you don't want it.
4. In the card's **Alerts** tab press **Send a test**.

The webhook is `local_only`, so the monitor must be on the same network as HA. It needs no HA token.

## No receiver? Use an aggregator
No PiAware of your own? The monitor can take aircraft from a **public ADS-B aggregator** instead, for the area around a
point you choose: set `SOURCE=adsb.lol` (or `adsb.fi`), `LAT`, `LON` and `RADIUS_NM` (up to 250) in `.env`, or answer
`install.sh`'s first question. Then the map, aircraft list, flight pages, the **cockpit** with its HUD and approach
guidance, and all the **alerts** (arrivals, military, helicopters, emergencies) work for anywhere those aggregators cover,
from community feeders.

| `SOURCE` | Terms (yours to keep) | Polled every |
|---|---|---|
| `adsb.lol` | Free; the data is [ODbL](https://opendatacommons.org/licenses/odbl/summary/) (credited on the map). adsb.lol may require a key (free for feeders) in future | 5 s |
| `adsb.fi` | **Personal, non-commercial use only**; credited with a link on the map | 3 s |

The card shows **"Aircraft: adsb.lol (ODbL)"** on the map, and hides what only makes sense with a receiver of your own:
the **Coverage** and **SkyAware** tabs, the coverage overlay and the PiAware status lights. Trails build up from when the
monitor starts (with a receiver they're pre-filled from SkyAware's history). One request every few seconds, however
many people view it; if an aggregator ever says "too many requests" the monitor backs off and retries.

Have a friend with a receiver? Point `PIAWARE` at theirs instead (ideally shared over Tailscale rather than opened to
the internet): that gives you everything, coverage included, for *their* receiver.

## Without Home Assistant

![The Planes dashboard served by adsb-monitor on its own, in a browser with no Home Assistant: satellite view of the Maritimes and New England with live traffic around Nova Scotia, range rings and the PiAware/FlightAware/MLAT status lights](docs/standalone.jpg)

The monitor serves the whole dashboard on its own port: open **`http://<monitor>:7100/`** in any browser. It's the same
card, with the few things it normally takes from Home Assistant provided by a small page in `web/` (a card frame, the
Material Design icons it uses, light and dark colours that follow your system setting). Everything works the same:
map, aircraft, flight, **cockpit** (the Cesium token is kept in that browser, or set `CESIUM_TOKEN`), coverage, alerts and SkyAware. On a phone,
use your browser's **Add to Home screen**: it opens full screen like an app.

- **Card options**: put any of them in the monitor's `data/card.json`, e.g. `{"title": "Planes", "rings": [25, 50,
  100], "markers": false}`. The page points the card at the monitor itself, so `urls` and `monitor` aren't needed.
- **Phone alerts with [ntfy](https://ntfy.sh)** instead of (or as well as) Home Assistant: install the ntfy app,
  subscribe to a topic with a long random name (anyone who knows it can read it), and set
  `NTFY_URL=https://ntfy.sh/<your-topic>` in the monitor's `.env` (or your own ntfy server's URL, with `NTFY_TOKEN` if
  it needs one). Alerts arrive with their title, priority (emergency squawks highest), a tag icon and the aircraft's
  photo; `DASHBOARD_URL=http://<monitor>:7100/` makes tapping one open the dashboard. Test it from the Alerts tab.
- The JSON list of endpoints, formerly at `/`, is at `/api`.

### Sharing it with guests

To let other people look at your dashboard without being able to change anything, set a password in the monitor's
`.env`:

```
ADMIN_PASSWORD=pick-a-long-one
CESIUM_TOKEN=your-cesium-ion-token   # optional: lets guests use the Cockpit view without a token of their own
```

Guests then see everything except the Alerts tab, which shows **Viewing as a guest** and a sign-in box. Signing in with
the password unlocks it: alert settings, watched flights and test alerts. The browser (or, in the Home Assistant card, your HA
profile) remembers you until you **Sign out**, and changing the password signs everyone out. The monitor enforces it,
not just the page: without the sign-in token, every change request is refused, and five wrong passwords lock that
address out for 15 minutes. With no `ADMIN_PASSWORD`, nothing changes: no sign-in, everything open, as before.

- `CESIUM_TOKEN` is handed to every visitor, so create one with only `assets:read`, and add your shared address to its
  Allowed URLs if you restrict them. Guest use counts against your Cesium ion quota.
- To put it on the internet, use a tunnel (Cloudflare Tunnel, Tailscale Funnel) rather than opening a port on your
  router. Don't rely on "only trust my LAN" instead of a password: through a tunnel, every visitor arrives from your LAN.

## Local airport traffic and schedule

![Local Airport tab: a month of arrivals and departures at Halifax Stanfield, by day, with airlines and flights busiest first](docs/airport.png)

![Schedule: the regular flights worked out from the log, as each airline's timetable](docs/airport-schedule.png)

The **Local Airport** tab builds up a record of the traffic at your airport (`AIRPORT` in `.env`, or picked on the tab)
from what your receiver sees, and works out its regular schedule from it. It needs adsb-monitor, which does the logging
around the clock.

**What's logged.** Each aircraft in view whose route ([adsb.im](https://adsb.im), checked against its position) starts,
ends or stops at the airport, and anything seen landing on or taking off from its runways, private flights included.
One line per movement in `data/airport-<ICAO>.jsonl` (each airport keeps its own log; nothing is ever thrown away):
arrival or departure, time, flight number (AC604) and callsign (ACA604), airline, where from or to, aircraft type,
registration and runway. A movement is logged when the aircraft lands, when a departure is 40 nm out, or once it's
been out of sight for 10 minutes.

**How good the times are.** A receiver some way from the field rarely sees the runway, so each time says how it was
found:

| On the tab | Meaning |
|---|---|
| plain | seen landing (on the ground, or within 300 ft of the field and not climbing) or taking off (on the ground, then airborne) |
| plain | lost from view low on short final (counted as landed then), or first seen climbing out right over the field |
| ≈ | only seen in the air, away from the airport: estimated from its closest distance and ground speed |
| ◦ | from OpenSky's archive (below): history from before the log started, or a flight the receiver missed; OpenSky's own estimate |

Landing runways come from the approach (the same "on final" logic as the arrival alerts), takeoff runways from the
heading on the climb-out.

**Views.** Hour (in 5-minute slots), day (hours), month (days) or year (months), with ‹ › to go back and **tap a bar
to zoom in**. Tiles for arrivals, departures, the busiest slot and the busiest airline; arrivals and departures stacked
in the chart; then airlines, flights, airports and aircraft types, each **busiest first**; what's in view now; and
every movement. **Filters**: a search box (flight number, callsign, airline, airport code or city, type, registration),
an airline list and Arrivals / Departures. Tap any airline, flight, airport or type to filter by it.

**Schedule.** The regular flights, worked out from the last 8 weeks of the log and shown as each airline's timetable
(busiest airline first; by time of day or most frequent). A flight number counts as regular once it's been seen on 3 or
more days at much the same time of day (within ±40 minutes on average; the spread is shown). Its days of the week are
the ones it flew on at least every other week since it was first seen, and **Seen** says how many of those days it
actually turned up. **Next expected** is the next day on that pattern at its usual time. Times are when it was seen
landing or taking off, so they run a few minutes off the published timetable. Flights seen on fewer days, or at
scattered times, are under **Occasional**. Season changes show up as the old pattern fades and a new one builds.

**History from OpenSky.** On its own the log starts the day you install it, and the schedule needs a few days to show
anything and a couple of weeks to be reliable. With a free [OpenSky Network](https://opensky-network.org) account,
adsb-monitor fills in the `OPENSKY_DAYS` (90) days before its own log started from OpenSky's archive of the airport's
arrivals and departures, so the schedule is there from the first day:

1. Sign up at [opensky-network.org](https://opensky-network.org), then **My OpenSky → Account → API client**: create a
   client and copy its **client id and secret** (OpenSky's API takes the pair, not a single token).
2. Put them in `.env` as `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` and restart.

It works backwards one request a minute, two days of arrivals or departures at a time; 90 days takes about an hour and
a half and about 2,700 of the account's 4,000 daily credits (if they run out, it carries on the next day). It never
overlaps the receiver's own records. OpenSky often doesn't know where a flight came from or went to; the callsign's
route from adsbdb fills that in. The tab's header says how far back it has got.

**Flights the receiver missed.** A receiver some way off can't hear a light aircraft low near the field, and ADS-B
doesn't carry a route (routes come from databases keyed by airline callsigns, which a Cessna flying under its
registration isn't in), so a small plane seen only in the air isn't known to be going to or from the airport. With the
same OpenSky account, the monitor also checks each finished UTC day once OpenSky's nightly batch has it (from 06:00
UTC the next morning) and adds the arrivals and departures the receiver didn't log: OpenSky works out airports from
where each track starts and ends, with receivers that may be closer to the field. That also covers any time the
receiver or the monitor was down. A flight counts as already logged when the same aircraft (or callsign) went the same
way within an hour of OpenSky's time. About 60 credits a day.

**Time zone.** Hours, days and the schedule are in the monitor's local time. A server is often on UTC: set `TZ` in
`.env` to the airport's zone (e.g. `America/Halifax`), which also fixes the times in alert messages.

**Choosing the airport.** Signed in (or with no `ADMIN_PASSWORD`), **Change airport** on the tab lists the ten
airports with airline service nearest the receiver, or takes any ICAO or IATA code. Landing alerts, runways and the
log follow it; switching back picks up that airport's log where it left off. Guests see the tab but can't change it.

## Configuration

### `.env` (monitor)
| Variable | Default | |
|---|---|---|
| `SOURCE` | `piaware` | `piaware` (your receiver), or `adsb.lol` / `adsb.fi` for an aggregator around `LAT`/`LON` (see [No receiver?](#no-receiver-use-an-aggregator)) |
| `RADIUS_NM` | `100` | With an aggregator: the area's radius, up to 250 nm |
| `PIAWARE` | `http://piaware.local` | Your PiAware / dump1090-fa box |
| `SKYAWARE_PATH` | `/skyaware/` | Where SkyAware is served on it |
| `LAT`, `LON` | from PiAware | Receiver position, only if you want to override PiAware's |
| `AIRPORT` | none | ICAO code of your airport (e.g. `KBOS`, `EGLL`), for landing alerts and the [Local Airport tab](#local-airport-traffic-and-schedule). Looked up in [OurAirports](https://ourairports.com/data/). One picked on the tab wins |
| `TZ` | the machine's | Time zone for the Local Airport tab's hours, days and schedule, and for alert times, e.g. `America/Halifax`. Set it when the server runs on UTC |
| `OPENSKY_CLIENT_ID`, `OPENSKY_CLIENT_SECRET` | none | A free [OpenSky Network](https://opensky-network.org) API client (My OpenSky → Account → API client), to fill the Local Airport tab with history from before the monitor started logging, and each night with the flights the receiver missed |
| `OPENSKY_DAYS` | `90` | How far back that history goes (up to 365) |
| `AIRPORT_NAME`, `AIRPORT_IATA`, `AIRPORT_LAT`, `AIRPORT_LON`, `AIRPORT_ELEV` | from OurAirports | Overrides (e.g. a shorter name for notifications) |
| `HA_WEBHOOK` | none | HA webhook URL |
| `NTFY_URL` | none | ntfy topic URL for phone alerts without HA, e.g. `https://ntfy.sh/<long-random-topic>`. With neither this nor `HA_WEBHOOK`, alerts are only logged |
| `NTFY_TOKEN` | none | Only for a protected ntfy server or topic |
| `DASHBOARD_URL` | none | Opened when you tap an ntfy alert, e.g. `http://192.168.1.20:7100/` |
| `ADMIN_PASSWORD` | none | Guests can look but not change anything; sign in on the Alerts tab (see [Sharing it with guests](#sharing-it-with-guests)) |
| `SDR_URL`, `SDR_CHANNELS` | none | The Listen panel (the airband, a [Pi-SDR](https://github.com/jchisholm59/Pi-SDR) receiver) for the dashboard and the add-on, without writing the card's `sdr` option: the receiver's address, and channels as `Name:MHz;...` with `:noscan` to leave one out of Scan, e.g. `Tower:118.4;Ground:121.9;ATIS:121.0:noscan`. No default: airband channels depend on the airport (with only `SDR_URL`, the Listen panel says how to add them). A card `sdr` option (or the add-on's `card_options`) wins. The browser plays the audio straight from the receiver, so it must be able to reach it (e.g. over Tailscale away from home) |
| `ROUTES_CONTACT` | this project's GitHub page | The contact (an e-mail address or website) in the User-Agent sent to adsb.im's route API, whose [rules](https://adsb.im/api) require one: since 2026-11 it refuses requests without it (HTTP 403). Set your own if you'd rather adsb.im reached you than this project |
| `CESIUM_TOKEN` | none | Cesium ion token for the Cockpit tab, for everyone using the dashboard (and guests) |
| `ADMIN_TRUSTED_IPS` | none | Addresses always treated as signed in (the HA add-on sets Home Assistant's ingress proxy) |
| `PORT` | `7100` | Dashboard, API and proxy port |
| `DATA_DIR` | `./data` | Where settings, coverage, the alert log and the airport logs are kept (the HA add-on uses `/data`) |
| `MILITARY_RADIUS`, `HELI_RADIUS` | `30`, `10` | Starting alert distances (nm); then set in the card |
| `COOLDOWN_HOURS` | `2` | Starting per-aircraft cooldown; then set in the card |
| `OVERHEAD_RADIUS` | `3` | Starting overhead distance (nm); then set in the card |

### Card options
| Option | Default | |
|---|---|---|
| `urls` | the `monitor` URLs | PiAware base URLs, tried in order |
| `monitor` | none | adsb-monitor base URLs, tried in order |
| `title` | `Planes` | |
| `path` | `/skyaware/` | SkyAware path on PiAware |
| `rings` | `[50, 100, 150, 200]` | Range rings, nm |
| `markers` | `true` | Landmarks on the map (built in: the **Swissair 111** crash site off Peggy's Cove; tap for its story). `false` hides them; a list adds your own: `- {name: ..., lat: ..., lon: ..., sub: ..., note: ...}` |
| `refresh` | `2` | Seconds between polls |
| `trail_minutes` | `30` | |
| `map_height` | fills the screen | px |
| `lat`, `lon` | from PiAware | Receiver position override |
| `lookups` | `true` | `false` turns off the internet lookups (routes, aircraft details, photos) |
| `monitor_token` | none | With `ADMIN_PASSWORD` on the monitor: easier to sign in on the Alerts tab (saved to your HA profile) |
| `sdr` | none | Optional, and only for a [Pi-SDR](https://github.com/jchisholm59/Pi-SDR) receiver on your network: a **Listen** panel on the Map tab (and in the Cockpit while it's open) that plays the airband. Without `sdr` it doesn't appear; other SDR software and internet streams aren't supported. E.g. `{url: http://192.168.1.30:8073, channels: [{name: Approach, freq: 119.2}, {name: Tower, freq: 118.4}, {name: Ground, freq: 121.9}, {name: ATIS, freq: 121.0, scan: false}]}` (MHz, AM). Each channel's button lights up while it's active (Pi-SDR watches them all at once, so they must fit in about 6 MHz); **Scan** follows whichever is talking (list order first, `scan: false` leaves one out), **Lock** or tapping a channel stays on it, **SQL** sets the squelch (and how strong a signal must be to light up). A channel's **⊘** takes it out of the scan (remembered in your browser; `scan: false` starts it out), e.g. ATIS, which never stops. Not scanning, a channel named Tower or Approach switches to the one named Ground when the aircraft you follow in the Cockpit lands. Stop (or closing the page) tunes the receiver back. Plain-http receivers only work from an http dashboard. Needs Pi-SDR from 2026-10-21 (watch mode) |

## Data sources
All free and cached; all keyless except OpenSky (optional).
- Routes: [adsb.im](https://adsb.im) `routeset`, which checks each route against the aircraft's position (the free route
  databases are often out of date). The monitor asks for every callsign in view in one request every 30 s, over http,
  with a User-Agent naming a contact (`ROUTES_CONTACT`), as [adsb.im's API rules](https://adsb.im/api) require; the card
  reads the results from `/api/routes`. Callsigns adsb.im doesn't know come from [adsbdb.com](https://www.adsbdb.com),
  checked against the position here. The card on its own (no monitor) uses adsbdb directly.
- Airline, IATA flight number, aircraft type, registration and owner: [adsbdb.com](https://www.adsbdb.com).
- Photos: adsbdb and [Planespotters.net](https://www.planespotters.net) (with photographer credit).
- Military flags and helicopter types: [tar1090-db](https://github.com/wiedehopf/tar1090-db) and SkyAware's own
  ICAO type table.
- Airports: [OurAirports](https://ourairports.com/data/) (public domain).
- Local Airport history (optional): [OpenSky Network](https://opensky-network.org)'s arrivals and departures by
  airport, with a free account's API client. For non-commercial use under
  [OpenSky's terms](https://opensky-network.org/about/terms-of-use).
- Basemap: Esri World Gray Canvas and World Imagery (Esri, Maxar, Earthstar Geographics, HERE, Garmin, © OpenStreetMap contributors).
- Airline logos: FlightAware's public logo images.

**Privacy:** your receiver's position never leaves your network. The card and monitor send only aircraft
identifiers (hex, callsign) and, for route checks, aircraft positions to the services above.

## Notes
- **Arrival times are estimates**: distance to go divided by current ground speed. Approach and holding add a few
  minutes. Published scheduled and actual times would need a paid API such as FlightAware AeroAPI; the Local Airport tab's Schedule works out the regular times from what the receiver sees instead.
- The monitor's JSON API (the dashboard itself is at `/`):
  | | |
  |---|---|
  | `GET /api/status` | health, receiver position, PiAware status, webhook set, database counts |
  | `GET /api/coverage` | per-day and all-time farthest range per 5° and altitude band |
  | `GET / PUT /api/settings` | alert settings (partial updates) |
  | `POST /api/watch` | `{"callsign": "ACA612"}` to watch, add `"remove": true` to stop |
  | `GET /api/alerts` | last 100 alerts |
  | `GET /api/classes` | military / helicopter flags (and type, registration) for the aircraft in view |
  | `POST /api/test-alert` | send a test notification |
  | `GET /api/airport/stats` | the Local Airport tab: `period` = `hour` / `day` / `month` / `year`, `at` (ms, any time in the period; default now), filters `al` (airline ICAO code, `-` = none), `dir` (`arr` / `dep`), `q` (text). Slots, totals, airlines, flights, airports and types busiest first, in-view flights, movements, OpenSky progress |
  | `GET /api/airport/schedule` | the regular flights from the last `days` (default 56) days, same filters |
  | `GET /api/airport/nearby` | the ten airports with airline service nearest the receiver |
  | `POST /api/airport/set` | `{"code": "CYHZ"}` (ICAO or IATA) to change the airport (signed in) |
  | `GET /api/auth`, `POST /api/login` | with `ADMIN_PASSWORD`: whether this request is signed in; `{password}` → `{token}`, sent as `Authorization: Bearer <token>` (needed for settings, watch, alerts and test alerts) |
- Without `ADMIN_PASSWORD`, anyone who can reach the monitor's port can change its alert settings: keep it on your LAN
  or VPN, or set one (see [Sharing it with guests](#sharing-it-with-guests)).

## License
MIT
