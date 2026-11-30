'use strict';
// ADS-B monitor: watches the PiAware receiver's aircraft.json around the clock (the HA card only runs while it's open).
// - Coverage: farthest position per 5° of bearing and altitude band, per day, for the card's polar chart.
// - Alerts: emergency squawks, military aircraft and helicopters nearby, and watched flights landing at the home
//   airport, sent to Home Assistant's webhook (an HA automation turns them into sticky phone notifications).
//   Optionally every arrival: when it's lined up on final to one of the airport's runways, then when it lands.
// - Proxy: /skyaware/* and /status.json from PiAware with CORS, so the card works over Tailscale.
// No dependencies. Settings, coverage and the alert log live in data/.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');

try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (e) {}

// Everything station-specific comes from .env (see .env.example).
const env = (k, d = '') => (process.env[k] ?? '').trim() || d;
// Addresses typed without a scheme ("192.168.1.20", "host.local:8080") get http:// (https:// for ntfy, whose
// public server needs it), so they work either way.
const envUrl = (k, d = '', scheme = 'http') => {
  const v = env(k, d);
  return v && !/^[a-z][a-z\d+.-]*:\/\//i.test(v) ? `${scheme}://${v}` : v;
};
const num = (k, d) => (Number.isFinite(Number(env(k))) && env(k) !== '' ? Number(env(k)) : d);
const PORT = num('PORT', 7100);
const PIAWARE = envUrl('PIAWARE', 'http://piaware.local').replace(/\/$/, '');
const SKYAWARE = ('/' + env('SKYAWARE_PATH', '/skyaware/') + '/').replace(/\/+/g, '/');
// Where aircraft come from: your own receiver (piaware, the default), or a public ADS-B aggregator for the area around
// LAT/LON (no receiver needed). Both aggregators return readsb-format JSON ({ac: [...], now: ms}), turned into the
// aircraft.json the card reads. Their terms: adsb.lol data is ODbL (attribution); adsb.fi is personal, non-commercial
// use, at most 1 request/s, with a link to adsb.fi. The monitor makes one request every POLL_MS however many viewers.
const AGGREGATORS = {
  // every: ms between requests (adsb.lol answers 429 at 2 s, is fine at 5 s; adsb.fi allows 1/s).
  'adsb.lol': { url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`, name: 'adsb.lol', home: 'https://adsb.lol', license: 'ODbL', every: 5000 },
  'adsb.fi': { url: (lat, lon, r) => `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${r}`, name: 'adsb.fi', home: 'https://adsb.fi', license: 'personal, non-commercial use', every: 3000 },
};
const SOURCE = env('SOURCE', 'piaware').toLowerCase();
const AGG = AGGREGATORS[SOURCE] || null;
const RADIUS_NM = Math.max(1, Math.min(250, Number(env('RADIUS_NM', '100')) || 100));
const HA_WEBHOOK = envUrl('HA_WEBHOOK');
// ntfy (https://ntfy.sh, or your own ntfy server): phone alerts without Home Assistant. NTFY_URL is the topic URL,
// e.g. https://ntfy.sh/my-planes-7f3k; NTFY_TOKEN only for a protected server or topic. Either or both can be set.
const NTFY_URL = envUrl('NTFY_URL', '', 'https');
const NTFY_TOKEN = env('NTFY_TOKEN');
const DASHBOARD_URL = envUrl('DASHBOARD_URL');
const AUTH = require('./auth')(env('ADMIN_PASSWORD'), 'adsb-monitor', env('ADMIN_TRUSTED_IPS')); // guests can look, only the owner can change
const CESIUM_TOKEN = env('CESIUM_TOKEN'); // the Cockpit tab's token for everyone using the dashboard (and guests) // where tapping an ntfy alert goes, e.g. http://granite:7100/
// Listen (Pi-SDR audio) for the dashboard and the add-on panel, from .env: SDR_URL, and SDR_CHANNELS as
// "Name:MHz;Name:MHz" (":noscan" after one leaves it out of Scan), e.g. "Tower:118.4;Ground:121.9;ATIS:121.0:noscan".
// No default channels (airband depends on the airport): Listen needs SDR_CHANNELS
// (without them the panel says so). An `sdr` in card.json (the add-on's
// card_options) wins, for more (e.g. a channel's `area`).
const SDR_DEFAULT_CHANNELS = '';
const SDR = (() => {
  const url = envUrl('SDR_URL');
  const channels = (env('SDR_CHANNELS') || SDR_DEFAULT_CHANNELS).split(';')
    .map((s) => /^\s*([^:]+?)\s*:\s*(\d+(?:\.\d+)?)\s*(:\s*noscan\s*)?$/i.exec(s))
    .filter((m) => m && Number(m[2]) >= 1 && Number(m[2]) <= 2000)
    .map((m) => ({ name: m[1].slice(0, 20), freq: Number(m[2]), ...(m[3] ? { scan: false } : {}) }));
  if (!url) return null;
  // No channels: the Listen panel says how to add them.
  if (!channels.length) return log('SDR_URL is set but SDR_CHANNELS has no channels ("Name:MHz;..."): the Listen panel shows how to add them'), { url, channels: [] };
  const f = channels.map((c) => c.freq);
  if (Math.max(...f) - Math.min(...f) > 6) log('SDR_CHANNELS spans more than 6 MHz: the Pi-SDR can only watch channels within about 6 MHz of each other');
  return { url, channels };
})();
const UA = 'adsb-monitor/1.0 (+https://github.com/jchisholm59/adsb-monitor)';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'); // the HA add-on sets /data
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const COVERAGE_FILE = path.join(DATA_DIR, 'coverage.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const DB_FILE = path.join(DATA_DIR, 'aircraft.csv.gz');
const DB_URL = 'https://github.com/wiedehopf/tar1090-db/raw/csv/aircraft.csv.gz';

const POLL_MS = 2000;
const SAVE_MS = 60_000;
const DB_MAX_AGE_MS = 7 * 86400_000;
const KEEP_DAYS = 60;
const NM = 3440.065;
const RAD = Math.PI / 180;
const BUCKETS = 72; // 5° each
const BANDS = [['low', -1e9, 10000], ['mid', 10000, 25000], ['high', 25000, 1e9]];
const SQUAWKS = { '7500': 'Hijack', '7600': 'Radio failure', '7700': 'Emergency' };
// ADS-B emergency status that goes with each squawk (dump1090-fa's `emergency` field).
const SQUAWK_EMERGENCY = { '7500': 'unlawful', '7600': 'nordo', '7700': 'general' };
// Military ICAO address blocks (as in readsb) and callsign prefixes, on top of the database's military flag.
const MIL_RANGES = [[0xadf7c8, 0xafffff], [0xc20000, 0xc3ffff], [0x43c000, 0x43cfff], [0x3aa000, 0x3affff], [0x3b7000, 0x3bffff], [0x3ea000, 0x3ebfff], [0x3f4000, 0x3fbfff]];
const MIL_CALLSIGN = /^(CFC|RCH|CNV|RRR|ASY|NATO|PAT|SAM|SPAR|GAF|CTM|BAF|IAM|HKY|KIWI|TUAF|VENUS|NAVY|ARMY|EVAC|REACH|TOPCT)\d/;

// Military operator ("RCAF", "RAF", "USAF"…) from the registered owner, the callsign, or the address block and
// serial format. Same logic in adsb-monitor's server.js and the card; keep them in step.
const MIL_OWNERS = [
  [/royal canadian air force|canadian (armed )?forces|national defen[cs]e canada|\bdnd\b/i, "RCAF", "Royal Canadian Air Force"],
  [/royal australian air force/i, "RAAF", "Royal Australian Air Force"],
  [/royal new zealand air force/i, "RNZAF", "Royal New Zealand Air Force"],
  [/royal netherlands air force|koninklijke luchtmacht/i, "RNLAF", "Royal Netherlands Air Force"],
  [/royal danish air force/i, "RDAF", "Royal Danish Air Force"],
  [/royal norwegian air force/i, "RNoAF", "Royal Norwegian Air Force"],
  [/royal air force|\braf\b/i, "RAF", "Royal Air Force"],
  [/royal navy|fleet air arm/i, "RN", "Royal Navy"],
  [/marine corps|\busmc\b/i, "USMC", "US Marine Corps"],
  [/united states navy|\bus navy\b|\busn\b/i, "USN", "US Navy"],
  [/united states army|\bus army\b/i, "US Army", "US Army"],
  [/united states coast guard|\buscg\b/i, "USCG", "US Coast Guard"],
  [/united states air force|\busaf\b|air national guard/i, "USAF", "US Air Force"],
  [/luftwaffe|german air force|bundeswehr/i, "GAF", "German Air Force"],
  [/arm[ée]e de l.air|french air/i, "FAF", "French Air and Space Force"],
  [/aeronautica militare|italian air force/i, "ItAF", "Italian Air Force"],
  [/belgian (air|defen)/i, "BAF", "Belgian Air Component"],
  [/ej[ée]rcito del aire|spanish air/i, "SpAF", "Spanish Air and Space Force"],
  [/turkish air force/i, "TurAF", "Turkish Air Force"],
  [/\bnato\b/i, "NATO", "NATO"],
];
const MIL_PREFIXES = {
  CFC: "RCAF", HUSK: "RCAF", CANFORCE: "RCAF", RCH: "USAF", REACH: "USAF", SAM: "USAF", SPAR: "USAF", VENUS: "USAF",
  EVAC: "USAF", PAT: "US Army", ARMY: "US Army", CNV: "USN", NAVY: "USN", RRR: "RAF", ASY: "RAAF", KIWI: "RNZAF",
  GAF: "GAF", CTM: "FAF", BAF: "BAF", IAM: "ItAF", TUAF: "TurAF", NATO: "NATO",
};
const MIL_NAMES = Object.fromEntries(MIL_OWNERS.map(([, c, n]) => [c, n]));
function milOperator(hex, cs, owner, reg) {
  const o = MIL_OWNERS.find(([re]) => re.test(owner || ""));
  if (o) return { code: o[1], name: o[2] };
  const p = /^([A-Z]+)\d/.exec(cs || "");
  if (p && MIL_PREFIXES[p[1]]) return { code: MIL_PREFIXES[p[1]], name: MIL_NAMES[MIL_PREFIXES[p[1]]] };
  const n = parseInt(hex, 16), r = (reg || "").trim();
  const inR = (lo, hi) => n >= lo && n <= hi;
  if (inR(0xc20000, 0xc3ffff)) return { code: "RCAF", name: MIL_NAMES.RCAF };
  if (inR(0x43c000, 0x43cfff)) return { code: "RAF", name: MIL_NAMES.RAF };
  if (inR(0x3aa000, 0x3affff) || inR(0x3b7000, 0x3bffff)) return { code: "FAF", name: MIL_NAMES.FAF };
  if (inR(0x3ea000, 0x3ebfff) || inR(0x3f4000, 0x3fbfff)) return { code: "GAF", name: MIL_NAMES.GAF };
  if (inR(0xadf7c8, 0xafffff)) {
    if (/^\d{2}-\d{4,5}$/.test(r)) return { code: "USAF", name: MIL_NAMES.USAF }; // USAF serial, e.g. 92-3292
    if (/^\d{6}$/.test(r)) return { code: "USN", name: MIL_NAMES.USN }; // Navy/Marines BuNo, e.g. 170018
    return { code: "US Mil", name: "US military" };
  }
  return null;
}

// Starting values; after that the card's Alerts tab changes them (data/settings.json).
const DEFAULT_SETTINGS = {
  squawk: true, // 7500/7600/7700 or an ADS-B emergency, any distance
  military: true,
  militaryRadius: num('MILITARY_RADIUS', 30), // nm from the receiver
  heli: true,
  heliRadius: num('HELI_RADIUS', 10),
  watch: [], // [{callsign, added, label}] alert when landing at `airport`
  arrivals: false, // every arrival: on final to one of the airport's runways, then landed (watched flights excluded)
  arrivalsNm: 12, // on final within this distance of the runway threshold
  cooldownHours: num('COOLDOWN_HOURS', 2), // per aircraft, for military/helicopter alerts
  overhead: true, // a military aircraft or helicopter passing right over: alert again despite the cooldown
  overheadRadius: num('OVERHEAD_RADIUS', 3), // nm
  overheadMinutes: 60, // at most once per this per aircraft
  quiet: { enabled: false, start: '23:00', end: '07:00' }, // holds back military/helicopter alerts only
};
const AIRPORTS_URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';
const RUNWAYS_URL = 'https://davidmegginson.github.io/ourairports-data/runways.csv';
const RUNWAYS_FILE = path.join(DATA_DIR, 'runways.json');
const AIRPORT_FILE = path.join(DATA_DIR, 'airport.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- helpers -------------------------------------------------------------

function readJson(file, dflt) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return dflt;
  }
}
function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}
function log(...a) {
  console.log(new Date().toISOString(), ...a);
}
async function fetchT(url, opt = {}, ms = 5000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opt, signal: ctl.signal, headers: { 'User-Agent': UA, ...(opt.headers || {}) } });
  } finally {
    clearTimeout(to);
  }
}
async function getJson(url, opt, ms) {
  const r = await fetchT(url, opt, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}
function dist(a1, o1, a2, o2) {
  const dA = (a2 - a1) * RAD, dO = (o2 - o1) * RAD;
  const h = Math.sin(dA / 2) ** 2 + Math.cos(a1 * RAD) * Math.cos(a2 * RAD) * Math.sin(dO / 2) ** 2;
  return 2 * NM * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing(a1, o1, a2, o2) {
  const y = Math.sin((o2 - o1) * RAD) * Math.cos(a2 * RAD);
  const x = Math.cos(a1 * RAD) * Math.sin(a2 * RAD) - Math.sin(a1 * RAD) * Math.cos(a2 * RAD) * Math.cos((o2 - o1) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (b) => COMPASS[Math.round((((b % 360) + 360) % 360) / 22.5) % 16];
const callsign = (a) => (a.flight || '').trim().toUpperCase();
const dayKey = (ms = Date.now()) => new Date(ms).toLocaleDateString('en-CA'); // local YYYY-MM-DD
const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); // 24-hour
const fmtAlt = (alt) => (alt === 'ground' ? 'on the ground' : typeof alt === 'number' ? `${alt.toLocaleString('en-CA')} ft` : 'altitude unknown');
function vrate(a) {
  const v = a.baro_rate ?? a.geom_rate ?? 0;
  return Math.abs(v) <= 64 ? 0 : v;
}

// ---- settings --------------------------------------------------------------

let settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
settings.quiet = { ...DEFAULT_SETTINGS.quiet, ...settings.quiet };
// The home airport comes from .env (AIRPORT=ICAO code), not from the card; looked up below.
settings.airport = null;

function saveSettings() {
  const { airport, ...s } = settings;
  writeJson(SETTINGS_FILE, s);
}

// Each row of OurAirports' airports.csv (streamed, 12 MB), to `fn`; stops early when it returns true.
async function eachAirportRow(fn) {
  const r = await fetchT(AIRPORTS_URL, {}, 60_000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const rl = readline.createInterface({ input: require('stream').Readable.fromWeb(r.body), crlfDelay: Infinity });
  let cols = null;
  for await (const line of rl) {
    const f = (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    if (!cols) {
      cols = f;
      continue;
    }
    if (fn(Object.fromEntries(cols.map((c, i) => [c, f[i]])))) {
      rl.close();
      break;
    }
  }
}
const airportOfRow = (row) => ({ icao: (row.icao_code || row.gps_code || row.ident).toUpperCase(), iata: row.iata_code || '', name: row.name,
  lat: Number(row.latitude_deg), lon: Number(row.longitude_deg), elev: Number(row.elevation_ft) || 0 });
// An airport by ICAO code (CYHZ) or, three letters, IATA code (YHZ); null if OurAirports doesn't have it.
async function findAirport(code) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) return null;
  let ap = null, byIata = null;
  await eachAirportRow((row) => {
    if (row.ident === code || row.gps_code === code || row.icao_code === code) return !!(ap = airportOfRow(row));
    if (code.length === 3 && row.iata_code === code && !byIata) byIata = airportOfRow(row);
  });
  return ap || byIata;
}

// The home airport: the one chosen on the card's Local Airport tab (settings.airportIcao), else AIRPORT in .env, e.g.
// AIRPORT=KBOS -> name, position and elevation from OurAirports (cached in data/airport.json). Any of
// AIRPORT_NAME / AIRPORT_IATA / AIRPORT_LAT / AIRPORT_LON / AIRPORT_ELEV in .env override what it finds (for the .env one).
async function loadAirport() {
  const envIcao = env('AIRPORT').toUpperCase();
  const icao = (settings.airportIcao || envIcao).toUpperCase();
  if (!icao) return log('no AIRPORT set: landing alerts and the airport log are off');
  let ap = readJson(AIRPORT_FILE, null);
  if (!ap || ap.icao !== icao) {
    ap = null;
    try {
      ap = await findAirport(icao);
      if (ap) writeJson(AIRPORT_FILE, ap);
      else log(`airport ${icao} not found in OurAirports`);
    } catch (e) {
      log('airport lookup failed:', e.message);
    }
  }
  ap = { icao, iata: '', name: icao, lat: NaN, lon: NaN, elev: 0, ...(ap || {}) };
  if (icao === envIcao) {
    if (env('AIRPORT_NAME')) ap.name = env('AIRPORT_NAME');
    if (env('AIRPORT_IATA')) ap.iata = env('AIRPORT_IATA').toUpperCase();
    ap.lat = num('AIRPORT_LAT', ap.lat);
    ap.lon = num('AIRPORT_LON', ap.lon);
    ap.elev = num('AIRPORT_ELEV', ap.elev);
  }
  if (!Number.isFinite(ap.lat) || !Number.isFinite(ap.lon)) return log(`airport ${icao}: no position, set AIRPORT_LAT/AIRPORT_LON`);
  settings.airport = ap;
  log(`airport: ${ap.icao} ${ap.iata} ${ap.name} (${ap.lat}, ${ap.lon}, ${ap.elev} ft)`);
  if (movesIcao !== ap.icao) {
    tracks.clear();
    loadMoves(ap.icao);
  }
  loadRunways(ap).catch((e) => log('runway lookup failed:', e.message));
}

// The owner picks the home airport on the Local Airport tab (ICAO or IATA code). Runways, landing alerts and the
// airport log follow it; each airport keeps its own log.
async function setAirport(code) {
  const ap = await findAirport(code);
  if (!ap || !Number.isFinite(ap.lat)) return { status: 404, body: { error: `no airport ${String(code).toUpperCase()} in OurAirports` } };
  writeJson(AIRPORT_FILE, ap);
  settings.airportIcao = ap.icao;
  saveSettings();
  runways = [];
  await loadAirport();
  return { status: 200, body: { airport: settings.airport } };
}

// The nearest airports with scheduled service to the receiver (for the airport picker), worked out once and kept in
// data/airports-near.json until the receiver moves.
const NEAR_FILE = path.join(DATA_DIR, 'airports-near.json');
let nearBusy = null;
async function nearbyAirports() {
  if (!rx) return [];
  const key = `${rx.lat.toFixed(2)},${rx.lon.toFixed(2)}`;
  const c = readJson(NEAR_FILE, null);
  if (c?.key === key) return c.list;
  nearBusy ||= (async () => {
    const all = [];
    await eachAirportRow((row) => {
      if (!/^(large|medium)_airport$/.test(row.type) || row.scheduled_service !== 'yes') return;
      const lat = Number(row.latitude_deg), lon = Number(row.longitude_deg);
      const d = dist(rx.lat, rx.lon, lat, lon);
      if (d <= 300) all.push({ ...airportOfRow(row), type: row.type.replace('_airport', ''), city: row.municipality || '', d: Math.round(d) });
    });
    const list = all.sort((a, b) => a.d - b.d).slice(0, 10);
    writeJson(NEAR_FILE, { key, list });
    return list;
  })().finally(() => (nearBusy = null));
  return nearBusy;
}

// Accepts a partial settings object from the card; ignores unknown keys and bad values.
async function updateSettings(p) {
  const s = settings;
  for (const k of ['squawk', 'military', 'heli', 'overhead', 'arrivals']) if (typeof p[k] === 'boolean') s[k] = p[k];
  for (const k of ['militaryRadius', 'heliRadius', 'cooldownHours', 'overheadRadius', 'overheadMinutes', 'arrivalsNm']) {
    const v = Number(p[k]);
    if (p[k] !== undefined && Number.isFinite(v) && v > 0 && v <= 500) s[k] = v;
  }
  if (p.quiet && typeof p.quiet === 'object') {
    if (typeof p.quiet.enabled === 'boolean') s.quiet.enabled = p.quiet.enabled;
    for (const k of ['start', 'end']) if (/^\d{1,2}:\d{2}$/.test(p.quiet[k] || '')) s.quiet[k] = p.quiet[k];
  }
  if (Array.isArray(p.watch)) {
    const out = [];
    for (const w of p.watch.slice(0, 20)) {
      const cs = String(typeof w === 'string' ? w : w?.callsign || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      if (!cs || out.some((x) => x.callsign === cs || x.label === cs)) continue;
      const old = s.watch.find((x) => x.callsign === cs || x.label === cs);
      out.push(old || (await resolveCallsign(cs)));
    }
    s.watch = out;
  }
  saveSettings();
  return s;
}

// "AC612" (IATA, as on a ticket) -> "ACA612" (the ADS-B callsign), via adsbdb. Unknown ones are kept as typed.
async function resolveCallsign(cs) {
  const w = { callsign: cs, label: cs, added: Date.now() };
  try {
    const d = await getJson(`https://api.adsbdb.com/v0/callsign/${cs}`, {}, 5000);
    const fr = d?.response?.flightroute;
    if (fr?.callsign_icao) {
      w.callsign = fr.callsign_icao.toUpperCase();
      w.label = fr.callsign_iata && fr.callsign_iata !== w.callsign ? `${w.callsign} (${fr.callsign_iata})` : w.callsign;
      if (fr.airline?.name) w.airline = fr.airline.name;
    }
  } catch (e) {}
  return w;
}

function inQuiet() {
  const q = settings.quiet;
  if (!q.enabled) return false;
  const m = (s) => {
    const [h, mi] = s.split(':').map(Number);
    return h * 60 + mi;
  };
  const d = new Date(), now = d.getHours() * 60 + d.getMinutes(), a = m(q.start), b = m(q.end);
  return a <= b ? now >= a && now < b : now >= a || now < b;
}

// ---- aircraft database (military flag, helicopter types) ----------------

const DB = { mil: new Map(), heli: new Map(), loadedAt: 0, types: 0, error: null };

async function loadDb() {
  try {
    const st = fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE) : null;
    if (!st || Date.now() - st.mtimeMs > DB_MAX_AGE_MS) {
      log('downloading aircraft database');
      const r = await fetchT(DB_URL, {}, 120_000);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      fs.writeFileSync(DB_FILE + '.tmp', Buffer.from(await r.arrayBuffer()));
      fs.renameSync(DB_FILE + '.tmp', DB_FILE);
    }
    // ICAO type designator -> class ("H2T" = helicopter, 2 turbine engines), from SkyAware's own copy.
    const types = await getJson(`${PIAWARE}${SKYAWARE}db/aircraft_types/icao_aircraft_types.json`, {}, 15000);
    const heliTypes = new Set(Object.entries(types).filter(([, v]) => (v.desc || '')[0] === 'H').map(([k]) => k));
    const mil = new Map(), heli = new Map();
    const rl = readline.createInterface({ input: fs.createReadStream(DB_FILE).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      // icao;reg;type;flags;description;year;owner
      const f = line.split(';');
      const isMil = f[3]?.[0] === '1', isHeli = heliTypes.has(f[2]);
      if (!isMil && !isHeli) continue;
      const rec = { reg: f[1] || '', type: f[2] || '', desc: f[4] || '', owner: f[6] || '' };
      const hex = f[0].toLowerCase();
      if (isMil) mil.set(hex, rec);
      if (isHeli) heli.set(hex, rec);
    }
    Object.assign(DB, { mil, heli, loadedAt: Date.now(), types: heliTypes.size, error: null });
    log(`aircraft database: ${mil.size} military, ${heli.size} helicopters`);
  } catch (e) {
    DB.error = e.message;
    log('aircraft database failed:', e.message);
  }
}

function isMilitary(a) {
  if (DB.mil.has(a.hex)) return true;
  const n = parseInt(a.hex, 16);
  if (MIL_RANGES.some(([lo, hi]) => n >= lo && n <= hi)) return true;
  return MIL_CALLSIGN.test(callsign(a));
}
const isHeli = (a) => a.category === 'A7' || DB.heli.has(a.hex);

// ---- coverage --------------------------------------------------------------

let rx = null; // receiver position
let cov = readJson(COVERAGE_FILE, null) || { allTime: {}, days: {} };
for (const [b] of BANDS) if (!cov.allTime[b]) cov.allTime[b] = Array(BUCKETS).fill(null);
let today = null; // { key, seen: Set } unique aircraft today
const prevPos = new Map(); // hex -> {t, lat, lon}

function dayRec(key) {
  if (!cov.days[key]) {
    cov.days[key] = { aircraft: 0, withPos: 0, msgs: 0, max: null };
    for (const [b] of BANDS) cov.days[key][b] = Array(BUCKETS).fill(0);
  }
  return cov.days[key];
}

function recordCoverage(d, nowMs) {
  const key = dayKey(nowMs);
  if (!today || today.key !== key) {
    const saved = cov.today && cov.today.key === key ? cov.today : null;
    today = { key, seen: new Set(saved?.seen || []), pos: new Set(saved?.pos || []) };
    for (const k of Object.keys(cov.days).sort().slice(0, -KEEP_DAYS)) delete cov.days[k];
  }
  const day = dayRec(key);
  if (last && d.messages >= last.messages) day.msgs += d.messages - last.messages;
  for (const a of d.aircraft) {
    if (a.seen < 60) today.seen.add(a.hex);
    if (a.lat === undefined || a.seen_pos > 3 || !rx) continue;
    const t = d.now - a.seen_pos;
    // Only count a position that's consistent with the previous one (no CPR glitches or bogus MLAT jumps).
    const p = prevPos.get(a.hex);
    prevPos.set(a.hex, { t, lat: a.lat, lon: a.lon });
    if (!p || t - p.t > 60 || t <= p.t) continue;
    const jump = dist(p.lat, p.lon, a.lat, a.lon), maxJump = (Math.max(a.gs || 0, 600) * (t - p.t)) / 3600 * 1.5 + 1;
    if (jump > maxJump) continue;
    const dd = dist(rx.lat, rx.lon, a.lat, a.lon);
    if (dd > 450) continue;
    today.pos.add(a.hex);
    const br = bearing(rx.lat, rx.lon, a.lat, a.lon), bi = Math.floor(br / (360 / BUCKETS)) % BUCKETS;
    const alt = a.alt_baro === 'ground' ? 0 : typeof a.alt_baro === 'number' ? a.alt_baro : null;
    if (alt === null) continue;
    const band = BANDS.find(([, lo, hi]) => alt >= lo && alt < hi)[0];
    const r = Math.round(dd * 10) / 10;
    if (r > day[band][bi]) day[band][bi] = r;
    const at = cov.allTime[band][bi];
    if (!at || r > at.d) cov.allTime[band][bi] = { d: r, t: Math.round(t), hex: a.hex, flight: callsign(a), alt };
    if (!day.max || r > day.max.d) day.max = { d: r, t: Math.round(t), hex: a.hex, flight: callsign(a), alt, brg: Math.round(br) };
  }
  day.aircraft = today.seen.size;
  day.withPos = today.pos.size;
  for (const [hex, p] of prevPos) if (d.now - p.t > 300) prevPos.delete(hex);
}

function saveCoverage() {
  if (!today) return;
  cov.today = { key: today.key, seen: [...today.seen], pos: [...today.pos] };
  cov.rx = rx;
  writeJson(COVERAGE_FILE, cov);
}

// ---- alerts ---------------------------------------------------------------

let alerts = readJson(ALERTS_FILE, []); // newest last, last 200
const watchState = new Map(); // callsign -> {approach, last:{t, alt, d}}
const squawkSeen = new Map(); // hex -> {code, t, msgs} when the code was first seen

function recentlyAlerted(kind, hex, hours) {
  const since = Date.now() - hours * 3600_000;
  return alerts.some((x) => x.kind === kind && x.hex === hex && x.t >= since);
}

async function photoOf(hex) {
  try {
    const d = await getJson(`https://api.planespotters.net/pub/photos/hex/${hex}`, {}, 5000);
    return d?.photos?.[0]?.thumbnail_large?.src || '';
  } catch (e) {
    return '';
  }
}
// ---- routes -----------------------------------------------------------------
// adsb.im's routeset (routes checked against each plane's position) for every callsign in view, batched every 30 s over
// plain http with a User-Agent naming a contact, as its API rules ask (https://adsb.im/api); it answers 403 otherwise
// (that broke routes in 2026-11). ROUTES_CONTACT (an e-mail or website) overrides the contact. Callsigns adsb.im doesn't
// know, or every callsign while it's failing, fall back to adsbdb (by callsign only, so the position is checked here).
// The card reads the results from /api/routes; alerts use them too.
const ROUTES_UA = `adsb-monitor (+${env('ROUTES_CONTACT', 'https://github.com/jchisholm59/adsb-monitor')})`;
const ROUTE_HIT_MS = 30 * 60000, ROUTE_MISS_MS = 10 * 60000;
const routes = new Map(); // callsign -> {t, r: {codes, airports, plausible, src} | null}
let routeErr = null, routing = false;
const routeFresh = (c) => !!c && Date.now() - c.t < (c.r ? ROUTE_HIT_MS : ROUTE_MISS_MS);

// The plane's detour from the origin->destination great circle (nm) is within reason.
function onRoute(o, d, lat, lon) {
  const direct = dist(o.lat, o.lon, d.lat, d.lon);
  return dist(o.lat, o.lon, lat, lon) + dist(lat, lon, d.lat, d.lon) - direct <= Math.max(150, direct * 0.5);
}
// adsbdb's route for a callsign, or null if it has none. Throws on a network error (so it's retried, not cached).
async function adsbdbRoute(cs, lat, lon) {
  const r = await fetchT(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`, {}, 5000);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`adsbdb HTTP ${r.status}`);
  const fr = (await r.json())?.response?.flightroute;
  const apt = (x) => x && x.latitude !== undefined && { iata: x.iata_code || '', icao: x.icao_code || '', name: x.name || '',
    location: x.municipality || '', country: x.country_iso_name || '', lat: x.latitude, lon: x.longitude };
  const o = apt(fr?.origin), d = apt(fr?.destination);
  if (!o || !d) return null;
  return { codes: `${o.iata || o.icao}-${d.iata || d.icao}`, airports: [o, d], plausible: lat === undefined || onRoute(o, d, lat, lon), src: 'adsbdb' };
}
async function refreshRoutes() {
  if (routing) return;
  routing = true;
  try {
    const now = Date.now();
    for (const [cs, c] of routes) if (now - c.t > 2 * 3600_000) routes.delete(cs);
    const batch = [];
    for (const a of current || []) {
      const cs = callsign(a);
      if (cs && a.lat !== undefined && !routeFresh(routes.get(cs)) && !batch.some((w) => w.callsign === cs)) batch.push({ callsign: cs, lat: a.lat, lng: a.lon });
    }
    if (!batch.length) return;
    batch.splice(100);
    let got = new Map();
    try {
      const res = await getJson('http://adsb.im/api/0/routeset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': ROUTES_UA },
        body: JSON.stringify({ planes: batch }),
      }, 15000);
      got = new Map((Array.isArray(res) ? res : []).map((x) => [x.callsign, x]));
      routeErr = null;
    } catch (e) {
      if (routeErr !== e.message) console.log(`${new Date().toISOString()} routes: adsb.im ${e.message}; using adsbdb`);
      routeErr = e.message;
    }
    let fallback = 20; // adsbdb lookups per pass; the rest wait for the next one
    for (const w of batch) {
      const x = got.get(w.callsign);
      let r = null;
      if (x?.airport_codes && x.airport_codes !== 'unknown' && x._airports?.length >= 2) {
        r = { codes: x._airport_codes_iata, plausible: x.plausible !== false, src: 'adsb.im',
          airports: x._airports.map((p) => ({ iata: p.iata || '', icao: p.icao || '', name: p.name || '', location: p.location || '', country: p.countryiso2 || '', lat: p.lat, lon: p.lon })) };
      } else {
        if (fallback-- <= 0) continue;
        try {
          r = await adsbdbRoute(w.callsign, w.lat, w.lng);
        } catch (e) {
          continue;
        }
      }
      routes.set(w.callsign, { t: Date.now(), r });
    }
  } finally {
    routing = false;
  }
}
// Route text for alerts ("YYZ→YHZ"): the cached route, else adsbdb straight away; none if it doesn't fit the position.
async function routeOf(a) {
  const cs = callsign(a);
  if (!cs || a.lat === undefined) return '';
  let c = routes.get(cs);
  if (!routeFresh(c)) {
    try {
      c = { t: Date.now(), r: await adsbdbRoute(cs, a.lat, a.lon) };
    } catch (e) {
      return '';
    }
  }
  const r = c.r;
  if (!r || !r.plausible || !onRoute(r.airports[0], r.airports[r.airports.length - 1], a.lat, a.lon)) return '';
  return r.codes.replace(/-/g, '→');
}
async function describe(a) {
  const rec = DB.mil.get(a.hex) || DB.heli.get(a.hex);
  if (rec) return { type: rec.desc || rec.type, reg: rec.reg, owner: rec.owner };
  try {
    const d = await getJson(`https://api.adsbdb.com/v0/aircraft/${a.hex}`, {}, 5000);
    const x = d?.response?.aircraft;
    if (x) return { type: `${x.manufacturer || ''} ${x.type || ''}`.trim(), reg: x.registration, owner: x.registered_owner };
  } catch (e) {}
  return {};
}
function where(a) {
  if (a.lat === undefined || !rx) return '';
  const d = dist(rx.lat, rx.lon, a.lat, a.lon), b = bearing(rx.lat, rx.lon, a.lat, a.lon);
  return `${d < 10 ? d.toFixed(1) : Math.round(d)} nm ${compass(b)}`;
}

async function send(alert) {
  const rec = { t: Date.now(), ...alert };
  alerts.push(rec);
  alerts = alerts.slice(-200);
  writeJson(ALERTS_FILE, alerts);
  log('alert', alert.kind, alert.tag, alert.title, '|', alert.message);
  if (!HA_WEBHOOK && !NTFY_URL) return rec;
  const results = await Promise.all([HA_WEBHOOK && sendWebhook(alert), NTFY_URL && sendNtfy(alert)].filter(Boolean));
  rec.sent = results.some(Boolean);
  writeJson(ALERTS_FILE, alerts);
  return rec;
}

async function sendWebhook(alert) {
  try {
    const r = await fetchT(HA_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(alert) }, 8000);
    if (!r.ok) log('webhook HTTP', r.status);
    return r.ok;
  } catch (e) {
    log('webhook failed:', e.message);
    return false;
  }
}

// ntfy's JSON publishing: POST {topic, title, message, ...} to the server's root.
const NTFY_TAGS = { squawk: 'rotating_light', military: 'military_helmet', heli: 'helicopter', overhead: 'house', watch: 'airplane_arriving', arrival: 'airplane_arriving', test: 'white_check_mark' };
async function sendNtfy(alert) {
  try {
    const u = new URL(NTFY_URL);
    const topic = u.pathname.replace(/^\/+|\/+$/g, '');
    const msg = {
      topic, title: alert.title, message: alert.message || '',
      priority: alert.kind === 'squawk' ? 5 : alert.priority === 'high' ? 4 : 3,
      tags: [NTFY_TAGS[alert.kind] || 'airplane'],
      ...(alert.image ? { attach: alert.image } : {}),
      ...(DASHBOARD_URL ? { click: DASHBOARD_URL } : {}),
    };
    const headers = { 'Content-Type': 'application/json', ...(NTFY_TOKEN ? { Authorization: `Bearer ${NTFY_TOKEN}` } : {}) };
    const r = await fetchT(`${u.origin}/`, { method: 'POST', headers, body: JSON.stringify(msg) }, 8000);
    if (!r.ok) log('ntfy HTTP', r.status);
    return r.ok;
  } catch (e) {
    log('ntfy failed:', e.message);
    return false;
  }
}

async function aircraftAlert(kind, a, overhead = false, dd = null) {
  const cs = callsign(a);
  const [info, route, image] = await Promise.all([describe(a), routeOf(a), photoOf(a.hex)]);
  const who = [cs || info.reg || a.hex.toUpperCase(), info.type, cs && info.reg && info.reg !== cs ? info.reg : ''].filter(Boolean).join(' · ');
  const op = kind === 'military' ? milOperator(a.hex, cs, info.owner, info.reg) : null;
  const what = kind === 'military' ? `${op ? op.code : 'Military'} ${isHeli(a) ? 'helicopter' : 'aircraft'}` : 'Helicopter';
  if (op && !info.owner) info.owner = op.name;
  return send({
    kind: overhead ? 'overhead' : kind, cls: kind, dist: dd === null ? null : Math.round(dd * 10) / 10, hex: a.hex, callsign: cs, priority: overhead ? 'high' : 'normal', image,
    tag: `adsb-${overhead ? 'overhead' : kind}-${a.hex}`,
    title: `${kind === 'military' ? '🎖️' : '🚁'} ${what} ${overhead ? 'overhead' : 'nearby'}`,
    message: `${who}${info.owner && kind === 'military' ? ` (${info.owner})` : ''}\n${where(a)}, ${fmtAlt(a.alt_baro)}${a.gs ? `, ${Math.round(a.gs)} kt` : ''}${a.track !== undefined ? ` heading ${compass(a.track)}` : ''}${route ? ` · ${route}` : ''}`,
  });
}

async function checkAlerts(d) {
  const s = settings, quiet = inQuiet();
  for (const a of d.aircraft) {
    if (a.seen > 30) continue;
    const pos = a.lat !== undefined && a.seen_pos < 30 && rx;
    const dd = pos ? dist(rx.lat, rx.lon, a.lat, a.lon) : null;

    // Emergency squawks. dump1090 keeps the last squawk it decoded, so a single corrupted Mode S reply can sit there
    // as "7500" for minutes. Confirmed means: the matching ADS-B emergency status, or the same code held for 60 s
    // while 20+ more messages arrived (a real squawk keeps being repeated; a glitch gets overwritten).
    const code = SQUAWKS[a.squawk] ? a.squawk : a.emergency && a.emergency !== 'none' ? a.emergency : null;
    if (code) {
      let q = squawkSeen.get(a.hex);
      if (!q || q.code !== code) squawkSeen.set(a.hex, (q = { code, t: Date.now(), msgs: a.messages || 0 }));
      const adsb = a.emergency && a.emergency !== 'none' && (!SQUAWKS[code] || a.emergency === SQUAWK_EMERGENCY[code]);
      const held = Date.now() - q.t >= 60_000 && (a.messages || 0) - q.msgs >= 20 && a.seen < 10;
      if (s.squawk && (adsb || held) && !recentlyAlerted('squawk', a.hex, 2)) {
        const cs = callsign(a);
        const [info, route, image] = await Promise.all([describe(a), routeOf(a), photoOf(a.hex)]);
        const what = SQUAWKS[a.squawk] ? `Squawk ${a.squawk} · ${SQUAWKS[a.squawk]}` : `Emergency: ${code}`;
        send({
          kind: 'squawk', hex: a.hex, callsign: cs, priority: 'high', image,
          tag: `adsb-squawk-${a.hex}`,
          title: `🚨 ${what}`,
          message: `${[cs || a.hex.toUpperCase(), info.type, info.reg].filter(Boolean).join(' · ')}${route ? ` · ${route}` : ''}\n${pos ? `${where(a)}, ` : ''}${fmtAlt(a.alt_baro)}${a.gs ? `, ${Math.round(a.gs)} kt` : ''}`,
        });
      }
    } else squawkSeen.delete(a.hex);

    if (dd !== null && !quiet) {
      const mil = s.military && isMilitary(a), heli = s.heli && isHeli(a) && !isMilitary(a);
      let sent = false;
      if (mil && dd <= s.militaryRadius && !recentlyAlerted('military', a.hex, s.cooldownHours)) sent = !!(await aircraftAlert('military', a, false, dd));
      else if (heli && dd <= s.heliRadius && !recentlyAlerted('heli', a.hex, s.cooldownHours)) sent = !!(await aircraftAlert('heli', a, false, dd));
      // Overhead: within a few nm of the receiver, alert again even though it alerted earlier from farther out, at most
      // once per overheadMinutes. Skipped when its last normal alert was already sent from that close (same event).
      if (!sent && s.overhead && (mil || heli) && dd <= s.overheadRadius && !recentlyAlerted('overhead', a.hex, s.overheadMinutes / 60)) {
        const last = alerts.filter((x) => x.hex === a.hex && x.kind === (mil ? 'military' : 'heli')).at(-1);
        const sameEvent = last && last.dist != null && last.dist <= s.overheadRadius && Date.now() - last.t < s.overheadMinutes * 60_000;
        if (!sameEvent) await aircraftAlert(mil ? 'military' : 'heli', a, true, dd);
      }
    }
  }
  await checkWatched(d);
  await checkArrivals(d);
}

// Watched flights: "on approach" (within 20 nm of the airport, below 6,000 ft, not climbing), then "landed"
// (on the ground near it, or down to ~300 ft above it, or lost low and close after the approach alert).
async function checkWatched(d) {
  const s = settings, ap = s.airport;
  if (!ap) return;
  let changed = false;
  for (const w of [...s.watch]) {
    if (Date.now() - w.added > 36 * 3600_000) {
      s.watch = s.watch.filter((x) => x !== w);
      changed = true;
      continue;
    }
    const st = watchState.get(w.callsign) || {};
    watchState.set(w.callsign, st);
    const a = d.aircraft.find((x) => callsign(x) === w.callsign && x.lat !== undefined && x.seen_pos < 30);
    const tag = `adsb-watch-${w.callsign}`;
    if (a) {
      const da = dist(a.lat, a.lon, ap.lat, ap.lon);
      st.last = { t: Date.now(), alt: a.alt_baro, d: da, hex: a.hex };
      const alt = a.alt_baro;
      if (!st.approach && typeof alt === 'number' && da <= 20 && alt < 6000 && vrate(a) <= 0) {
        st.approach = Date.now();
        const mins = a.gs > 60 ? Math.max(1, Math.round((da / a.gs) * 60 + 1)) : null;
        const image = await photoOf(a.hex);
        send({
          kind: 'watch', hex: a.hex, callsign: w.callsign, priority: 'high', image, tag,
          title: `🛬 ${w.label} on approach to ${ap.iata || ap.icao}`,
          message: `${mins ? `Landing in about ${mins} min (≈${hhmm(Date.now() + mins * 60000)})` : 'Landing shortly'} · ${Math.round(da)} nm out, ${fmtAlt(alt)}`,
        });
      }
      const landed = (alt === 'ground' && da <= 5) || (st.approach && typeof alt === 'number' && alt <= ap.elev + 300 && da <= 4);
      if (landed) await landedAlert(w, st, a.hex, tag);
    } else if (st.approach && st.last && Date.now() - st.last.t > 90_000 && st.last.d <= 10 && (st.last.alt === 'ground' || st.last.alt < 3000)) {
      await landedAlert(w, st, st.last.hex, tag); // went below the receiver's horizon on short final
    }
  }
  if (changed) saveSettings();
}

async function landedAlert(w, st, hex, tag) {
  const ap = settings.airport;
  send({
    kind: 'watch', hex, callsign: w.callsign, priority: 'high', tag,
    title: `✅ ${w.label} has landed at ${ap.iata || ap.icao}`,
    message: `Landed at ${ap.name} at ${hhmm(st.last?.t || Date.now())}`,
  });
  settings.watch = settings.watch.filter((x) => x.callsign !== w.callsign);
  watchState.delete(w.callsign);
  saveSettings();
}

// ---- arrivals ----------------------------------------------------------------
// The home airport's runway ends from OurAirports (cached in data/runways.json, refreshed monthly): threshold
// position (after any displacement), elevation and the true bearing towards the far end.
let runways = [];
function destPt(lat, lon, brg, m) {
  const d = m / 6371008.8, b = brg * RAD, p1 = lat * RAD, l1 = lon * RAD;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 / RAD, lon: (((l2 / RAD) + 540) % 360) - 180 };
}
async function loadRunways(ap) {
  const c = readJson(RUNWAYS_FILE, null);
  if (c && c.icao === ap.icao && Date.now() - c.at < 30 * 86400_000) return void (runways = c.ends);
  const r = await fetchT(RUNWAYS_URL, {}, 60_000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const rl = readline.createInterface({ input: require('stream').Readable.fromWeb(r.body), crlfDelay: Infinity });
  let cols = null;
  const ends = [];
  for await (const line of rl) {
    const f = (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    if (!cols) {
      cols = f;
      continue;
    }
    const row = Object.fromEntries(cols.map((k, i) => [k, f[i]]));
    if (row.airport_ident !== ap.icao || row.closed === '1') continue;
    const E = (k) => ({ id: row[k + '_ident'], lat: Number(row[k + '_latitude_deg']), lon: Number(row[k + '_longitude_deg']),
      elev: Number(row[k + '_elevation_ft']), disp: Number(row[k + '_displaced_threshold_ft']) || 0 });
    const le = E('le'), he = E('he');
    if (![le.lat, le.lon, he.lat, he.lon].every(Number.isFinite) || !row.le_latitude_deg || !row.he_latitude_deg) continue;
    for (const [a, b] of [[le, he], [he, le]]) {
      const hdg = bearing(a.lat, a.lon, b.lat, b.lon);
      const t = a.disp > 0 ? destPt(a.lat, a.lon, hdg, a.disp * 0.3048) : a;
      ends.push({ id: a.id, lat: t.lat, lon: t.lon, elev: Number.isFinite(a.elev) ? a.elev : ap.elev, hdg });
    }
  }
  runways = ends;
  writeJson(RUNWAYS_FILE, { icao: ap.icao, at: Date.now(), ends });
  log(`runways: ${ap.icao} ${ends.map((e) => e.id).join(' ')}`);
}

// Lined up on final: within arrivalsNm of a threshold and short of it, tracking within 20° of the runway, within
// 1.5 nm of the extended centreline, below 5,000 ft above the threshold (baro, corrected with the reported QNH) and
// not climbing. Returns the runway end and the distance to it, or null.
function onFinal(a) {
  if (typeof a.alt_baro !== 'number' || a.lat === undefined || a.track === undefined || vrate(a) > 200) return null;
  const above = a.alt_baro + (Number.isFinite(a.nav_qnh) ? (a.nav_qnh - 1013.25) * 27 : 0);
  let best = null;
  for (const r of runways) {
    const d = dist(r.lat, r.lon, a.lat, a.lon);
    if (d > settings.arrivalsNm || above - r.elev > 5000) continue;
    if (Math.abs(((a.track - r.hdg + 540) % 360) - 180) > 20) continue;
    const off = (((bearing(r.lat, r.lon, a.lat, a.lon) - r.hdg - 180 + 540) % 360) - 180) * RAD;
    const along = d * Math.cos(off), cross = Math.abs(d * Math.sin(off));
    if (along < 0.3 || cross > 1.5) continue;
    if (!best || cross < best.cross) best = { r, along, cross };
  }
  return best;
}

const arrivals = new Map(); // hex -> {final, rwy, cs, tag, last: {t, alt, d}}
async function checkArrivals(d) {
  const s = settings, ap = s.airport;
  if (!s.arrivals || !ap || !runways.length) return;
  const now = Date.now(), quiet = inQuiet();
  const watched = new Set(s.watch.map((w) => w.callsign));
  for (const a of d.aircraft) {
    if (a.lat === undefined || a.seen_pos > 30 || watched.has(callsign(a))) continue;
    let st = arrivals.get(a.hex);
    const da = dist(a.lat, a.lon, ap.lat, ap.lon);
    if (st) st.last = { t: now, alt: a.alt_baro, d: da };
    if (!st) {
      const f = onFinal(a);
      if (!f) continue;
      st = { final: now, rwy: f.r.id, cs: callsign(a) || a.hex.toUpperCase(), tag: `adsb-arrival-${a.hex}`, last: { t: now, alt: a.alt_baro, d: da } };
      arrivals.set(a.hex, st);
      if (quiet) continue; // still tracked, so it isn't alerted later on short final
      const [info, route, image] = await Promise.all([describe(a), routeOf(a), photoOf(a.hex)]);
      st.image = image; // kept for the landed alert, which replaces this one
      const who = [info.type, info.reg && info.reg !== st.cs ? info.reg : '', route].filter(Boolean).join(' · ');
      const mins = a.gs > 60 ? Math.max(1, Math.round((f.along / a.gs) * 60)) : null;
      await send({
        kind: 'arrival', hex: a.hex, callsign: st.cs, priority: 'normal', image, tag: st.tag,
        title: `🛬 ${st.cs} on final RWY ${f.r.id} · ${ap.iata || ap.icao}`,
        message: `${who ? who + '\n' : ''}${f.along.toFixed(1)} nm out, ${fmtAlt(a.alt_baro)}${mins ? `, landing ≈ ${hhmm(now + mins * 60000)}` : ''}`,
      });
      continue;
    }
    if (!st.done && ((a.alt_baro === 'ground' && da <= 5) || (typeof a.alt_baro === 'number' && a.alt_baro <= ap.elev + 300 && da <= 4))) await arrivalLanded(a.hex, st, quiet);
  }
  for (const [hex, st] of arrivals) {
    // Gone below the receiver's horizon on short final: count it as landed.
    if (!st.done && now - st.last.t > 90_000 && st.last.d <= 10 && (st.last.alt === 'ground' || st.last.alt < 3000)) await arrivalLanded(hex, st, quiet);
    if (now - st.final > 2 * 3600_000) arrivals.delete(hex); // go-arounds and diversions age out
  }
}
async function arrivalLanded(hex, st, quiet) {
  st.done = Date.now();
  if (quiet) return;
  const ap = settings.airport;
  await send({
    kind: 'arrival', hex, callsign: st.cs, priority: 'normal', tag: st.tag, image: st.image || (await photoOf(hex)),
    title: `✅ ${st.cs} landed at ${ap.iata || ap.icao} · RWY ${st.rwy}`,
    message: `Landed at ${ap.name} at ${hhmm(st.last?.t || Date.now())}`,
  });
}

// ---- airport log -------------------------------------------------------------
// Every arrival at and departure from the home airport that this receiver sees: flights whose route (adsb.im / adsbdb)
// starts or ends there (or stops there), and anything seen landing on or taking off from its runways. One JSON line per
// movement in data/airport-<ICAO>.jsonl, so each airport keeps its own history. A movement is
//   {t, dir: arr|dep, how, cs, fn, al, aln, hex, reg, type, icaoType, rwy, other: {iata, icao, name, location, country}}
// with `how` saying how sure its time is: landed / takeoff (seen on the runway), final (lost from view low on final),
// climb (first seen climbing out over the field), seen (only seen in the air: time estimated from distance and speed).
// /api/airport/stats and /api/airport/schedule work out the numbers, and the regular flights, from it.
let moves = [], movesIcao = null;
const movesFile = (icao) => path.join(DATA_DIR, `airport-${icao}.jsonl`);
function loadMoves(icao) {
  movesIcao = icao;
  moves = [];
  try {
    for (const l of fs.readFileSync(movesFile(icao), 'utf8').split('\n')) {
      if (!l) continue;
      try {
        moves.push(fixAirline(JSON.parse(l)));
      } catch (e) {}
    }
  } catch (e) {}
  moves.sort((a, b) => a.t - b.t);
  log(`airport log: ${icao}, ${moves.length} movements`);
}
function addMove(m) {
  if (movesIcao !== settings.airport?.icao) return;
  fixAirline(m);
  let i = moves.length;
  while (i > 0 && moves[i - 1].t > m.t) i--;
  moves.splice(i, 0, m);
  fs.appendFileSync(movesFile(movesIcao), JSON.stringify(m) + '\n');
}

// Lookups for a movement's airline / flight number (adsbdb by callsign) and aircraft (adsbdb by address), cached.
const csInfo = new Map(), hexInfo = new Map();
const AIRLINES_FILE = path.join(DATA_DIR, 'airlines.json');
const airlineNames = readJson(AIRLINES_FILE, {}); // ICAO code -> {name, iata}, for callsigns adsbdb has no route for
// Airline names and IATA codes by ICAO code from Virtual Radar Server's standing data (community-maintained, much better
// than adsbdb's on regional and charter carriers: adsbdb has PVL as an Italian operator and ROU as a Chilean one, which
// are PAL Airlines and Air Canada Rouge). Refreshed weekly into data/airlines-vrs.json.
const VRS_URL = 'https://raw.githubusercontent.com/vradarserver/standing-data/main/airlines/schema-01/airlines.csv';
const VRS_FILE = path.join(DATA_DIR, 'airlines-vrs.json');
let vrs = readJson(VRS_FILE, null)?.map || {};
async function loadVrs() {
  const c = readJson(VRS_FILE, null);
  if (c && Date.now() - c.at < 7 * 86400_000) return;
  try {
    const r = await fetchT(VRS_URL, {}, 30_000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const map = {};
    let cols = null;
    for (const line of (await r.text()).replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const f = (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((x) => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
      if (!cols) {
        cols = f;
        continue;
      }
      const row = Object.fromEntries(cols.map((k, i) => [k, f[i]]));
      if (/^[A-Z]{3}$/.test(row.ICAO || '') && row.Name && !map[row.ICAO]) map[row.ICAO] = { name: row.Name, iata: row.IATA || '' };
    }
    if (Object.keys(map).length < 1000) throw new Error('too few airlines');
    vrs = map;
    writeJson(VRS_FILE, { at: Date.now(), map });
    for (const m of moves) fixAirline(m);
    log(`airlines: ${Object.keys(map).length} from Virtual Radar Server`);
  } catch (e) {
    log('airline table:', e.message);
  }
}
// A movement's airline name and flight number: VRS first (its IATA code + the callsign's number), else adsbdb's.
function fixAirline(m) {
  const al = AIRLINE_CS.exec(m.cs || '');
  if (!al) return m;
  const v = vrs[al[1]];
  if (v?.name) m.aln = v.name;
  if (v?.iata) m.fn = v.iata + al[2].replace(/^0+(?=\d)/, '');
  else if (m.fn && !/^[A-Z0-9]{2}\d/.test(m.fn)) m.fn = '';
  return m;
}
async function flightInfo(cs) {
  const c = csInfo.get(cs);
  if (c && Date.now() - c.t < 12 * 3600_000) return c.v;
  let v = null;
  try {
    const r = await fetchT(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`, {}, 6000);
    if (r.ok) {
      const fr = (await r.json())?.response?.flightroute;
      const apt = (x) => x && { iata: x.iata_code || '', icao: x.icao_code || '', name: x.name || '', location: x.municipality || '', country: x.country_iso_name || '' };
      if (fr) v = { fn: fr.callsign_iata || '', name: fr.airline?.name || '', iata: fr.airline?.iata || '', o: apt(fr.origin), d: apt(fr.destination) };
    } else if (r.status !== 404) return null;
  } catch (e) {
    return null;
  }
  csInfo.set(cs, { t: Date.now(), v });
  const al = cs.slice(0, 3);
  if (v?.name && airlineNames[al]?.name !== v.name) {
    airlineNames[al] = { name: v.name, iata: v.iata };
    writeJson(AIRLINES_FILE, airlineNames);
  }
  return v;
}
async function aircraftInfo(hex) {
  if (hexInfo.has(hex)) return hexInfo.get(hex);
  const rec = DB.mil.get(hex) || DB.heli.get(hex);
  let v = rec ? { type: rec.desc || rec.type, icaoType: rec.type, reg: rec.reg, owner: rec.owner } : null;
  if (!v) {
    try {
      const x = (await getJson(`https://api.adsbdb.com/v0/aircraft/${hex}`, {}, 6000))?.response?.aircraft;
      if (x) v = { type: `${x.manufacturer || ''} ${x.type || ''}`.trim(), icaoType: x.icao_type || '', reg: x.registration || '', owner: x.registered_owner || '' };
    } catch (e) {
      return {}; // not cached: tried again next time
    }
  }
  hexInfo.set(hex, v || {});
  if (hexInfo.size > 5000) hexInfo.delete(hexInfo.keys().next().value);
  return v || {};
}

const AIRLINE_CS = /^([A-Z]{3})(\d[0-9A-Z]{0,4})$/;
const tracks = new Map(); // hex -> the aircraft's movement in progress
const tracked = new Map(); // hex+callsign -> when it was logged (not logged twice while it flies off)
const apIndex = (r, ap) => (r ? r.airports.findIndex((x) => (x.icao && x.icao === ap.icao) || (ap.iata && x.iata === ap.iata)) : -1);
const routeFor = (cs) => {
  const c = cs && routes.get(cs);
  return c?.r?.plausible ? c.r : null;
};
// Runway it's lined up with, taking off: the runway end it's tracking along (within 25°), nearest its centreline.
function rwyFor(a) {
  if (a.track === undefined) return '';
  let best = null;
  for (const r of runways) {
    if (Math.abs(((a.track - r.hdg + 540) % 360) - 180) > 25) continue;
    const d = dist(r.lat, r.lon, a.lat, a.lon), off = ((((bearing(r.lat, r.lon, a.lat, a.lon) - r.hdg + 540) % 360) - 180) * RAD);
    const cross = Math.abs(d * Math.sin(off));
    if (!best || cross < best.cross) best = { id: r.id, cross };
  }
  return best && best.cross < 2 ? best.id : '';
}

function trackMovements(d) {
  const ap = settings.airport;
  if (!ap) return;
  if (movesIcao !== ap.icao) {
    tracks.clear();
    loadMoves(ap.icao);
  }
  const now = Date.now();
  for (const a of d.aircraft) {
    if (a.lat === undefined || a.seen_pos > 30) continue;
    const cs = callsign(a), gnd = a.alt_baro === 'ground';
    const alt = typeof a.alt_baro === 'number' ? a.alt_baro + (Number.isFinite(a.nav_qnh) ? (a.nav_qnh - 1013.25) * 27 : 0) : null;
    const agl = gnd ? 0 : alt === null ? null : alt - ap.elev;
    const dd = dist(ap.lat, ap.lon, a.lat, a.lon), vr = vrate(a);
    let tr = tracks.get(a.hex);
    if (tr && cs && tr.cs && cs !== tr.cs) {
      finishTrack(tr);
      tr = null;
    }
    const r = routeFor(cs || tr?.cs), idx = apIndex(r, ap);
    const near = dd <= 8 && (gnd || (agl !== null && agl < 4000));
    if (!tr) {
      if (!near && (idx < 0 || tracked.has(a.hex + cs))) continue;
      tr = { hex: a.hex, cs, first: now, d0: dd, minD: dd, minT: now, gsMin: a.gs };
      // First seen low and climbing out right over the field: it has just taken off out of the receiver's sight.
      if (!gnd && agl !== null && agl < 1500 && dd <= 4 && vr > 300) tr.off = { t: now, est: true, rwy: rwyFor(a) };
      tracks.set(a.hex, tr);
    }
    if (cs) tr.cs = cs;
    if (r && idx >= 0) tr.route = r;
    Object.assign(tr, { last: now, d: dd, agl, vr });
    if (dd < tr.minD) Object.assign(tr, { minD: dd, minT: now, gsMin: a.gs });
    if (gnd && dd <= 5) tr.ground = true;
    if (!gnd) tr.air = true;
    if (tr.ground && !tr.off && !tr.on && !gnd && agl !== null && dd <= 6) tr.off = { t: now, rwy: rwyFor(a) }; // took off
    if (!gnd && !tr.off && !tr.rwy) {
      const f = onFinal(a);
      if (f) tr.rwy = f.r.id;
    }
    // Landed: airborne before, now on the ground at the airport or just above its runways and not climbing.
    if (tr.air && !tr.off && ((gnd && dd <= 5) || (agl !== null && agl <= 300 && dd <= 4 && vr <= 0))) {
      tr.on = { t: now };
      finishTrack(tr);
      // A fresh track on the ground: if it takes off again (a through flight, or a circuit), that's a departure.
      tracks.set(a.hex, { hex: a.hex, cs, first: now, d0: dd, minD: dd, minT: now, last: now, d: dd, agl, vr, ground: gnd });
    }
  }
  for (const [hex, tr] of tracks) {
    // Out of sight for 10 minutes, or a departure well on its way (seen taking off, or flying away on a route from here).
    if (now - tr.last > 600_000 || ((tr.off || apIndex(tr.route, ap) === 0) && tr.d > 40 && tr.d > tr.d0 + 5)) finishTrack(tr);
  }
  for (const [k, t] of tracked) if (now - t > 4 * 3600_000) tracked.delete(k);
}

function finishTrack(tr) {
  tracks.delete(tr.hex);
  const ap = settings.airport, r = tr.route, idx = apIndex(r, ap);
  let dir = tr.on ? 'arr' : tr.off ? 'dep' : null;
  if (!dir) {
    if (!tr.air || idx < 0) return; // only seen on the ground, or not going to or from here
    if (idx === 0) dir = 'dep';
    else if (idx === r.airports.length - 1) dir = 'arr';
    else dir = tr.d > tr.d0 ? 'dep' : 'arr'; // a stop on the way: arriving if it was closing in
    // Lost from view low on short final: landed out of the receiver's sight.
    if (dir === 'arr' && tr.d <= 10 && tr.agl !== null && tr.agl < 2500 && tr.vr <= 0) tr.on = { t: tr.last, est: true };
  }
  tracked.set(tr.hex + (tr.cs || ''), Date.now());
  const toField = tr.gsMin > 60 ? (tr.minD / tr.gsMin) * 3600_000 : 0;
  const ev = dir === 'arr' ? tr.on : tr.off;
  const t = ev ? ev.t : dir === 'arr' ? tr.minT + toField : tr.minT - toField;
  const how = ev ? (dir === 'arr' ? (ev.est ? 'final' : 'landed') : ev.est ? 'climb' : 'takeoff') : 'seen';
  const o = idx >= 0 ? r.airports[dir === 'arr' ? idx - 1 : idx + 1] : null;
  const m = { t: Math.round(t), dir, how, cs: tr.cs || '', hex: tr.hex, rwy: dir === 'arr' ? tr.rwy || '' : tr.off?.rwy || '',
    other: o ? { iata: o.iata || '', icao: o.icao || '', name: o.name || '', location: o.location || '', country: o.country || '' } : null };
  enrichMove(m).catch(() => {}).finally(() => addMove(m));
}
async function enrichMove(m) {
  const al = AIRLINE_CS.exec(m.cs);
  const [fi, ac] = await Promise.all([al ? flightInfo(m.cs) : null, aircraftInfo(m.hex)]);
  if (al) {
    m.al = al[1];
    m.aln = fi?.name || airlineNames[al[1]]?.name || '';
    m.fn = fi?.fn || (airlineNames[al[1]]?.iata ? airlineNames[al[1]].iata + al[2] : '');
  }
  Object.assign(m, { reg: ac.reg || '', type: ac.type || '', icaoType: ac.icaoType || '' });
  if (!al && ac.owner) m.owner = ac.owner;
}


// ---- OpenSky backfill ---------------------------------------------------------------------------------------------
// History from before this receiver's own log: OpenSky Network's archive of arrivals and departures by airport
// (https://openskynetwork.github.io/opensky-api/rest.html), so the Local Airport tab and its schedule start with months
// of traffic instead of none. Needs a free OpenSky account's API client (OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET in
// .env; OpenSky refuses anonymous requests for this). Works backwards one request a minute (two UTC days of arrivals or
// departures each, 30 of the account's 4,000 daily credits) from where the receiver's own log starts, to OPENSKY_DAYS
// ago (default 90), and stops for the day when OpenSky says the credits are used up. Never overlaps the receiver's own
// records. Its movements have how: 'opensky' (OpenSky's estimated times: first / last seen near the airport).
const OS_ID = env('OPENSKY_CLIENT_ID'), OS_SECRET = env('OPENSKY_CLIENT_SECRET');
const OS_DAYS = Math.max(0, Math.min(365, num('OPENSKY_DAYS', 90)));
const osFile = (icao) => path.join(DATA_DIR, `opensky-${icao}.json`);
const backfill = { state: OS_ID && OS_SECRET ? 'waiting' : 'off', error: null, next: 0, token: null, tokenAt: 0, busy: false };
async function osToken() {
  if (backfill.token && Date.now() - backfill.tokenAt < 25 * 60000) return backfill.token;
  const r = await fetchT('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: OS_ID, client_secret: OS_SECRET }),
  }, 15000);
  if (!r.ok) throw new Error(`OpenSky sign-in HTTP ${r.status}: check OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET`);
  backfill.token = (await r.json()).access_token;
  backfill.tokenAt = Date.now();
  return backfill.token;
}
// Registrations and types for a set of addresses, from the tar1090 aircraft database already on disk.
async function regTypes(hexes) {
  const want = new Set(hexes), out = new Map();
  if (!want.size || !fs.existsSync(DB_FILE)) return out;
  const rl = readline.createInterface({ input: fs.createReadStream(DB_FILE).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    const f = line.split(';'), hex = f[0].toLowerCase();
    if (want.has(hex)) out.set(hex, { reg: f[1] || '', icaoType: f[2] || '', type: f[4] || f[2] || '' });
  }
  return out;
}
// Names, IATA codes and cities for ICAO airport codes, from OurAirports (kept in data/airports-names.json).
const NAMES_FILE = path.join(DATA_DIR, 'airports-names.json');
async function airportNames(codes) {
  const cache = readJson(NAMES_FILE, {}), need = new Set(codes.filter((c) => c && !(c in cache)));
  if (need.size) {
    await eachAirportRow((row) => {
      for (const k of [row.icao_code, row.gps_code, row.ident]) {
        if (k && need.has(k)) {
          cache[k] = { iata: row.iata_code || '', icao: k, name: row.name, location: row.municipality || '', country: row.iso_country || '' };
          need.delete(k);
        }
      }
      return !need.size;
    });
    for (const k of need) cache[k] = null;
    writeJson(NAMES_FILE, cache);
  }
  return cache;
}
// The receiver already has this movement: the same aircraft (or callsign), same direction, within an hour.
function haveMove(m) {
  for (let i = firstAt(m.t - 3600_000); i < moves.length && moves[i].t <= m.t + 3600_000; i++) {
    const x = moves[i];
    if (x.dir === m.dir && (x.hex === m.hex || (m.cs && x.cs === m.cs))) return true;
  }
  return false;
}
// One OpenSky request: the airport's arrivals or departures from `begin` to `end` (s), as movements, those the log
// already has left out. {wait: s} when the day's credits are used up.
async function osMoves(dir, begin, end, extra) {
  const ap = settings.airport, token = await osToken();
  const r = await fetchT(`https://opensky-network.org/api/flights/${dir}?airport=${ap.icao}&begin=${begin}&end=${end - 1}`, { headers: { Authorization: `Bearer ${token}` } }, 60_000);
  if (r.status === 429) return { wait: Number(r.headers.get('x-rate-limit-retry-after-seconds')) || 3600 };
  if (r.status === 401) backfill.token = null;
  if (!r.ok && r.status !== 404) throw new Error(`OpenSky HTTP ${r.status}`);
  const list = r.status === 404 ? [] : await r.json(), arr = dir === 'arrival';
  const flights = (Array.isArray(list) ? list : []).filter((f) => f.icao24 && (arr ? f.estArrivalAirport === ap.icao : f.estDepartureAirport === ap.icao));
  const [names, acs] = await Promise.all([airportNames(flights.map((f) => (arr ? f.estDepartureAirport : f.estArrivalAirport))), regTypes(flights.map((f) => f.icao24.toLowerCase()))]);
  const out = [];
  for (const f of flights) {
    const cs = (f.callsign || '').trim().toUpperCase(), hex = f.icao24.toLowerCase();
    const oc = arr ? f.estDepartureAirport : f.estArrivalAirport, o = oc && oc !== ap.icao ? names[oc] : null;
    const m = { t: (arr ? f.lastSeen : f.firstSeen) * 1000, dir: arr ? 'arr' : 'dep', how: 'opensky', ...extra, cs, hex, rwy: '',
      other: o ? { ...o } : oc && oc !== ap.icao ? { iata: '', icao: oc, name: '', location: '', country: '' } : null };
    if (haveMove(m)) continue;
    const al = AIRLINE_CS.exec(cs);
    if (al) {
      const fi = await flightInfo(cs);
      Object.assign(m, { al: al[1], aln: fi?.name || airlineNames[al[1]]?.name || '', fn: fi?.fn || (airlineNames[al[1]]?.iata ? airlineNames[al[1]].iata + al[2] : '') });
      // OpenSky often doesn't know the other end: the callsign's route (adsbdb), when its other end is this airport.
      const here = (x) => x && (x.icao === ap.icao || (ap.iata && x.iata === ap.iata));
      if (!m.other && fi && (arr ? here(fi.d) && fi.o : here(fi.o) && fi.d)) m.other = { ...(arr ? fi.o : fi.d) };
    }
    out.push(Object.assign(m, acs.get(hex) || { reg: '', type: '', icaoType: '' }));
  }
  return { moves: out, total: flights.length };
}
const ymd = (s) => new Date(s * 1000).toISOString().slice(0, 10);

// Two jobs, one request a minute between them:
// - Gap fill (first): every finished UTC day since the receiver's own log started, once OpenSky's nightly batch has it
//   (from 06:00 UTC the next day), adds the flights the receiver missed: low or small traffic it couldn't see, and any
//   time the receiver or this monitor was down. Marked gap: true.
// - History: the OPENSKY_DAYS before the receiver's log started, working backwards two days at a time.
async function backfillStep() {
  const ap = settings.airport;
  if (backfill.state === 'off' || backfill.busy || !ap || Date.now() < backfill.next || movesIcao !== ap.icao) return;
  backfill.busy = true;
  try {
    const st = readJson(osFile(ap.icao), null) || {};
    const own = moves.find((m) => m.how !== 'opensky');
    if (!st.until) st.until = Math.floor((own ? own.t : Date.now()) / 86400_000) * 86400; // seconds, a UTC midnight
    st.gap ??= st.until; // the next UTC day to gap-fill
    st.gapDir ??= 'arrival';
    st.gapAdded ??= 0;
    st.at ??= st.until; // history filled back to here
    st.dir ??= 'arrival';
    const nowS = Date.now() / 1000, stop = Math.floor((Date.now() - OS_DAYS * 86400_000) / 86400_000) * 86400;
    let job = null;
    if (nowS >= st.gap + 86400 + 6 * 3600) job = 'gap';
    else if (OS_DAYS && st.at > stop) job = 'history';
    if (!job) {
      backfill.state = 'done';
      backfill.next = Date.now() + 30 * 60000; // next look: whether yesterday is ready
      return;
    }
    backfill.state = 'running';
    const gap = job === 'gap', dir = gap ? st.gapDir : st.dir;
    const begin = gap ? st.gap : Math.max(stop, st.at - 2 * 86400), end = gap ? st.gap + 86400 : st.at;
    const r = await osMoves(dir, begin, end, gap ? { gap: true } : {});
    if (r.wait) {
      backfill.state = 'paused';
      backfill.error = `OpenSky's daily credits are used up: carrying on in ${Math.round(r.wait / 3600)} h`;
      backfill.next = Date.now() + r.wait * 1000;
      return;
    }
    // Nothing at all for a day that's only just finished: OpenSky's batch is probably late; try again in 3 hours.
    if (gap && !r.total && nowS < st.gap + 2 * 86400) {
      backfill.next = Date.now() + 3 * 3600_000;
      return;
    }
    for (const m of r.moves) addMove(m);
    log(`opensky ${gap ? 'gap fill' : 'history'}: ${ap.icao} ${dir}s ${ymd(begin)}${gap ? '' : '..' + ymd(end - 1)}: ${r.moves.length} added of ${r.total}`);
    if (gap) {
      st.gapAdded += r.moves.length;
      if (dir === 'arrival') st.gapDir = 'departure';
      else Object.assign(st, { gapDir: 'arrival', gap: st.gap + 86400 });
    } else if (dir === 'arrival') st.dir = 'departure';
    else Object.assign(st, { dir: 'arrival', at: begin });
    writeJson(osFile(ap.icao), st);
    Object.assign(backfill, { error: null, next: Date.now() + 60_000 });
  } catch (e) {
    backfill.error = e.message;
    backfill.next = Date.now() + 15 * 60000;
    log('opensky:', e.message);
  } finally {
    backfill.busy = false;
  }
}
const backfillInfo = () => {
  const ap = settings.airport, st = ap ? readJson(osFile(ap.icao), null) : null;
  return { state: backfill.state, error: backfill.error, from: st?.at ? st.at * 1000 : null, to: st?.until ? st.until * 1000 : null, days: OS_DAYS,
    gapThrough: st?.gap && st.gap > st.until ? (st.gap - 86400) * 1000 : null, gapAdded: st?.gapAdded || 0 };
};

// ---- airport stats ----
// Periods in this machine's local time (set TZ in .env to the airport's time zone): an hour in 5-minute slots, a day in
// hours, a month in days, a year in months.
function periodOf(period, at) {
  const d = new Date(at);
  if (period === 'hour') {
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
    return { from, to: from + 3600_000, slots: Array.from({ length: 12 }, (_, i) => from + i * 300_000), prev: from - 3600_000, next: from + 3600_000 };
  }
  if (period === 'month') {
    const from = new Date(d.getFullYear(), d.getMonth(), 1), n = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return { from: from.getTime(), to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(), slots: Array.from({ length: n }, (_, i) => new Date(d.getFullYear(), d.getMonth(), i + 1).getTime()),
      prev: new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), next: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
  }
  if (period === 'year') {
    return { from: new Date(d.getFullYear(), 0, 1).getTime(), to: new Date(d.getFullYear() + 1, 0, 1).getTime(), slots: Array.from({ length: 12 }, (_, i) => new Date(d.getFullYear(), i, 1).getTime()),
      prev: new Date(d.getFullYear() - 1, 0, 1).getTime(), next: new Date(d.getFullYear() + 1, 0, 1).getTime() };
  }
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  return { from: from.getTime(), to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(), slots: Array.from({ length: 24 }, (_, i) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), i).getTime()),
    prev: new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime(), next: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
}
const firstAt = (from) => {
  let lo = 0, hi = moves.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (moves[mid].t < from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};
// Filters: `al` an airline ICAO code ("-" = no airline: private, charter, other), `dir` arr|dep, `q` text matched
// against flight number, callsign, registration, type and the other airport (code, name, city).
function moveFilter({ al, dir, q }) {
  const qs = String(q || '').trim().toUpperCase();
  return (m) => {
    if (al && (al === '-' ? m.al : m.al !== al)) return false;
    if (dir && m.dir !== dir) return false;
    if (!qs) return true;
    const o = m.other || {};
    return [m.fn, m.cs, m.reg, m.icaoType, m.type, m.aln, o.iata, o.icao, o.name, o.location].some((v) => v && String(v).toUpperCase().includes(qs));
  };
}
function airportStats(period, at, filter = {}) {
  if (!['hour', 'day', 'month', 'year'].includes(period)) period = 'day';
  const now = Date.now(), P = periodOf(period, Number.isFinite(at) ? Math.min(at, now) : now);
  const slots = P.slots.map((t) => ({ t, arr: 0, dep: 0 }));
  const airlines = new Map(), others = new Map(), types = new Map(), flights = new Map(), list = [];
  const tot = { arr: 0, dep: 0, seen: 0, other: 0, opensky: 0 };
  const keep = moveFilter(filter);
  for (let i = firstAt(P.from); i < moves.length && moves[i].t < P.to; i++) {
    const m = moves[i];
    if (!keep(m)) continue;
    const fk = m.cs || m.hex;
    const f = flights.get(fk) || { cs: m.cs, fn: m.fn || '', al: m.al || '', aln: m.aln || '', reg: m.al ? '' : m.reg || '', arr: 0, dep: 0, others: new Set(), last: 0 };
    f[m.dir]++;
    if (m.other) f.others.add(m.other.iata || m.other.icao);
    f.last = m.t;
    flights.set(fk, f);
    let s = slots.length - 1;
    while (s > 0 && slots[s].t > m.t) s--;
    slots[s][m.dir]++;
    tot[m.dir]++;
    if (m.how === 'seen') tot.seen++;
    if (m.how === 'opensky') tot.opensky++;
    const ak = m.al || '';
    const a = airlines.get(ak) || { code: ak, name: m.al ? m.aln || vrs[m.al]?.name || airlineNames[m.al]?.name || m.al : 'Private, charter and other', arr: 0, dep: 0 };
    a[m.dir]++;
    airlines.set(ak, a);
    if (!m.al) tot.other++;
    if (m.other) {
      const ok = m.other.iata || m.other.icao;
      const o = others.get(ok) || { code: ok, icao: m.other.icao, name: m.other.name, location: m.other.location, country: m.other.country, arr: 0, dep: 0 };
      o[m.dir]++;
      others.set(ok, o);
    }
    if (m.icaoType || m.type) {
      const tk = m.icaoType || m.type;
      const ty = types.get(tk) || { code: tk, name: m.type || tk, n: 0 };
      ty.n++;
      types.set(tk, ty);
    }
    list.push(m);
  }
  const by = (x) => -(x.arr + x.dep);
  const busiest = slots.reduce((b, s) => (s.arr + s.dep > (b ? b.arr + b.dep : 0) ? s : b), null);
  // In progress right now: flights with a route to or from here, in view.
  const active = [];
  for (const tr of tracks.values()) {
    const ap = settings.airport, idx = apIndex(tr.route, ap);
    if (idx < 0 && !tr.ground) continue;
    const r = tr.route, o = idx >= 0 ? r.airports[idx === 0 ? 1 : idx - 1] : null;
    const dir = tr.off ? 'dep' : idx === 0 ? 'dep' : idx > 0 && idx === r.airports.length - 1 ? 'arr' : tr.ground && !tr.air ? 'dep' : 'arr';
    active.push({ cs: tr.cs, hex: tr.hex, dir, d: Math.round(tr.d * 10) / 10, agl: tr.agl, other: o ? { iata: o.iata, icao: o.icao, name: o.name, location: o.location } : null, ground: !!tr.ground && !tr.air });
  }
  return {
    airport: settings.airport, period, from: P.from, to: P.to, prev: moves.length && moves[0].t < P.from ? P.prev : null, next: P.next > now ? null : P.next,
    since: moves[0]?.t || null, count: moves.length, backfill: backfillInfo(), totals: tot, slots, busiest: busiest && busiest.arr + busiest.dep ? busiest : null,
    airlines: [...airlines.values()].sort((a, b) => by(a) - by(b)), others: [...others.values()].sort((a, b) => by(a) - by(b)).slice(0, 40),
    flights: [...flights.values()].sort((a, b) => by(a) - by(b) || b.last - a.last).slice(0, 200).map((f) => ({ ...f, others: [...f.others] })),
    types: [...types.values()].sort((a, b) => b.n - a.n).slice(0, 15), list: list.reverse().slice(0, 500), active: active.sort((a, b) => a.d - b.d),
  };
}

// Regular flights: each airline callsign's arrivals or departures over the last `days` days, grouped. Regular when seen
// on 3 or more days at much the same time of day (within ±40 min on average); its days of the week are those it flew
// on at least half the weeks it was being logged.
function airportSchedule(days = 56, filter = {}) {
  const now = Date.now(), since = now - days * 86400_000, groups = new Map(), keep = moveFilter(filter);
  for (let i = firstAt(since); i < moves.length; i++) {
    const m = moves[i];
    if (!m.al || !keep(m)) continue;
    const k = m.dir + m.cs;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const dayStart = (t) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const today = dayStart(now), out = [];
  for (const list of groups.values()) {
    const byDay = new Map();
    for (const m of list) byDay.set(dayStart(m.t), m); // one per day (the last)
    if (byDay.size < 2) continue;
    const ms = [...byDay.values()];
    // Time of day as an angle, so 23:50 and 00:10 average to midnight.
    const mins = ms.map((m) => {
      const d = new Date(m.t);
      return d.getHours() * 60 + d.getMinutes();
    });
    const ang = mins.map((x) => (x / 1440) * 2 * Math.PI);
    const mean = ((Math.atan2(ang.reduce((s, a) => s + Math.sin(a), 0), ang.reduce((s, a) => s + Math.cos(a), 0)) / (2 * Math.PI)) * 1440 + 1440) % 1440;
    const spread = mins.reduce((s, x) => s + Math.min(Math.abs(x - mean), 1440 - Math.abs(x - mean)), 0) / mins.length;
    // Weekdays: how often it flew on each, out of how many of that weekday it could have (since first seen).
    const first = Math.max(dayStart(ms[0].t), dayStart(since)), flew = Array(7).fill(0), could = Array(7).fill(0);
    for (const t of byDay.keys()) flew[new Date(t).getDay()]++;
    for (let t = first; t <= today; t = dayStart(t + 36 * 3600_000)) could[new Date(t).getDay()]++;
    const wd = flew.map((n, i) => n > 0 && n >= Math.max(1, could[i] * 0.5));
    const expected = could.reduce((s, n, i) => s + (wd[i] ? n : 0), 0);
    const regular = byDay.size >= 3 && spread <= 40;
    const top = (f) => {
      const c = new Map();
      for (const m of ms) {
        const v = f(m);
        if (v) c.set(v, (c.get(v) || 0) + 1);
      }
      return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    };
    const last = ms[ms.length - 1], oKey = top((m) => m.other && (m.other.iata || m.other.icao));
    const other = ms.find((m) => m.other && (m.other.iata || m.other.icao) === oKey)?.other || null;
    // Next one expected: the next day on its pattern, at its usual time, from now.
    let next = null;
    if (regular) {
      for (let k = 0; k < 8 && !next; k++) {
        const d = new Date(today + k * 86400_000 + 3 * 3600_000);
        const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(mean / 60), Math.round(mean % 60)).getTime();
        if (wd[d.getDay()] && t > now - 30 * 60000) next = t;
      }
    }
    out.push({
      dir: last.dir, cs: last.cs, fn: top((m) => m.fn) || last.fn || '', al: last.al, aln: last.aln || vrs[last.al]?.name || airlineNames[last.al]?.name || last.al,
      other, time: Math.round(mean), spread: Math.round(spread), days: wd, flew, seen: byDay.size, expected,
      rate: expected ? Math.min(1, byDay.size / expected) : 0, first: ms[0].t, last: last.t, type: top((m) => m.icaoType || m.type), regular, next,
    });
  }
  return { airport: settings.airport, days, since: moves[0]?.t || null, backfill: backfillInfo(), flights: out.sort((a, b) => a.time - b.time) };
}

// ---- polling ---------------------------------------------------------------

let last = null; // {now, messages}
let current = []; // the latest aircraft.json list, for /api/classes
let lastOk = 0, lastErr = null, acCount = 0, polling = false;

async function poll() {
  if (polling) return;
  polling = true;
  try {
    if (!rx) {
      // LAT/LON in .env win; otherwise the position PiAware was set up with (an aggregator needs LAT/LON).
      const r = env('LAT') && env('LON') ? {} : AGG ? {} : await getJson(`${PIAWARE}${SKYAWARE}data/receiver.json`);
      rx = { lat: num('LAT', r.lat), lon: num('LON', r.lon) };
      if (!Number.isFinite(rx.lat) || !Number.isFinite(rx.lon)) {
        rx = null;
        throw new Error(AGG ? `SOURCE=${SOURCE} needs LAT and LON (the centre of your area) in .env` : 'receiver position unknown: set LAT and LON in .env');
      }
    }
    if (AGG && Date.now() < aggNextAt) return; // not this tick: the aggregator is polled at its own pace
    const d = AGG ? await fetchAggregator() : await getJson(`${PIAWARE}${SKYAWARE}data/aircraft.json`);
    if (last && d.now <= last.now) return;
    if (!AGG) recordCoverage(d, d.now * 1000); // coverage is about your own receiver's range
    await checkAlerts(d);
    try {
      trackMovements(d);
    } catch (e) {
      log('airport log:', e.message);
    }
    last = { now: d.now, messages: d.messages };
    lastOk = Date.now();
    lastErr = null;
    acCount = d.aircraft.length;
    current = d.aircraft;
  } catch (e) {
    lastErr = e.message;
  } finally {
    polling = false;
  }
}

// ---- aggregator source ------------------------------------------------------
let aggPayload = null; // the latest aircraft.json built from the aggregator, served to the card
let aggNextAt = 0, aggWait = 0; // polite pacing: AGG.every between requests, backing off on 429
async function fetchAggregator() {
  const r = await fetchT(AGG.url(rx.lat.toFixed(4), rx.lon.toFixed(4), RADIUS_NM), { headers: { 'User-Agent': 'adsb-monitor (https://github.com/jchisholm59/adsb-monitor)' } }, 8000);
  if (r.status === 429) {
    const ra = Number(r.headers.get('retry-after')) * 1000;
    aggWait = Number.isFinite(ra) && ra > 0 ? ra : Math.min(60_000, Math.max(AGG.every * 2, aggWait * 2));
    aggNextAt = Date.now() + aggWait;
    throw new Error(`${AGG.name} is rate-limiting (HTTP 429): waiting ${Math.round(aggWait / 1000)} s`);
  }
  aggWait = 0;
  aggNextAt = Date.now() + AGG.every;
  if (!r.ok) throw new Error(`${AGG.name} HTTP ${r.status}`);
  const j = await r.json();
  const nowS = (j.now > 1e11 ? j.now / 1000 : j.now) || Date.now() / 1000;
  const aircraft = (j.ac || j.aircraft || []).map((a) => ({ ...a, seen: a.seen ?? 0, seen_pos: a.seen_pos ?? a.seen ?? 0 }));
  const d = { now: nowS, messages: 0, aircraft };
  aggPayload = JSON.stringify(d);
  return d;
}
const sourceInfo = () => (AGG ? { name: AGG.name, url: AGG.home, license: AGG.license, radius: RADIUS_NM } : null);

// ---- HTTP -----------------------------------------------------------------

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, authorization' };

// CesiumJS for the 3D views (dist/cesium/, 13 MB, shipped with the card). Revalidated by ETag, so a new Cesium version
// is picked up at once (its Workers too), and text files are gzipped once and kept in memory.
const CESIUM_DIR = path.join(__dirname, 'dist', 'cesium');
const cesiumGz = new Map();
function sendCesium(req, res, rel) {
  const file = path.join(CESIUM_DIR, rel);
  if (!file.startsWith(CESIUM_DIR + path.sep)) return sendJson(res, { error: 'not found' }, 404);
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, { error: 'not found' }, 404);
    const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
    const ext = path.extname(file);
    const gzip = /^\.(js|css|json|svg|xml)$/.test(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding', ...CORS };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, h);
      return res.end();
    }
    fs.readFile(file, (err, buf) => {
      if (err) return sendJson(res, { error: 'not found' }, 404);
      if (gzip) {
        const c = cesiumGz.get(file);
        if (c?.etag === etag) buf = c.buf;
        else cesiumGz.set(file, { etag, buf: (buf = zlib.gzipSync(buf)) });
        h['Content-Encoding'] = 'gzip';
      }
      res.writeHead(200, h);
      res.end(buf);
    });
  });
}

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 100_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

let piStatus = null, piStatusAt = 0;
async function piawareStatus() {
  if (Date.now() - piStatusAt > 25_000) {
    piStatusAt = Date.now();
    try {
      piStatus = await getJson(`${PIAWARE}/status.json`);
    } catch (e) {
      piStatus = null;
    }
  }
  return piStatus;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.xml': 'application/xml' };
// Files are versioned by their modification time (index.html's __V__), so browsers pick up a new card at once.
function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, { error: 'not found' }, 404);
    const ext = path.extname(file);
    if (ext === '.html') buf = Buffer.from(buf.toString().replaceAll('__V__', String(Math.round(fs.statSync(path.join(__dirname, 'dist', 'skyaware-card.js')).mtimeMs))));
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...CORS });
    res.end(buf);
  });
}

async function proxy(req, res, url) {
  try {
    const r = await fetchT(PIAWARE + url.pathname + url.search, {}, 8000);
    const h = { ...CORS, 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    res.writeHead(r.status, h);
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    sendJson(res, { error: e.message }, 502);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    // The card's receiver data: proxied from PiAware, or built from the aggregator (aircraft + a receiver at LAT/LON).
    if (req.method === 'GET' && AGG && (p.startsWith(SKYAWARE) || p === '/status.json')) {
      if (p === SKYAWARE + 'data/aircraft.json' && aggPayload) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ...CORS });
        return res.end(aggPayload);
      }
      if (p === SKYAWARE + 'data/receiver.json' && rx) return sendJson(res, { version: `aggregator ${AGG.name}`, refresh: POLL_MS, history: 0, lat: rx.lat, lon: rx.lon, source: sourceInfo() });
      return sendJson(res, { error: `no ${p} with SOURCE=${SOURCE}` }, 404);
    }
    if (req.method === 'GET' && (p.startsWith(SKYAWARE) || p === '/status.json')) return proxy(req, res, url);
    if (p === '/api/status') {
      return sendJson(res, {
        ok: !lastErr && Date.now() - lastOk < 15_000, lastPoll: lastOk, error: lastErr, aircraft: acCount, rx,
        piaware: AGG ? null : await piawareStatus(), source: sourceInfo(), webhook: !!HA_WEBHOOK, ntfy: !!NTFY_URL, quiet: inQuiet(),
        db: { military: DB.mil.size, helicopters: DB.heli.size, loadedAt: DB.loadedAt, error: DB.error },
      });
    }
    if (p === '/api/coverage') {
      const { today: _t, ...c } = cov;
      return sendJson(res, { ...c, rx, buckets: BUCKETS, bands: BANDS.map(([b, lo, hi]) => ({ band: b, lo: Math.max(lo, 0), hi: hi > 1e8 ? null : hi })) });
    }
    if (p === '/api/auth') return sendJson(res, AUTH.status(req));
    if (p === '/api/login' && req.method === 'POST') {
      const r = await AUTH.login(req, (await body(req)).password);
      return sendJson(res, r.body, r.status);
    }
    // The owner's side: alert settings, watched flights, the alert history and test alerts.
    // The Local Airport tab: everyone can look; only the owner can change the airport.
    if (p === '/api/airport/stats' || p === '/api/airport/schedule') {
      const q = url.searchParams, f = { al: q.get('al') || '', dir: q.get('dir') || '', q: q.get('q') || '' };
      if (!settings.airport) return sendJson(res, { airport: null, error: 'no airport set' });
      return sendJson(res, p.endsWith('stats') ? airportStats(q.get('period') || 'day', Number(q.get('at') || NaN), f)
        : airportSchedule(Math.max(7, Math.min(365, Number(q.get('days')) || 56)), f));
    }
    if (p === '/api/airport/nearby') return sendJson(res, { airport: settings.airport, rx, nearby: await nearbyAirports().catch(() => []) });
    if (p === '/api/airport/set' && req.method === 'POST') {
      if (!AUTH.isAdmin(req)) return sendJson(res, { error: 'sign in to change the airport' }, 401);
      const r = await setAirport((await body(req)).code);
      return sendJson(res, r.body, r.status);
    }
    if (/^\/api\/(settings|watch|alerts|test-alert)$/.test(p) && !AUTH.isAdmin(req)) return sendJson(res, { error: 'sign in to change alerts' }, 401);
    if (p === '/api/settings' && req.method === 'GET') return sendJson(res, settings);
    if (p === '/api/settings' && (req.method === 'PUT' || req.method === 'POST')) return sendJson(res, await updateSettings(await body(req)));
    if (p === '/api/watch' && req.method === 'POST') {
      const b = await body(req);
      const cs = String(b.callsign || '').toUpperCase();
      const list = settings.watch.map((w) => w.callsign);
      return sendJson(res, await updateSettings({ watch: b.remove ? list.filter((x) => x !== cs) : [...list, cs] }));
    }
    if (p === '/api/routes') {
      const out = {};
      for (const a of current || []) {
        const cs = callsign(a), c = cs && routes.get(cs);
        if (c) out[cs] = c.r;
      }
      return sendJson(res, { error: routeErr, routes: out });
    }
    if (p === '/api/alerts') return sendJson(res, alerts.slice(-100).reverse());
    // Military / helicopter flags for the aircraft in view (the card can't see the aircraft database itself).
    if (p === '/api/classes') {
      const out = {};
      for (const a of current) {
        const mil = isMilitary(a), heli = isHeli(a);
        if (!mil && !heli) continue;
        const rec = DB.mil.get(a.hex) || DB.heli.get(a.hex);
        const op = mil ? milOperator(a.hex, callsign(a), rec?.owner, rec?.reg) : null;
        out[a.hex] = { mil, heli, ...(rec ? { type: rec.type, desc: rec.desc, reg: rec.reg, owner: rec.owner } : {}), ...(op ? { op: op.code, opName: op.name } : {}) };
      }
      return sendJson(res, out);
    }
    if (p === '/api/test-alert' && req.method === 'POST') {
      const rec = await send({ kind: 'test', priority: 'normal', tag: 'adsb-test', title: '✈️ ADS-B alerts are working', message: `Test from adsb-monitor at ${hhmm(Date.now())}.`, image: '' });
      return sendJson(res, rec);
    }
    // The standalone dashboard: the card without Home Assistant (web/), the card itself (dist/), optional settings.
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return sendFile(res, path.join(__dirname, 'web', 'index.html'));
    if (req.method === 'GET' && p.startsWith('/dist/cesium/')) return sendCesium(req, res, p.slice('/dist/cesium/'.length));
    if (req.method === 'GET' && /^\/(web|dist)\/[\w.-]+$/.test(p)) return sendFile(res, path.join(__dirname, p));
    if (req.method === 'GET' && p === '/card-config.json') return sendJson(res, { ...(CESIUM_TOKEN ? { cesium_token: CESIUM_TOKEN } : {}), ...(SDR ? { sdr: SDR } : {}), ...readJson(path.join(DATA_DIR, 'card.json'), {}) });
    if (p === '/api') {
      return sendJson(res, { service: 'adsb-monitor', endpoints: ['/api/status', '/api/coverage', '/api/settings', '/api/watch', '/api/alerts', '/api/routes', '/api/classes', '/api/test-alert', '/api/airport/stats', '/api/airport/schedule', '/api/airport/nearby', '/api/airport/set', '/api/auth', '/api/login', SKYAWARE, '/status.json'] });
    }
    sendJson(res, { error: 'not found' }, 404);
  } catch (e) {
    sendJson(res, { error: e.message }, 500);
  }
});

// A port that's taken is usually an older copy still running: it keeps answering (with the new dashboard files, but none
// of the new requests) while this one restarts over and over, so say so plainly in the log.
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`${new Date().toISOString()} port ${PORT} is already in use, so adsb-monitor can't start.
  Another program, often an older copy of adsb-monitor, is answering there instead of this one.
  Find it:  sudo ss -ltnp 'sport = :${PORT}'   (macOS: sudo lsof -nP -iTCP:${PORT} -sTCP:LISTEN)
  Look for a second copy in pm2 list, sudo pm2 list, systemd, Docker or a Home Assistant add-on; stop it, then
  restart this one. Or give this one another port: PORT in .env.`);
  process.exit(1);
});

server.listen(PORT, () => log(`adsb-monitor on :${PORT} (dashboard at /), ${AGG ? `aircraft from ${AGG.name} (${RADIUS_NM} nm around LAT/LON)` : `PiAware ${PIAWARE}${SKYAWARE}${SOURCE !== 'piaware' ? ` (unknown SOURCE=${SOURCE}: use piaware, adsb.lol or adsb.fi)` : ''}`}, alerts: ${[HA_WEBHOOK && 'HA webhook', NTFY_URL && 'ntfy'].filter(Boolean).join(' + ') || 'none set'}, ${AUTH.required ? 'guests read-only (ADMIN_PASSWORD set)' : 'no sign-in (ADMIN_PASSWORD not set)'}`));
setInterval(poll, POLL_MS);
setInterval(backfillStep, 20_000); // OpenSky history, one request a minute at most
setInterval(refreshRoutes, 30_000); // adsb.im asks for batches at least 30 s apart
setTimeout(refreshRoutes, 5000);
poll();
setInterval(saveCoverage, SAVE_MS);
loadDb();
loadAirport();
loadVrs();
setInterval(loadVrs, 86400_000);
setInterval(loadDb, 86400_000); // re-downloads when the file is a week old
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    saveCoverage();
    process.exit(0);
  });
}
