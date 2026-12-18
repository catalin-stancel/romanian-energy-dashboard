'use strict';
// Battery ACTION for passive balancing (user 2026-10-28): what to do with the batteries in the CURRENT interval and
// the NEXT one (the only horizons where the live boundary state is a reading, not a forecast). Direction-only rule:
// never act against the visible sign — discharge into a deficit, charge into a surplus, hold when the sign is flat.
// REAL DATA ONLY: live sold−plan deviation (Transelectrica feed), battery discharge level + its slope, the battery
// behaviour mode, scheduled mFRR (published up to ~7 min before the interval), the last published imbalance price
// and aFRR activation, hydro headroom. No model estimate. Every reading is logged (bat_action) so the decision
// record exists: timestamp, inputs, action — the ANRE answer if passive balancing is ever questioned.
//
// Evidence behind the thresholds (October 2026 studies, see memory project_bal_column / project_pi_plan_v3):
//   price = VWAP of activation in the direction of the FINAL imbalance; aFRR-up spikes 3,000–6,500, scheduled mFRR ~1,750;
//   scheduled mFRR-down ≥300 MW → median price −100, 60% negative (≥450 → 73%); hydro <400 MW doubles the surplus tail;
//   sold−plan persistence inside/next interval 0.93–0.97; unintended deviation p1/p99 −253/+215 MW.

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS bat_action (
    date_ro TEXT, isp INTEGER, target TEXT, at TEXT, action TEXT, strength TEXT, score INTEGER,
    dev REAL, storage REAL, st_slope REAL, hydro REAL, m_sch REAL, last_price REAL, reasons TEXT,
    PRIMARY KEY (date_ro, isp, target, at)
  ); CREATE INDEX IF NOT EXISTS ix_bat_di ON bat_action(date_ro, isp);`);
  for (const c of ['exp_price REAL', 'bar REAL']) { try { db.exec('ALTER TABLE bat_action ADD COLUMN ' + c); } catch { /* exists */ } }
  // our own VPP as read from yg-core-platform (core_platform.js), one row per minute — the SoC column of the Predict page
  db.exec(`CREATE TABLE IF NOT EXISTS vpp_state (
    date_ro TEXT, isp INTEGER, at TEXT, vpp_id TEXT, soc REAL, installed_mwh REAL,
    export_cur REAL, export_next REAL, import_cur REAL, import_next REAL,
    PRIMARY KEY (date_ro, isp, at)
  );`);
}

// ---------------------------------------------------------------------------------------------------------------------
// EXPORT ECONOMICS (user 2026-11-02): "getting surplus power at 1,300 and selling at 1,800 in a deficit doesn't work — the
// power also carries network charges; export must go where aFRR activations make the price". No config: the bar follows the
// price the column's own CHARGE calls actually paid (last 7 days, settled), the expected price comes from the history of
// intervals that looked like this one at decision time. Until the VPP state of charge + PI prices are wired in (planned),
// two assumptions stand in for the contract: ~400 RON/MWh withdrawal network charges and 88% round-trip efficiency.
const NET_T = 400, ETA = 0.88, MARGIN = 200;
const mpB = (v) => v == null ? 'na' : v < 1500 ? 'lo' : v < 2000 ? 'mid' : v < 2500 ? 'hi' : 'vhi';
const stB = (v) => v == null ? 'na' : v < 50 ? 'low' : v < 150 ? 'mid' : 'high';
const hrB = (isp) => { const h = Math.floor((isp - 1) / 4); return h < 7 ? 'night' : h < 17 ? 'day' : 'eve'; };
const lpB = (v) => v == null ? 'na' : v < 300 ? 'floor' : v < 600 ? 'lo' : v < 1000 ? 'mid' : 'hi';
const mgB = (v) => v == null ? 'na' : v < 80 ? 'mild' : v < 150 ? 'mid' : 'big';
const q = (a, f) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) * f)] : null; };
let _tbl = null, _tblAt = 0;
// price table: settled intervals of the last 60 days keyed by what was visible at decision time. Rebuilt hourly (one scan).
function priceTable(db) {
  if (_tbl && Date.now() - _tblAt < 3600000) return _tbl;
  const T = { def: new Map(), sur: new Map(), surAll: [] };
  try {
    const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const rows = db.prepare(`SELECT p.date_ro d, p.isp, p.value price, si.value si, mp.value mp1, lp.value lp2, ms.value ms0, st.st
      FROM series p JOIN series si ON si.series='damas_est_sys_imbalance' AND si.date_ro=p.date_ro AND si.isp=p.isp
      LEFT JOIN series qu ON qu.series='damas_qup' AND qu.date_ro=p.date_ro AND qu.isp=p.isp
      LEFT JOIN series qd ON qd.series='damas_qdn' AND qd.date_ro=p.date_ro AND qd.isp=p.isp
      LEFT JOIN series mp ON mp.series='damas_mp_afrr_up' AND mp.date_ro=p.date_ro AND mp.isp=p.isp-1
      LEFT JOIN series lp ON lp.series='damas_est_price_pos' AND lp.date_ro=p.date_ro AND lp.isp=p.isp-2
      LEFT JOIN series ms ON ms.series='damas_mp_mfrr_up_sch' AND ms.date_ro=p.date_ro AND ms.isp=p.isp
      LEFT JOIN (SELECT date_ro, isp, AVG(storage) st FROM sen_live WHERE date_ro>=? AND storage IS NOT NULL GROUP BY date_ro, isp) st ON st.date_ro=p.date_ro AND st.isp=p.isp
      WHERE p.series='damas_est_price_pos' AND p.date_ro>=? AND NOT (qu.value=0 AND qd.value=0)`).all(since, since);
    const add = (m, k, v) => { (m.get(k) || m.set(k, []).get(k)).push(v); };
    for (const r of rows) {
      if (r.si < 0) { const k1 = mpB(refPrice(r.ms0, r.mp1, r.lp2)), k2 = stB(r.st), k3 = hrB(r.isp); add(T.def, k1 + '|' + k2 + '|' + k3, r.price); add(T.def, k1 + '|' + k2, r.price); add(T.def, k1, r.price); add(T.def, '*', r.price); }
      else if (r.si > 0) { const k1 = lpB(r.lp2), k2 = mgB(r.si); add(T.sur, k1 + '|' + k2, r.price); add(T.sur, k2, r.price); add(T.sur, '*', r.price); T.surAll.push(r.price); }
    }
  } catch { /* history missing */ }
  _tbl = T; _tblAt = Date.now(); return T;
}
const refPrice = (...v) => { const a = v.filter((x) => x != null && x > 0); return a.length ? Math.max(...a) : null; };
const pick = (m, keys) => { for (const k of keys) { const a = m.get(k); if (a && a.length >= 12) return { key: k, n: a.length, p25: q(a, 0.25), med: q(a, 0.5), p75: q(a, 0.75) }; } return null; };
// expected DEFICIT price for this interval given the live evidence; expected SURPLUS price (what a charge would pay)
function expectDeficit(T, f, forNext) {
  const sch = forNext ? f.schPriceN : f.schPriceL;
  const ref = refPrice(sch, f.lastMpAge != null && f.lastMpAge <= 2 ? f.lastMp : null, f.lastPriceAge != null && f.lastPriceAge <= 3 ? f.lastPrice : null);
  const k1 = mpB(ref), k2 = stB(f.storage), k3 = hrB(f.isp + (forNext ? 1 : 0));
  const e = pick(T.def, [k1 + '|' + k2 + '|' + k3, k1 + '|' + k2, k1, '*']); if (!e) return null;
  e.ref = ref; e.sch = sch > 0 ? sch : null;
  if (e.sch) { const floor = 0.9 * e.sch; e.p25 = Math.max(e.p25, floor); e.med = Math.max(e.med, floor); e.p75 = Math.max(e.p75, floor); } // scheduled mFRR-up marginal = floor
  return e;
}
function expectSurplus(T, f, dev) { const k1 = lpB(f.lastPrice), k2 = mgB(dev == null ? null : Math.abs(dev)); return pick(T.sur, [k1 + '|' + k2, k2, '*']); }
let _cb = null, _cbAt = 0;
// charge basis = what the column's own CHARGE calls paid (settled, last 7 days); the export bar grosses it up by the assumed
// network charges and losses. Falls back to the 60-day median surplus price when the log is thin.
function costBasis(db, T) {
  if (_cb && Date.now() - _cbAt < 600000) return _cb;
  let paid = [];
  try {
    const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    paid = db.prepare(`SELECT p.value price FROM (SELECT date_ro, isp, MAX(at) at FROM bat_action WHERE target='cur' AND date_ro>=? GROUP BY date_ro, isp) l
      JOIN bat_action b ON b.date_ro=l.date_ro AND b.isp=l.isp AND b.target='cur' AND b.at=l.at AND b.action='CHARGE'
      JOIN series p ON p.series='damas_est_price_pos' AND p.date_ro=b.date_ro AND p.isp=b.isp
      LEFT JOIN series qu ON qu.series='damas_qup' AND qu.date_ro=b.date_ro AND qu.isp=b.isp
      LEFT JOIN series qd ON qd.series='damas_qdn' AND qd.date_ro=b.date_ro AND qd.isp=b.isp
      WHERE NOT (qu.value=0 AND qd.value=0)`).all(since).map((r) => r.price);
  } catch { /* table missing */ }
  const surMed = q(T.surAll, 0.5) ?? 450;
  const basis = paid.length >= 5 ? q(paid, 0.5) : surMed;
  _cb = { basis: Math.round(basis), nPaid: paid.length, bar: Math.round((basis + NET_T) / ETA + MARGIN), chargeBar: Math.round(surMed + 150), surMed: Math.round(surMed) };
  _cbAt = Date.now(); return _cb;
}

// Live features for interval `isp` of `date`. sf = latest liveSenFilter() reading (may be null). pub = bal_model pageData().pub
// (per-isp aFRR/mFRR energy, scheduled mFRR included forward). prices = Map isp → published imbalance price (RON/MWh).
function features(db, date, isp, sf, stMode, pub, prices, nowIsp) {
  const f = { isp, dev: null, devNow: null, storage: null, stSlope: null, hydro: null, stMode: stMode ? stMode.mode : null, mUpL: 0, mDnL: 0, mUpN: 0, mDnN: 0, lastPrice: null, lastPriceAge: null, lastAfrr: null, n: 0 };
  try {
    const r = db.prepare('SELECT AVG(plan - sold) dev, COUNT(*) n FROM sen_live WHERE date_ro=? AND isp=? AND sold IS NOT NULL AND plan IS NOT NULL').get(date, isp);
    if (r && r.n) { f.dev = r.dev; f.n = r.n; }
    // battery slope: mean of the last 3 min vs the 3 min before (MW per 3 min; + = ramping up = deficit response)
    const t = Date.now();
    const s1 = db.prepare('SELECT AVG(storage) v FROM sen_live WHERE ts_ms>? AND storage IS NOT NULL').get(t - 180000);
    const s0 = db.prepare('SELECT AVG(storage) v FROM sen_live WHERE ts_ms>? AND ts_ms<=? AND storage IS NOT NULL').get(t - 360000, t - 180000);
    if (s1 && s0 && s1.v != null && s0.v != null) f.stSlope = s1.v - s0.v;
    // wind fleet change over the last 10 min (MW): a drop matching a running mFRR-down = the activation landing on wind farms
    const w1 = db.prepare('SELECT AVG(wind) v FROM sen_live WHERE ts_ms>? AND wind IS NOT NULL').get(t - 120000);
    const w0 = db.prepare('SELECT AVG(wind) v FROM sen_live WHERE ts_ms>? AND ts_ms<=? AND wind IS NOT NULL').get(t - 720000, t - 600000);
    f.wind10 = w1 && w0 && w1.v != null && w0.v != null ? w1.v - w0.v : null;
  } catch { /* table/column may be missing */ }
  if (sf) {
    if (sf.sold != null && sf.plan != null) f.devNow = sf.plan - sf.sold;
    if (f.dev == null && f.devNow != null) f.dev = f.devNow;
    if (sf.storage != null) f.storage = sf.storage;
    if (sf.hydro != null) f.hydro = sf.hydro;
  }
  try {
    const np = db.prepare("SELECT isp, value FROM series WHERE date_ro=? AND series='damas_notif_prod' AND isp IN (?,?,?)").all(date, isp - 1, isp, isp + 1);
    const m = new Map(np.map((r) => [r.isp, r.value]));
    f.planStepL = m.has(isp) && m.has(isp - 1) ? m.get(isp) - m.get(isp - 1) : null;
    f.planStepN = m.has(isp + 1) && m.has(isp) ? m.get(isp + 1) - m.get(isp) : null;
  } catch { f.planStepL = f.planStepN = null; }
  const mw = (o, k) => (o && o[k] ? 4 * o[k] : 0);
  const pL = pub && pub.get(isp), pN = pub && pub.get(isp + 1);
  f.mUpL = mw(pL, 'mU'); f.mDnL = mw(pL, 'mD'); f.mUpN = mw(pN, 'mU'); f.mDnN = mw(pN, 'mD');
  // PRE-ACTIVATION deviation = Real − True X-B: once Transelectrica activates mFRR the flow is pulled back toward schedule, so
  // sold−plan alone understates the deficit (2026-10-28 11:30: dev −1 MW with 350 MW mFRR up scheduled and price 3,700). Same
  // identity as the True Cross border column. aFRR is only known afterwards, so this still understates an aFRR-covered deficit.
  f.devTrue = f.dev == null ? null : f.dev - (f.mUpL - f.mDnL);
  f.devNowTrue = f.devNow == null ? null : f.devNow - (f.mUpL - f.mDnL);
  if (prices) for (let k = (nowIsp || isp) - 1; k >= Math.max(1, (nowIsp || isp) - 8); k--) { const p = prices.get(k); if (p != null) { f.lastPrice = p; f.lastPriceAge = (nowIsp || isp) - k; break; } }
  if (pub) for (let k = (nowIsp || isp) - 1; k >= Math.max(1, (nowIsp || isp) - 6); k--) { const p = pub.get(k); if (p && p.any) { f.lastAfrr = 4 * (p.aU - p.aD); break; } }
  f.lastMp = null; f.lastMpAge = null;
  try { // aFRR-up marginal price of the latest settled interval (marginalPricesOverview lands ~3 min after the interval ends)
    const r = db.prepare("SELECT isp, value FROM series WHERE date_ro=? AND series='damas_mp_afrr_up' AND isp<? AND isp>=? AND value>0 ORDER BY isp DESC LIMIT 1").get(date, nowIsp || isp, (nowIsp || isp) - 4);
    if (r) { f.lastMp = r.value; f.lastMpAge = (nowIsp || isp) - r.isp; }
  } catch { /* series missing */ }
  f.prevMpUp = f.prevMpDn = null; // both aFRR marginals of the interval that just ended, zero included (0 = that direction was not used)
  f.prevAfrrNet = null; // aFRR energy of the interval that just ended, up − down (MWh); null until published
  try { // read by time, not by (date, isp − 1): the interval before the first one of the RO day belongs to the previous date
    const prevTs = new Date(Math.floor(Date.now() / 900000) * 900000 - 900000).toISOString();
    let aU = null, aD = null;
    for (const r of db.prepare("SELECT series, value FROM series WHERE ts_utc=? AND series IN ('damas_mp_afrr_up','damas_mp_afrr_down','damas_abe_afrr_up','damas_abe_afrr_down')").all(prevTs)) {
      if (r.series === 'damas_mp_afrr_up') f.prevMpUp = r.value; else if (r.series === 'damas_mp_afrr_down') f.prevMpDn = r.value;
      else if (r.series === 'damas_abe_afrr_up') aU = r.value; else aD = r.value;
    }
    if (aU != null && aD != null) f.prevAfrrNet = aU - aD;
  } catch { /* series missing */ }
  f.schPriceL = f.schPriceN = null;
  try { // scheduled mFRR-up marginal price (marginalPricesOverview, mFRR_Up_Scheduled) — known at/just before the interval start
    for (const r of db.prepare("SELECT isp, value FROM series WHERE date_ro=? AND series='damas_mp_mfrr_up_sch' AND isp IN (?,?) AND value>0").all(date, isp, isp + 1)) { if (r.isp === isp) f.schPriceL = r.value; else f.schPriceN = r.value; }
  } catch { /* series missing */ }
  f.schPriceDnL = f.schPriceDnN = null;
  try { // scheduled mFRR-DOWN marginal price (mFRR_Down_Scheduled): what a charge under mFRR down pays. Sep 1 – Nov 12 2026: in 1,032
    // surplus intervals with down scheduled the settled price sat within ±50 RON of it 82% of the time (median +3, p10 −74, p90 +41).
    for (const r of db.prepare("SELECT isp, value FROM series WHERE date_ro=? AND series='damas_mp_mfrr_down_sch' AND isp IN (?,?)").all(date, isp, isp + 1)) { if (r.isp === isp) f.schPriceDnL = r.value; else f.schPriceDnN = r.value; }
  } catch { /* series missing */ }
  try { f.damas = damasState(damasRows(db)); } catch { f.damas = null; }
  try { const T = priceTable(db); f.expDefL = expectDeficit(T, f, false); f.expDefN = expectDeficit(T, f, true); f.expSur = expectSurplus(T, f, f.devTrue != null ? f.devTrue : f.dev); f.econ = costBasis(db, T); } catch { f.expDefL = f.expDefN = f.expSur = f.econ = null; }
  return f;
}

// Score the deficit evidence (+) vs surplus evidence (−) and turn it into an action. forNext = the interval after the live one:
// same live state (persistence 0.93–0.97) but its own scheduled mFRR and a higher bar.
// PRICE GATE (2026-12-18): a discharge is called for a price of PRICE_OK or more ("acceptable"), PRICE_GOOD or more = "good" (strong)
const PRICE_OK = 2200, PRICE_GOOD = 2500, GATE_RAW_MAX = 100, GATE_PREV_MIN = 1500;
const AFRR_TRIGGER = 1750, AFRR_STRONG = 2000, AFRR_WEAK = 1500, AFRR_DEV_MAX = 20; // aFRR-in-use: marginal (RON) for the flat-deviation trigger, for strong, for lean; highest deviation
// REAL VPP STATE (2026-12-08): the market rules know nothing about our own batteries. vpp = the latest snapshot of
// core_platform.js ({ at, socPct, exportMW: { current, next }, importMW: { current, next } }), read every minute. It can only turn a
// DISCHARGE or a CHARGE into a HOLD, never create an action:
//   DISCHARGE → HOLD when the online devices have under VPP_MIN_MW left to export in that interval, or the fleet SoC is at or under VPP_SOC_EMPTY
//   CHARGE    → HOLD when they have under VPP_MIN_MW left to import in that interval, or the fleet SoC is at or over VPP_SOC_FULL
// The power figures lead: the SoC counts offline devices as empty, so it reads low when devices drop off. A snapshot older than
// VPP_MAX_AGE_MS (reads failing) is not applied — the market decision stands and the reason says so. No snapshot (poll off) → no change.
const VPP_MAX_AGE_MS = 5 * 60000, VPP_MIN_MW = 0.05, VPP_SOC_EMPTY = 5, VPP_SOC_FULL = 98;
const vnum = (v) => typeof v === 'number' && Number.isFinite(v);
const vppFresh = (vpp, nowMs = Date.now()) => !!vpp && nowMs - Date.parse(vpp.at) <= VPP_MAX_AGE_MS;
function vppGuard(action, vpp, forNext, nowMs) {
  if (!vpp || action === 'HOLD') return null;
  const ageMin = (nowMs - Date.parse(vpp.at)) / 60000;
  if (!vppFresh(vpp, nowMs)) return { hold: false, reason: `VPP state not applied: last read ${vnum(ageMin) ? Math.round(ageMin) + ' min ago' : 'at an unknown time'}` };
  const k = forNext ? 'next' : 'current', when = forNext ? 'the next interval' : 'this interval';
  const soc = vpp.socPct, mw = (action === 'DISCHARGE' ? vpp.exportMW : vpp.importMW)?.[k];
  const dir = action === 'DISCHARGE' ? 'export' : 'import';
  const state = `VPP${vpp.vppId != null ? ' ' + vpp.vppId : ''}: SoC ${vnum(soc) ? soc + ' %' : 'n/a'}, ${dir} available ${vnum(mw) ? mw + ' MW' : 'n/a'} for ${when}`;
  if (vnum(mw) && mw < VPP_MIN_MW) return { hold: true, reason: `→ HOLD: ${state} — nothing left to ${action === 'DISCHARGE' ? 'discharge' : 'charge'}` };
  if (action === 'DISCHARGE' && vnum(soc) && soc <= VPP_SOC_EMPTY) return { hold: true, reason: `→ HOLD: ${state} — batteries empty (SoC at or under ${VPP_SOC_EMPTY} %)` };
  if (action === 'CHARGE' && vnum(soc) && soc >= VPP_SOC_FULL) return { hold: true, reason: `→ HOLD: ${state} — batteries full (SoC at or over ${VPP_SOC_FULL} %)` };
  return { hold: false, reason: state };
}

// DAMAS FRESHNESS (2026-12-18): on 17 Dec DAMAS answered every request but published nothing new from 14:15 to 15:40 CET. The
// column read the missing mFRR schedule as "no mFRR scheduled" and kept deciding on prices and marginals that had stopped moving.
// Measured 18 Nov – 16 Dec: the data of an interval (aFRR-up marginal, realized consumption, activated reserve) lands a median
// 2 min after the interval ends, 97.5% within 10 min. So an interval is DUE DAMAS_LATE_MIN after its end, and:
//   stale      = the newest due interval has no data at all
//   recovering = data is flowing again, but one of the DAMAS_NEED newest due intervals arrived late or is still missing
// In both states DISCHARGE and CHARGE become HOLD (the market inputs are not trustworthy); 'ok' changes nothing. No rows at all
// (series missing, fresh database) → null → no change.
const DAMAS_HEARTBEAT = ['damas_mp_afrr_up', 'damas_cons_real', 'damas_act_reserve'], DAMAS_LATE_MIN = 10, DAMAS_NEED = 2, Q15 = 900000;
// rows = [{ ts_utc, first_seen }] of the heartbeat series for the last hours (any order, several series per interval)
function damasState(rows, nowMs = Date.now()) {
  if (!rows || !rows.length) return null;
  const seen = new Map(); // interval start ms → earliest first_seen ms
  for (const r of rows) { const t = Date.parse(r.ts_utc), fs = Date.parse(r.first_seen); if (!(fs <= nowMs)) continue; if (!seen.has(t) || seen.get(t) > fs) seen.set(t, fs); }
  const cur = Math.floor(nowMs / Q15) * Q15, late = DAMAS_LATE_MIN * 60000, due = [];
  let newest = null;
  for (let k = 1; k <= 8; k++) {
    const start = cur - k * Q15, end = start + Q15, fs = seen.get(start);
    if (fs != null && newest == null) newest = start;
    if (nowMs - end <= late) continue; // not due yet
    due.push({ start, status: fs == null ? 'missing' : fs - end <= late ? 'timely' : 'late' });
    if (due.length >= DAMAS_NEED) break;
  }
  const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }); // CET/CEST wall clock
  const behindMin = newest == null ? null : Math.round((nowMs - (newest + Q15)) / 60000);
  const bad = due.find((x) => x.status !== 'timely');
  const state = !bad ? 'ok' : due[0].status === 'missing' ? 'stale' : 'recovering';
  const last = newest == null ? 'no interval of the last 2 hours' : `${hhmm(newest)}–${hhmm(newest + Q15)} CET`;
  const text = state === 'ok' ? null : state === 'stale'
    ? `DAMAS STALE: newest interval with data is ${last}${behindMin != null ? ' (ended ' + behindMin + ' min ago)' : ''}; data normally lands within ${DAMAS_LATE_MIN} min — mFRR schedule, prices and marginals are not trustworthy`
    : `DAMAS RECOVERING: data is back (newest ${last}) but the ${hhmm(bad.start)} CET interval ${bad.status === 'late' ? 'arrived late' : 'is still missing'}; waiting for ${DAMAS_NEED} intervals in a row on time`;
  return { state, behindMin, text };
}
function damasRows(db, nowMs = Date.now()) {
  const from = new Date(Math.floor(nowMs / Q15) * Q15 - 9 * Q15).toISOString(), to = new Date(nowMs).toISOString();
  return db.prepare(`SELECT ts_utc, first_seen FROM series WHERE series IN (${DAMAS_HEARTBEAT.map(() => '?').join(',')}) AND ts_utc>=? AND ts_utc<?`).all(...DAMAS_HEARTBEAT, from, to);
}

function decide(f, forNext, nowMs = Date.now()) {
  const why = []; let s = 0;
  let dev = f.devTrue != null ? f.devTrue : f.dev, devNow = f.devNowTrue != null ? f.devNowTrue : f.devNow;
  if (dev == null) return { action: 'HOLD', strength: null, score: 0, reasons: ['no live deviation reading'] };
  const r0 = (v) => Math.round(v);
  // OVERSHOOT override (2026-10-29 04:30 CET): 220 MW mFRR-down scheduled against a fading +100 MW surplus → the system went −200 MW
  // and the batteries ramped 1→111 MW (aFRR up). The final direction was deficit, price 2,727 (aFRR-up VWAP), the down activation
  // excluded as counter-activation. So: raw deficit + batteries ramping while mFRR-down runs = deficit, no correction.
  const ramping = f.stMode === 'bal' || (f.stSlope != null && f.stSlope >= 40) || (f.storage != null && f.storage >= 80 && f.stSlope != null && f.stSlope > 0);
  let overshoot = false;
  // curtailment-induced deficit (user 2026-10-29): wind fell ≈ the scheduled down amount → the TSO curtailed wind against a surplus that
  // had already gone; the system crosses into deficit and aFRR up (batteries) is paid to fix it. Artificial, but it sets the price.
  const curtailed = f.mDnL > 0 && f.wind10 != null && f.wind10 <= -150 && f.dev != null && f.dev < 0;
  if (curtailed) why.push(`wind fleet ${r0(f.wind10)} MW in 10 min while ${r0(f.mDnL)} MW mFRR-down runs — curtailment-induced deficit (artificial, operator overshoot)`);
  if (f.mDnL > 0 && f.dev != null && f.dev <= -80 && (ramping || curtailed || f.dev <= -150)) { /* a raw deficit of 150+ MW while down-regulation runs is itself the overshoot tell */ dev = f.dev; devNow = f.devNow; overshoot = true; why.push(`OVERSHOOT: ${r0(f.mDnL)} MW mFRR-down running but the raw deviation is ${r0(f.dev)} MW and the batteries are ramping (aFRR up firing) — final direction deficit, no activation correction`); }
  const act = f.mUpL - f.mDnL; if (act && !overshoot) why.push(`pre-activation read: sold−plan ${f.dev >= 0 ? '+' : ''}${r0(f.dev)} MW − mFRR ${act >= 0 ? '+' : ''}${r0(act)} MW activated = ${dev >= 0 ? '+' : ''}${r0(dev)} MW (Real − True X-B)`);
  if (dev <= -150) { s += 2; why.push(`live deficit ${r0(-dev)} MW`); }
  else if (dev <= -80) { s += 1; why.push(`mild live deficit ${r0(-dev)} MW`); }
  else if (dev >= 150) { s -= 2; why.push(`live surplus +${r0(dev)} MW`); }
  else if (dev >= 80) { s -= 1; why.push(`mild live surplus +${r0(dev)} MW`); }
  else why.push(`deviation flat (${dev >= 0 ? '+' : ''}${r0(dev)} MW) — flip zone`);
  if (devNow != null && Math.abs(devNow - dev) >= 100) {
    if (devNow < dev && devNow < -80) { s += 1; why.push(`latest reading deepening the deficit (${r0(devNow)} MW now)`); }
    else if (devNow > dev && devNow > 80) { s -= 1; why.push(`latest reading deepening the surplus (+${r0(devNow)} MW now)`); }
  }
  if (f.stMode === 'bal' || (f.stSlope != null && f.stSlope >= 40)) { s += 1; why.push(f.stMode === 'bal' ? 'batteries in balancing mode (output tracking the import over plan = aFRR up)' : `batteries ramping +${r0(f.stSlope)} MW in 3 min`); }
  else if (f.stSlope != null && f.stSlope <= -40 && f.storage != null && f.storage < 60) { s -= 1; why.push(`batteries backing off (${r0(f.stSlope)} MW in 3 min) — aFRR up ending`); }
  let mUp = forNext ? f.mUpN : f.mUpL, mDn = forNext ? f.mDnN : f.mDnL;
  // plan-driven dispatch step of the target interval (notified production vs the previous interval): ≥300 MW votes with the sign it creates
  const ps = forNext ? f.planStepN : f.planStepL;
  if (ps != null && ps >= 300 && dev >= 40) { s -= 1; why.push(`notified production steps +${r0(ps)} MW ${forNext ? 'next interval' : 'this interval'} (plan dispatch) — surplus pressure`); }
  else if (ps != null && ps <= -300 && dev <= -40) { s += 1; why.push(`notified production steps ${r0(ps)} MW ${forNext ? 'next interval' : 'this interval'} (plan dispatch) — deficit pressure`); }
  else if (ps != null && Math.abs(ps) >= 300) why.push(`notified production steps ${ps >= 0 ? '+' : ''}${r0(ps)} MW ${forNext ? 'next interval' : 'this interval'} — watch for a flip`);
  if (overshoot) mDn = 0; // a counter-activation has no price effect — it must not vote
  if (curtailed && !forNext) { s += 1; }
  if (mUp > 0) { s += 1; why.push(`mFRR up ${r0(mUp)} MW scheduled ${forNext ? 'for the next interval' : 'this interval'} (price pinned ≥ ~1,750 while the deficit lasts)`); }
  if (mDn >= 300) { s -= 2; why.push(`mFRR down ${r0(mDn)} MW scheduled ${forNext ? 'for the next interval' : 'this interval'} — ${mDn >= 450 ? '73%' : '60%'} negative price historically`); }
  else if (mDn > 0) { s -= 1; why.push(`mFRR down ${r0(mDn)} MW scheduled ${forNext ? 'for the next interval' : 'this interval'}`); }
  // published price / aFRR are 2+ intervals old: persistence evidence, so they only vote WITH the live sign (a visible flip beats them;
  // 2026-10-28 13:15 RO: +105 MW live surplus was cancelled by a 2,085 RON price from the deficit two intervals earlier → wrong STOP)
  const liveDef = dev <= -40, liveSur = dev >= 40;
  if (f.lastPrice != null && f.lastPriceAge <= 5) {
    if (f.lastPrice > 1500 && liveDef) { s += 1; why.push(`last published price ${r0(f.lastPrice)} RON (${f.lastPriceAge} ISP ago) confirms`); }
    else if (f.lastPrice < 100 && liveSur) { s -= 1; why.push(`last published price ${r0(f.lastPrice)} RON (${f.lastPriceAge} ISP ago) confirms`); }
    else if ((f.lastPrice > 1500 && liveSur) || (f.lastPrice < 100 && liveDef)) why.push(`last published price ${r0(f.lastPrice)} RON is from the other regime (${f.lastPriceAge} ISP ago) — ignored, live sign wins`);
  }
  if (f.lastAfrr != null) {
    if (f.lastAfrr > 150 && liveDef) { s += 1; why.push(`last published aFRR up ${r0(f.lastAfrr)} MW confirms`); }
    else if (f.lastAfrr < -150 && liveSur) { s -= 1; why.push(`last published aFRR down ${r0(-f.lastAfrr)} MW confirms`); }
  }
  if (f.hydro != null && f.hydro < 400 && dev > 40) { s -= 1; why.push(`hydro at floor (${r0(f.hydro)} MW) — no cheap down-regulation left, crash tail doubles`); }
  const strongAt = forNext ? 4 : 3, leanAt = forNext ? 2 : 1;
  let action = 'HOLD', strength = null;
  if (s >= leanAt) { action = 'DISCHARGE'; strength = s >= strongAt ? 'strong' : 'lean'; }
  else if (s <= -leanAt) { action = 'CHARGE'; strength = s <= -strongAt ? 'strong' : 'lean'; }
  // direction-only guard: never act against the visible sign (that is the one pattern that reads as an intentional imbalance)
  if (action === 'DISCHARGE' && dev > -40) { action = 'HOLD'; strength = null; why.push('→ HOLD: deficit evidence but the live sign is not in deficit'); }
  if (action === 'CHARGE' && dev < 40 && mDn < 300) { action = 'HOLD'; strength = null; why.push('→ HOLD: surplus evidence but the live sign is not in surplus'); }
  // BATTERY RAMP (2026-11-17, built and retired the same day): a discharge on "deviation flat, battery fleet at 200 MW or more and up
  // 50 MW or more on the end of the previous interval". The trigger case (15:30 CET that day) was an intraday sale, not balancing:
  // 331 MW of battery output against 37 MW of aFRR up; across the class the aFRR up activated is about a quarter of the battery
  // output, so the ramp is mostly sold energy. The class does settle in deficit (59 intervals, 93%), but because expensive aFRR is
  // running at the same time: with the aFRR-in-use rule below in place the ramp rule added 12 calls in 11 weeks at 75% deficit,
  // 58% above PZU, +185 RON/MWh, and no cut on the shape of the output (flat after the step, steady before it) held on 12 cases.
  // aFRR IN USE (user 2026-11-17: "the deficit might be 20-30 because the border didn't allow more, but because expensive aFRR was
  // used it is very expensive ... think about the aFRR that might have been used and not the deficit number"). Settled data, 1 Sep -
  // 17 Nov 2026, 3,782 deficit intervals: the price ranks with the deficit size at 0.33, with the aFRR up activated at 0.55, with the
  // aFRR-up marginal at 0.88 (within 10% of it in 75%). At the same aFRR level the deficit size changes nothing: under 20 MW of aFRR
  // up the median price is 1,340-1,480 from a 20 MW deficit to a 400 MW one (the rest is covered by mFRR, netting and the border);
  // at 120-200 MW of aFRR up it is 2,050-3,360. The aFRR of the running interval is published 16 minutes late; what IS known a few
  // minutes in is the aFRR-up marginal of the interval that just ended (stored about 5 minutes after it ends).
  // (1) Trigger without a visible deficit, current interval only: pre-activation deviation between -40 and +20 MW, no mFRR down,
  //     no surplus evidence, previous interval's aFRR-up marginal at 1,750 or more. Replay of the holds this turns into discharges:
  //     marginal 2,000 or more -> 250 calls, 87% deficit, 89% above PZU, median 2,201, +1,128 RON/MWh against PZU; 1,750-2,000 ->
  //     168 calls, 87% / 84%, median 1,926, +500. (1,500-1,750: 80% / 78%, +299, left out; next interval: 76%, left out.)
  // (2) Strength follows the aFRR price, not the deficit MW: a discharge is strong when that marginal (at most 2 intervals old) is
  //     2,000 or more and lean when it is under 1,500. Replay: strong by score but marginal under 1,500 earned +461 RON/MWh (455
  //     calls), lean by score but marginal 2,000 or more earned +1,856 (135 calls).
  const mpFresh = f.lastMp != null && f.lastMpAge != null && f.lastMpAge <= 2;
  let flatCall = false; // a call made on a flat deviation stays lean
  if (!forNext && action === 'HOLD' && s >= 0 && !(mDn > 0) && dev > -40 && dev <= AFRR_DEV_MAX && f.lastMp != null && f.lastMpAge === 1 && f.lastMp >= AFRR_TRIGGER) {
    action = 'DISCHARGE'; strength = 'lean'; flatCall = true;
    why.push(`aFRR IN USE: deviation flat (${dev >= 0 ? '+' : ''}${r0(dev)} MW) but the aFRR-up marginal of the interval that just ended is ${r0(f.lastMp)} RON, no mFRR down: expensive aFRR is covering a deficit the border does not show (${f.lastMp >= 2000 ? '250 similar holds since September: 87% deficit, 89% above PZU, median 2,201 RON' : '168 similar holds since September: 87% deficit, 84% above PZU, median 1,926 RON'})`);
  }
  if (action === 'DISCHARGE' && mpFresh && !flatCall) {
    if (f.lastMp >= AFRR_STRONG && strength !== 'strong') { strength = 'strong'; why.push(`strong: last aFRR-up marginal ${r0(f.lastMp)} RON (${f.lastMpAge} ISP ago) — the price follows the aFRR in use, not the deficit size`); }
    else if (f.lastMp < AFRR_WEAK && strength === 'strong') { strength = 'lean'; why.push(`lean: last aFRR-up marginal only ${r0(f.lastMp)} RON (${f.lastMpAge} ISP ago) — a large deficit covered without expensive aFRR settles near 1,450`); }
  }
  // aFRR TURNED DOWN (user 2026-11-20, after 01:45 CET that day: discharge called with 200 MW of mFRR up still running, the deficit
  // already gone, interval settled +9 MW surplus at -2,851 RON). With mFRR up running the settled sign decides everything: an
  // imbalance of -20..0 MW settles at a median 1,782 RON, one of 0..+20 MW at 600. The "pre-activation" deficit (raw deviation minus
  // the mFRR) cannot see that flip; what does is the aFRR of the interval that just ended (marginals published about minute 2-3).
  // Replay of current-interval discharges, 1 Sep - 20 Nov 2026 (2,356 calls, 8% settled in surplus), each cut negative in both halves:
  //   (a) previous aFRR-down marginal below 0               -> 23 calls, 57% surplus, median 41 RON, -946 RON/MWh against PZU
  //   (b) no mFRR up and previous aFRR-up marginal 0        -> 44 calls, 30% surplus, median 999, -277
  //   (c) mFRR up, raw deviation above half the mFRR and previous aFRR-up marginal under 1,500 -> 50 calls, 70% surplus, median 700, -405
  // Tested and left out (user 2026-11-20): (d) mFRR up, raw deviation above +20 and previous aFRR-up marginal 0 — the 01:45 case
  //   itself. After (a)-(c) it held 31 calls that earned +253 RON/MWh on average (24 good calls worth 14.8k given up, 7 losing
  //   ones worth 6.9k avoided, negative in every month); it only bought protection against one -2,851 call.
  // (a)-(c) together: 103 of 2,356 discharges held, -440 RON/MWh against PZU; total gain against PZU 1,998k -> 2,044k, positive
  // in every month and in 12 of 12 weeks; negative-price discharges 18 -> 6; good calls given up: 34, worth 15.9k of 2,165k.
  // Current interval only (the next-interval call has no settled aFRR of its own to read).
  if (!forNext && action === 'DISCHARGE' && (f.prevMpDn != null || f.prevMpUp != null)) {
    const mUpNow = f.mUpL || 0; let turn = null;
    if (f.prevMpDn != null && f.prevMpDn < 0) turn = `the aFRR-down marginal of the interval that just ended is ${r0(f.prevMpDn)} RON (23 similar calls: 57% settled in surplus, median 41 RON)`;
    else if (!(mUpNow > 0) && f.prevMpUp === 0) turn = 'no aFRR up was used in the interval that just ended and no mFRR up is running (44 similar calls: 30% surplus, median 999 RON, 277 under PZU on average)';
    else if (mUpNow > 0 && f.dev != null && f.dev > mUpNow / 2 && f.prevMpUp != null && f.prevMpUp < 1500) turn = `the raw deviation (+${r0(f.dev)} MW) is over half the ${r0(mUpNow)} MW of mFRR up and the last aFRR-up marginal is only ${r0(f.prevMpUp)} RON: the activation is overshooting (50 similar calls: 70% surplus, median 700 RON)`;
    if (turn) { action = 'HOLD'; strength = null; why.push('→ HOLD: aFRR TURNED DOWN — ' + turn); }
  }
  // PRICE GATE (user 2026-12-18: "the discharge is too fast on the trigger, and too trusty on the mFRR ... skip the first discharge
  // you think will come and base the decision on previous interval pricing, the aFRR shown on the previous and anything else that
  // can point to a good price. Good price 2500+, acceptable 2200+"). Trigger: 18 Dec 00:00 and 00:15 CET — 250 MW of mFRR up at a
  // scheduled marginal of 4,262, discharge called on the "pre-activation" deficit, the intervals settled in surplus at 528 and 660;
  // the aFRR-up marginal of the interval before was 1,499 and then 0.
  // Settled data 1 Sep – 17 Dec 2026 (10,326 intervals, 19% at 2,200 or more), by the aFRR-up marginal of the interval before:
  // under 1,500 → 4% or less reach 2,200; 1,500–2,200 → 13–38%; 2,200–2,500 → 60%; 3,000 or more → 74–81%. Under mFRR up with that
  // marginal under 1,500 only 10% reach 2,200 and 25% settle in surplus; with the raw deviation at +100 MW or more 21% and 56%.
  // A discharge now needs ONE of:
  //   (P) the interval that just ended priced its aFRR up at PRICE_OK or more, its aFRR was not net down, and the raw sold−plan
  //       deviation of this interval is under +GATE_RAW_MAX MW                        (1,599 intervals: 73% at 2,200+, 59% at 2,500+)
  //   (S) mFRR up is scheduled for the target interval at a marginal of PRICE_OK or more (the price floor while the deficit lasts),
  //       the raw deviation is at or under 0, and the previous aFRR-up marginal was at least GATE_PREV_MIN
  //                                                                                    (329 intervals: 96% at 2,200+, 73% at 2,500+)
  // Strong = the deciding price is PRICE_GOOD or more. The first interval of a deficit run fails (P) by construction — its previous
  // interval was not expensive yet — so it is skipped unless (S) holds. Until the previous marginal is published (2–3 minutes into
  // the interval) the call is HOLD. Final calls of the log, 28 Oct – 17 Dec: 1,513 discharges (59% at 2,200+, 44% at 2,500+, 6%
  // under 1,000, median 2,364) → 692 kept (90% / 70% / 0%, median 3,320); the 821 dropped: 33% / 22% / 11%, median 1,902.
  // In December alone the dropped calls were still 76% at 2,200+ (the whole market was) — the gate gives those up.
  // Replay used the first-3-minute raw deviation and the final call; previous version: backups/price_gate_2026-12-18.
  let priceGate = null;
  if (action === 'DISCHARGE') {
    const pm = f.prevMpUp, sch = forNext ? f.schPriceN : f.schPriceL, mUpT = (forNext ? f.mUpN : f.mUpL) || 0, raw = f.dev;
    const sg = (v) => (v >= 0 ? '+' : '') + r0(v);
    const netDown = f.prevAfrrNet != null && f.prevAfrrNet < 0;
    const byPrev = pm != null && pm >= PRICE_OK && !netDown && !(raw != null && raw >= GATE_RAW_MAX);
    const bySch = mUpT > 0 && sch != null && sch >= PRICE_OK && raw != null && raw <= 0 && pm != null && pm >= GATE_PREV_MIN;
    if (byPrev || bySch) {
      const good = (byPrev && pm >= PRICE_GOOD) || (bySch && sch >= PRICE_GOOD);
      strength = good ? 'strong' : 'lean'; priceGate = good ? 'good' : 'ok';
      why.push(`PRICE GATE passed (${good ? 'good, ' + PRICE_GOOD + '+' : 'acceptable, ' + PRICE_OK + '+'}): ` + [
        byPrev ? `the interval that just ended priced aFRR up at ${r0(pm)} RON${f.prevAfrrNet != null ? ' with aFRR net up ' + f.prevAfrrNet.toFixed(1) + ' MWh' : ''}, raw deviation ${raw != null ? sg(raw) : 'n/a'} MW` : null,
        bySch ? `mFRR up ${r0(mUpT)} MW scheduled at a marginal of ${r0(sch)} RON with the raw deviation at ${sg(raw)} MW and the previous aFRR-up marginal ${r0(pm)}` : null].filter(Boolean).join('; '));
    } else {
      const miss = pm == null ? 'the aFRR-up marginal of the interval that just ended is not published yet'
        : pm < PRICE_OK ? `the interval that just ended priced aFRR up at only ${r0(pm)} RON (needs ${PRICE_OK})${pm === 0 ? ' — no aFRR up was used' : ''}`
        : netDown ? `the aFRR of the interval that just ended was net down (${f.prevAfrrNet.toFixed(1)} MWh) although its up marginal was ${r0(pm)}`
        : `the raw sold−plan deviation is ${sg(raw)} MW (surplus on the border, limit +${GATE_RAW_MAX})`;
      const schNote = mUpT > 0 ? `; mFRR up ${r0(mUpT)} MW${sch != null ? ' at ' + r0(sch) + ' RON' : ''} is not enough alone${sch != null && sch >= PRICE_OK ? (raw != null && raw > 0 ? ' — raw deviation ' + sg(raw) + ' MW is above 0' : pm != null && pm < GATE_PREV_MIN ? ' — previous aFRR-up marginal under ' + GATE_PREV_MIN : '') : ''}` : '';
      why.push(`→ HOLD (was DISCHARGE${strength ? ' ' + strength : ''}): PRICE GATE — ${miss}${schNote}`);
      action = 'HOLD'; strength = null; priceGate = 'held';
    }
  }
  // CHARGE ONLY UNDER mFRR DOWN (user 2026-11-12): a charge is called only while Transelectrica has mFRR down scheduled for the
  // interval — then the surplus is the operator's own read and the price is the scheduled down marginal, known in advance. Sep 1 –
  // Nov 12 2026: 1,176 intervals under scheduled mFRR down settled in surplus 88% of the time, median price 254 RON, 87% below PZU.
  // An overshoot (down activation running against a live deficit) has already zeroed mDn above, so it never charges.
  // LOW-PRICE REGIME (2026-11-13): the one surplus worth charging WITHOUT mFRR down is the aFRR-down regime already running —
  // no mFRR scheduled either way, raw surplus ≥ 40 MW, last published price < 300 RON (≤ 3 intervals old) and the battery fleet
  // idle (< 20 MW). 15 Oct – 13 Nov 2026: 27 intervals, 4% settled ≥ 1,000, 19% negative, mean 196 RON — against 470 plain
  // no-mFRR surpluses at 30% ≥ 1,000, mean 803. (2026-11-13 06:00–06:45: −272 / 133 / 294 RON, refused by the gate alone.)
  // Thin sample: review after two weeks of logging.
  const noMfrrSurplus = !(mDn > 0) && !(mUp > 0) && f.dev != null && f.dev >= 40 && f.lastPrice != null && f.lastPriceAge != null && f.lastPriceAge <= 3;
  const floorRegime = noMfrrSurplus && f.lastPrice < 300 && f.storage != null && f.storage < 20;
  // aFRR-DOWN REGIME (2026-11-16): the night of 15–16 Nov had no mFRR down at all, the surplus was absorbed by aFRR down and settled
  // at 370–565 RON against a PZU near 1,050 — refused by the gate, taken by the old algorithm. The class "no mFRR, raw surplus ≥ 40 MW,
  // last price 300–565" is mixed (15 Oct – 16 Nov: 66 intervals, 30% ≥ 1,000, mean 677); what splits it is the last published aFRR:
  // net UP two intervals back → 79% ≥ 1,000 (mean 1,107, 14 intervals); net DOWN by ≥ 20 MW → 10% ≥ 1,000, mean 451, PZU − price 981
  // (40 intervals). So: last price under the charge bar AND last published aFRR net down ≥ 20 MW. Provisional (40 intervals).
  const cbar = f.econ && f.econ.chargeBar != null ? f.econ.chargeBar : 565;
  const afrrDownRegime = noMfrrSurplus && !floorRegime && f.lastPrice < cbar && f.lastAfrr != null && f.lastAfrr <= -20;
  const lowRegime = floorRegime || afrrDownRegime;
  if (lowRegime && action === 'HOLD' && s <= 0) { action = 'CHARGE'; strength = 'lean'; }
  if (afrrDownRegime && action === 'CHARGE') why.push(`aFRR-DOWN REGIME: no mFRR scheduled, raw surplus +${r0(f.dev)} MW, last published price ${r0(f.lastPrice)} RON (${f.lastPriceAge} ISP ago, under the charge bar ${r0(cbar)}), last published aFRR net down ${r0(-f.lastAfrr)} MW — charge without mFRR down (40 similar intervals: 10% ≥ 1,000, mean 451 RON)`);
  if (floorRegime && action === 'CHARGE') why.push(`LOW-PRICE REGIME: no mFRR scheduled, raw surplus +${r0(f.dev)} MW, last published price ${r0(f.lastPrice)} RON (${f.lastPriceAge} ISP ago, < 300), batteries idle (${r0(f.storage)} MW) — charge without mFRR down (27 similar intervals: 4% ≥ 1,000, mean 196 RON)`);
  // mFRR-DOWN GATE DROPPED (user 2026-12-18: "the deficit pricing is so good that it is worth charging even on the higher surplus
  // pricing"). Until today a charge without mFRR down scheduled was held unless one of the two regimes above applied. Final calls
  // of 18 Nov – 18 Dec that the gate held: 136 intervals, mean settled price 1,181 RON, 43% at 1,000 or more. The charge bar below
  // still holds 58 of them (mean 1,649, 79% at 1,000 or more); the 78 it lets through settled at a mean 832 (median 790, 15% at
  // 1,000 or more), 94% under PZU, on average 533 RON/MWh under PZU — against 184 charges taken under the old rules at a mean 100.
  // By period the new charges cost: 18–30 Nov 689, 1–10 Dec 1,294 (64% at 1,000 or more), 11–18 Dec 870. They raise the charge
  // basis and with it the export bar. A charge without mFRR down is never strong. Previous version: backups/charge_gate_off_2026-12-18.
  if (action === 'CHARGE' && !(mDn > 0) && !lowRegime) { strength = 'lean'; why.push(`no mFRR down scheduled ${forNext ? 'for the next interval' : 'this interval'}: charging on the live surplus alone (mFRR gate dropped 2026-12-18; the charge bar still applies)`); }
  // OVERSHOOT GUARD (2026-11-13): under mFRR down the 1,000+ charges are the intervals where the raw sold−plan deviation is already
  // negative — the down activation is overshooting and aFRR up sets the price. 15 Oct – 13 Nov 2026, charges under the gate by raw
  // deviation in the first 5 minutes: < −80 MW → 60% ≥ 1,000 (mean 1,336); −80…−40 → 33% (892); −40…0 → 10% (474); ≥ 0 → 1% (325).
  // Rule: charge only if raw ≥ 0, or raw ≥ −40 with the batteries idle (< 20 MW). Cuts ≥ 1,000 from 7% to 2%, mean 420 → 336.
  if (action === 'CHARGE' && mDn > 0 && f.dev != null && !(f.dev >= 0 || (f.dev >= -40 && f.storage != null && f.storage < 20))) {
    action = 'HOLD'; strength = null;
    why.push(`→ HOLD: OVERSHOOT GUARD — mFRR down ${r0(mDn)} MW scheduled but the raw deviation is ${r0(f.dev)} MW${f.storage != null ? ' with batteries at ' + r0(f.storage) + ' MW' : ''}: charges like this settle ≥ 1,000 RON in a third to a half of cases (needs raw ≥ 0, or ≥ −40 with batteries < 20 MW)`);
  }
  // EXPORT BAR (2026-11-02): a deficit only pays when the aFRR merit order is pushed — the expected price of intervals that looked
  // like this one (last aFRR-up marginal, battery fleet output, hour) must clear the charge basis grossed up for network + losses.
  let expPrice = null, bar = null;
  const ex = forNext ? f.expDefN : f.expDefL;
  if (action === 'DISCHARGE' && ex && f.econ) {
    expPrice = ex.med; bar = f.econ.bar;
    const tag = `expected price ~${r0(ex.med)} RON (p25 ${r0(ex.p25)}, ${ex.n} similar intervals${ex.sch ? ', scheduled mFRR-up marginal ' + r0(ex.sch) + ' = floor' : ex.ref ? ', last marginal/price ' + r0(ex.ref) : ''}) vs export bar ${bar} (charge basis ${f.econ.basis} from ${f.econ.nPaid} charge calls + ~${NET_T} network, η ${ETA})`;
    if (ex.med < bar) { action = 'HOLD'; strength = null; why.push('→ HOLD: deficit, but ' + tag + ' — re-export would not cover the cost'); }
    else if (strength === 'strong' && ex.p25 < bar) { strength = 'lean'; why.push('→ lean: ' + tag + ' — a quarter of similar intervals settle under the bar'); }
    else why.push(tag);
  }
  // CHARGE BAR: only buy when this surplus is expected to settle near the floor; a mild surplus at ~800 cannot be re-exported profitably
  const sd = forNext ? f.schPriceDnN : f.schPriceDnL;
  if (action === 'CHARGE' && sd != null && f.econ) {
    expPrice = sd; bar = f.econ.chargeBar;
    const tag = `charge price = scheduled mFRR-down marginal ${r0(sd)} RON (the settled price lands within ±50 RON of it in 82% of surplus intervals) vs charge bar ${bar} (60-day surplus median ${f.econ.surMed} + 150)`;
    if (sd > bar) { action = 'HOLD'; strength = null; why.push('→ HOLD: under mFRR down, but ' + tag + ' — too expensive to re-export after network charges'); }
    else why.push(tag);
  } else
  if (action === 'CHARGE' && f.expSur && f.econ) {
    expPrice = f.expSur.med; bar = f.econ.chargeBar;
    const tag = `expected surplus price ~${r0(f.expSur.med)} RON (p75 ${r0(f.expSur.p75)}, ${f.expSur.n} similar intervals) vs charge bar ${bar} (60-day surplus median ${f.econ.surMed} + 150)`;
    if (f.expSur.med > bar) { action = 'HOLD'; strength = null; why.push('→ HOLD: surplus, but ' + tag + ' — too expensive to re-export after network charges'); }
    else if (strength === 'strong' && f.expSur.p75 > bar) { strength = 'lean'; why.push('→ lean: ' + tag); }
    else why.push(tag);
  }
  // DAMAS freshness: with stale or just-recovered DAMAS data no market action is taken (see damasState)
  const dm = f.damas && f.damas.state !== 'ok' ? f.damas : null;
  let damasHold = false;
  if (dm) { if (action !== 'HOLD') { damasHold = true; why.push(`→ HOLD (was ${action}${strength ? ' ' + strength : ''}): ${dm.text}`); action = 'HOLD'; strength = null; } else why.push(dm.text); }
  const g = vppGuard(action, f.vpp, forNext, nowMs);
  if (g) { if (g.hold) { action = 'HOLD'; strength = null; } why.push(g.reason); }
  return { action, strength, score: s, reasons: why, expPrice, bar, dev, mDn, overshoot, vppHold: !!(g && g.hold), damas: dm ? dm.state : null, damasHold, priceGate };
  // MAGNITUDE cap (review 2026-11-02 of 465 settled calls): when the raw and the pre-activation deviations disagree in sign, the
  // pre-activation read wins 16/21 — but ONLY when it is the larger of the two. In every case where the raw deviation matched or
  // exceeded it, the interval settled within 10 MW of zero or went the raw way (2026-10-30 ISP 69/70: raw +274 vs −126 after 400 MW
  // mFRR up → settled +49 surplus, strong DISCHARGE lost 600 RON/MWh). Keep the direction, never call it strong.
  if (strength === 'strong' && !overshoot && f.dev != null && Math.sign(f.dev) !== Math.sign(dev) && Math.abs(f.dev) >= 40 && Math.abs(f.dev) >= Math.abs(dev)) {
    strength = 'lean'; why.push(`→ lean only: the raw deviation (${f.dev >= 0 ? '+' : ''}${r0(f.dev)} MW) is as large as the pre-activation read — the activation may be overshooting`);
  }
}

// Everything the Predict page needs: decisions for the live interval + the next one, and the last logged action per settled interval.
// vpp = the latest core-platform VPP snapshot (or null): the live decisions are checked against the real batteries (vppGuard), and
// out.vppLog carries the last recorded state per interval of the day for the SoC column.
function pageData(db, date, nowInfo, liveIsp, sf, stModes, pub, prices, vpp = null) {
  const out = { cur: null, next: null, log: new Map(), vpp, vppFresh: vppFresh(vpp), vppLog: new Map() };
  try {
    for (const r of db.prepare('SELECT isp, at, soc, export_cur, import_cur FROM vpp_state WHERE date_ro=? ORDER BY at').all(date)) out.vppLog.set(r.isp, r); // last write wins
  } catch { /* table missing */ }
  if (nowInfo.date === date && liveIsp > 0) {
    const f = features(db, date, liveIsp, sf, stModes && stModes.get(liveIsp), pub, prices, nowInfo.isp);
    f.vpp = vpp;
    out.cur = { isp: liveIsp, f, d: decide(f, false) };
    out.next = { isp: liveIsp + 1, f, d: decide(f, true) };
  }
  try {
    for (const r of db.prepare("SELECT isp, target, action, strength, score, at FROM bat_action WHERE date_ro=? AND target='cur' ORDER BY at").all(date)) out.log.set(r.isp, r); // last write wins
  } catch { /* table missing */ }
  return out;
}

// 60-s logger (NOT from a request handler): record the live decision for the current + next interval.
function logDue(db, date, nowInfo, liveIsp, sf, stModes, pub, prices, vpp = null) {
  if (nowInfo.date !== date || !(liveIsp > 0)) return null;
  const pd = pageData(db, date, nowInfo, liveIsp, sf, stModes, pub, prices, vpp);
  const at = new Date().toISOString().slice(0, 16) + 'Z'; // minute resolution → one row per minute per target
  const ins = db.prepare('INSERT OR REPLACE INTO bat_action(date_ro, isp, target, at, action, strength, score, dev, storage, st_slope, hydro, m_sch, last_price, reasons, exp_price, bar) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [target, o] of [['cur', pd.cur], ['next', pd.next]]) {
      if (!o) continue; const f = o.f, d = o.d;
      ins.run(date, o.isp, target, at, d.action, d.strength, d.score, f.dev, f.storage, f.stSlope, f.hydro, target === 'cur' ? f.mUpL - f.mDnL : f.mUpN - f.mDnN, f.lastPrice, d.reasons.join(' | '), d.expPrice ?? null, d.bar ?? null);
    }
    // the VPP state behind this minute's decision (only a fresh read: a stale snapshot is not a reading of this minute)
    if (vppFresh(vpp)) {
      const n = (v) => (vnum(v) ? v : null);
      db.prepare('INSERT OR REPLACE INTO vpp_state(date_ro, isp, at, vpp_id, soc, installed_mwh, export_cur, export_next, import_cur, import_next) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(date, liveIsp, at, String(vpp.vppId ?? ''), n(vpp.socPct), n(vpp.installedBatteryMWh), n(vpp.exportMW?.current), n(vpp.exportMW?.next), n(vpp.importMW?.current), n(vpp.importMW?.next));
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return pd;
}

module.exports = { ensureTable, features, decide, vppGuard, vppFresh, damasState, damasRows, expectSurplus, pageData, logDue, priceTable, costBasis, NET_T, ETA, MARGIN };
