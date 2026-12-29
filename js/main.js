// App glue: state, itinerary engine, UI (bottom sheet, tabs, overlays).
import * as THREE from 'three';
import { World } from './world.js';
import { CREW_DEFAULT } from './chars.js';
import { CAT, KIND, LINES_BY_ACT, phrasesFor, CHECKLIST, groupTips, splitText } from './data/common.js';
import * as J from './journal.js';
import { ShareClient, makeOpenInvite, openInvite, inviteNeedsPass, REPO } from './share.js';
import { installGuide } from './install.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('mokbang6:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mokbang6:' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- quality ----------
const coarse = matchMedia('(pointer: coarse)').matches;
const lowEnd = (navigator.hardwareConcurrency || 8) <= 4 || store.get('low', false);
const Q = {
  tex: lowEnd ? 1536 : 2048, buildings: lowEnd ? 2500 : coarse ? 4200 : 7000,
  shadows: !lowEnd, shadowMap: coarse ? 1024 : 2048, aa: !lowEnd,
  pixelRatio: Math.min(window.devicePixelRatio || 1, lowEnd ? 1.25 : coarse ? 1.75 : 2),
};

const CITY_LOADERS = { osaka: () => import('./data/osaka.js'), tokyo: () => import('./data/tokyo.js'), fukuoka: () => import('./data/fukuoka.js') };
const S = {
  city: store.get('city', null), day: 0, stop: 0,
  tab: 'here', sheet: 'peek', viewPlace: null, here: null, nearFilter: 'all', openNow: false,
  crew: loadCrew(store.get('city', null)),
  krw: store.get('krw', null),
};
let C = null;            // current city data
let world = null;
let regionId = null;
let busy = false;
let gen = 0; // bumps on city switch so stale animations stop touching the new city

// ---------- helpers ----------
const krwRate = () => S.krw || C?.fx?.krwPerJpy || 8.6;
const yen = n => '¥' + Math.round(n).toLocaleString('ko-KR');
const won = n => { const w = n * krwRate(); return w >= 10000 ? `약 ${(w / 10000).toFixed(w >= 100000 ? 0 : 1)}만원` : `약 ${Math.round(w / 100) * 100}원`; };
const priceText = p => !p ? '—' : p[1] === 0 ? '무료' : p[0] === p[1] ? yen(p[0]) : `${yen(p[0])}–${yen(p[1]).slice(1)}`;
const place = id => C.places[id];
function regionOf(p) {
  if (!p) return 'none';
  if (p.region) return p.region;
  for (const [rid, R] of Object.entries(C.regions)) { const [s, w, n, e] = R.bbox; if (p.lat >= s && p.lat <= n && p.lng >= w && p.lng <= e) return rid; }
  return C.mainRegion;
}
function proj(rid, lat, lng) { // same projection as tools/fetch-geo.mjs
  const [s, w, n, e] = C.regions[rid].bbox, lat0 = (s + n) / 2, lng0 = (w + e) / 2;
  return new THREE.Vector3((lng - lng0) * 111320 * Math.cos(lat0 * Math.PI / 180), 0, -(lat - lat0) * 110574);
}
const posOf = (p, rid = regionOf(p)) => proj(rid, p.lat, p.lng);
const dist = (a, b) => Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180)) * 111000;
const walkMin = m => Math.max(1, Math.round(m * 1.3 / 75));
const swapKey = (di, si) => `swap:${C.id}:${di}${C.days[di].isRain ? 'r' : ''}:${si}`;
function stopPlaceId(di, si) {
  const st = C.days[di].stops[si], v = store.get(swapKey(di, si), null);
  return v && C.places[v] && (v === st.p || (st.alts || []).includes(v)) ? v : st.p;
}

// ---------- rainy-day plans ----------
// A day may carry rain: { chip, title, sub, note, stops }. Switched on, that version replaces the day everywhere.
const rainKey = di => `rain:${C.id}:${di}`;
const rainDay = d => d._rainDay || (d._rainDay = { ...d.rain, isRain: true, dry: d });
const dryOf = di => C.daysDry?.[di] || C.days[di];
function applyRain() {
  C.daysDry = C.daysDry || C.days.slice();
  C.days = C.daysDry.map((d, di) => d.rain && store.get(rainKey(di), false) ? rainDay(d) : d);
}
function setRain(di, on) {
  if (busy) return;
  const was = curStop();
  store.set(rainKey(di), on ? true : null);
  applyRain();
  const U = dryOf(di).rain.ui;
  if (S.day === di) {
    // the other team's day opens at the same time of day; a rainy-day plan starts over from the morning
    S.stop = U?.split ? Math.max(0, C.days[di].stops.findLastIndex(st => st.t <= was.t)) : 0;
    S.viewPlace = null; store.set('pos', { city: C.id, day: S.day, stop: S.stop });
  }
  GPS.dismissed = null;
  toast(on ? U?.toastOn || '☔ 비 오는 날 플랜으로 바꿨어요' : U?.toastOff || '🌤️ 원래 일정으로 돌아왔어요', 2600);
  showStop();
}
function albumChip(d, list) { // which plan version the day's photos came from
  const dry = dryOf(d);
  if (!dry?.rain) return dry?.chip || '';
  const dryIds = new Set(dry.stops.map(s => s.p)), rainIds = new Set(dry.rain.stops.map(s => s.p));
  const r = list.some(e => rainIds.has(e.placeId) && !dryIds.has(e.placeId)), w = list.some(e => dryIds.has(e.placeId) && !rainIds.has(e.placeId));
  return r && !w ? dry.rain.chip : w && !r ? dry.chip : `${dry.chip} / ${dry.rain.chip}`;
}
function rainCard(di, style = '') {
  const d = C.days[di], dry = dryOf(di), U = dry.rain?.ui;
  if (!dry.rain) return '';
  if (U) return `<div class="card rain-card"${style ? ` style="${style}"` : ''}><p>${d.isRain ? U.rain : U.dry}</p><button class="small-btn" data-rain="${d.isRain ? 0 : 1}">${d.isRain ? U.rainBtn : U.dryBtn}</button></div>`;
  return d.isRain
    ? `<div class="card rain-card"${style ? ` style="${style}"` : ''}><p>☔ <b>비 오는 날 플랜</b>으로 보고 있어요. 바다가 괜찮으면 원래대로 돌리세요.</p><button class="small-btn" data-rain="0">🌤️ 원래 일정으로 (${esc(dry.chip || '')})</button></div>`
    : `<div class="card rain-card"${style ? ` style="${style}"` : ''}><p>☔ 태풍·높은 파도로 바다가 취소되면 → <b>${esc(dry.rain.title)}</b></p><button class="small-btn" data-rain="1">☔ 비 오는 날 플랜으로 바꾸기</button></div>`;
}
function stopPlace(di = S.day, si = S.stop) { return place(stopPlaceId(di, si)); }
const curStop = () => C.days[S.day].stops[S.stop];
const stopName = (di = S.day, si = S.stop) => { const st = C.days[di].stops[si], p = stopPlace(di, si); return stopPlaceId(di, si) !== st.p ? p.nameKo : (st.label || p.nameKo); };
const DOW = ['일', '월', '화', '수', '목', '금', '토'];
const startDate = () => store.get('start:' + C.id, C.defaultStart || null); // the crew's planned date until someone edits it
function tripDate(di) { const v = startDate(); if (!v) return null; const d = new Date(v + 'T12:00:00'); if (isNaN(d)) return null; d.setDate(d.getDate() + di); return d; }
const fmtDate = d => `${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]})`;
const isoDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function closedOn(p, d) { return !!(d && p && ((p.closed || []).includes(d.getDay()) || (p.closedDates || []).includes(isoDate(d)) || (p.onlyDates && !p.onlyDates.includes(isoDate(d))))); }
const FLIGHT_DAYS = { tokyo: [1, 3, 4, 5, 0] }; // winter 2026/27 (from 10/25): Mon/Wed/Thu/Fri/Sun
const kindOf = st => KIND[st.k] || KIND['관광'];
const catOf = p => CAT[p?.cat] || CAT.sight;
function jpNow() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date());
  const g = t => parts.find(p => p.type === t)?.value;
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), min: (+g('hour') % 24) * 60 + +g('minute') };
}
function isOpen(p, dow, min) {
  if (!p.open || !p.open.length) return null;
  const toM = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  for (const [a, b] of p.open) {
    const A = toM(a), B = toM(b);
    if ((p.closed || []).includes(dow) === false && min >= A && min < B) return true;
    if (B > 1440 && min < B - 1440 && !(p.closed || []).includes((dow + 6) % 7)) return true;
  }
  return false;
}
function gmapsDir(p, mode = 'transit') { return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.q || p.nameJa || p.nameKo)}&travelmode=${mode}`; }
function gmapsSearch(p) { return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.q || p.nameJa || p.nameKo)}`; }
// real-world views: Google Street View (nearest panorama), Google Earth 3D (opens the Earth app on phones), Apple Look Around (iOS 18.4+ unified Maps URL; Apple has no Look Around in Wakayama)
const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ll = p => `${(+p.lat).toFixed(6)},${(+p.lng).toFixed(6)}`;
function realViewLinks(p) {
  if (p.lat == null || p.lng == null || !isFinite(p.lat) || !isFinite(p.lng)) return '';
  const a = (href, label) => `<a href="${href}" target="_blank" rel="noopener">${label}</a>`;
  return a(`https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${ll(p)}`, '🚶 스트리트뷰')
    + a(`https://earth.google.com/web/@${ll(p)},40a,450d,35y,0h,65t,0r`, '🌍 3D로 보기')
    + (IS_IOS && regionOf(p) !== 'shirahama' ? a(`https://maps.apple.com/look-around?coordinate=${ll(p)}`, '🍎 애플 둘러보기') : '');
}
function toast(msg, ms = 2400) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms); }
// the Fukuoka family trip keeps its own crew, apart from the friends' names
const isFamilyCity = city => city === 'fukuoka';
const crewKey = city => isFamilyCity(city) ? 'crew:fukuoka' : 'crew2';
function loadFamily() {
  const v = store.get('crew:fukuoka', null);
  if (Array.isArray(v)) { const ok = v.filter(m => Number.isInteger(m?.c) && m.c >= 0 && m.c < 8).slice(0, 8); if (ok.length >= 2) return ok; }
  return Array.from({ length: 8 }, (_, c) => ({ c, name: '' }));
}
function loadCrew(city) { // [{ c: character index, name }], 2–8 people
  if (city === 'fukuoka') return loadFamily(); // plain function, no consts: this runs while S is built
  // who is actually going (2026-10-30); 혁민 can't make it. Kept in here: loadCrew runs while S is built, above any top-level const
  const finalCrew = () => ['정철', '재원', '상윤', '도희', '희수'].map((name, c) => ({ c, name }));
  const v2 = store.get('crew2', null);
  if (Array.isArray(v2) && v2.length >= 2) {
    let crew = v2.filter(m => CREW_DEFAULT[m?.c]).slice(0, 8);
    // once: a crew nobody has named becomes the final five; a crew someone named stays theirs, minus 혁민
    if (!store.get('crewFinal', false)) {
      crew = crew.every(m => !m.name) ? finalCrew() : crew.filter(m => m.name !== '혁민');
      if (crew.length < 2) crew = finalCrew();
      store.set('crew2', crew); store.set('crewFinal', true);
    }
    return crew;
  }
  store.set('crewFinal', true);
  return finalCrew();
}
const FAMILY_LOOK = [
  { role: '어른 1', emoji: '🧢' }, { role: '어른 2', emoji: '👓' }, { role: '어른 3', emoji: '🚩' }, { role: '어른 4', emoji: '👒', acc: 'none', shirt: '#c65b8a' },
  { role: '아이 1', emoji: '🐥', kid: true, acc: 'backpack', shirt: '#ffb703' }, { role: '아이 2', emoji: '🐰', kid: true, acc: 'none', shirt: '#fb8fb0' },
  { role: '아이 3', emoji: '🐻', kid: true, acc: 'cap', cap: '#e0442f', shirt: '#4cb5ae' }, { role: '아이 4', emoji: '🐱', kid: true, acc: 'none', shirt: '#8ecae6' },
];
const charOf = (c, city = S.city) => isFamilyCity(city) ? { ...CREW_DEFAULT[c], id: 'fam' + c, ...FAMILY_LOOK[c] } : CREW_DEFAULT[c];
const isFamily = () => !!C?.app?.family;
const word = (k, d) => C?.app?.words?.[k] || d;
const per = () => isFamily() ? '어른' : '1인';
// who is at a stop: on split days a stop lists its team in `who`; everyone otherwise
function partyOf(st) { const team = st?.who ? S.crew.filter(m => st.who.includes(m.c)) : S.crew; return team.length ? team : S.crew; }
function crewDefs(crew = S.crew) { return crew.map(m => { const d = charOf(m.c); return { ...d, name: m.name || d.role, idx: m.c }; }); }
let shownParty = '';
function syncParty(st) { // redraw the characters only when the group changes; true when it did
  const crew = st ? partyOf(st) : S.crew, key = S.city + ':' + crew.map(m => m.c + m.name).join('|');
  if (key === shownParty) return false;
  shownParty = key; world.setCrew(crewDefs(crew)); return true;
}
const N = () => S.crew.length;
const taxis = (leg = null) => leg?.cars || Math.ceil(N() / 4);
const nameOfIdx = (i, city = S.city) => (crewKey(city) === crewKey(S.city) ? S.crew : loadCrew(city)).find(m => m.c === i)?.name || charOf(i, city)?.role || '';
const guideDef = () => isFamily() ? { emoji: '🧭', name: C.app.guideName || '길잡이' } : crewDefs().find(d => d.id === 'guide') || crewDefs()[0];
// research notes were written for six people; say the real headcount when it differs
const fitN = t => isFamily() || N() === 6 || typeof t !== 'string' ? t : t.replace(/(^|[^\d])6명/g, `$1${N()}명`).replace(/3\+3/g, splitText(N()));

// ---------- legs ----------
const MODE = {
  walk: { ico: '🚶', name: '도보' }, metro: { ico: '🚇', name: '지하철' }, jr: { ico: '🚃', name: 'JR' }, private: { ico: '🚆', name: '전철' },
  taxi: { ico: '🚕', name: '택시' }, travel: { ico: '🚄', name: '특급열차' }, fly: { ico: '✈️', name: '비행기' }, bus: { ico: '🚌', name: '버스' },
  boat: { ico: '🚤', name: '보트' }, stay: { ico: '📍', name: '같은 곳' }, pickup: { ico: '🚐', name: '샵 픽업' }, free: { ico: '🧭', name: '길찾기' },
};
function lineInfo(id) { return C.lineInfo?.[id] || null; }
function koSta(line, jp) { const L = lineInfo(line); const s = L?.st.find(([j]) => j === jp); return s ? s[1] : jp; }
const ridesOf = leg => leg.rides || (leg.line ? [{ line: leg.line, from: leg.from, to: leg.to }] : []);
// the stop's written route describes its original pick; a swapped-in place over ~1 km away gets plain map directions
function legOf(di, si) {
  const st = C.days[di].stops[si], id = stopPlaceId(di, si);
  if (!st.leg || id === st.p) return st.leg;
  const a = place(st.p), b = place(id);
  if (a?.lat != null && b?.lat != null && dist(a, b) > 1000) return { m: 'free' };
  return { ...st.leg, note: null, ...(st.leg.m === 'pickup' ? { m: 'taxi' } : {}) };
}
function legSummary(leg) {
  if (!leg) return '';
  if (leg.m === 'free') return `${MODE.free.ico} 구글맵으로 길찾기`;
  const M = MODE[leg.m] || MODE.walk;
  const parts = [];
  if (leg.m === 'walk') parts.push(`도보 ${leg.min || '?'}분`);
  else if (leg.m === 'stay') parts.push('바로 옆!');
  else if (['metro', 'jr', 'private'].includes(leg.m)) { const R = ridesOf(leg); parts.push(R.map(r => lineInfo(r.line)?.name || r.line).join(' → '), `${koSta(R[0].line, R[0].from)}→${koSta(R[R.length - 1].line, R[R.length - 1].to)}`, `${leg.min}분`); }
  else if (leg.m === 'taxi') parts.push(`택시 ${taxis(leg)}대 ${leg.min}분`);
  else if (leg.m === 'pickup') parts.push(`샵 픽업 ${leg.min || ''}분`);
  else parts.push(`${leg.name || M.name}`, leg.min ? `${leg.min >= 60 ? Math.floor(leg.min / 60) + '시간 ' + (leg.min % 60 ? (leg.min % 60) + '분' : '') : leg.min + '분'}` : '');
  if (leg.fare) parts.push(leg.m === 'taxi' ? `1대 약 ${yen(leg.fare)}` : `${per()} ${yen(leg.fare)}`);
  return `<span class="ico">${M.ico}</span><span>${parts.filter(Boolean).map((s, i) => i ? esc(s) : `<b>${esc(s)}</b>`).join(' · ')}</span>`;
}
function legSteps(leg, from, to) {
  if (!leg) return [];
  if (leg.m === 'free') return to ? [{ i: '🧭', t: `<a href="${gmapsDir(to, 'transit')}" target="_blank" rel="noopener">구글맵 대중교통 길찾기</a>`, s: to.sta }] : [];
  const steps = [];
  if (leg.m === 'walk' || leg.m === 'stay') steps.push({ i: '🚶', t: `${to ? esc(to.nameKo) + '까지 ' : ''}걸어서 약 ${leg.min || walkMin(from && to ? dist(from, to) : 300)}분`, s: leg.note });
  else if (['metro', 'jr', 'private'].includes(leg.m)) {
    const R = ridesOf(leg);
    if (leg.walkIn) steps.push({ i: '🚶', t: `${esc(koSta(R[0].line, R[0].from))}역까지 도보 ${leg.walkIn}분` });
    R.forEach((r, k) => {
      const L2 = lineInfo(r.line), last = k === R.length - 1;
      steps.push({ i: k ? '🔁' : MODE[leg.m].ico, t: `<span class="linebar" style="background:${L2?.color || '#888'}"></span><b>${esc(L2?.name || r.line)}</b> ${esc(koSta(r.line, r.from))} → ${esc(koSta(r.line, r.to))}`,
        s: last ? [R.length === 1 && leg.stops ? `${leg.stops}정거장` : '', leg.min ? `${R.length > 1 ? '전체 ' : ''}${leg.min}분` : '', leg.fare ? `${R.length > 1 ? '합계 ' : ''}${yen(leg.fare)}` : 'IC카드로 자동 정산', leg.dir ? `${leg.dir} 방면` : ''].filter(Boolean).join(' · ') : `${esc(koSta(r.line, r.to))}에서 환승` });
    });
    if (leg.walkOut) steps.push({ i: '🚶', t: `${esc(leg.gate ? leg.gate + ' 출구로 나와 ' : '')}도보 ${leg.walkOut}분` });
    if (leg.note) steps.push({ i: '💡', t: esc(fitN(leg.note)) });
  } else {
    steps.push({ i: MODE[leg.m]?.ico || '➡️', t: `<b>${esc(leg.name || MODE[leg.m]?.name)}</b> ${esc(leg.fromKo || leg.from || '')}${leg.toKo || leg.to ? ' → ' + esc(leg.toKo || leg.to) : ''}`, s: [leg.min ? `${leg.min}분` : '', leg.fare ? (leg.m === 'taxi' ? `1대 약 ${yen(leg.fare)}` : `${per()} ${yen(leg.fare)}`) : '', leg.dep ? `${leg.dep} 출발` : '', leg.arr ? `${leg.arr} 도착` : ''].filter(Boolean).join(' · ') });
    for (const x of leg.then || []) steps.push({ i: x.i || '➡️', t: esc(x.t), s: x.s });
    if (leg.note) steps.push({ i: '💡', t: esc(fitN(leg.note)) });
  }
  return steps;
}

// ---------- path planning in a region ----------
function segmentsFor(di, si) {
  const R = world.region; if (!R) return [];
  const st = C.days[di].stops[si], leg = legOf(di, si) || { m: 'walk' };
  const to = stopPlace(di, si), rid = regionOf(to);
  const prevIdx = si - 1; if (prevIdx < 0) return [];
  const from = stopPlace(di, prevIdx);
  if (regionOf(from) !== rid || rid !== regionId) return [];
  const A = posOf(from, rid), B = posOf(to, rid);
  if (['metro', 'jr', 'private'].includes(leg.m)) {
    const segs = []; let cur = A, ok = true;
    for (const r of ridesOf(leg)) {
      const sA = R.station(r.line, r.from), sB = R.station(r.line, r.to), path = R.linePath(r.line, r.from, r.to);
      if (!sA || !sB || !path) { ok = false; break; }
      if (cur.distanceTo(sA) > 25) segs.push({ type: 'walk', pts: [cur, sA] });
      segs.push({ type: 'ride', pts: path, color: lineInfo(r.line)?.color, label: `${MODE[leg.m].ico} ${lineInfo(r.line)?.name || ''}` });
      cur = sB;
    }
    if (ok) { if (cur.distanceTo(B) > 25) segs.push({ type: 'walk', pts: [cur, B] }); return segs; }
  }
  if (leg.m === 'taxi' || leg.m === 'pickup') { const mid = A.clone().lerp(B, 0.5).add(new THREE.Vector3(-(B.z - A.z), 0, B.x - A.x).multiplyScalar(0.12)); return [{ type: 'taxi', pts: [A, mid, B], count: leg.m === 'pickup' ? 1 : taxis(leg), label: leg.m === 'pickup' ? '🚐 샵 픽업' : `${'🚕'.repeat(taxis(leg))} 택시 ${taxis(leg)}대` }]; }
  if (leg.m === 'bus' && A.distanceTo(B) > 300) { const mid = A.clone().lerp(B, 0.5).add(new THREE.Vector3(-(B.z - A.z), 0, B.x - A.x).multiplyScalar(0.08)); return [{ type: 'bus', pts: [A, mid, B], label: `🚌 ${esc(leg.name || '버스')}` }]; }
  if (leg.m === 'boat') return [{ type: 'boat', pts: [A, B] }];
  if (A.distanceTo(B) < 30) return [];
  return [{ type: 'walk', pts: [A, A.clone().lerp(B, 0.5).add(new THREE.Vector3(1, 0, 1).multiplyScalar(Math.min(40, A.distanceTo(B) * 0.05))), B] }];
}
function routeFor(di) { // all ribbons for the day in the current region
  const out = [];
  for (let si = 1; si < C.days[di].stops.length; si++) for (const s of segmentsFor(di, si)) out.push({ ...s, si });
  return out;
}
function clearZones() {
  const zones = [];
  for (const [di, d] of C.days.entries()) d.stops.forEach((st, si) => {
    const ids = [stopPlaceId(di, si), ...(st.alts || [])];
    for (const id of ids) { const p = place(id); if (p && p.lat != null && regionOf(p) === regionId) { const v = posOf(p, regionId); zones.push({ x: v.x, y: -v.z, r: 70 }); } }
  });
  for (const d0 of C.daysDry || []) if (d0.rain) (C.days.includes(d0) ? rainDay(d0) : d0).stops.forEach(st => {
    for (const id of [st.p, ...(st.alts || [])]) { const p = place(id); if (p && p.lat != null && regionOf(p) === regionId) { const v = posOf(p, regionId); zones.push({ x: v.x, y: -v.z, r: 70 }); } }
  });
  const walks = dis => {
    for (const di of dis) for (let si = 1; si < C.days[di].stops.length; si++) for (const s of segmentsFor(di, si)) if (s.type === 'walk') for (let i = 0; i + 1 < s.pts.length; i++) zones.push({ seg: [s.pts[i].x, -s.pts[i].z, s.pts[i + 1].x, -s.pts[i + 1].z], r: 22 });
  };
  walks(C.days.keys());
  // walk corridors of the switched-off plan version too, so toggling the rainy-day plan never routes through buildings
  const rainDis = (C.daysDry || []).flatMap((d, di) => d.rain ? [di] : []);
  if (rainDis.length) {
    const active = C.days;
    C.days = active.map((d, di) => rainDis.includes(di) ? (d.isRain ? d.dry : rainDay(d)) : d);
    try { walks(rainDis); } finally { C.days = active; }
  }
  return zones;
}

// ---------- region loading ----------
let regionLoad = null;
async function ensureRegion(rid, opts = {}) {
  if (regionId === rid && world.region) return;
  if (!C.regions[rid]) return;
  if (regionLoad?.rid === rid) return regionLoad.p;
  const p = loadRegionNow(rid, opts);
  regionLoad = { rid, p };
  try { return await p; } finally { if (regionLoad?.p === p) regionLoad = null; }
}
async function loadRegionNow(rid, { quiet = false } = {}) {
  if (!quiet) { $('#loading').hidden = false; $('#loadingText').textContent = `${C.regions[rid].title} 지도 만드는 중…`; }
  try {
    const res = await fetch(`geo/${C.regions[rid].geo || rid}.json`);
    if (!res.ok) throw new Error('geo ' + res.status);
    const geo = await res.json();
    regionId = rid;
    if (S.here && !S.here.gps && S.here.region !== rid) S.here = null; // a tapped spot belongs to the old map
    await world.loadRegion(geo, { ...C.regions[rid] }, { clear: () => clearZones() });
    if (S.here?.gps && S.here.region === rid) world.setMe(S.here.pos, S.here.acc);
    refreshJournal();
  } catch (e) {
    toast('📴 지도를 못 불러왔어요 — 연결을 확인하고 다시 눌러 주세요', 3800);
    throw e;
  } finally { $('#loading').hidden = true; }
}

// ---------- rendering the scene state ----------
function refreshMarkers() {
  const d = C.days[S.day], items = [], seen = new Map();
  // one marker per place: the current stop wins, otherwise the first visit
  const order = d.stops.map((_, si) => si).sort((a, b) => (b === S.stop) - (a === S.stop) || a - b);
  for (const si of order) {
    const st = d.stops[si], p = stopPlace(S.day, si); if (!p || regionOf(p) !== regionId) continue;
    if (seen.has(p.id)) { seen.get(p.id).time += ' · ' + st.t; continue; }
    const K = kindOf(st), cur = si === S.stop;
    const it = { pos: posOf(p, regionId), emoji: st.e || catOf(p).e, text: short(stopName(S.day, si), 16), time: st.t, cls: cur ? 'cur' : '', big: cur, color: cur ? '#e0442f' : K.color, onClick: () => jumpTo(S.day, si) };
    seen.set(p.id, it); items.push(it);
  }
  const st = curStop();
  for (const id of st.alts || []) {
    const p = place(id); if (!p || regionOf(p) !== regionId || id === stopPlaceId(S.day, S.stop)) continue;
    items.push({ pos: posOf(p, regionId), emoji: catOf(p).e, text: short(p.nameKo), cls: 'altm', color: '#7b8894', onClick: () => openPlace(id) });
  }
  if (S.viewPlace && !items.some(i => i.onClick && place(S.viewPlace) && regionOf(place(S.viewPlace)) === regionId)) {
    const p = place(S.viewPlace); if (p && regionOf(p) === regionId) items.push({ pos: posOf(p, regionId), emoji: catOf(p).e, text: short(p.nameKo), cls: 'altm', color: '#16847f', onClick: () => openPlace(S.viewPlace) });
  }
  if (S.here && !S.here.gps && S.here.region === regionId) items.push({ pos: S.here.pos, emoji: '🙋', text: '내 위치', cls: 'me', color: '#128f97' });
  world.setMarkers(items);
}
function refreshRoute() {
  world.clearRoute();
  for (const s of routeFor(S.day)) {
    const done = s.si <= S.stop;
    if (s.type === 'walk') world.addRoute(s.pts, { color: '#e0442f', dashed: true, width: 9, done });
    else if (s.type === 'ride') world.addRoute(s.pts, { color: s.color || '#555', dashed: false, width: 16, done });
    else world.addRoute(s.pts, { color: '#f0a91f', dashed: true, width: 12, done });
  }
}
const short = (s, n = 14) => { const t = String(s || '').replace(/\s*\(.*?\)\s*/g, '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

async function showStop({ animateFrom = null } = {}) {
  const st = curStop(), p = stopPlace();
  const rid = regionOf(p);
  if (rid !== regionId) { try { await ensureRegion(rid); } catch { renderAll(); return false; } }
  if (st !== curStop() || !C.regions[rid]) return false; // a newer stop or city took over while the region loaded
  world.setTime(st.t);
  refreshMarkers(); refreshRoute();
  const pos = posOf(p, rid);
  syncParty(st);
  if (!animateFrom) { world.clearActivity(); world.setOutfit(st.outfit || 'casual'); world.placeParty(pos, 0); world.setFollow(true); }
  startActivity();
  renderAll();
  store.set('pos', { city: C.id, day: S.day, stop: S.stop });
}
function startActivity() {
  const st = curStop(), p = stopPlace(), K = kindOf(st);
  const act = (st.act || K.act) === 'dive' && p.cat === 'pool' ? 'pool' : st.act || K.act;
  const pos = posOf(p, regionId);
  world.setOutfit(st.outfit || (act === 'dive' || act === 'pool' ? 'dive' : act === 'tennis' ? 'tennis' : 'casual'));
  world.activity(act, pos, { emoji: st.e || catOf(p).e, lines: st.lines || C.app?.lines?.[act] || LINES_BY_ACT[act] || LINES_BY_ACT.sight, toast: st.toast, rot: st.courtRot, water: st.water ? proj(regionId, st.water[0], st.water[1]) : null });
  const d = world.members;
  d.forEach(m => m.acc.mug && (m.acc.mug.visible = act === 'drink' || (m.def.acc === 'mug' && m.outfit === 'casual')));
}

async function go(delta) {
  if (busy) return;
  const d = C.days[S.day];
  let di = S.day, si = S.stop + delta;
  if (delta < 0) {
    if (si < 0) { if (di === 0) return; di--; si = C.days[di].stops.length - 1; }
    S.day = di; S.stop = si; S.viewPlace = null; await showStop(); return;
  }
  if (si >= d.stops.length) { // next day
    if (di >= C.days.length - 1) { await finishTrip(); return; }
    busy = true; renderActions();
    await nightCard(di);
    S.day = di + 1; S.stop = 0; S.viewPlace = null;
    busy = false;
    await arriveAtStop(true);
    return;
  }
  busy = true; renderActions();
  const myGen = gen;
  S.viewPlace = null;
  const prevPlace = stopPlace(di, S.stop), prevStop = S.stop;
  S.stop = si;
  const st = curStop(), to = stopPlace(), leg = st.leg || { m: 'walk' };
  const fromR = regionOf(prevPlace), toR = regionOf(to);
  try {
    world.clearActivity();
    // splitting up: only the team that goes on walks from here; meeting again: the others join on arrival
    if (partyOf(st).length <= world.members.length && syncParty(st) && regionOf(prevPlace) === regionId) world.placeParty(posOf(prevPlace, regionId), 0);
    world.setOutfit('casual');
    world.setFollow(true);
    renderAll();
    if (fromR !== toR || leg.m === 'travel' || leg.m === 'fly') {
      await travel(leg, prevPlace, to, fromR, toR, myGen);
    } else {
      world.setTime(st.t);
      for (const s of segmentsFor(S.day, S.stop)) {
        if (s.type === 'walk') await world.walk(s.pts, { speed: 380, minDur: 1.2, maxDur: 5 });
        else if (s.type === 'ride') await world.ride(s.pts, { color: s.color, label: s.label, speed: 950, minDur: 1.8, maxDur: 4.5 });
        else if (s.type === 'taxi') await world.ride(s.pts, { vehicle: 'taxi', label: s.label, speed: 600, count: s.count });
        else if (s.type === 'bus') await world.ride(s.pts, { vehicle: 'bus', label: s.label, speed: 750, maxDur: 5 });
        else if (s.type === 'boat') await world.ride(s.pts, { vehicle: 'boat', label: '🚤', speed: 400 });
        if (myGen !== gen) return;
      }
      refreshMarkers(); refreshRoute();
    }
    if (myGen !== gen) return;
    if (syncParty(st)) world.placeParty(posOf(to, regionId), 0);
    startActivity();
    world.say(arriveLine(st), world.members[2]);
  } catch (e) {
    console.warn(e);
    if (myGen === gen) { // put the crew back where they were
      S.stop = prevStop; $('#travel').hidden = true;
      if (regionOf(prevPlace) === regionId) { syncParty(curStop()); world.placeParty(posOf(prevPlace, regionId), 0); refreshMarkers(); refreshRoute(); startActivity(); }
    }
  } finally { if (myGen === gen) { busy = false; renderAll(); store.set('pos', { city: C.id, day: S.day, stop: S.stop }); } }
}
function arriveLine(st) { const K = kindOf(st); return st.hello || K.hello || '도착!'; }

async function arriveAtStop(fromNewDay) { // start of a day: teleport (or plane landing on day 1)
  const st = curStop(), p = stopPlace();
  if (st.leg?.m === 'fly' && st.leg.arrive) {
    const myGen = gen;
    busy = true; renderAll();
    try {
      const loading = ensureRegion(regionOf(p), { quiet: true });
      await ticket(st.leg, null, p, { auto: true, loading });
      await ensureRegion(regionOf(p), { quiet: true });
      if (myGen !== gen) return;
      world.setTime(st.t, true); refreshMarkers(); refreshRoute();
      const rw = C.regions[regionId].runway;
      if (rw) { world.setFollow(true); await world.planeLand(proj(regionId, ...rw[0]), proj(regionId, ...rw[1]), posOf(p, regionId)); }
      if (myGen !== gen) return;
      await showStop({ animateFrom: true });
      world.placeParty(posOf(p, regionId), 0);
      startActivity();
    } catch (e) { console.warn(e); }
    finally { if (myGen === gen) { busy = false; renderAll(); } }
    return;
  }
  await showStop();
  if (fromNewDay) world.say(`${S.day + 1}일차 시작! ${word('newDay', '가즈아 🔥')}`, world.members[0]);
}

async function travel(leg, from, to, fromR, toR, myGen = gen) {
  const R = world.region;
  const stale = () => myGen !== gen;
  // departure animation inside the current region
  if (leg.m === 'fly' && !leg.arrive) {
    const rw = C.regions[fromR].runway;
    if (rw && R) { await world.walk([posOf(from, fromR), proj(fromR, ...rw[0])], { speed: 400 }); if (stale()) return; await world.planeTakeoff(proj(fromR, ...rw[0]), proj(fromR, ...rw[1])); }
  } else if (leg.exit && R) {
    const sA = R.station(leg.exit.line, leg.exit.from), path = R.exitPath(leg.exit.line, leg.exit.from);
    if (sA) await world.walk([posOf(from, fromR), sA], { speed: 320 });
    if (stale()) return;
    if (path) await world.departOffMap(path, { color: leg.color || lineInfo(leg.exit.line)?.color, label: `${MODE[leg.m]?.ico || '🚄'} ${leg.name || ''}` });
  }
  if (stale()) return;
  // ticket card while the next region loads
  const loading = toR !== regionId ? ensureRegion(toR, { quiet: true }) : Promise.resolve();
  await ticket(leg, from, to, { loading });
  await loading;
  if (stale()) return;
  world.setTime(curStop().t, true);
  refreshMarkers(); refreshRoute();
  const R2 = world.region, B = posOf(to, toR);
  if (leg.enter && R2) {
    const sB = R2.station(leg.enter.line, leg.enter.at), path = R2.exitPath(leg.enter.line, leg.enter.at);
    if (sB && path) {
      world.members.forEach(m => m.root.visible = false);
      world.focus(sB, 1100, true); world.setFollow(true);
      await world.ride(path.slice().reverse(), { color: leg.color || lineInfo(leg.enter.line)?.color, label: `${MODE[leg.m]?.ico || '🚄'} ${leg.name || ''}`, minDur: 2.4, maxDur: 3.2 });
      if (stale()) return;
      await world.walk([sB, B], { speed: 300 });
      return;
    }
  }
  if (leg.m === 'fly' && leg.arrive && R2) {
    const rw = C.regions[toR].runway; if (rw) { await world.planeLand(proj(toR, ...rw[0]), proj(toR, ...rw[1]), B); return; }
  }
  world.placeParty(B, 0); world.focus(B, 900, true); world.setFollow(true);
}

// ---------- overlays ----------
function ticket(leg, from, to, { loading = null, auto = true } = {}) {
  return new Promise(async (resolve) => {
    const el = $('#travel'), M = MODE[leg.m] || MODE.travel;
    const dur = leg.min ? (leg.min >= 60 ? `${Math.floor(leg.min / 60)}시간${leg.min % 60 ? ' ' + (leg.min % 60) + '분' : ''}` : `${leg.min}분`) : '';
    el.innerHTML = `<div class="ticket" role="dialog" aria-label="이동 중">
      <div class="ticket-top" style="background:${leg.color || 'var(--ai)'}"><div class="mode">${M.ico} ${esc(M.name)} · ${esc(leg.dep ? leg.dep + ' 출발' : '이동 중')}</div><h3>${esc(leg.name || M.name)}</h3></div>
      <div class="ticket-route"><div class="st"><small>출발</small>${esc(leg.fromKo || from?.nameKo || leg.from || '')}</div><div style="font-size:22px">➜</div><div class="st"><small>도착</small>${esc(leg.toKo || to?.nameKo || leg.to || '')}</div></div>
      <div class="track"><i></i><b>${M.ico}</b></div>
      <div class="ticket-info">${dur ? `<span>⏱ ${dur}</span>` : ''}${leg.fare ? `<span>💴 ${per()} ${yen(leg.fare)} (${won(leg.fare)})</span>` : ''}${leg.arr ? `<span>🛬 ${esc(leg.arr)} 도착</span>` : ''}</div>
      ${leg.note ? `<div class="ticket-tip">💡 ${esc(fitN(leg.note))}</div>` : ''}
      <button class="btn primary" id="ticketGo">도착! ▶</button></div>`;
    el.hidden = false;
    const bar = el.querySelector('.track i'), icon = el.querySelector('.track b');
    let done = false, t0 = performance.now();
    const T = 2600;
    const step = () => { const k = Math.min(1, (performance.now() - t0) / T); bar.style.width = (k * 100) + '%'; icon.style.left = (k * 100) + '%'; if (k < 1 && !done) requestAnimationFrame(step); };
    requestAnimationFrame(step);
    const btn = el.querySelector('#ticketGo');
    btn.disabled = true; btn.textContent = '이동 중…';
    await Promise.all([sleep(T), Promise.resolve(loading).catch(() => {})]);
    btn.disabled = false; btn.textContent = '도착! ▶';
    const close = () => { if (done) return; done = true; el.hidden = true; resolve(); };
    btn.onclick = close; btn.focus();
    if (auto) setTimeout(close, 1800);
  });
}
function nightCard(di) {
  return new Promise(res => {
    const el = $('#travel'), next = C.days[di + 1];
    el.innerHTML = `<div class="ticket"><div class="ticket-top" style="background:#1d2a4d"><div class="mode">🌙 ${di + 1}일차 끝</div><h3>${esc(word('night', '푹 자고 내일 또 달립시다'))}</h3></div>
      <div class="ticket-tip" style="padding-top:14px">☀️ <b>${di + 2}일차 · ${esc(next.title)}</b><br>${esc(next.sub || '')}</div>
      <button class="btn primary" id="ticketGo">${di + 2}일차 시작 ▶</button></div>`;
    el.hidden = false;
    world.setTime('23:50');
    el.querySelector('#ticketGo').onclick = () => { el.hidden = true; res(); };
    el.querySelector('#ticketGo').focus();
  });
}
async function finishTrip() {
  const st = curStop(), rw = C.regions[regionId]?.runway;
  if (st.act === 'fly' && rw) { busy = true; world.clearActivity(); await world.walk([posOf(stopPlace(), regionId), proj(regionId, ...rw[0])], { speed: 400 }); await world.planeTakeoff(proj(regionId, ...rw[0]), proj(regionId, ...rw[1])); busy = false; }
  const el = $('#travel'), total = tripBudget();
  el.innerHTML = `<div class="ticket"><div class="ticket-top" style="background:var(--sea)"><div class="mode">✈️ ${esc(C.name)} ${isFamily() ? '여행' : '원정'} 완료</div><h3>${esc(word('doneTitle', '수고하셨습니다, 형님들!'))}</h3></div>
    <div class="ticket-tip" style="padding-top:14px">${isFamily() ? esc(word('doneText', '')) : `4박 5일 먹방 원정 끝! 예상 경비는 1인 <b>${yen(total)}</b> (${won(total)}) 정도. 항공·숙소는 빼고 계산했어요.`}</div>
    <button class="btn primary" id="ticketGo">처음부터 다시 보기</button></div>`;
  el.hidden = false;
  el.querySelector('#ticketGo').onclick = async () => { el.hidden = true; S.day = 0; S.stop = 0; await arriveAtStop(true); };
}
function dayBudget(di) {
  let food = 0, move = 0;
  C.days[di].stops.forEach((st, si) => {
    const p = stopPlace(di, si); if (p?.price) food += (p.price[0] + p.price[1]) / 2 * (st.share ?? 1);
    if (st.leg?.fare) move += st.leg.m === 'taxi' ? st.leg.fare * taxis(st.leg) / partyOf(st).length : st.leg.fare;
    if (st.extra) food += st.extra;
  });
  return { food, move, total: food + move };
}
const tripBudget = () => C.days.reduce((a, _, i) => a + dayBudget(i).total, 0);

// ---------- UI rendering ----------
function renderDays() {
  $('#days').innerHTML = C.days.map((d, i) => `<button class="chip" aria-pressed="${i === S.day}" data-day="${i}"><b>${i + 1}일</b>${esc(d.chip || '')}${tripDate(i) ? ` <small class="tnum">${tripDate(i).getMonth() + 1}/${tripDate(i).getDate()}</small>` : ''}</button>`).join('');
}
function renderClock() {
  const st = curStop(); const h = +st.t.split(':')[0];
  $('#clockTime').textContent = st.t;
  $('#clockIcon').textContent = h < 5 || h >= 20 ? '🌙' : h < 7 ? '🌅' : h < 17 ? '☀️' : h < 19 ? '🌇' : '🌆';
  $('#clockDay').textContent = `${S.day + 1}일차`;
  $('#cityName').textContent = `${C.emoji} ${C.name}`;
}
function renderHead() {
  const st = curStop(), p = stopPlace(), K = kindOf(st), next = C.days[S.day].stops[S.stop + 1];
  $('#sheetHead').innerHTML = `
    <div class="stop-head">
      <div class="stop-emoji" aria-hidden="true">${st.e || catOf(p).e}</div>
      <div class="stop-meta"><span class="kind ${K.cls}">${esc(st.k)}</span>${indoorChip(p)}<span class="tnum">${st.t}</span><span>· ${S.stop + 1}/${C.days[S.day].stops.length}</span>${p.area ? `<span>· ${esc(p.area)}</span>` : ''}</div>
      <h2 class="stop-name">${esc(stopName())}</h2>
    </div>
    ${st.leg ? `<div class="leg-line">${legSummary(legOf(S.day, S.stop))}</div>` : ''}`;
  const nav = $('#navBtn');
  nav.href = st.leg?.m === 'walk' ? gmapsDir(p, 'walking') : gmapsDir(p, 'transit');
  renderActions(next);
  if (S.sheet === 'peek') setSheet('peek');
}
function renderActions(next = C.days[S.day].stops[S.stop + 1]) {
  const nb = $('#nextBtn');
  const last = S.stop >= C.days[S.day].stops.length - 1;
  nb.disabled = busy;
  nb.textContent = busy ? '이동 중…' : last ? (S.day >= C.days.length - 1 ? '여행 마무리 ✈️' : `${S.day + 2}일차로 ▶`) : `다음: ${short(next ? stopName(S.day, S.stop + 1) : '')} ▶`;
  $('#prevBtn').disabled = busy || (S.day === 0 && S.stop === 0);
}
function renderBody(keepScroll = false) {
  document.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === S.tab)));
  const b = $('#sheetBody');
  b.innerHTML = S.tab === 'here' ? (S.viewPlace ? placeHTML(S.viewPlace, true) : hereHTML()) : S.tab === 'plan' ? planHTML() : S.tab === 'near' ? nearHTML() : S.tab === 'album' ? albumHTML() : tipsHTML();
  hydrateThumbs(b);
  if (!keepScroll) b.scrollTop = 0;
}
function renderAll() { renderDays(); renderClock(); renderHead(); renderBody(); renderParty(); if (GPS.fix) { hideArrive(); checkArrival(); } }
function renderParty() {
  const defs = crewDefs(partyOf(curStop()));
  $('#partyDots').innerHTML = defs.map(d => `<i style="background:${d.shirt}" title="${esc(d.name)}"></i>`).join('');
  const st = curStop();
  $('#partyText').textContent = busy ? `${MODE[st.leg?.m]?.ico || '🚶'} ${short(stopPlace().nameKo)}(으)로 이동 중` : `${st.e || ''} ${st.k} 중 · ${defs.length}명`;
}

// indoor/outdoor tag for courts and pools (p.indoor: 'all' | 'some' | 'none', p.courts: court summary)
const INDOOR = { all: ['k-in', '🏠 실내'], some: ['k-in', '🏠 실내 코트 있음'], none: ['k-out', '☀️ 실외만'] };
const indoorChip = (p, style = '') => INDOOR[p?.indoor] ? `<span class="kind ${INDOOR[p.indoor][0]}"${style ? ` style="${style}"` : ''}>${INDOOR[p.indoor][1]}</span>` : '';
const indoorPre = p => INDOOR[p?.indoor] ? INDOOR[p.indoor][1] + ' · ' : '';
function infoGrid(p) {
  const g6 = { easy: ['easy', `👍 ${N()}명 바로 OK`], reserve: ['reserve', '📞 예약하면 OK'], split: ['split', N() <= 4 ? '🪑 카운터석 위주' : `✂️ ${splitText(N())} 나눠 앉기`] }[p.g6] || null;
  const cells = [
    ['영업시간', p.hours || '—'], [isFamily() ? '가격 (어른)' : '가격 (1인)', p.price ? (p.price[1] === 0 ? '무료' : `${priceText(p.price)} · ${won((p.price[0] + p.price[1]) / 2)}`) : '—'],
    [`${N()}명 자리`, g6 ? `<span class="g6 ${g6[0]}">${g6[1]}</span>` : '—'], ['결제', p.cash === true ? '💴 현금만' : p.cash === false ? '💳 카드 OK' : '—'],
    ['예약', p.reserve || '—'], ['가까운 역', p.sta || '—'], ['코트', p.courts || '—'],
  ];
  const shown = cells.filter(([, v]) => v && v !== '—');
  return shown.length ? `<dl class="grid2">${shown.map(([k, v]) => `<div class="cell"><dt>${k}</dt><dd>${v.startsWith('<') ? v : esc(v)}</dd></div>`).join('')}</dl>` : '';
}
function placeCore(p) {
  return `
    ${p.desc ? `<p style="margin:0 0 10px;font-size:14.5px">${esc(p.desc)}</p>` : ''}
    ${p.nameJa ? `<p class="note" style="margin:-4px 0 10px"><span class="ja" style="font-size:14px;color:var(--ink-2)">${esc(p.nameJa)}</span>${p.addrJa ? ` · <span class="ja">${esc(p.addrJa)}</span>` : ''}</p>` : ''}
    ${p.menu?.length ? `<div class="sec"><h3>🍽️ 이거 시켜요</h3><ul class="menu">${p.menu.map(m => `<li>${esc(m)}</li>`).join('')}</ul></div>` : ''}
    <div class="sec">${infoGrid(p)}</div>
    ${p.tips?.length ? `<div class="sec"><h3>💡 알아두면 좋은 것</h3><ul class="tips">${p.tips.map(t => `<li>${esc(fitN(t))}</li>`).join('')}</ul></div>` : ''}
    ${p.rain ? `<div class="sec"><h3>☔ 비 오면</h3><div class="card"><p>${esc(fitN(p.rain))}</p></div></div>` : ''}
    ${p.booking ? `<div class="sec"><h3>📅 예약 방법</h3><div class="card"><p>${esc(p.booking.how || '')}</p>${p.booking.lang ? `<p class="note">언어: ${esc(p.booking.lang)}${p.booking.lead ? ' · ' + esc(p.booking.lead) : ''}</p>` : ''}${p.booking.url ? `<div class="links" style="margin-top:8px"><a href="${esc(p.booking.url)}" target="_blank" rel="noopener">예약 페이지 열기 ↗</a></div>` : ''}</div></div>` : ''}
    ${p.gear ? `<div class="sec"><h3>🎒 장비</h3><p style="margin:0;font-size:13.5px;color:var(--ink-2)">${esc(p.gear)}</p></div>` : ''}
    <div class="sec links"><a href="${gmapsSearch(p)}" target="_blank" rel="noopener">📍 구글맵에서 보기</a><a href="${gmapsDir(p)}" target="_blank" rel="noopener">🧭 여기로 길찾기</a>${realViewLinks(p)}${p.nameJa && CAT[p.cat]?.g !== 'see' && !['shop', 'sportshop'].includes(p.cat) ? `<a href="https://tabelog.com/rstLst/?sw=${encodeURIComponent(p.nameJa)}" target="_blank" rel="noopener">⭐ 타베로그 리뷰</a>` : ''}</div>`;
}
// ---------- doubles rotation & scoreboard (tennis stops) ----------
// One court, everyone plays: 4 on court, the rest sit out in turn, partners rotate so nobody is stuck with the same pair.
function rotation(n, games = 15) {
  if (n < 2) return [];
  if (n < 4) return Array.from({ length: games }, (_, g) => { const rest = n === 3 ? [g % 3] : [], on = [...Array(n).keys()].filter(i => !rest.includes(i)); return { teams: [[on[0]], [on[1]]], rest }; });
  const play = Array(n).fill(0), last = Array(n).fill(-9), P = [...Array(n)].map(() => Array(n).fill(0)), O = [...Array(n)].map(() => Array(n).fill(0)), out = [], quads = [];
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) quads.push([a, b, c, d]);
  for (let g = 0; g < games; g++) {
    let best = null, bc = Infinity;
    for (const [a, b, c, d] of quads) for (const t of [[[a, b], [c, d]], [[a, c], [b, d]], [[a, d], [b, c]]]) {
      const cost = [a, b, c, d].reduce((s, i) => s + play[i] * 1000 + last[i] * 10, 0) + 4 * (P[t[0][0]][t[0][1]] ** 2 + P[t[1][0]][t[1][1]] ** 2)
        + t[0].reduce((s, i) => s + t[1].reduce((u, j) => u + O[i][j] ** 2, 0), 0);
      if (cost < bc) { bc = cost; best = t; }
    }
    best.forEach(t => { t.forEach(i => { play[i]++; last[i] = g; }); P[t[0]][t[1]]++; P[t[1]][t[0]]++; });
    best[0].forEach(i => best[1].forEach(j => { O[i][j]++; O[j][i]++; }));
    out.push({ teams: best, rest: [...Array(n).keys()].filter(i => !best.flat().includes(i)) });
  }
  return out;
}
const leagueKey = () => `league:${C.id}:${S.day}${C.days[S.day].isRain ? 'r' : ''}:${S.stop}:${S.crew.map(m => m.c).join('.')}`;
function leagueHTML() {
  const defs = crewDefs(), n = defs.length, games = rotation(n, n >= 4 ? Math.max(12, n * 3) : 9);
  const res = store.get(leagueKey(), {}) || {};
  const nm = i => esc(defs[i]?.name || '');
  const team = (g, t) => g.teams[t].map(nm).join(' · ');
  const win = defs.map(() => 0), play = defs.map(() => 0);
  games.forEach((g, gi) => { const r = res[gi]; if (r !== 0 && r !== 1) return; g.teams.forEach((t, ti) => t.forEach(i => { play[i]++; if (ti === r) win[i]++; })); });
  const done = games.filter((_, gi) => res[gi] === 0 || res[gi] === 1).length;
  const table = defs.map((d, i) => ({ i, w: win[i], l: play[i] - win[i] })).sort((a, b) => b.w - a.w || a.l - b.l);
  const rows = games.map((g, gi) => `<li class="lg-row${res[gi] === 0 || res[gi] === 1 ? ' done' : ''}"><span class="lg-n">${gi + 1}</span>
      <button class="lg-t${res[gi] === 0 ? ' won' : ''}" data-lg="${gi}:0">${team(g, 0)}</button><span class="lg-vs">vs</span>
      <button class="lg-t${res[gi] === 1 ? ' won' : ''}" data-lg="${gi}:1">${team(g, 1)}</button>
      ${g.rest.length ? `<span class="lg-rest">☕ ${g.rest.map(nm).join('·')}</span>` : ''}</li>`).join('');
  return `<div class="sec"><h3>🎾 ${n >= 4 ? '복식' : '단식'} 로테이션 · 원정대 리그</h3>
    <p class="note">${n >= 4 ? `코트 1면에서 ${n}명이 돌아가며 쳐요. 쉬는 사람(☕)이 차례로 바뀌고 파트너도 계속 바뀌어요.` : '인원이 적어 단식으로 돌려요.'} 이긴 팀을 누르면 기록돼요.${n >= 7 ? ' 7명 이상이면 코트 2면이 더 좋아요.' : ''}</p>
    ${done ? `<div class="card lg-table">${table.map((r, k) => `<span>${k === 0 && r.w ? '🏆 ' : ''}${nm(r.i)} <b>${r.w}승 ${r.l}패</b></span>`).join('')}</div>` : ''}
    <ol class="lg">${rows}</ol>
    ${done ? '<button class="small-btn" data-lg-reset="1">기록 지우기</button>' : ''}</div>`;
}
function hereHTML() {
  const st = curStop(), p = stopPlace(), prev = S.stop ? stopPlace(S.day, S.stop - 1) : null;
  const mainId = stopPlaceId(S.day, S.stop), swapped = mainId !== st.p;
  const leg = legOf(S.day, S.stop);
  const steps = legSteps(leg, prev, p);
  const alts = (st.alts || []).map(place).filter(Boolean);
  const allOpts = swapped ? [place(st.p), ...alts.filter(a => a.id !== mainId)] : alts;
  const dd = tripDate(S.day);
  const warnHTML = closedOn(p, dd) ? `<div class="sec card warn-card"><h4>⚠️ ${fmtDate(dd)}은 휴무일이에요</h4><p>아래 '근처 다른 선택지'에서 다른 집으로 바꾸세요.</p></div>` : '';
  const rainHTML = (!C.days[S.day].isRain && st.k === '다이빙') || (C.days[S.day].isRain && S.stop === 0) || (dryOf(S.day).rain?.ui && (S.stop === 0 || st.who)) ? `<div class="sec">${rainCard(S.day)}</div>` : '';
  return `${warnHTML}${rainHTML}
    ${st.say && swapped ? `<p class="note sec">🔁 원래 추천(${esc(place(st.p)?.nameKo || '')}) 대신 고른 곳이에요. 이 곳 정보는 아래 카드를 보세요.</p>` : ''}
    ${st.say && !swapped ? `<div class="sec guide"><div class="face" aria-hidden="true">${guideDef().emoji}</div><div class="bubble"><b>${esc(guideDef().name)}</b> ${esc(fitN(st.say))}</div></div>` : ''}
    ${steps.length ? `<div class="sec"><h3>🧭 여기까지 가는 법</h3><ol class="steps">${steps.map(s => `<li><span class="n">${s.i}</span><span class="t">${s.t}${s.s ? `<small>${esc(s.s)}</small>` : ''}</span></li>`).join('')}</ol></div>` : ''}
    ${st.k === '테니스' ? leagueHTML() : ''}
    ${journalStrip(p)}
    <div class="sec">${placeCore(p)}</div>
    ${p.cat === 'hotel' && !isFamily() ? hotelHTML(p) : ''}
    ${allOpts.length ? `<div class="sec"><h3>🔁 근처 다른 선택지</h3>${allOpts.map(a => altRow(a, p)).join('')}${swapped ? `<button class="small-btn swap" data-unswap="1">원래 추천으로 되돌리기</button>` : ''}</div>` : ''}`;
}
function altRow(a, from) {
  const m = from ? dist(from, a) : 0;
  return `<button class="alt" data-place="${a.id}"><span class="e">${catOf(a).e}</span><span><span class="nm">${esc(a.nameKo)}${closedOn(a, tripDate(S.day)) ? ' <b class="closed-tag">휴무일!</b>' : ''}</span><span class="ds" style="display:block">${esc(indoorPre(a) + (a.desc || ''))}</span></span><span class="dist">${from ? (m > 2500 ? `🚃 ${(m / 1000).toFixed(1)}km` : `🚶 ${walkMin(m)}분`) : ''}<br>${a.price ? priceText(a.price) : ''}</span></button>`;
}
function placeHTML(id, withBack) {
  const p = place(id); if (!p) return '';
  const st = curStop(), isAlt = (st.alts || []).includes(id) || id === st.p;
  const inPlan = C.days.some((d, di) => d.stops.some((s, si) => stopPlaceId(di, si) === id));
  return `${withBack ? `<button class="small-btn" data-back="1">◀ 지금 일정으로</button>` : ''}
    <div class="sec"><div class="stop-meta" style="margin-top:12px"><span class="kind">${catOf(p).e} ${esc(catOf(p).n)}</span>${indoorChip(p)}${p.area ? `<span>${esc(p.area)}</span>` : ''}</div><h2 class="stop-name" style="margin-top:4px">${esc(p.nameKo)}</h2></div>
    ${isAlt && id !== stopPlaceId(S.day, S.stop) && p.region !== 'none' ? `<button class="btn primary" style="width:100%;margin-top:12px;height:44px;font-size:16px" data-swap="${id}">🔁 이 집으로 바꾸기</button>` : ''}
    ${inPlan && !isAlt ? `<p class="note">일정에 들어 있는 곳이에요.</p>` : ''}
    <div class="sec">${placeCore(p)}</div>`;
}
function planHTML() {
  const d = C.days[S.day], b = dayBudget(S.day);
  const start = startDate() || '', dd = tripDate(S.day);
  const fd = FLIGHT_DAYS[C.id];
  const flightWarn = start && fd && (!fd.includes(tripDate(0).getDay()) || !fd.includes(tripDate(C.days.length - 1).getDay()))
    ? `<div class="card warn-card" style="margin-top:8px"><p>⚠️ 제주↔나리타 직항은 겨울에 월·수·목·금·일만 있어요. 출발 ${fmtDate(tripDate(0))} / 귀국 ${fmtDate(tripDate(C.days.length - 1))} 조합은 직항 왕복이 안 돼요 (월→금, 수→일, 목→월, 일→목).</p></div>` : '';
  const closedCount = d.stops.filter((st, si) => closedOn(stopPlace(S.day, si), dd)).length;
  return `${rainCard(S.day, 'margin:0 0 10px')}<div class="tripdate"><label for="tripStart">🗓️ 출발일</label><input type="date" id="tripStart" value="${start}"><span class="note">${start ? '요일별 휴무를 체크해 드려요' : '날짜를 넣으면 휴무일을 체크해 드려요'}</span></div>${flightWarn}
    ${closedCount ? `<div class="card warn-card" style="margin-top:8px"><p>⚠️ 이날 휴무인 곳이 ${closedCount}곳 있어요. 빨간 표시를 눌러 대안으로 바꾸세요.</p></div>` : ''}
    <div class="day-hero" style="margin-top:12px"><span class="eyebrow">${S.day + 1}일차${dd ? ' · ' + fmtDate(dd) : ''}</span><h2>${esc(d.title)}</h2><p>${esc(d.sub || '')}</p>
    ${isFamily() ? '' : `<div class="budget"><span>🍽️ 먹고 마시고 ${yen(b.food)}</span><span>🚃 교통 ${yen(b.move)}</span><span>💰 1인 약 ${won(b.total)}</span></div>`}</div>
    <ol class="tl">${d.stops.map((st, si) => {
      const p = stopPlace(S.day, si), K = kindOf(st);
      return `<li class="${si < S.stop ? 'done' : ''}">${si && st.leg ? `<div class="mv">${legSummary(legOf(S.day, si)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')}</div>` : ''}
        <button data-jump="${si}" aria-current="${si === S.stop}"><span class="tm">${st.t}</span><span class="em">${st.e || catOf(p).e}</span><span><span class="nm">${esc(stopName(S.day, si))}</span><span class="sb" style="display:block"><span class="kind ${K.cls}" style="height:18px;font-size:11px">${esc(st.k)}</span> ${indoorChip(p, 'height:18px;font-size:11px')} ${esc(p.area || '')}${closedOn(p, dd) ? ' <b class="closed-tag">휴무일!</b>' : (p.closed?.length ? ` · ${p.closed.map(x => DOW[x]).join('·')} 휴무` : '')}</span></span></button></li>`;
    }).join('')}</ol>
    ${d.note ? `<div class="sec card"><p>💡 ${esc(fitN(d.note))}</p></div>` : ''}`;
}
function nearHTML() {
  const origin = S.here ? { lat: S.here.lat, lng: S.here.lng, nameKo: S.here.gps ? `📡 내 위치 (GPS ±${Math.round(S.here.acc || 0)}m)` : '📍 지도에서 찍은 위치' } : stopPlace();
  const oRegion = S.here ? S.here.region : regionOf(origin);
  const { dow, min } = jpNow();
  const groups = [['all', '전체'], ['food', '🍚 밥'], ['snack', '🍡 간식·카페'], ['drink', '🍺 술'], ['see', '👀 볼거리'], ['shop', '🛍️ 쇼핑']];
  let list = Object.values(C.places).filter(p => p.lat != null && regionOf(p) === oRegion && p.id !== origin.id);
  if (S.nearFilter !== 'all') list = list.filter(p => (CAT[p.cat]?.g || 'see') === S.nearFilter);
  const jpIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  list = list.map(p => ({ p, m: dist(origin, p), open: (p.onlyDates && !p.onlyDates.includes(jpIso)) || (p.closedDates || []).includes(jpIso) ? false : isOpen(p, dow, min) }));
  if (S.openNow) list = list.filter(x => x.open);
  list.sort((a, b) => a.m - b.m);
  const gpsOn = GPS.watch != null;
  return `<div class="origin">기준: <b>${esc(origin.nameKo)}</b></div>
    <div class="origin">${gpsOn ? `<button class="small-btn" data-gpsoff="1">📡 GPS 끄기</button>` : `<button class="small-btn" data-gps="1">📡 GPS로 내 위치</button>`}<button class="small-btn" data-sethere="1">👆 지도에서 찍기</button>${S.here ? `<button class="small-btn" data-clearhere="1">일정 기준으로</button>` : ''}</div>
    <div class="filters">${groups.map(([k, n]) => `<button class="chip" data-filter="${k}" aria-pressed="${S.nearFilter === k}">${n}</button>`).join('')}<button class="chip" data-open="1" aria-pressed="${S.openNow}">🟢 지금 영업중 (일본 ${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')})</button></div>
    ${list.length ? list.slice(0, 40).map(({ p, m, open }) => `<button class="alt" data-place="${p.id}"><span class="e">${catOf(p).e}</span><span><span class="nm">${esc(p.nameKo)}</span><span class="ds" style="display:block">${open === true ? '🟢 영업중 · ' : open === false ? '⚪ 영업 전/후 · ' : ''}${esc(indoorPre(p) + (p.desc || p.area || ''))}</span></span><span class="dist">🚶 ${m > 2500 ? (m / 1000).toFixed(1) + 'km' : walkMin(m) + '분'}<br>${p.price ? priceText(p.price) : ''}</span></button>`).join('') : `<p class="note">조건에 맞는 곳이 없어요. 필터를 바꿔 보세요.</p>`}
    <p class="note" style="margin-top:12px">거리는 직선거리 기준 도보 추정이에요. 실제 길은 🧭 길찾기로 확인하세요.</p>`;
}
const phraseList = () => C.tips?.phrases || phrasesFor(N());
const checksKey = () => C.tips?.checklistKey ? 'checks:' + C.tips.checklistKey : 'checks';
function tipsHTML() {
  const T = C.tips || {};
  const sec = (title, inner) => `<div class="sec"><h3>${title}</h3>${inner}</div>`;
  const ul = arr => `<div class="card"><ul>${arr.map(x => `<li>${esc(fitN(x))}</li>`).join('')}</ul></div>`;
  const checks = store.get(checksKey(), {});
  return [
    installHTML(),
    T.calendar?.length ? sec(T.calendarTitle || '📅 예약 달력 (11/9 출발 기준)', ul(T.calendar)) : '',
    T.eat?.length ? sec(T.eatTitle || '🍡 간식', ul(T.eat)) : '',
    T.season?.length ? sec(T.seasonTitle || '🍂 11월 날씨·계절', ul(T.season)) : '',
    T.flight ? sec('✈️ 항공편', `<div class="card"><h4>${esc(T.flight.title)}</h4><ul>${T.flight.items.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`) : '',
    sec(isFamily() ? '💰 나눠 내기 계산기' : '💰 총무 계산기', `<div class="card calc"><label for="calcYen">총액 (엔)<input id="calcYen" inputmode="numeric" value="${store.get('calcYen', 18000)}"></label><label for="calcN">인원<input id="calcN" inputmode="numeric" value="${N()}"></label><label for="calcRate">100엔 = 원<input id="calcRate" inputmode="decimal" value="${(krwRate() * 100).toFixed(1)}"></label><span></span><output id="calcOut"></output></div>`),
    T.transit ? sec('🚃 교통카드 · 패스', ul(T.transit)) : '',
    sec(`👥 ${N()}명 여행 꿀팁`, ul(T.group || groupTips(N()))),
    sec('🗣️ 일본어 한마디 (화면 보여주기)', `<div class="card">${phraseList().map((p, i) => `<div class="phrase"><span class="ko">${esc(p.ko)}</span><span class="jp">${esc(p.jp)}</span><span class="rd">${esc(p.rd)}</span><button class="small-btn" data-copy="${i}">복사</button></div>`).join('')}</div>`),
    T.diving ? sec('🤿 프리다이빙 안전·규칙', ul(T.diving)) : '',
    T.tennis ? sec('🎾 테니스 예약', ul(T.tennis)) : '',
    T.tennisPrep?.length ? sec('✅ 테니스 출발 전 할 일', ul(T.tennisPrep)) : '',
    T.tennisEvents?.length ? sec('🏆 프로 대회 관람 (날짜가 맞으면)', ul(T.tennisEvents)) : '',
    sec(T.changesTitle || '⚠️ 2026년 바뀐 것들', ul(T.changes || [])),
    T.general ? sec('🇯🇵 일본 기본 상식', ul(T.general)) : '',
    T.money ? sec('💴 환전 · 카드 · 현금', ul(T.money)) : '',
    sec('🧳 준비물 체크', `<div class="card">${(T.checklist || CHECKLIST).map((c, i) => `<label class="check"><input type="checkbox" id="chk${i}" data-check="${i}" ${checks[i] ? 'checked' : ''}>${esc(c)}</label>`).join('')}</div>`),
    T.emergency ? sec('🚨 비상연락', ul(T.emergency)) : '',
    `<p class="fine">지도 데이터 © OpenStreetMap 기여자 (ODbL). ${T.asOf || '영업시간·가격은 2026년 9월 조사 기준'}이라 바뀔 수 있어요. 가기 전에 구글맵에서 한 번 더 확인하세요.</p>`,
  ].join('');
}
function updateCalc() {
  const y = +($('#calcYen')?.value || 0).toString().replace(/[^\d.]/g, ''), n = Math.max(1, +$('#calcN')?.value || 6), r = +$('#calcRate')?.value || krwRate() * 100;
  if ($('#calcRate')) { S.krw = r / 100; store.set('krw', S.krw); }
  store.set('calcYen', y);
  const per = y / n; const o = $('#calcOut'); if (o) o.textContent = `1인 ${yen(Math.ceil(per))} ≈ ${Math.round(per * r / 100).toLocaleString('ko-KR')}원`;
}

// ---------- interactions ----------
function jumpTo(di, si) { if (busy) return; S.day = di; S.stop = si; S.viewPlace = null; S.tab = 'here'; return showStop(); }
function openPlace(id) {
  S.viewPlace = id; S.tab = 'here'; renderBody(); refreshMarkers();
  const p = place(id); if (p && regionOf(p) === regionId) { world.focus(posOf(p, regionId), 900); world.follow = false; setFollowBtn(false); }
  if (S.sheet === 'peek') setSheet('half');
}
function setFollowBtn(on) { $('#followBtn').setAttribute('aria-pressed', String(on)); }

function bindUI() {
  $('#nextBtn').onclick = () => go(1);
  $('#prevBtn').onclick = () => go(-1);
  $('#days').onclick = e => { const b = e.target.closest('[data-day]'); if (b && !busy) { S.day = +b.dataset.day; S.stop = 0; S.viewPlace = null; arriveAtStop(false); } };
  $('#tabs').onclick = e => { const t = e.target.closest('.tab'); if (!t) return; S.tab = t.dataset.tab; if (S.tab !== 'here') S.viewPlace = null; renderBody(); if (S.sheet === 'peek') setSheet('half'); };
  $('#sheetBody').addEventListener('click', e => {
    const q = s => e.target.closest(s);
    let b;
    if ((b = q('[data-jump]'))) return jumpTo(S.day, +b.dataset.jump);
    if ((b = q('[data-rec-open]'))) return openRecorder();
    if (q('[data-share-create],[data-share-join],[data-share-invite],[data-share-sync],[data-share-leave],[data-share-paste]')) { onShareClick(q); return; }
    if ((b = q('[data-entry]'))) return openEntry(b.dataset.entry);
    if ((b = q('[data-share-day]'))) return shareDay(+b.dataset.shareDay, b);
    if ((b = q('[data-track-toggle]'))) { JR.showTrack = !JR.showTrack; store.set('showTrack', JR.showTrack); refreshTrack(); renderBody(true); return; }
    if ((b = q('[data-track-clear]'))) { if (b.dataset.sure) { JR.track = []; JR.lastPt = null; J.clearTrack().catch(() => {}); refreshTrack(); toast('발자취를 지웠어요'); renderBody(true); } else { b.dataset.sure = '1'; b.textContent = '정말 지울까요? 한 번 더'; } return; }
    if ((b = q('[data-place]'))) return openPlace(b.dataset.place);
    if ((b = q('[data-back]'))) { S.viewPlace = null; renderBody(); refreshMarkers(); world.setFollow(true); setFollowBtn(true); return; }
    if (busy && q('[data-swap],[data-unswap],[data-rain],[data-hotelpin],[data-hotelreset]')) { toast('이동이 끝나면 바꿀 수 있어요'); return; }
    if ((b = q('[data-swap]'))) { store.set(swapKey(S.day, S.stop), b.dataset.swap); S.viewPlace = null; toast('이 집으로 바꿨어요! 🔁'); showStop(); return; }
    if ((b = q('[data-unswap]'))) { store.set(swapKey(S.day, S.stop), null); showStop(); return; }
    if ((b = q('[data-rain]'))) { setRain(S.day, b.dataset.rain === '1'); return; }
    if ((b = q('[data-lg]'))) { const [gi, t] = b.dataset.lg.split(':').map(Number); const r = store.get(leagueKey(), {}) || {}; r[gi] = r[gi] === t ? null : t; store.set(leagueKey(), r); renderBody(true); return; }
    if ((b = q('[data-lg-reset]'))) { if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '정말 지울까요? 한 번 더'; return; } store.set(leagueKey(), null); renderBody(true); return; }
    if ((b = q('[data-filter]'))) { S.nearFilter = b.dataset.filter; renderBody(); return; }
    if ((b = q('[data-open]'))) { S.openNow = !S.openNow; renderBody(); return; }
    if ((b = q('[data-sethere]'))) { if (JR.picking) cancelPick(); setHereMode(true); return; }
    if ((b = q('[data-clearhere]'))) { if (S.here?.gps) stopGPS(); S.here = null; refreshMarkers(); renderBody(); return; }
    if ((b = q('[data-gps]'))) { startGPS(); return; }
    if ((b = q('[data-gpsoff]'))) { stopGPS(); toast('GPS를 껐어요'); return; }
    if (onInstallClick(q)) return;
    if ((b = q('[data-hotelpin]'))) { if (JR.picking) cancelPick(); S.pinHotel = true; setHereMode(true); toast('지도에서 숙소 위치를 탭하세요 🏨'); return; }
    if ((b = q('[data-hotelreset]'))) { store.set('hotel:' + C.id, null); const p = C.places[hotelId()]; if (p?._orig) Object.assign(p, p._orig); toast('예시 위치로 되돌렸어요'); showStop(); return; }
    if ((b = q('[data-copy]'))) { const p = phraseList()[+b.dataset.copy]; navigator.clipboard?.writeText(p.jp).then(() => toast('복사했어요 📋'), () => toast(p.jp)); return; }
  });
  $('#sheetBody').addEventListener('input', e => { if (e.target.closest('.calc') && $('#calcYen')) updateCalc(); });
  $('#sheetBody').addEventListener('change', e => {
    if (e.target.id === 'hotelName') { const h = store.get('hotel:' + C.id, {}) || {}; h.name = e.target.value.trim(); store.set('hotel:' + C.id, h); applyHotel(); renderHead(); toast('숙소 이름 저장! 길찾기에 반영돼요'); return; }
    if (e.target.id === 'tripStart') { store.set('start:' + C.id, e.target.value || null); renderDays(); renderBody(); } });
  $('#sheetBody').addEventListener('change', e => { const c = e.target.closest('[data-check]'); if (c) { const k = store.get(checksKey(), {}); k[c.dataset.check] = c.checked; store.set(checksKey(), k); } });
  const obs = new MutationObserver(() => { if ($('#calcOut') && !$('#calcOut').textContent) updateCalc(); });
  obs.observe($('#sheetBody'), { childList: true });
  $('#followBtn').onclick = () => { const on = !world.follow; world.setFollow(on); setFollowBtn(on); };
  $('#overviewBtn').onclick = () => { const pts = C.days[S.day].stops.map((_, si) => stopPlace(S.day, si)).filter(p => regionOf(p) === regionId).map(p => posOf(p, regionId)); world.overview(pts); setFollowBtn(false); };
  $('#hereBtn').onclick = () => startGPS();
  $('#snapBtn').onclick = () => openRecorder();
  $('#pickCancel').onclick = () => { const t = cancelPick(); if (t && t !== 'draft') openEntry(t); };
  $('#fileCam').addEventListener('change', e => onFiles(e.target));
  $('#fileLib').addEventListener('change', e => onFiles(e.target));
  $('#jModal').addEventListener('click', onJournalClick);
  $('#jModal').addEventListener('input', e => { if (e.target.id === 'jMemo' && JR.draft) JR.draft.entry.memo = e.target.value; });
  $('#jModal').addEventListener('change', e => { if (e.target.id === 'jMemoEdit') updateEntry(e.target.closest('[data-entry-id]')?.dataset.entryId, { memo: e.target.value }); });
  $('#arriveGo').onclick = () => { hideArrive(); go(1); };
  $('#arriveX').onclick = () => { GPS.dismissed = $('#arrive').dataset.key; hideArrive(); };
  window.addEventListener('offline', () => toast('📴 오프라인이에요 — 저장된 지도·일정은 계속 볼 수 있어요', 3500));
  window.addEventListener('online', () => toast('📶 다시 온라인!'));
  $('#themeBtn').onclick = () => {
    const root = document.documentElement, cur = root.getAttribute('data-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const nx = cur === 'dark' ? 'light' : 'dark'; root.setAttribute('data-theme', nx); store.set('theme', nx);
  };
  $('#cityBtn').onclick = () => openIntro();
  $('#partyTag').onclick = () => openIntro();
  world.onFollowChange = on => setFollowBtn(on);
  world.onMapTap = (hit) => {
    if (JR.picking) { const [lat, lng] = world.region.toLatLng(hit.x, hit.z); applyPick(lat, lng); return; }
    if (!S.tapMode) return;
    const [lat, lng] = world.region.toLatLng(hit.x, hit.z);
    if (S.pinHotel) {
      if (busy) { toast('이동이 끝나면 다시 찍어 주세요'); return; }
      S.pinHotel = false; setHereMode(false);
      const h = store.get('hotel:' + C.id, {}) || {}; h.lat = lat; h.lng = lng; store.set('hotel:' + C.id, h);
      applyHotel(); toast('숙소 위치 저장! 🏨'); showStop(); return;
    }
    if (GPS.watch != null) stopGPS();
    S.here = { lat, lng, pos: hit.clone(), region: regionId };
    setHereMode(false); S.tab = 'near'; S.nearFilter = 'all'; refreshMarkers(); renderBody(); setSheet('half');
    toast('여기 기준으로 가까운 곳을 보여줄게요 📍');
  };
  // sheet drag (mobile)
  const sheet = $('#sheet'), grab = $('#grab');
  let drag = null;
  const heights = () => ({ peek: peekH(), half: Math.round(innerHeight * 0.45), full: Math.min(Math.round(innerHeight * 0.8), sheet.offsetHeight) });
  const onDown = e => { if (innerWidth >= 900) return; drag = { y: e.clientY, h: heights()[S.sheet], moved: false }; sheet.classList.add('dragging'); grab.setPointerCapture?.(e.pointerId); };
  const onMove = e => { if (!drag) return; const dy = drag.y - e.clientY; if (Math.abs(dy) > 4) drag.moved = true; const h = Math.max(120, Math.min(innerHeight * 0.9, sheet.offsetHeight, drag.h + dy)); sheet.style.transform = `translateY(calc(100% - ${h}px))`; drag.cur = h; };
  const onUp = () => {
    if (!drag) return; sheet.classList.remove('dragging'); sheet.style.transform = '';
    if (!drag.moved) { setSheet(S.sheet === 'peek' ? 'half' : S.sheet === 'half' ? 'full' : 'peek'); drag = null; return; }
    const H = heights(), h = drag.cur; const best = Object.entries(H).sort((a, b) => Math.abs(a[1] - h) - Math.abs(b[1] - h))[0][0];
    setSheet(best); drag = null;
  };
  grab.addEventListener('pointerdown', onDown); $('#sheetHead').addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp); window.addEventListener('pointercancel', onUp);
  window.addEventListener('resize', () => setSheet(S.sheet));
  window.addEventListener('keydown', e => { if (e.target.closest('input')) return; if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1); });
}
function peekH() { const head = $('#sheetHead').offsetHeight; return Math.min(innerHeight * 0.45, 22 + head + 46); }
function setSheet(s) {
  S.sheet = s; const sheet = $('#sheet');
  const H = { peek: peekH(), half: Math.round(innerHeight * 0.45), full: Math.min(Math.round(innerHeight * 0.8), sheet.offsetHeight) }[s];
  sheet.style.setProperty('--peek', H + 'px');
  const act = $('#actions').offsetHeight;
  const bottom = innerWidth >= 900 ? 12 : Math.min(H, innerHeight * 0.55) + act + 10;
  const fabs = $('#fabs'), hudB = $('.hud').getBoundingClientRect().bottom + 8;
  const fb = innerWidth >= 900 ? 12 : Math.min(bottom, innerHeight - hudB - fabs.offsetHeight);
  fabs.style.bottom = fb + 'px'; fabs.style.visibility = innerWidth < 900 && fb < act + 10 ? 'hidden' : '';
  $('#partyTag').style.bottom = bottom + 'px';
}
function setHereMode(on) {
  S.tapMode = on;
  document.body.classList.toggle('tap-mode', on);
  if (on) { toast('지도에서 지금 있는 곳을 탭하세요 👆'); if (innerWidth < 900) setSheet('peek'); }
}

// ---------- GPS (works in the installed app / normal browser; the Claude viewer blocks it) ----------
const GPS = { watch: null, fix: null, lastRender: null, dismissed: null, warnedOut: false };
function regionAt(lat, lng) {
  for (const [rid, R] of Object.entries(C.regions)) { const [s, w, n, e] = R.bbox; if (lat >= s && lat <= n && lng >= w && lng <= e) return rid; }
  return 'none';
}
function gpsAvailable() {
  if (!('geolocation' in navigator) || !window.isSecureContext) return false;
  try { const pp = document.permissionsPolicy || document.featurePolicy; if (pp?.allowsFeature && !pp.allowsFeature('geolocation')) return false; } catch { /* unknown: try anyway */ }
  return true;
}
function setGpsBtn(state) {
  const b = $('#hereBtn');
  b.setAttribute('aria-pressed', String(state === true));
  b.classList.toggle('gps-wait', state === 'wait');
  b.textContent = state === false ? '📍' : '📡';
}
function startGPS() {
  if (!C) return;
  if (!gpsAvailable()) { setHereMode(true); toast('이 화면에선 GPS를 못 써요 → 지도를 탭해서 위치를 찍으세요', 3200); return; }
  if (GPS.watch != null) { focusMe(); return; }
  setGpsBtn('wait'); toast('📡 위치 찾는 중…');
  GPS.watch = navigator.geolocation.watchPosition(onGPS, onGPSError, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}
function stopGPS() {
  if (GPS.watch != null) navigator.geolocation.clearWatch(GPS.watch);
  GPS.watch = null; GPS.fix = null; GPS.lastRender = null;
  world.clearMe(); if (S.here?.gps) S.here = null;
  setGpsBtn(false); hideArrive();
  if (S.tab === 'near') renderBody();
}
function onGPS(p) {
  if (!C) return;
  if (S.here && !S.here.gps) { S.here = null; refreshMarkers(); }
  const { latitude: lat, longitude: lng, accuracy } = p.coords;
  const first = !GPS.fix;
  GPS.fix = { lat, lng, acc: accuracy }; GPS.fixAt = Date.now();
  setGpsBtn(true);
  const rid = regionAt(lat, lng);
  if (rid === 'none') {
    world.clearMe(); S.here = null;
    if (!GPS.warnedOut) { GPS.warnedOut = true; toast('📡 지금 위치는 이 지도 밖이에요. 일본에 도착하면 지도에 떠요!', 3800); }
    if (S.tab === 'near' && first) renderBody();
    return;
  }
  const pos = proj(rid, lat, lng);
  recordTrack(GPS.fix);
  S.here = { lat, lng, pos, region: rid, gps: true, acc: accuracy };
  if (rid === regionId) {
    world.setMe(pos, accuracy);
    if (first) { world.focus(pos, 700); world.follow = false; setFollowBtn(false); toast('📡 내 위치를 찾았어요'); }
  } else { world.clearMe(); if (first) toast(`📡 지금 ${C.regions[rid].title} 근처예요. 그쪽 일정을 열면 지도에 떠요`, 3800); }
  if (S.tab === 'near' && (!GPS.lastRender || dist(GPS.lastRender, GPS.fix) > 25)) { GPS.lastRender = { lat, lng }; renderBody(true); }
  checkArrival();
}
function onGPSError(e) {
  if (e.code === 1) { stopGPS(); setHereMode(true); toast('위치 권한이 꺼져 있어요. 폰 설정에서 허용하거나, 지도를 탭해서 위치를 찍으세요', 4200); }
  else if (!GPS.fix) toast('GPS 신호를 찾는 중… 건물 밖에서 다시 해보세요', 3000);
}
function focusMe() {
  if (S.here?.gps && S.here.region === regionId) { world.focus(S.here.pos, 700); world.follow = false; setFollowBtn(false); }
  else toast(GPS.fix ? '지금 위치는 이 지도 밖이에요' : '📡 아직 위치를 찾는 중이에요');
}
function checkArrival() {
  if (!S.here?.gps || busy) return;
  const next = C.days[S.day].stops[S.stop + 1];
  if (!next) return hideArrive();
  const np = stopPlace(S.day, S.stop + 1), key = `${C.id}:${S.day}:${S.stop + 1}:${np?.id}`;
  if (!np || np.lat == null) return;
  const cp = stopPlace(), dc = cp?.lat != null ? dist(S.here, cp) : Infinity;
  const d = dist(S.here, np), near = Math.max(90, Math.min(200, (S.here.acc || 30) + 60));
  if (d < near && d < dc * 0.6 && GPS.dismissed !== key) showArrive(np, key);
  else if (d > near * 3 || d >= dc) hideArrive();
}
function showArrive(p, key) {
  const el = $('#arrive'); if (!el.hidden && el.dataset.key === key) return;
  el.dataset.key = key; $('#arriveText').textContent = `📍 ${short(p.nameKo, 18)} 근처예요!`; el.hidden = false;
}
function hideArrive() { $('#arrive').hidden = true; }

// ---------- trip journal: photos + memos + walked trail, kept on this phone ----------
const JR = { ok: 'indexedDB' in window, entries: [], urls: new Map(), track: [], lastPt: null, showTrack: store.get('showTrack', true), who: store.get('who', 0), draft: null, loc: null, picking: null, prepared: null };
if (!S.crew.some(x => x.c === JR.who)) JR.who = S.crew[0].c; // the saved author may have left the crew
const pad2 = n => String(n).padStart(2, '0');
const fmtTime = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} (${DOW[d.getDay()]}) ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
async function journalInit() {
  if (!JR.ok) return;
  try { JR.entries = await J.listEntries(); JR.track = (await J.listTrack()).sort((a, b) => a.t - b.t); JR.lastPt = JR.track[JR.track.length - 1] || null; }
  catch (e) { console.warn('journal unavailable', e); JR.ok = false; return; }
  refreshJournal();
  if (C && (S.tab === 'album' || S.tab === 'here')) renderBody(true);
}
async function thumbURL(e) {
  if (!e?.photo) return null;
  if (JR.urls.has(e.id)) return JR.urls.get(e.id);
  const b = await J.getBlob(e.id, 'thumb').catch(() => null);
  if (!b) return null;
  const u = URL.createObjectURL(b); JR.urls.set(e.id, u); return u;
}
async function hydrateThumbs(root) {
  for (const img of root.querySelectorAll('img[data-thumb]')) {
    const u = await thumbURL(JR.entries.find(e => e.id === img.dataset.thumb));
    if (u && img.isConnected) img.src = u;
  }
}
async function refreshJournal() { // photo pins + trail for the loaded map
  if (!JR.ok || !C || !world.region) return;
  const rid = regionId;
  const here = JR.entries.filter(e => e.city === C.id && e.lat != null && regionAt(e.lat, e.lng) === rid).slice(-80);
  const items = [];
  for (const e of here) items.push({ pos: proj(rid, e.lat, e.lng), thumb: await thumbURL(e), emoji: '📝', onClick: () => JR.picking ? applyPick(e.lat, e.lng) : openEntry(e.id) });
  if (rid !== regionId) return; // the map changed while thumbnails loaded
  world.setPhotoPins(items);
  refreshTrack();
}
const walkHop = (a, b) => { const d = dist(a, b), s = (b.t - a.t) / 1000; return d < 400 && s < 600 && d / Math.max(1, s) < 2.5; };
function trackSegments() {
  const segs = []; let cur = [], prev = null;
  for (const p of JR.track) {
    if (p.city !== C.id || regionAt(p.lat, p.lng) !== regionId) { if (cur.length > 1) segs.push(cur); cur = []; prev = null; continue; }
    if (prev && !walkHop(prev, p)) { if (cur.length > 1) segs.push(cur); cur = []; }
    cur.push(p); prev = p;
  }
  if (cur.length > 1) segs.push(cur);
  return segs;
}
function refreshTrack() {
  if (!C || !world.region) return;
  world.setTrack(JR.showTrack ? trackSegments().map(s => s.map(p => proj(regionId, p.lat, p.lng))) : []);
}
function walkedKm() {
  let m = 0, prev = null;
  for (const p of JR.track) { if (p.city !== C.id) continue; if (prev && walkHop(prev, p)) m += dist(prev, p); prev = p; }
  return m / 1000;
}
function recordTrack(fix) {
  if (!JR.ok || !C || !(fix.acc <= 60)) return;
  const p = { lat: fix.lat, lng: fix.lng, acc: Math.round(fix.acc), t: Date.now(), city: C.id };
  if (JR.lastPt && JR.lastPt.city === p.city && dist(JR.lastPt, p) < Math.max(25, (p.acc + (JR.lastPt.acc || 0)) / 2)) return;
  JR.lastPt = p; JR.track.push(p);
  J.addTrackPoint(p).catch(() => {});
  clearTimeout(JR.trackTimer); JR.trackTimer = setTimeout(refreshTrack, 3000);
}
function nearestPlace(lat, lng) {
  let best = null, bd = 160;
  for (const p of Object.values(C.places)) { if (p.lat == null) continue; const d = dist({ lat, lng }, p); if (d < bd) { bd = d; best = p; } }
  return best;
}
function getLocation() { // best effort, never rejects; started when 📷 is tapped
  if (GPS.fix && Date.now() - (GPS.fixAt || 0) < 120000) return Promise.resolve({ ...GPS.fix, src: 'gps' });
  if (!gpsAvailable()) return Promise.resolve(null);
  return new Promise(res => navigator.geolocation.getCurrentPosition(
    p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, src: 'gps' }),
    () => res(null), { enableHighAccuracy: true, timeout: 60000, maximumAge: 60000 }));
}
const waitLoc = p => Promise.race([p || getLocation(), sleep(5000).then(() => (GPS.fix && Date.now() - (GPS.fixAt || 0) < 120000 ? { ...GPS.fix, src: 'gps' } : null))]);
function trackAt(t) { // the trail point closest in time (±15 min)
  let b = null;
  for (const p of JR.track) if (p.city === C.id && Math.abs(p.t - t) < 9e5 && (!b || Math.abs(p.t - t) < Math.abs(b.t - t))) b = p;
  return b && { lat: b.lat, lng: b.lng, acc: b.acc, src: 'track' };
}
function dayOf(t) { // trip day from the photo's time when a start date is set
  const d0 = tripDate(0); if (!d0) return S.day;
  d0.setHours(0, 0, 0, 0); const d = new Date(t); d.setHours(0, 0, 0, 0);
  const i = Math.round((d - d0) / 864e5);
  return i >= 0 && i < C.days.length ? i : S.day;
}
const planLoc = () => { const p = stopPlace(); return { lat: p.lat, lng: p.lng, acc: null, src: 'plan' }; };
function makeDraft(img, loc, { cam = true } = {}) {
  const ex = img?.exif;
  const t = ex?.time && Math.abs(Date.now() - ex.time) < 400 * 864e5 ? ex.time : Date.now();
  const recent = Date.now() - t < 10 * 60000;
  // where: the photo's own GPS > our trail at that time > the phone's position now (only for fresh shots) > today's plan
  const where = ex?.lat != null ? { lat: ex.lat, lng: ex.lng, acc: 30, src: 'exif' }
    : (!cam && !recent) ? (trackAt(t) || { lat: null, lng: null, acc: null, src: 'none' })
    : (loc || trackAt(t) || planLoc());
  const np = where.lat != null ? nearestPlace(where.lat, where.lng) : null;
  const day = dayOf(t);
  return { img, entry: { id: J.newId(), t, city: C.id, day, stop: day === S.day ? S.stop : 0, lat: where.lat, lng: where.lng, acc: where.acc ?? null, src: where.src,
    placeId: np?.id || null, placeName: np?.nameKo || (where.src === 'plan' ? stopPlace().nameKo : where.src === 'none' ? '위치 모름 (지도에서 고쳐 주세요)' : '길 위 어딘가'), memo: '', rating: 0, who: S.crew.some(m => m.c === JR.who) ? JR.who : S.crew[0].c, photo: !!img,
    owner: SH.device, sync: 'new' } };
}
function cancelPick() {
  const t = JR.picking; JR.picking = null; document.body.classList.remove('tap-mode'); $('#pickBar').hidden = true;
  if (t === 'draft' && JR.draft) $('#jModal').hidden = false;
  return t;
}
function openRecorder() {
  if (!C) return;
  if (!JR.ok) { toast('이 화면에선 기록을 저장할 수 없어요'); return; }
  if (JR.draft) { cancelPick(); renderEditor(); toast('저장 안 한 사진이 있어요 — 먼저 저장하거나 취소해 주세요', 3000); return; }
  if (JR.busy) return;
  JR.modalGen = (JR.modalGen || 0) + 1;
  const el = $('#jModal');
  el.innerHTML = `<div class="modal jrec" role="dialog" aria-label="기록 남기기">
    <h2 class="j-title">📸 여기서 한 장!</h2>
    <p class="note">사진·메모에 위치, 시간, 가게 이름이 같이 저장돼요. ${SH.client && !isFamily() ? `👥 공유 앨범에 올라가서 ${N()}명이 같이 봐요.` : '이 폰에만 보관돼요.'}</p>
    <div class="rec-btns">
      <button class="btn primary" data-rec="cam">📷 사진 찍기</button>
      <p class="note" style="margin:0">앱에서 찍은 사진은 폰 사진앱에 자동 저장이 안 돼요. 나중에 📤 공유 → '이미지 저장'으로 옮겨 두세요.</p>
      <button class="btn" data-rec="lib">🖼️ 앨범에서 고르기 (여러 장 OK)</button>
      <button class="btn" data-rec="memo">📝 메모만 남기기</button>
    </div>
    <button class="small-btn" data-jclose="1" style="margin-top:14px">닫기</button></div>`;
  el.hidden = false; el.dataset.mode = 'rec';
}
async function onFiles(input) {
  const list = [...(input.files || [])], cam = input.id === 'fileCam'; input.value = '';
  if (!list.length || JR.busy) return;
  JR.busy = true;
  $('#jModal').innerHTML = '<div class="modal"><p class="note" style="margin:0">📸 사진 정리 중…</p></div>'; $('#jModal').dataset.mode = 'busy';
  try {
    if (list.length === 1) return await startDraft(list[0], cam);
    const loc = cam ? await waitLoc(JR.loc) : null; JR.loc = null;
    let n = 0;
    for (const f of list) {
      try { const d = makeDraft(await J.processImage(f), loc, { cam }); if (cam) d.orig = f; await saveDraft(d); n++; } catch (e) { console.warn(e); }
    }
    closeJModal();
    toast(n ? `📸 ${n}장 저장했어요` : '사진을 저장하지 못했어요', 3000);
    refreshJournal(); if (S.tab === 'album' || S.tab === 'here') renderBody(true);
  } finally { JR.busy = false; }
}
async function startDraft(file, cam = true) {
  let img = null;
  if (file) {
    try { img = await J.processImage(file); } catch { closeJModal(); toast('사진을 못 읽었어요. 다른 사진으로 해 보세요', 3000); return; }
  }
  const loc = img?.exif?.lat != null || (file && !cam) ? null : await waitLoc(JR.loc);
  JR.loc = null;
  JR.draft = makeDraft(img, loc, { cam: !file || cam });
  if (file && cam) JR.draft.orig = file; // keep the camera original (full size + EXIF) for sharing/saving
  renderEditor();
}
function renderEditor() {
  JR.modalGen = (JR.modalGen || 0) + 1;
  const { img, entry: e } = JR.draft, el = $('#jModal');
  if (JR.draftURL) URL.revokeObjectURL(JR.draftURL);
  JR.draftURL = img ? URL.createObjectURL(img.full) : null;
  const srcTxt = { gps: `📡 GPS${e.acc ? ' ±' + Math.round(e.acc) + 'm' : ''}`, exif: '📷 사진에 담긴 위치', track: '👣 그 시간 걸은 길 위치', plan: '🗓️ 일정 위치 (대략)', tap: '👆 지도에서 고른 위치', none: '❓ 위치 정보 없음' }[e.src] || '';
  el.innerHTML = `<div class="modal jedit" role="dialog" aria-label="기록 저장">
    ${img ? `<img class="j-preview" src="${JR.draftURL}" alt="찍은 사진">` : '<h2 class="j-title">📝 메모 남기기</h2>'}
    <div class="j-where"><b>📍 ${esc(e.placeName)}</b><span>${srcTxt} · ${fmtTime(e.t)}</span><button class="small-btn" data-jfix="draft">👆 지도에서 위치 고치기</button></div>
    <label class="j-label" for="jMemo">메모</label>
    <textarea id="jMemo" rows="3" maxlength="300" placeholder="예: 우설 미쳤음, 다음에 또 오자">${esc(e.memo)}</textarea>
    <div class="j-label">별점</div><div class="stars" role="group" aria-label="별점">${[1, 2, 3, 4, 5].map(n => `<button class="star" data-star="${n}" aria-pressed="${e.rating >= n}" aria-label="별 ${n}개">★</button>`).join('')}</div>
    <div class="j-label">누가 남겼어?</div><div class="who">${crewDefs().map(d => `<button class="chip" data-who="${d.idx}" aria-pressed="${e.who === d.idx}">${d.emoji} ${esc(d.name)}</button>`).join('')}</div>
    <div class="j-actions"><button class="btn" data-jcancel="1">취소</button><button class="btn primary" data-jsave="1">💾 저장</button></div></div>`;
  el.hidden = false; el.dataset.mode = 'edit';
}
async function saveDraft(d) {
  const e = d.entry;
  await J.saveEntry(e, d.img ? { full: d.img.full, thumb: d.img.thumb, orig: d.orig || null } : {});
  if (!JR.entries.some(x => x.id === e.id)) JR.entries.push(e);
  JR.entries.sort((a, b) => a.t - b.t);
  scheduleSync();
  if (!JR.persistAsked) { JR.persistAsked = true; navigator.storage?.persist?.().catch(() => {}); }
  return e;
}
async function updateEntry(id, patch) {
  const e = JR.entries.find(x => x.id === id); if (!e || e.remote) return;
  Object.assign(e, patch);
  if (e.sync === 'done') e.sync = 'dirty';
  try { await J.saveEntry(e); } catch { toast('저장 실패 — 저장공간을 확인해 주세요'); }
  scheduleSync();
}
function closeJModal() {
  JR.modalGen = (JR.modalGen || 0) + 1;
  if (JR.picking) { JR.picking = null; document.body.classList.remove('tap-mode'); $('#pickBar').hidden = true; }
  const el = $('#jModal'); el.hidden = true; el.innerHTML = ''; el.dataset.mode = '';
  if (JR.draftURL) { URL.revokeObjectURL(JR.draftURL); JR.draftURL = null; }
  if (JR.viewURL) { URL.revokeObjectURL(JR.viewURL); JR.viewURL = null; }
  JR.draft = null; JR.viewFile = null;
}
function startPick(target) {
  S.pinHotel = false; if (S.tapMode) setHereMode(false);
  JR.picking = target; $('#jModal').hidden = true; $('#pickBar').hidden = false;
  document.body.classList.add('tap-mode');
  if (innerWidth < 900) setSheet('peek');
  toast('지도를 탭해서 사진 찍은 곳을 고르세요 👆', 3500);
}
async function applyPick(lat, lng) {
  const target = JR.picking; JR.picking = null; document.body.classList.remove('tap-mode'); $('#pickBar').hidden = true;
  const np = nearestPlace(lat, lng);
  const patch = { lat, lng, acc: null, src: 'tap', placeId: np?.id || null, placeName: np?.nameKo || '길 위 어딘가' };
  if (target === 'draft' && JR.draft) { Object.assign(JR.draft.entry, patch); renderEditor(); return; }
  await updateEntry(target, patch); refreshJournal(); openEntry(target);
}
async function openEntry(id) {
  if (JR.picking === 'draft' && JR.draft) { cancelPick(); return; } // never drop an unsaved photo
  if (JR.picking) cancelPick();
  const e = JR.entries.find(x => x.id === id); if (!e) return;
  const my = JR.modalGen = (JR.modalGen || 0) + 1; // a later dialog wins over this one while the photo loads
  let url = null, file = null;
  if (e.photo) {
    let b = await J.getBlob(e.id, 'full').catch(() => null);
    if (!b && SH.client) { toast('📥 사진 받는 중…', 1500); try { b = await SH.client.get(`p/${e.id}.jpg`); await J.saveEntry(e, { full: b }); } catch { toast('사진을 못 받았어요 — 연결을 확인해 주세요', 3000); } }
    const o = await J.getBlob(e.id, 'orig').catch(() => null);
    if (b) url = URL.createObjectURL(b);
    if (o || b) file = new File([o || b], `mokbang6-${isoDate(new Date(e.t))}-${e.id.slice(-5)}.jpg`, { type: 'image/jpeg' });
  }
  if (my !== JR.modalGen) { if (url) URL.revokeObjectURL(url); return; }
  closeJModal();
  JR.viewURL = url; JR.viewFile = file;
  const who = whoOf(e), mine = !e.remote;
  const el = $('#jModal');
  el.innerHTML = `<div class="modal jview" role="dialog" aria-label="기록 보기" data-entry-id="${e.id}">
    ${url ? `<img class="j-photo" src="${url}" alt="${esc(e.placeName)}에서 찍은 사진">` : ''}
    <div class="j-where"><b>📍 ${esc(e.placeName)}</b><span>${fmtTime(e.t)}${who ? ' · ' + who.emoji + ' ' + esc(who.name) : ''}${e.remote ? ' · 👥 공유 앨범' : ''}</span></div>
    ${stars(e) ? `<div class="j-stars" aria-label="별점 ${stars(e)}점">${'★'.repeat(stars(e))}${'☆'.repeat(5 - stars(e))}</div>` : ''}
    <label class="j-label" for="jMemoEdit">메모</label>
    ${mine ? `<textarea id="jMemoEdit" rows="3" maxlength="300" placeholder="메모 추가">${esc(e.memo)}</textarea>` : (e.memo ? `<p class="j-memo">${esc(e.memo)}</p>` : '')}
    <div class="links" style="margin-top:10px">
      <button class="small-btn" data-jshare="${e.id}">📤 공유 · 사진앱 저장</button>
      <button class="small-btn" data-jmap="${e.id}">🗺️ 지도에서 보기</button>
      ${e.lat != null ? `<a href="https://www.google.com/maps/search/?api=1&query=${e.lat.toFixed(6)},${e.lng.toFixed(6)}" target="_blank" rel="noopener">🧭 구글맵</a>` : ''}
      ${mine ? `<button class="small-btn" data-jfix="${e.id}">👆 위치 고치기</button>` : ''}
      <button class="small-btn danger" data-jdel="${e.id}">🗑️ ${mine ? '삭제' : '공유 앨범에서 삭제'}</button>
    </div>
    <div class="j-actions"><button class="btn primary" data-jclose="1">닫기</button></div></div>`;
  el.hidden = false; el.dataset.mode = 'view';
}
function shareText(list) {
  return list.map(e => `📍 ${e.placeName} · ${fmtTime(e.t)}${stars(e) ? ' ' + '★'.repeat(stars(e)) : ''}${e.memo ? '\n' + e.memo : ''}${e.lat != null ? `\nhttps://maps.google.com/?q=${e.lat.toFixed(6)},${e.lng.toFixed(6)}` : ''}`).join('\n\n');
}
async function shareFiles(files, text) {
  try {
    if (files.length && !navigator.canShare?.({ files })) { toast('이 화면에선 사진 공유가 안 돼요. 설치한 앱이나 사파리·크롬에서 해 보세요', 3500); return; }
    if (files.length) await navigator.share({ files, text, title: '먹방원정대' });
    else if (navigator.share) await navigator.share({ text, title: '먹방원정대' });
    else { await navigator.clipboard.writeText(text); toast('기록을 복사했어요 📋 (이 화면에선 사진 공유가 안 돼요)', 3500); }
  } catch (err) { if (err?.name !== 'AbortError') toast('공유가 안 되는 화면이에요. 설치한 앱이나 사파리·크롬에서 해 보세요', 3500); }
}
const shareLabel = p => p.batches.length > 1 ? `📤 지금 공유 ${p.i + 1}/${p.batches.length} 묶음` : `📤 지금 공유하기 (${p.batches[0]?.length || 0}장)`;
async function shareDay(day, btn) { // two taps: prepare (reads the photos), then share within the tap; 10 photos per share (Android limit)
  const list = JR.entries.filter(e => e.city === C.id && albumDay(e) === day);
  if (JR.prepared?.day === day) {
    const p = JR.prepared, part = p.batches[p.i++];
    if (p.i >= p.batches.length) { JR.prepared = null; btn.textContent = '📤 이 날 사진 공유'; } else btn.textContent = shareLabel(p);
    return shareFiles(part || [], p.i === 1 ? p.text : `🍜 ${day + 1}일차 사진 (${p.i}/${p.batches.length})`);
  }
  btn.textContent = '준비 중…';
  const files = [];
  for (const e of list) if (e.photo) {
    let b = await J.getBlob(e.id, 'orig').catch(() => null) || await J.getBlob(e.id, 'full').catch(() => null);
    if (!b && e.remote && SH.client) { b = await SH.client.get(`p/${e.id}.jpg`).catch(() => null); if (b) await J.saveEntry(e, { full: b }).catch(() => {}); }
    if (b) files.push(new File([b], `mokbang6-d${day + 1}-${files.length + 1}.jpg`, { type: 'image/jpeg' }));
  }
  const batches = []; for (let i = 0; i < files.length; i += 10) batches.push(files.slice(i, i + 10));
  JR.prepared = { day, batches, i: 0, text: `${isFamily() ? '🧳 후쿠오카' : '🍜 먹방원정대'} ${day + 1}일차\n\n` + shareText(list) };
  btn.textContent = shareLabel(JR.prepared);
}
async function onJournalClick(e) {
  const el = $('#jModal'), q = s => e.target.closest(s);
  let b;
  if (await onShareClick(q)) return;
  if (onInstallClick(q)) return;
  if (e.target === el && el.dataset.mode !== 'edit') return closeJModal();
  if (q('[data-jclose]')) return closeJModal();
  if ((b = q('[data-jcancel]'))) {
    if (JR.draft?.img && !b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '사진 버릴까요? 한 번 더'; return; }
    return closeJModal();
  }
  if ((b = q('[data-rec]'))) {
    if (JR.busy) return;
    const how = b.dataset.rec;
    if (how === 'memo') { JR.loc = getLocation(); return startDraft(null); }
    JR.loc = getLocation(); // ask for the position while the camera is open
    return (how === 'cam' ? $('#fileCam') : $('#fileLib')).click();
  }
  if ((b = q('[data-star]')) && JR.draft) { const n = +b.dataset.star; JR.draft.entry.rating = JR.draft.entry.rating === n ? 0 : n; el.querySelectorAll('[data-star]').forEach(s => s.setAttribute('aria-pressed', String(JR.draft.entry.rating >= +s.dataset.star))); return; }
  if ((b = q('[data-who]')) && JR.draft) { JR.draft.entry.who = +b.dataset.who; el.querySelectorAll('[data-who]').forEach(s => s.setAttribute('aria-pressed', String(s === b))); return; }
  if ((b = q('[data-jfix]'))) return startPick(b.dataset.jfix);
  if (q('[data-jsave]') && JR.draft) {
    if (JR.saving) return;
    const d = JR.draft; d.entry.memo = $('#jMemo')?.value.trim() || '';
    JR.saving = true;
    try { await saveDraft(d); } catch (err) { console.warn(err); toast('저장 실패 — 폰 저장공간을 확인해 주세요', 3500); return; } finally { JR.saving = false; }
    JR.who = d.entry.who; store.set('who', JR.who);
    closeJModal(); toast(d.entry.photo ? '📸 저장했어요!' : '📝 저장했어요!');
    if (d.entry.lat != null && regionAt(d.entry.lat, d.entry.lng) === regionId) world.pop(d.entry.photo ? '📸' : '📝', proj(regionId, d.entry.lat, d.entry.lng), 3);
    refreshJournal(); if (S.tab === 'album' || S.tab === 'here') renderBody(true);
    return;
  }
  if ((b = q('[data-jshare]'))) { const x = JR.entries.find(v => v.id === b.dataset.jshare); return shareFiles(JR.viewFile ? [JR.viewFile] : [], shareText([x])); }
  if ((b = q('[data-jmap]'))) {
    const x = JR.entries.find(v => v.id === b.dataset.jmap); closeJModal();
    if (x?.lat != null && regionAt(x.lat, x.lng) === regionId) { world.focus(proj(regionId, x.lat, x.lng), 600); world.follow = false; setFollowBtn(false); }
    else toast('이 기록은 다른 지역 지도에 있어요 (그날 일정을 열면 보여요)', 3200);
    return;
  }
  if ((b = q('[data-jdel]'))) {
    const id = b.dataset.jdel, was = JR.entries.find(v => v.id === id);
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = was?.remote ? '원정대 모두에게서 지워져요 — 한 번 더' : '정말 삭제? 한 번 더 누르세요'; return; }
    try { await J.deleteEntry(id); } catch { toast('삭제 실패'); return; }
    if (SH.client || was?.rsha || was?.remote) { SH.tomb = [...new Set([...SH.tomb, id])]; store.set('tomb', SH.tomb); scheduleSync(); }
    JR.entries = JR.entries.filter(v => v.id !== id);
    const u = JR.urls.get(id); if (u) { URL.revokeObjectURL(u); JR.urls.delete(id); }
    closeJModal(); toast('🗑️ 삭제했어요'); refreshJournal(); if (S.tab === 'album' || S.tab === 'here') renderBody(true);
  }
}
function journalStrip(p) {
  if (!JR.ok) return '';
  const list = JR.entries.filter(e => e.placeId === p.id);
  return `<div class="sec"><div class="album-h"><h3>📸 여기 기록${list.length ? ' ' + list.length : ''}</h3><button class="small-btn" data-rec-open="1">📸 남기기</button></div>
    ${list.length ? `<div class="album-grid">${list.slice(-6).map(albumItem).join('')}</div>` : ''}</div>`;
}
const stars = e => Math.max(0, Math.min(5, Math.round(+e.rating) || 0));
function whoOf(e) { const d = CREW_DEFAULT[e.who] ? charOf(e.who, e.city) : null; if (!d) return null; return { emoji: d.emoji, name: e.remote ? (e.whoName || d.role) : nameOfIdx(e.who, e.city) }; }
function albumDay(e) {
  const fb = Number.isInteger(e.day) && e.day >= 0 && e.day < C.days.length ? e.day : 0;
  const d0 = tripDate(0); if (!d0) return fb;
  d0.setHours(0, 0, 0, 0); const d = new Date(e.t); d.setHours(0, 0, 0, 0);
  const i = Math.round((d - d0) / 864e5);
  return i >= 0 && i < C.days.length ? i : fb;
}
function albumItem(e) {
  return `<button class="album-item${e.remote ? ' remote' : ''}" data-entry="${e.id}">${e.remote ? `<span class="who-badge">${whoOf(e)?.emoji || '👤'}</span>` : ''}${e.photo ? '<img data-thumb="' + e.id + '" alt="">' : `<span class="memo-card">📝 ${esc((e.memo || '메모').slice(0, 40))}</span>`}<span class="cap">${fmtTime(e.t).split(' ').pop()} · ${esc(short(e.placeName, 10))}${stars(e) ? ' ' + '★'.repeat(stars(e)) : ''}</span></button>`;
}
function albumHTML() {
  if (!JR.ok) return '<p class="note">이 브라우저에선 사진·메모 저장을 쓸 수 없어요.</p>';
  const mine = JR.entries.filter(e => e.city === C.id), photos = mine.filter(e => e.photo).length;
  const head = shareCardHTML() + `<div class="day-hero"><h2>📸 우리 여행 기록</h2><p>사진 ${photos}장 · 메모 ${mine.length - photos}개 · 걸은 길 ${walkedKm().toFixed(1)}km</p>
    <button class="btn primary" style="height:44px;font-size:16px;margin-top:8px" data-rec-open="1">📸 사진·메모 남기기</button>
    <div class="links" style="margin-top:8px"><button class="small-btn" data-track-toggle="1">👣 발자취 ${JR.showTrack ? '숨기기' : '보기'}</button>${JR.track.length ? '<button class="small-btn" data-track-clear="1">발자취 지우기</button>' : ''}</div>
    <p class="note">📡 GPS를 켜 두면 걸은 길이 지도에 파란 점선으로 남아요. ${SH.client && !isFamily() ? '사진은 공유 앨범에도 올라가요. 폰 사진앱에 남기려면 📤 공유 → 이미지 저장.' : '사진은 이 폰에만 저장되니 📤 공유로 단톡방이나 사진앱에도 옮겨 두세요.'}${isPWA() && !isStandalone() ? (mine.length ? ' 앱으로 설치해도 지금까지 기록은 옮겨지지 않아요 — 설치 전에 날짜별 📤 공유로 사진앱에 저장해 두세요.' : ' 홈 화면에 앱으로 먼저 설치하고 기록을 시작하면 사진이 더 안전하게 보관돼요.') : ''}</p></div>`;
  if (!mine.length) return head + '<div class="card"><p>아직 기록이 없어요. 지도 오른쪽 빨간 📸 버튼으로 첫 사진을 남겨 보세요!</p></div>';
  const groups = new Map();
  for (const e of mine) { const d = albumDay(e); if (!groups.has(d)) groups.set(d, []); groups.get(d).push(e); }
  return head + [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([d, list]) => `<div class="sec album-day">
    <div class="album-h"><h3>${d + 1}일차 · ${esc(albumChip(d, list))}</h3>${list.some(e => e.photo) ? `<button class="small-btn" data-share-day="${d}">${JR.prepared?.day === d ? shareLabel(JR.prepared) : '📤 이 날 사진 공유'}</button>` : ''}</div>
    <div class="album-grid">${list.map(albumItem).join('')}</div></div>`).join('');
}

// ---------- shared album (private GitHub repo; installed app / normal browser only) ----------
const SH = { client: null, device: null, syncing: false, lastSync: store.get('shareSync', 0), err: null, tomb: store.get('tomb', []), timer: null };
SH.device = store.get('device', null) || (() => { const d = 'd' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); store.set('device', d); return d; })();
{ const s = store.get('share', null); if (s?.token) SH.client = new ShareClient(s.token); }
// family-trip records stay on this phone: the shared album belongs to the friends' trip
const inFukuoka = e => e.lat != null && e.lat > 33.4 && e.lat < 33.85 && e.lng > 130.1 && e.lng < 130.7;
const shareable = e => !!e && !isFamilyCity(e.city) && !inFukuoka(e);
const shareAllowed = () => isPWA() && JR.ok; // the Claude viewer blocks calls to GitHub
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? '방금' : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
function scheduleSync(ms = 1500) { if (!SH.client) return; clearTimeout(SH.timer); SH.timer = setTimeout(() => syncShare(), ms); }
function metaOf(e) {
  const { id, t, city, day, stop, lat, lng, acc, src, placeId, placeName, memo, rating, who, photo, owner } = e;
  return { v: 1, id, t, city, day, stop, lat, lng, acc, src, placeId, placeName, memo, rating, who, whoName: nameOfIdx(who, city), photo, owner: owner || SH.device };
}
const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
const num = v => typeof v === 'number' && isFinite(v) ? v : null;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi ? v : lo;
function normMeta(m) { // records come from other phones: keep only known fields with the right types
  if (!m || typeof m !== 'object') throw new Error('bad record');
  const la = num(m.lat), lo = num(m.lng), ok = la != null && lo != null && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
  return { t: num(m.t) ?? 0, city: str(m.city, 40), day: int(m.day, 0, 60), stop: int(m.stop, 0, 99), lat: ok ? la : null, lng: ok ? lo : null, acc: num(m.acc),
    src: str(m.src, 10), placeId: typeof m.placeId === 'string' ? m.placeId.slice(0, 80) : null, placeName: str(m.placeName, 80) || '어딘가', memo: str(m.memo, 300),
    rating: int(m.rating, 0, 5), who: int(m.who, 0, CREW_DEFAULT.length - 1), whoName: str(m.whoName, 20), photo: m.photo === true, owner: str(m.owner, 40) };
}
async function syncShare({ quiet = true } = {}) {
  if (!SH.client || !JR.ok) return;
  if (!navigator.onLine) { if (!quiet) toast('📵 인터넷이 안 잡혀요 — 연결되면 자동으로 동기화해요', 3000); return; }
  // a sync with no progress for 2.5 minutes is stuck on a dead connection (or a phone that slept): start over, and the old one stops at its next step
  if (SH.syncing && Date.now() - SH.syncAt < 150000) { SH.again = true; if (!quiet) toast('🔄 동기화하는 중이에요 — 잠깐만요', 2000); return; }
  if (Date.now() < (SH.pauseUntil || 0)) { if (!quiet) toast(`⏸️ GitHub가 잠깐 쉬래요 — ${Math.ceil((SH.pauseUntil - Date.now()) / 60000)}분 뒤 자동으로 이어서 해요`, 3500); return; }
  const client = SH.client, run = SH.run = (SH.run || 0) + 1, stale = () => run !== SH.run;
  const alive = () => { if (stale()) return false; SH.syncAt = Date.now(); return true; };
  SH.syncing = true; SH.syncAt = Date.now(); SH.err = null; shareRefresh();
  let changed = false, sent = 0, got = 0;
  try {
    // friends' photos come down before mine go up, so a slow or failing upload never hides the album from a new joiner
    let tree = await client.tree();
    // 1) remove what I deleted
    if (SH.tomb.length) {
      for (const id of [...SH.tomb]) {
        for (const p of [`e/${id}.json`, `t/${id}.jpg`, `p/${id}.jpg`]) if (tree.has(p)) await client.del(p, tree.get(p));
        SH.tomb = SH.tomb.filter(x => x !== id); store.set('tomb', SH.tomb);
      }
      tree = await client.tree();
    }
    // 2) pull friends' records (and mine from an earlier install)
    const ids = new Set();
    for (const [path, sha] of tree) {
      if (!alive()) return;
      const m = path.match(/^e\/([\w-]+)\.json$/); if (!m) continue;
      const id = m[1]; ids.add(id);
      if (SH.tomb.includes(id)) continue;
      const local = JR.entries.find(x => x.id === id);
      if (local && (!local.remote || local.rsha === sha)) continue;
      let meta;
      // only a broken or just-deleted record is skipped; a dropped connection ends the run instead of reporting success
      try { meta = normMeta(JSON.parse(await (await client.get(path)).text())); } catch (err) { if (err.status !== 404 && (err.status || err.timeout || err instanceof TypeError)) throw err; console.warn('skip bad record', path, err); continue; }
      const e = { ...meta, id, remote: meta.owner !== SH.device, rsha: sha, sync: 'done' };
      const thumb = e.photo && !local && tree.has(`t/${id}.jpg`) ? await client.get(`t/${id}.jpg`).catch(err => { if (err.status === 404) return null; throw err; }) : null;
      if (e.photo && !local && tree.has(`t/${id}.jpg`) && !thumb) continue; // try again next sync instead of a blank tile forever
      if (!alive()) return;
      if (SH.tomb.includes(id)) continue; // deleted on this phone while it downloaded
      await J.saveEntry(e, thumb ? { thumb } : {});
      if (SH.tomb.includes(id)) { await J.deleteEntry(id).catch(() => {}); continue; }
      const now = JR.entries.find(x => x.id === id); // look again: the list can change while the record downloads
      if (now) Object.assign(now, e); else { JR.entries.push(e); if (e.remote) got++; }
      changed = true;
    }
    // 3) drop friends' records their owners deleted
    if (!alive()) return;
    for (const e of JR.entries.filter(x => x.remote && !ids.has(x.id))) {
      await J.deleteEntry(e.id).catch(() => {});
      const u = JR.urls.get(e.id); if (u) { URL.revokeObjectURL(u); JR.urls.delete(e.id); }
      JR.entries = JR.entries.filter(x => x !== e); changed = true;
    }
    // 4) upload my new/edited records (photos first, the record last, so friends never see a record without its photo)
    for (const e of JR.entries.filter(x => !x.remote && x.sync !== 'done' && shareable(x))) {
      if (!alive()) return;
      if (e.photo && (e.sync == null || e.sync === 'new')) { // records made before sharing have no sync state yet
        const thumb = await J.getBlob(e.id, 'thumb').catch(() => null), full = await J.getBlob(e.id, 'full').catch(() => null);
        if (thumb && !tree.has(`t/${e.id}.jpg`)) await client.put(`t/${e.id}.jpg`, thumb, { message: 'thumb ' + e.id });
        if (full && !tree.has(`p/${e.id}.jpg`)) await client.put(`p/${e.id}.jpg`, full, { message: 'photo ' + e.id });
      }
      if (!JR.entries.includes(e)) continue; // deleted while its photo uploaded; the tombstone cleans up
      const body = JSON.stringify(metaOf(e));
      e.rsha = await client.put(`e/${e.id}.json`, body, { sha: e.rsha || tree.get(`e/${e.id}.json`) || null, message: 'record ' + e.id });
      if (!JR.entries.includes(e)) continue;
      e.sync = JSON.stringify(metaOf(e)) === body ? 'done' : 'dirty'; // edited during the upload → send again
      if (e.sync === 'dirty') SH.again = true;
      await J.saveEntry(e);
      if (!JR.entries.includes(e)) { await J.deleteEntry(e.id).catch(() => {}); continue; } // deleted while it saved
      sent++;
    }
    JR.entries.sort((a, b) => a.t - b.t);
    SH.lastSync = Date.now(); store.set('shareSync', SH.lastSync);
    if (!quiet) toast(got || sent ? `✅ 동기화 완료 · ${[got && `친구 기록 ${got}개 받음`, sent && `내 기록 ${sent}개 올림`].filter(Boolean).join(' · ')}` : '✅ 동기화 완료 · 새 기록 없음', 3000);
  } catch (err) {
    if (stale()) return;
    SH.err = err; console.warn('share sync', err);
    if (err.rateLimited) { SH.pauseUntil = err.retryAt; if (!quiet) toast('사진이 많아 GitHub가 잠깐 쉬래요 — 조금 뒤 자동으로 이어서 올릴게요', 3500); }
    else if (err.status === 401 || err.status === 403 || err.status === 404) toast('공유 앨범 권한이 끊겼어요 — 앨범 탭에서 새 초대 링크를 넣어 주세요', 4500);
    else if (!quiet) toast(err.timeout ? '인터넷이 느려서 멈췄어요 — 잠시 뒤 다시 눌러 주세요' : '동기화 실패 — 연결되면 다시 시도할게요', 3000);
  } finally {
    if (changed) refreshJournal();
    if (!stale()) {
      SH.syncing = false;
      if (SH.again) { SH.again = false; scheduleSync(2000); }
      shareRefresh(changed);
    }
  }
}
function shareRefresh(changed = false) { if (C && (S.tab === 'album' || (changed && S.tab === 'here'))) renderBody(true); }
function shareCardHTML() {
  if (isFamily()) return `<div class="card share-card"><h4>🔒 이 폰에만 저장돼요</h4><p>후쿠오카에서 남긴 사진과 메모는 친구들 공유 앨범에 올라가지 않아요. 가족에게는 📤 공유 버튼으로 보내 주세요.</p></div>`;
  if (!shareAllowed()) return isPWA() ? '' : `<div class="card share-card"><h4>👥 원정대 공유 앨범</h4><p>공유 앨범은 설치형 앱(깃허브 주소)에서만 돼요: <b>yjc20170201-sudo.github.io/mokbang6</b></p></div>`;
  if (!SH.client) return `<div class="card share-card"><h4>👥 원정대 공유 앨범</h4><p>모두가 찍은 사진이 한 앨범과 지도에 모여요. 방장이 한 번 만들고, 나머지는 카톡으로 받은 초대 링크를 누르면 바로 들어와요.${isStandalone() ? ' 설치한 앱에서는: 카톡에서 초대 링크를 길게 눌러 복사 → 아래 <b>📋 초대 링크 붙여넣기</b>.' : ''}</p>
    <div class="links" style="margin-top:8px">${isStandalone() ? '<button class="small-btn" data-share-paste="1">📋 초대 링크 붙여넣기</button>' : ''}<button class="small-btn" data-share-join="1">🔑 초대받았어요</button><button class="small-btn" data-share-create="1">👑 방장: 공유 앨범 만들기</button></div></div>`;
  const pending = JR.entries.filter(e => !e.remote && e.sync !== 'done' && shareable(e)).length, friends = JR.entries.filter(e => e.remote).length;
  const authBad = shareAuthBad();
  const status = SH.syncing ? '🔄 동기화 중…' : authBad ? '🔑 토큰이 만료됐거나 권한이 없어요' : SH.err?.rateLimited ? '⏸️ GitHub 요청 한도 — 잠시 후 자동 재개' : SH.err ? '⚠️ 동기화 실패 (연결 확인)' : SH.lastSync ? `✅ ${ago(SH.lastSync)} 동기화` : '⏳ 첫 동기화 전';
  const iosTab = !isStandalone() && guide().key.startsWith('ios'); // iPhone keeps Safari and the home-screen app apart
  return `<div class="card share-card on${authBad ? ' bad' : ''}"><h4>👥 공유 앨범 연결됨</h4><p>${status}${pending ? ` · 올릴 기록 ${pending}개` : ''} · 친구 기록 ${friends}개</p>
    ${iosTab ? '<p class="note" style="margin-top:4px">아이폰은 홈 화면에 설치한 앱을 한 번 따로 연결해요: 카톡 초대 링크 복사 → 앱 열기 → 📸 앨범 → 🔑 초대받았어요 → 📋 붙여넣기</p>' : ''}
    ${authBad ? '<div class="links" style="margin-top:8px"><button class="small-btn" data-share-join="1">🔑 새 초대 링크 넣기</button><button class="small-btn" data-share-create="1">👑 방장: 새 토큰 넣기</button></div>' : ''}
    <div class="links" style="margin-top:8px"><button class="small-btn" data-share-sync="1">🔄 지금 동기화</button><button class="small-btn" data-share-invite="1">📨 친구 초대 링크</button><button class="small-btn" data-share-leave="1">연결 끊기</button></div></div>`;
}
function setShareClient(c) { // the sync still running on the old token stops at its next step and stays quiet
  SH.client = c; store.set('share', c ? { token: c.token } : null); SH.err = null; SH.pauseUntil = 0;
  SH.run = (SH.run || 0) + 1; SH.syncing = false; SH.again = false;
}
const shareAuthBad = () => !!(SH.err && !SH.err.rateLimited && [401, 403, 404].includes(SH.err.status));
function shareModal(html) { const el = $('#jModal'); closeJModal(); el.innerHTML = `<div class="modal jshare" role="dialog" aria-label="공유 앨범">${html}</div>`; el.hidden = false; el.dataset.mode = 'share'; }
async function showRepoDiag(c) {
  const box = $('#shDiag'); if (!box) return;
  let seen = null; try { seen = await c.visibleRepos(); } catch { /* fall back to the generic hint */ }
  const fix = `GitHub <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">내 토큰 목록</a> → 이 토큰 → <b>편집</b> → <b>저장소 액세스</b>를 <b>저장소만 선택합니다</b>로 바꾸고 <b>${REPO.name}</b>에 체크 → 권한에 <b>콘텐츠: 읽기 및 쓰기</b> → 맨 아래 저장. 편집이 안 보이면 이 토큰은 지우고 위 버튼으로 새로 만들어요.`;
  let what;
  if (!seen) what = `이 토큰은 <b>${REPO.name}</b> 저장소를 못 봐요.`;
  else if (!seen.length) what = `이 토큰에 <b>선택된 저장소가 하나도 없어요</b>.`;
  else {
    const priv = seen.filter(r => r.priv), list = seen.slice(0, 6).map(r => `${esc(r.owner)}/${esc(r.name)}${r.priv ? ' 🔒' : ''}`).join(', ') + (seen.length > 6 ? ` 외 ${seen.length - 6}개` : '');
    what = priv.length ? `이 토큰이 보는 저장소: <b>${list}</b> — <b>${REPO.name}</b>이 빠져 있어요.`
      : `이 토큰은 <b>공개 저장소만</b> 봐요 (${list}). 사진 저장소는 비공개라 안 보여요.`;
  }
  box.innerHTML = `<div class="card warn-soft" style="margin-top:12px"><p><b>⚠️ 토큰 설정이 달라요</b></p><p style="margin-top:4px">${what}</p><p class="note" style="margin-top:6px">${fix}</p></div>`;
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function openShareCreate() {
  shareModal(`<h2 class="j-title">👑 공유 앨범 만들기</h2>
    <p class="note">방장 한 명만 하면 돼요. 사진은 형님 GitHub의 <b>비공개</b> 저장소 <b>${REPO.name}</b>에 모여요.</p>
    <ol class="mini-steps">
      <li>아래 버튼으로 GitHub 토큰 만들기 화면을 열어요 (이름·만료·권한은 미리 채워져요).</li>
      <li><b>만료</b>가 여행 끝나는 날 이후인지 확인</li>
      <li><b>저장소 액세스</b> → <b>저장소만 선택합니다</b> → <b>${REPO.name}</b> 고르기 <span style="opacity:.75">(“공개 저장소”로 두면 안 돼요)</span></li>
      <li><b>권한</b> → <b>저장소</b> 칸에 <b>콘텐츠: 읽기 및 쓰기</b>가 있는지 확인 (없으면 ＋로 추가)</li>
      <li><b>토큰 생성</b> → 나온 <code>github_pat_…</code>를 복사해서 아래에 붙여넣기</li>
    </ol>
    <a class="btn map" style="width:100%;margin-top:8px" href="https://github.com/settings/personal-access-tokens/new?name=mokbang6-album&description=%EB%A8%B9%EB%B0%A9%EC%9B%90%EC%A0%95%EB%8C%80%20%EA%B3%B5%EC%9C%A0%20%EC%95%A8%EB%B2%94&expires_in=180&contents=write&metadata=read" target="_blank" rel="noopener">🔗 GitHub 토큰 만들기 열기</a>
    <p class="note" style="margin-top:6px">이미 만든 토큰을 고칠 땐 <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">내 토큰 목록</a> → 토큰 이름 → 편집 (토큰 값은 그대로예요)</p>
    <label class="j-label" for="shToken">토큰</label><input class="j-input" id="shToken" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_...">
    <p class="note">토큰은 이 저장소 하나만 읽고 쓸 수 있어요(Fine-grained 토큰만 받아요). 초대 링크에는 잠근 토큰이 들어 있어서, 링크만 누르면 암호 없이 들어와요.</p>
    <div id="shDiag"></div>
    <div class="j-actions"><button class="btn" data-jclose="1">취소</button><button class="btn primary" data-share-save="1">만들기</button></div>`);
}
const joinCodeIn = text => { // an invite link, or the bare code from one
  const t = String(text || '').trim(), m = t.match(/[#?&]join=([\w-]+)/);
  return m ? m[1] : /^[\w-]{40,}$/.test(t) ? t : '';
};
const clearJoinURL = () => { if (/join=/.test(location.hash + location.search)) history.replaceState(null, '', location.pathname); }; // invites arrive as #join= or, after a hand-off to another browser, ?join=
function openShareJoin(code = '') {
  const g = guide(), inApp = g.key === 'kakao' || g.key === 'inapp', iosBrowser = !inApp && /^ios/.test(g.key) && !isStandalone();
  const where = inApp || iosBrowser ? `<div class="card warn-soft" style="margin-top:8px"><p>${inApp ? `${esc(g.title)}. 여기서 들어가면 이 창에서만 공유돼요.` : '브라우저에서 열었어요. 아이폰은 브라우저와 설치한 앱이 따로예요.'} 홈 화면에 설치한 앱에서 쓰려면: <b>앱 설치 → 카톡에서 초대 링크 복사 → 설치한 앱 열기 → 📸 앨범 → 📋 초대 링크 붙여넣기</b></p>
    <div class="links" style="margin-top:6px">${inApp && g.escape ? `<a class="small-btn" href="${esc(g.escape.href)}">${esc(g.escape.label)}</a>` : `<button class="small-btn" data-install-guide="1">📲 설치 방법</button>`}${code ? `<button class="small-btn" data-share-copy="${esc(inviteURL(code))}">📋 초대 링크 복사</button>` : ''}</div></div>` : '';
  const needsPass = v => { const c = joinCodeIn(v); return !!c && inviteNeedsPass(c); };
  shareModal(`<h2 class="j-title">🔑 공유 앨범 들어가기</h2>
    <p class="note">${!code ? '카톡 초대 링크를 길게 눌러 복사한 뒤 <b>📋 붙여넣기</b>를 누르세요.' : needsPass(code) ? '방장이 알려준 암호를 넣고 <b>들어가기</b>를 누르세요.' : '아래 <b>들어가기</b>만 누르면 돼요.'}${SH.client ? ' (지금 연결을 새 초대로 바꿔요)' : ''}</p>${where}
    <label class="j-label" for="shCode">초대 링크</label><textarea class="j-input" id="shCode" rows="2" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="초대 링크 붙여넣기">${esc(code)}</textarea>
    <div class="links" style="margin-top:6px"><button class="small-btn" data-share-paste="1">📋 붙여넣기</button></div>
    <div id="shPassBox"${needsPass(code) ? '' : ' hidden'}><label class="j-label" for="shJoinPass">그룹 암호 (예전 초대 링크라 암호가 필요해요)</label><input class="j-input" id="shJoinPass" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="방장이 알려준 암호"></div>
    <div class="j-actions"><button class="btn" data-jclose="1">나중에</button><button class="btn primary" data-share-joingo="1">들어가기</button></div>`);
  const box = $('#shCode');
  box.addEventListener('input', () => { $('#shPassBox').hidden = !needsPass(box.value); });
}
async function joinShare(code, pass = '') { // → true when this phone is in the album afterwards
  if (SH.joining) return false;
  let token;
  try { token = await openInvite(code, pass); } catch { toast(inviteNeedsPass(code) ? '암호나 초대 링크가 달라요 — 다시 확인해 주세요' : '초대 링크가 잘렸어요 — 링크 전체를 다시 복사해 주세요', 3500); return false; }
  if (!/^github_pat_\w{60,}$/.test(token)) { toast('초대 링크가 이상해요 — 방장에게 다시 받아 주세요', 3500); return false; }
  const same = SH.client?.token === token;
  if (!same) {
    const c = new ShareClient(token);
    SH.joining = true; toast('🔑 공유 앨범 연결하는 중…', 30000);
    let ok = null;
    try { ok = await c.check(); } catch (err) {
      if (err.status === 401 || err.status === 404) { toast('초대 링크가 만료됐어요 — 방장에게 새 링크를 받아 주세요', 4000); return false; }
      // offline or GitHub busy: a phone with no album takes the link now and the next sync confirms it; a working album is kept
      if (SH.client && !shareAuthBad()) { toast('지금은 초대 링크를 확인할 수 없어요 — 인터넷이 잘 될 때 링크를 다시 눌러 주세요', 3500); return false; }
    } finally { SH.joining = false; }
    if (ok === false) { toast('초대 링크 권한이 모자라요 — 방장에게 다시 받아 주세요', 3500); return false; }
    setShareClient(c);
  }
  if ($('#jModal').dataset.mode === 'share') closeJModal();
  toast(same ? '✅ 이미 공유 앨범에 연결돼 있어요' : '👥 공유 앨범에 들어왔어요! 사진을 받는 중…', 3000);
  S.tab = 'album';
  if (C) { renderBody(); if (S.sheet === 'peek') setSheet('half'); }
  syncShare({ quiet: same });
  return true;
}
function onJoinLink() { // invite links: #join=<code> (or ?join=<code>); the URL is cleaned right away so a reload never asks again
  const code = joinCodeIn(location.hash + '&' + location.search); if (!code) return;
  const k = guide().key, inApp = k === 'kakao' || k === 'inapp';
  if (!inviteNeedsPass(code) && !inApp) { clearJoinURL(); joinShare(code); return; } // one-tap invite
  if (!inviteNeedsPass(code)) { // in an in-app browser: no nagging once this window is in, else the modal with the hand-off button
    openInvite(code).then(t => t === SH.client?.token, () => false).then(same => { if (same) toast('✅ 이미 공유 앨범에 연결돼 있어요', 2500); else openShareJoin(code); clearJoinURL(); });
    return;
  }
  if (inviteNeedsPass(code) && SH.client && !shareAuthBad()) { clearJoinURL(); toast('✅ 이미 공유 앨범에 연결돼 있어요', 2500); return; } // an older passcode link opened again
  openShareJoin(code); clearJoinURL(); // in-app browsers stay on the modal: it offers the hand-off to a real browser first
}
async function openShareInvite() {
  const token = store.get('share', null)?.token; if (!token) return;
  try { await new ShareClient(token).check(); } catch (err) { if ([401, 404].includes(err.status)) { toast('토큰이 만료됐거나 권한이 없어요 — 새 토큰을 넣어 주세요', 3800); openShareCreate(); return; } }
  showInvite(await makeOpenInvite(token));
}
const inviteURL = code => `${location.origin}${location.pathname}#join=${code}`;
function showInvite(code) {
  const url = inviteURL(code);
  shareModal(`<h2 class="j-title">📨 친구 초대 링크</h2><div class="card" style="margin-top:12px"><p class="note" style="word-break:break-all">${esc(url)}</p>
    <div class="links" style="margin-top:8px"><button class="small-btn" data-share-send="${esc(url)}">📤 카톡으로 보내기</button><button class="small-btn" data-share-copy="${esc(url)}">📋 복사</button></div>
    <p class="note" style="margin-top:6px">친구는 링크만 누르면 <b>암호 없이 바로</b> 들어와요. 링크만 있으면 누구나 앨범을 보고 올릴 수 있으니 <b>우리 단톡방에만</b> 보내세요.</p></div>
    <div class="j-actions"><button class="btn primary" data-jclose="1">닫기</button></div>`);
}
async function onShareClick(q) {
  let b;
  if (q('[data-share-create]')) { openShareCreate(); return true; }
  if (q('[data-share-join]')) { openShareJoin(); return true; }
  if (q('[data-share-invite]')) { await openShareInvite(); return true; }
  if (q('[data-share-sync]')) { syncShare({ quiet: false }); return true; }
  if ((b = q('[data-share-leave]'))) {
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = '정말 끊을까요? 한 번 더'; return true; }
    setShareClient(null); toast('공유 앨범 연결을 끊었어요 (폰에 있는 사진은 그대로)', 3000); renderBody(true); return true;
  }
  if (q('[data-share-save]')) {
    const token = $('#shToken').value.trim();
    const diag = $('#shDiag'); if (diag) diag.innerHTML = '';
    if (!/^github_pat_\w{60,}$/.test(token)) { toast('Fine-grained 토큰(github_pat_…) 전체를 붙여넣어 주세요', 3500); return true; }
    const c = new ShareClient(token);
    try { if (!(await c.check())) { toast('토큰 권한이 모자라요 — GitHub 내 토큰 목록 → 토큰 → 편집 → 권한 → 저장소 → 콘텐츠를 “읽기 및 쓰기”로 바꿔 주세요', 6000); return true; } }
    catch (err) { if (err.status === 404) { await showRepoDiag(c); return true; } toast(err.status === 401 ? '토큰이 틀렸거나 만료됐어요 — 토큰 생성 후 전체를 다시 복사해 주세요' : err.status === 404 ? `토큰이 ${REPO.name} 저장소를 못 봐요 — GitHub 내 토큰 목록 → 토큰 → 편집 → 저장소 액세스를 “저장소만 선택합니다 → ${REPO.name}”로 바꾸고 다시 눌러 주세요` : '확인 실패 — 인터넷 연결을 확인해 주세요', 6000); return true; }
    setShareClient(c);
    showInvite(await makeOpenInvite(token));
    syncShare({ quiet: false });
    return true;
  }
  if (q('[data-share-paste]')) {
    let text = '', blocked = false; try { text = await navigator.clipboard.readText(); } catch { blocked = true; } // some browsers never let a page read the clipboard
    const code = joinCodeIn(text), box = $('#shCode');
    if (!code) {
      if (blocked && !box) { openShareJoin(); toast('여기선 붙여넣기 버튼이 막혀 있어요 — 칸을 길게 눌러 붙여넣고 들어가기를 누르세요', 4000); return true; }
      toast(blocked ? '여기선 붙여넣기 버튼이 막혀 있어요 — 위 칸을 길게 눌러 붙여넣고 들어가기를 누르세요' : box ? '복사한 초대 링크가 없어요 — 카톡에서 링크를 길게 눌러 복사하거나, 칸을 길게 눌러 붙여넣어 주세요' : '복사한 초대 링크가 없어요 — 카톡에서 링크를 길게 눌러 복사한 뒤 다시 눌러 주세요', 4000);
      box?.focus(); return true;
    }
    if (box) { box.value = code; box.dispatchEvent(new Event('input')); }
    if (!inviteNeedsPass(code)) await joinShare(code);
    else if (box) $('#shJoinPass')?.focus();
    else openShareJoin(code); // an older passcode link: ask for the passcode
    return true;
  }
  if (q('[data-share-joingo]')) {
    const code = joinCodeIn($('#shCode').value);
    if (!code) { toast('초대 링크를 붙여넣어 주세요', 2500); return true; }
    await joinShare(code, $('#shJoinPass')?.value || '');
    return true;
  }
  if ((b = q('[data-share-send]'))) {
    const url = b.dataset.shareSend, text = '🍜 먹방원정대 공유 앨범 초대! 링크 누르면 바로 들어와요 (암호 필요 없어요)';
    try { if (navigator.share) await navigator.share({ title: '먹방원정대', text, url }); else { await navigator.clipboard.writeText(text + '\n' + url); toast('복사했어요 📋'); } } catch (err) { if (err?.name !== 'AbortError') toast('공유가 안 되면 복사 버튼을 쓰세요'); }
    return true;
  }
  if ((b = q('[data-share-copy]'))) { navigator.clipboard?.writeText(b.dataset.shareCopy).then(() => toast('복사했어요 📋'), () => toast('길게 눌러서 복사해 주세요')); return true; }
  return false;
}

// ---------- install as an app (GitHub Pages build only) ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; if (S.tab === 'tips' && C) renderBody(); if ($('#jModal').dataset.mode === 'install') openInstallGuide(); });
window.addEventListener('appinstalled', () => { installEvt = null; if ($('#jModal').dataset.mode === 'install') closeJModal(); toast('📲 설치 완료! 홈 화면의 먹방원정대 아이콘으로 여세요', 4000); });
const isPWA = () => !!document.querySelector('link[rel="manifest"]');
let offlineOK = false;
async function checkOffline() {
  try { offlineOK = !!navigator.serviceWorker?.controller && !!(await caches.match('https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js')); } catch { offlineOK = false; }
  if (S.tab === 'tips' && C) renderBody(true);
}
async function setupSW() {
  const sw = navigator.serviceWorker, had = !!sw.controller;
  sw.addEventListener('controllerchange', () => { if (had) location.reload(); else checkOffline(); });
  try {
    const reg = await sw.register('sw.js');
    const offer = w => { if (!sw.controller) return; const bar = $('#updateBar'); bar.hidden = false; $('#updateGo').onclick = () => { bar.hidden = true; w.postMessage('skip'); }; };
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener('updatefound', () => { const w = reg.installing; w?.addEventListener('statechange', () => { if (w.state === 'installed') { offer(w); checkOffline(); } }); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  } catch { /* offline cache is optional */ }
  checkOffline();
}
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function installHTML() {
  if (!isPWA()) return '';
  if (isStandalone()) return offlineOK
    ? `<div class="sec card"><h4>✅ 앱으로 실행 중</h4><p>오프라인에서도 지도·일정이 떠요. 위치는 📍 버튼으로 켜세요.</p></div>`
    : `<div class="sec card"><h4>⏳ 오프라인 준비 중</h4><p>와이파이에서 1분쯤 켜 두세요. 준비되면 여기가 ✅로 바뀌어요.</p></div>`;
  return `<div class="sec card install"><h4>📲 폰에 앱으로 설치</h4>${guideHTML(guide())}<p class="note" style="margin-top:6px">설치하면 전체화면·오프라인·GPS가 다 돼요.</p></div>`;
}
const guide = () => installGuide(navigator.userAgent, { touch: navigator.maxTouchPoints || 0, prompt: !!installEvt, url: location.href });
function guideHTML(g) {
  return `<p><b>${esc(g.title)}</b></p>
    ${g.escape ? `<a class="btn primary" style="margin-top:10px;width:100%" href="${esc(g.escape.href)}">${esc(g.escape.label)}</a>` : ''}
    ${g.key === 'prompt' ? '<button class="btn primary" style="margin-top:10px;width:100%" data-install="1">📲 설치하기</button>' : ''}
    <ol class="mini-steps">${g.steps.map(s => `<li>${s}</li>`).join('')}</ol>
    ${g.note ? `<p class="note" style="margin-top:8px">${g.note}</p>` : ''}
    ${g.key === 'prompt' || g.key === 'desktop' ? '' : `<div class="links" style="margin-top:10px"><button class="small-btn" data-install-copy="1">📋 링크 복사</button></div>`}`;
}
function openInstallGuide() {
  const el = $('#jModal'); closeJModal();
  el.innerHTML = `<div class="modal jinstall" role="dialog" aria-label="앱 설치">
    <h2 class="j-title">📲 먼저 앱으로 설치해요</h2>
    <p class="note">홈 화면에 설치하면 전체화면·오프라인 지도·GPS·공유 앨범이 다 돼요.</p>
    <div class="card" style="margin-top:12px">${guideHTML(guide())}</div>
    <div class="j-actions"><button class="btn" data-install-later="1">그냥 브라우저로 볼게요</button></div></div>`;
  el.hidden = false; el.dataset.mode = 'install';
}
function maybeInstallGuide() { // once a day in a plain browser tab, unless an invite is being opened
  if (!isPWA() || isStandalone() || /join=/.test(location.hash + location.search) || guide().key === 'desktop') return;
  if (Date.now() - (store.get('installLater', 0) || 0) < 864e5) return;
  openInstallGuide();
}
function onInstallClick(q) {
  if (q('[data-install]')) { const ev = installEvt; installEvt = null; ev?.prompt(); ev?.userChoice?.finally(() => { if ($('#jModal').dataset.mode === 'install') closeJModal(); renderBody(); }); return true; }
  if (q('[data-install-guide]')) { openInstallGuide(); return true; }
  if (q('[data-install-later]')) { store.set('installLater', Date.now()); closeJModal(); return true; }
  if (q('[data-install-copy]')) { navigator.clipboard?.writeText(location.href).then(() => toast('복사했어요 📋 브라우저 주소창에 붙여넣으세요', 3000), () => toast('주소창의 링크를 길게 눌러 복사해 주세요', 3000)); return true; }
  return false;
}

// ---------- our own hotel ----------
const hotelId = () => Object.keys(C.places).find(k => C.places[k].cat === 'hotel');
function applyHotel() {
  const id = hotelId(), h = store.get('hotel:' + C.id, null); if (!id || !h) return;
  const p = C.places[id];
  p._orig ||= { lat: p.lat, lng: p.lng, nameKo: p.nameKo, q: p.q };
  if (h.lat != null) { p.lat = h.lat; p.lng = h.lng; }
  if (h.name) { p.nameKo = `우리 숙소 · ${h.name}`; p.q = h.name; } else if (h.lat != null) { p.nameKo = '우리 숙소'; p.q = `${h.lat.toFixed(6)},${h.lng.toFixed(6)}`; }
}
function hotelHTML(p) {
  const h = store.get('hotel:' + C.id, {}) || {};
  return `<div class="sec card"><h4>🏨 실제 숙소로 바꾸기</h4><p>호텔 이름을 넣으면 길찾기가 그 호텔로 안내되고, 지도에서 위치를 찍으면 원정대가 거기서 출발해요.</p>
    <div class="calc" style="margin-top:8px"><label for="hotelName" style="grid-column:1/-1">호텔 이름 (구글맵 검색어)<input id="hotelName" value="${esc(h.name || '')}" placeholder="예: 호텔 이름 + 지역"></label></div>
    <div class="links" style="margin-top:10px"><button class="small-btn" data-hotelpin="1">📍 지도에서 숙소 위치 찍기</button>${h.name || h.lat != null ? '<button class="small-btn" data-hotelreset="1">예시 위치로 되돌리기</button>' : ''}</div></div>`;
}

// ---------- intro ----------
function openIntro(first = false) {
  const el = $('#intro');
  el.innerHTML = `<div class="modal" role="dialog" aria-labelledby="introTitle">
    <span class="eyebrow" id="introEyebrow"></span>
    <h1 class="intro-title" id="introTitle"></h1>
    <p class="lede" id="introLede"></p>
    <div class="city-pick">
      ${['fukuoka', 'osaka', 'tokyo'].map(id => { const m = CITY_META[id]; return `<button class="city-card${id === 'fukuoka' ? ' wide' : ''}" data-city="${id}" aria-pressed="${S.city === id}"><span class="nm">${m.emoji} ${m.name}</span><ul>${m.points.map(x => `<li>${esc(x)}</li>`).join('')}</ul></button>`; }).join('')}
    </div>
    <div id="crewEd"></div>
    <button class="btn primary intro-go" id="introGo">${first ? '✈️ 출발!' : '이대로 보기'}</button>
    <p class="fine">이름을 바꾸거나 ✕로 빼고, ＋로 더할 수 있어요 (2~8명). 저장은 이 폰에만 돼요. 첫날 비행기 착륙부터 보여줘요.</p>
  </div>`;
  el.hidden = false;
  el.dataset.pick = S.city || 'fukuoka';
  // each trip keeps its own crew; edits made before switching cards are kept while this window is open
  const drafts = {}, draftFor = city => drafts[crewKey(city)] ||= (S.city && crewKey(S.city) === crewKey(city) ? S.crew : loadCrew(city)).map(x => ({ ...x }));
  let draft = draftFor(el.dataset.pick);
  const readCrew = () => el.querySelectorAll('[data-crew]').forEach(i => { draft[+i.dataset.crew].name = i.value; });
  const drawCrew = () => {
    el.querySelector('#crewEd').innerHTML = `<div class="crew-head"><h3>${isFamilyCity(el.dataset.pick) ? '가족' : '원정대'} ${draft.length}명</h3><span class="note">이름 바꾸기 · ✕ 빼기 · ＋ 더하기</span></div>
      <div class="crew">${draft.map((x, i) => { const d = charOf(x.c, el.dataset.pick); return `<div class="crew-m"><span class="av" style="background:${d.shirt}">${d.emoji}</span><input id="crew${x.c}" data-crew="${i}" value="${esc(x.name || d.role)}" maxlength="8" aria-label="${d.role} 이름">${draft.length > 2 ? `<button type="button" class="crew-x" data-crew-del="${i}" aria-label="${esc(x.name || d.role)} 빼기">✕</button>` : ''}</div>`; }).join('')}
      ${draft.length < 8 ? '<button type="button" class="crew-add" data-crew-add="1">＋<br>한 명 추가</button>' : ''}</div>`;
    const fam = isFamilyCity(el.dataset.pick), n = draft.length;
    el.querySelector('#introEyebrow').textContent = fam ? `제주 → 후쿠오카 · 4박 5일 · 가족 ${n}명` : `제주 → 일본 · 4박 5일 · 40대 ${n}인`;
    el.querySelector('#introTitle').innerHTML = fam ? `${n}인 <em>가족</em> 여행` : `${n}인 <em>먹방</em>원정대`;
    el.querySelector('#introLede').textContent = fam ? '도착부터 귀국까지 3D 지도 위를 걸으며 시간표와 가는 법을 안내해요. 두 팀으로 나뉘는 날은 팀별로 볼 수 있어요.' : '아침 밥부터 마지막 해장 라멘까지, 원정대가 3D 지도 위를 걸으며 맛집·이동법·술집을 안내해요. 테니스 이틀 포함.';
  };
  drawCrew();
  el.querySelector('#crewEd').onclick = e => {
    const del = e.target.closest('[data-crew-del]'), add = e.target.closest('[data-crew-add]');
    if (!del && !add) return;
    readCrew();
    if (del && draft.length > 2) draft.splice(+del.dataset.crewDel, 1);
    if (add && draft.length < 8) { const free = CREW_DEFAULT.findIndex((_, c) => !draft.some(x => x.c === c)); if (free >= 0) draft.push({ c: free, name: '' }); }
    drawCrew();
  };
  el.querySelectorAll('[data-city]').forEach(b => b.onclick = () => { el.querySelectorAll('[data-city]').forEach(x => x.setAttribute('aria-pressed', 'false')); b.setAttribute('aria-pressed', 'true'); readCrew(); el.dataset.pick = b.dataset.city; draft = draftFor(b.dataset.city); drawCrew(); });
  el.querySelector(`[data-city="${el.dataset.pick}"]`).setAttribute('aria-pressed', 'true');
  el.querySelector('#introGo').onclick = async () => {
    readCrew();
    const pick = el.dataset.pick;
    // a name left at the default role is stored blank, so it still follows the role
    const crew = draft.map(x => { const name = x.name.trim(); return { c: x.c, name: isFamilyCity(pick) && name === charOf(x.c, pick).role ? '' : name }; });
    store.set(crewKey(pick), crew); if (!isFamilyCity(pick)) store.set('crewFinal', true);
    el.hidden = true;
    if (pick !== S.city || !C) { await loadCity(pick, true); }
    else { S.crew = crew; fixAuthor(); if (syncParty(curStop())) world.placeParty(posOf(stopPlace(), regionId), 0); renderAll(); startActivity(); }
  };
}
const CITY_META = {
  fukuoka: { emoji: '🧳', name: '후쿠오카 가족여행', points: ['1/5(화)~9(토) · 어른 4, 아이 4 · 제주 직항', '팀랩 · 키자니아 · 돌고래 쇼 · 캐널시티', '명품과 중고명품 쇼핑', '활오징어회 · 모츠나베 · 와규 야키니쿠', '두 팀으로 나뉘는 날은 팀별 일정'] },
  osaka: { emoji: '🐙', name: '오사카', points: ['11/9(월)~13(금) 확정 · 5명 · 제주 직항', '테니스 두 번 (실내 코트)', '쿠시카츠·오코노미야키·고베규', '실제 여행 약 3.5일'] },
  tokyo: { emoji: '🗼', name: '도쿄', points: ['대한항공 직항 (겨울 주 5회)', '테니스 두 번 (시오미 하드·모리시타 옴니)', '츠키지·몬자·골든가이', '규모 크고 이동 많음'] },
};

function fixAuthor() { const w = store.get('who', 0); JR.who = S.crew.some(x => x.c === w) ? w : S.crew[0].c; } // the saved author may not be on this trip
async function loadCity(id, fresh) {
  gen++; busy = false;
  $('#travel').hidden = true;
  $('#loading').hidden = false; $('#loadingText').textContent = '일정 불러오는 중…';
  const mod = await CITY_LOADERS[id]();
  C = mod.default;
  for (const [pid, p] of Object.entries(C.places)) p.id = pid;
  applyRain();
  applyHotel();
  S.city = id; store.set('city', id);
  S.crew = loadCrew(id); fixAuthor(); syncParty(null);
  regionId = null;
  const saved = store.get('pos', null);
  if (!fresh && saved && saved.city === id && C.days[saved.day]?.stops[saved.stop]) { S.day = saved.day; S.stop = saved.stop; }
  else if (!fresh && saved && saved.city === id && C.days[saved.day]) { S.day = saved.day; S.stop = 0; }
  else { S.day = 0; S.stop = 0; }
  S.here = null; S.viewPlace = null; GPS.warnedOut = false; GPS.dismissed = null;
  if (GPS.fix) setTimeout(() => onGPS({ coords: { latitude: GPS.fix.lat, longitude: GPS.fix.lng, accuracy: GPS.fix.acc } }), 0);
  document.documentElement.style.setProperty('--city', C.accent || '#e0442f');
  $('#loading').hidden = true;
  renderAll();
  if (fresh && S.day === 0 && S.stop === 0) await arriveAtStop(true);
  else await showStop();
  setSheet('peek');
}

// ---------- boot ----------
(async function boot() {
  const th = store.get('theme', null); if (th) document.documentElement.setAttribute('data-theme', th);
  world = new World($('#gl'), $('#labels'), Q);
  window.__trip = { world, S, get C() { return C; }, jump: (d, s) => jumpTo(d, s), next: () => go(1), city: id => loadCity(id, false) };
  syncParty(null);
  bindUI();
  // …/?trip=fukuoka opens that trip directly
  const trip = (location.search + location.hash).match(/[?&#]trip=(\w+)/)?.[1], linked = CITY_LOADERS[trip] ? trip : null;
  if (linked) { history.replaceState(null, '', location.pathname); if (linked !== S.city) S.city = linked; }
  maybeInstallGuide();
  if ('serviceWorker' in navigator && isPWA()) setupSW();
  journalInit().then(() => {
    if (!shareAllowed()) return;
    onJoinLink(); window.addEventListener('hashchange', onJoinLink);
    scheduleSync(800);
    setInterval(() => { if (document.visibilityState === 'visible') syncShare(); }, 90000);
    window.addEventListener('online', () => scheduleSync(500));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - SH.lastSync > 30000) scheduleSync(300); });
  });
  if (!S.city) { $('#loading').hidden = true; openIntro(true); return; }
  try { await loadCity(S.city, false); } catch (e) { console.error(e); $('#loadingText').textContent = '불러오기 실패 — 새로고침 해주세요'; }
})();
