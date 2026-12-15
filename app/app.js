'use strict';
/* Depot-App: liest die statischen Daten aus data/ und speichert das Depot nur lokal auf dem Gerät. */

const REPO_FALLBACK = 'IanCon02/aktien-app';
const LS_DEPOT = 'depot.enc.v1', LS_PREF = 'prefs.v1', LS_AUTH = 'auth.v1';
const S = {
  rows: [], bySym: {}, meta: { fx: {}, thresholds: {} }, events: [], details: {},
  depot: [], prefs: { theme: 'system', plMode: 'total', depotRange: '1M', sort: 'signal', calF: 'all', lines: { s200: true, s50: false } },
  tab: 'depot', depotHist: null, watch: null, wmode: 'mine', sector: 'Alle',
};

// ---------- Helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (_) { return false; } };
const NF = {};
const num = (v, d = 2) => (v == null || !isFinite(v)) ? '–' : (NF[d] ||= new Intl.NumberFormat('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d })).format(v);
const eur = (v, d = 2) => v == null || !isFinite(v) ? '–' : num(v, d) + ' €';
const money = (v, c) => v == null || !isFinite(v) ? '–' : c === 'GBp' ? num(v) + ' p' : (() => { try { return new Intl.NumberFormat('de-DE', { style: 'currency', currency: c || 'EUR' }).format(v); } catch (_) { return num(v) + ' ' + (c || ''); } })();
const pct = (v, d = 2, sign = true) => v == null || !isFinite(v) ? '–' : (sign && v > 0 ? '+' : '') + num(v, d) + ' %';
const cls = (v) => v == null ? '' : v > 0 ? 'pos' : v < 0 ? 'neg' : '';
const arrow = (v) => v == null ? '' : `<span class="arrow">${v >= 0 ? '▲' : '▼'}</span>`;
const big = (v) => { if (v == null || !isFinite(v)) return '–'; const a = Math.abs(v); return a >= 1e12 ? num(v / 1e12) + ' Bio.' : a >= 1e9 ? num(v / 1e9) + ' Mrd.' : a >= 1e6 ? num(v / 1e6) + ' Mio.' : num(v, 0); };
const pDate = (iso) => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
const fDate = (iso, o = { day: '2-digit', month: '2-digit', year: 'numeric' }) => iso ? pDate(iso).toLocaleDateString('de-DE', o) : '–';
const daysTo = (iso) => { const t = new Date(); t.setHours(0, 0, 0, 0); return Math.round((pDate(iso) - t) / 864e5); };
const rel = (iso) => { const d = daysTo(iso); return d === 0 ? 'heute' : d === 1 ? 'morgen' : d === -1 ? 'gestern' : d > 0 ? `in ${d} Tagen` : `vor ${-d} Tagen`; };
const ago = (iso) => { if (!iso) return ''; const m = Math.round((Date.now() - new Date(iso)) / 6e4); return m < 60 ? `vor ${Math.max(m, 1)} Min.` : m < 1440 ? `vor ${Math.round(m / 60)} Std.` : new Date(iso).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }); };
const initials = (n) => (n || '?').replace(/\b(inc|corp|ag|se|plc|ltd|co|the|group|holdings?)\b\.?/gi, '').trim().split(/[\s\-&.]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const repo = () => S.meta.repo || REPO_FALLBACK;
const VERD = { GO: 'GO', WATCH: 'BEOBACHTEN', NOGO: 'NO-GO' };
const DEC = { HOLD: 'HALTEN', WATCH: 'BEOBACHTEN', SELL: 'VERKAUF PRÜFEN' };
const sig = (k, map = VERD) => k ? `<span class="sig ${k}">${map[k] || k}</span>` : '';
let toastT;
function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), 2600); }

// ---------- Daten ----------
async function getJSON(url) { const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Math.floor(Date.now() / 6e4), { cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return r.json(); }
async function loadAll() {
  const [ov, meta, cal] = await Promise.all([getJSON('data/overview.json'), getJSON('data/meta.json').catch(() => ({})), getJSON('data/calendar.json').catch(() => ({ events: [] }))]);
  S.rows = ov.rows || []; S.bySym = Object.fromEntries(S.rows.map((r) => [r.symbol, r]));
  S.meta = { fx: {}, thresholds: {}, ...meta, updated: meta.updated || ov.updated };
  S.events = cal.events || [];
}
async function detail(sym) {
  if (!S.details[sym]) S.details[sym] = getJSON(`data/stocks/${encodeURIComponent(sym)}.json`).catch((e) => { delete S.details[sym]; throw e; });
  return S.details[sym];
}
const fx = (c) => c === 'EUR' ? 1 : S.meta.fx?.[c] ?? null;
const priceEUR = (r) => r && r.price != null && fx(r.currency) != null ? r.price * fx(r.currency) : null;

// ---------- Depot-Logik ----------
const TH = () => ({ stop_loss: 15, trend_break_buffer: 3, rsi_overheated: 80, ...S.meta.thresholds });
function evalPos(pos) {
  const r = S.bySym[pos.symbol] || {}, th = TH();
  const p = priceEUR(r), qty = +pos.qty || 0, buy = pos.buy_price != null ? +pos.buy_price : null;
  const value = p != null ? p * qty : null, cost = buy ? buy * qty : null;
  const pl = value != null && cost != null ? value - cost : null, plPct = p && buy ? (p / buy - 1) * 100 : null;
  const today = value != null && r.change_pct != null ? value - value / (1 + r.change_pct / 100) : null;
  const reasons = []; let sev = 0;
  if (plPct != null && plPct <= -th.stop_loss) { sev = 2; reasons.push(`Stop-Loss erreicht: ${pct(plPct, 1)} unter Einstand (Grenze −${th.stop_loss} %)`); }
  const tb = r.price && r.sma200 && r.price < r.sma200 * (1 - th.trend_break_buffer / 100), dc = r.sma50 && r.sma200 && r.sma50 < r.sma200;
  if (tb && dc) { sev = 2; reasons.push('Trendbruch: deutlich unter der 200-Tage-Linie und Death Cross'); }
  else if (tb) { sev = Math.max(sev, 1); reasons.push(`Mehr als ${th.trend_break_buffer} % unter der 200-Tage-Linie`); }
  else if (dc) { sev = Math.max(sev, 1); reasons.push('Death Cross: 50-Tage- unter 200-Tage-Linie'); }
  if (r.rsi != null && r.rsi > th.rsi_overheated) { sev = Math.max(sev, 1); reasons.push(`RSI ${num(r.rsi, 0)}: stark überkauft, Teilgewinne prüfen`); }
  if (r.verdict === 'NOGO') { sev = Math.max(sev, 1); reasons.push(`Gesamtscore nur ${r.score}/100`); }
  if (r.error) reasons.push('Keine Kursdaten – Symbol prüfen');
  else if (!reasons.length) reasons.push('Trend intakt, keine Warnsignale');
  return { r, p, qty, buy, value, cost, pl, plPct, today, reasons, decision: r.error ? null : ['HOLD', 'WATCH', 'SELL'][sev] };
}
function saveDepot() { S.depotHist = null; if (S.key) encryptJSON(S.key, { base: S.depotBase, positions: S.depot, watch: S.watch }).then((b) => lsSet(LS_DEPOT, b)).catch(() => {}); }

const watchList = () => S.watch || S.rows.filter((r) => r.core).map((r) => r.symbol);
const isWatched = (sym) => watchList().includes(sym);
const STAR = '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
function toggleWatch(sym) {
  const w = watchList().slice(), i = w.indexOf(sym);
  if (i >= 0) w.splice(i, 1); else w.push(sym);
  S.watch = w; saveDepot();
  toast(i >= 0 ? 'Von der Watchlist entfernt' : 'Zur Watchlist hinzugefügt');
  $$(`[data-star="${CSS.escape(sym)}"]`).forEach((b) => b.classList.toggle('on', i < 0));
}

// ---------- Anmeldung & Verschlüsselung ----------
// Das Depot liegt verschlüsselt (AES-GCM) im Repo und auf dem Gerät. Der Schlüssel entsteht aus E-Mail + Passwort (PBKDF2).
const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function deriveKey(email, pw, salt, iter) {
  const mat = await crypto.subtle.importKey('raw', new TextEncoder().encode(email.trim().toLowerCase() + '\n' + pw), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, mat, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}
async function decryptJSON(key, box) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function encryptJSON(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return { iv: b64(iv), ct: b64(ct) };
}
let SEED;
async function seed() { if (!SEED) SEED = await getJSON('depot.enc.json'); return SEED; }

async function unlock(key) {
  const sd = await seed();
  const remote = await decryptJSON(key, sd); // wirft bei falschem Passwort
  S.key = key;
  let local = null; const enc = lsGet(LS_DEPOT, null);
  if (enc) { try { local = await decryptJSON(key, enc); } catch (_) { local = null; } }
  try { localStorage.removeItem('depot.v1'); } catch (_) {}
  S.watch = (local && local.watch) || remote.watch || null;
  if (local && (local.base || '') >= (remote.saved || '')) { S.depot = local.positions || []; S.depotBase = local.base; }
  else { S.depot = remote.positions || []; S.depotBase = remote.saved; saveDepot(); if (local) setTimeout(() => toast('Depot-Stand vom ' + fDate(remote.saved) + ' geladen'), 600); }
  document.body.classList.remove('locked');
  render();
}
async function login(e) {
  e.preventDefault();
  const email = $('#l-email').value, pw = $('#l-pass').value, btn = $('#l-btn');
  $('#l-err').textContent = ''; btn.disabled = true; btn.textContent = 'Prüfe …';
  try {
    const sd = await seed();
    const key = await deriveKey(email, pw, unb64(sd.salt), sd.iter);
    await unlock(key);
    if ($('#l-keep').checked) lsSet(LS_AUTH, b64(await crypto.subtle.exportKey('raw', key)));
    if (window.PasswordCredential) { try { await navigator.credentials.store(new PasswordCredential({ id: email, password: pw })); } catch (_) {} }
    $('#l-pass').value = '';
    const m = location.hash.match(/stock=([^&]+)/); if (m) openStock(decodeURIComponent(m[1]), false);
  } catch (err) {
    $('#l-err').textContent = SEED ? 'E-Mail oder Passwort ist falsch.' : 'Keine Verbindung. Bitte später erneut versuchen.';
  } finally { btn.disabled = false; btn.textContent = 'Anmelden'; }
}
function logout() { try { localStorage.removeItem(LS_AUTH); } catch (_) {} S.key = null; S.depot = []; location.replace(location.pathname); }
async function boot() {
  const raw = lsGet(LS_AUTH, null);
  if (raw) {
    try { const key = await crypto.subtle.importKey('raw', unb64(raw), 'AES-GCM', true, ['encrypt', 'decrypt']); await unlock(key); return true; }
    catch (_) { if (SEED) { try { localStorage.removeItem(LS_AUTH); } catch (_) {} } }
  }
  document.body.classList.add('locked'); return false;
}

async function depotHistory() {
  if (S.depotHist) return S.depotHist;
  const ds = await Promise.all(S.depot.map((p) => detail(p.symbol).then((d) => ({ p, d })).catch(() => null)));
  const all = new Set(); ds.forEach((x) => x && x.d.series.dates.forEach((d) => all.add(d)));
  const dates = [...all].sort().filter((d) => d >= new Date(Date.now() - 2 * 365 * 864e5).toISOString().slice(0, 10));
  const tot = new Array(dates.length).fill(0);
  for (const x of ds) {
    if (!x) continue; const f = fx(x.d.row.currency); if (f == null) continue;
    const m = new Map(x.d.series.dates.map((d, i) => [d, x.d.series.close[i]])); let last = null, first = x.d.series.close.find((v) => v != null);
    dates.forEach((d, i) => { const v = m.get(d); if (v != null) last = v; tot[i] += (last ?? first ?? 0) * f * (+x.p.qty || 0); });
  }
  S.depotHist = { dates, values: tot };
  return S.depotHist;
}

// ---------- Chart ----------
const RANGES = { '1W': 5, '1M': 21, '3M': 63, '6M': 126, '1J': 252, '2J': 520, 'Max': 520 };
function drawChart(svg, series, onScrub) {
  // series: [{values, cls}] – erste Reihe = Hauptlinie (Scrubbing)
  const W = svg.clientWidth || 360, H = svg.clientHeight || 200, padT = 12, padB = 12;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const main = series[0].values, n = main.length;
  const vals = series.flatMap((s) => s.values).filter((v) => v != null && isFinite(v));
  if (n < 2 || !vals.length) { svg.innerHTML = ''; return; }
  let lo = Math.min(...vals), hi = Math.max(...vals); if (hi === lo) { hi += 1; lo -= 1; }
  const X = (i) => (i / (n - 1)) * W, Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const path = (arr) => { let d = '', pen = false; arr.forEach((v, i) => { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1); pen = true; }); return d; };
  const firstV = main.find((v) => v != null);
  svg.innerHTML = `<line class="base" x1="0" x2="${W}" y1="${Y(firstV)}" y2="${Y(firstV)}"/>` +
    series.slice(1).map((s) => `<path class="${s.cls}" d="${path(s.values)}"/>`).join('') +
    `<path class="ln" d="${path(main)}"/><line class="cross" y1="0" y2="${H}" x1="-9" x2="-9"/><circle class="dot" r="4.5" cx="-9" cy="-9"/>`;
  const cross = $('.cross', svg), dot = $('.dot', svg);
  const at = (e) => { const b = svg.getBoundingClientRect(); const x = Math.max(0, Math.min(b.width, (e.touches ? e.touches[0].clientX : e.clientX) - b.left)); return Math.round((x / b.width) * (n - 1)); };
  const move = (e) => { const i = at(e); if (main[i] == null) return; cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); dot.setAttribute('cx', X(i)); dot.setAttribute('cy', Y(main[i])); onScrub && onScrub(i); };
  const end = () => { cross.setAttribute('x1', -9); cross.setAttribute('x2', -9); dot.setAttribute('cx', -9); onScrub && onScrub(null); };
  svg.onpointerdown = (e) => { svg.setPointerCapture?.(e.pointerId); move(e); };
  svg.onpointermove = (e) => { if (e.buttons || e.pointerType === 'mouse') move(e); };
  svg.onpointerup = svg.onpointerleave = svg.onpointercancel = end;
}
function spark(vals) {
  const v = (vals || []).filter((x) => x != null); if (v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v) || 1, n = v.length;
  const d = v.map((x, i) => (i ? 'L' : 'M') + ((i / (n - 1)) * 64).toFixed(1) + ' ' + (2 + (1 - (x - lo) / ((hi - lo) || 1)) * 24).toFixed(1)).join('');
  return `<svg class="spark" viewBox="0 0 64 28" preserveAspectRatio="none"><path d="${d}"/></svg>`;
}

// ---------- Ansicht: Depot ----------
async function renderDepot() {
  const pos = S.depot.map(evalPos);
  const total = pos.reduce((s, x) => s + (x.value || 0), 0), cost = pos.reduce((s, x) => s + (x.cost && x.value != null ? x.cost : 0), 0);
  const pl = cost ? pos.reduce((s, x) => s + (x.cost && x.value != null ? x.value : 0), 0) - cost : null;
  const today = pos.reduce((s, x) => s + (x.today || 0), 0);
  const hero = $('#depot-hero');
  if (!S.depot.length) {
    hero.innerHTML = `<div class="hero-label">Depotwert</div><div class="hero-value num">0,00 €</div>`;
    $('#depot-chart').innerHTML = ''; $('#depot-ranges').innerHTML = ''; $('#depot-summary').innerHTML = '';
    $('#depot-list').innerHTML = `<div class="empty">Noch keine Positionen.<br>Trag sie einfach aus deiner Trade-Republic-App ab.<br><button class="btn" data-act="add-position">Position hinzufügen</button></div>`;
    $('#depot-note').textContent = ''; return;
  }
  const setHero = (value, chg, chgPct, label) => {
    hero.innerHTML = `<div class="hero-label">${label}</div><div class="hero-value num">${eur(value)}</div>
      <div class="hero-change num ${cls(chg)}">${arrow(chg)}${pct(chgPct, 2, false).replace('-', '')} <span class="muted">${chg >= 0 ? '+' : '−'}${eur(Math.abs(chg))}</span></div>`;
  };
  setHero(total, today, total ? today / (total - today) * 100 : null, 'Depotwert · heute');
  $('#depot-ranges').innerHTML = ['1W', '1M', '6M', '1J', 'Max'].map((r) => `<button data-range="${r}" class="${r === S.prefs.depotRange ? 'on' : ''}">${r}</button>`).join('');
  const sell = pos.filter((x) => x.decision === 'SELL').length, watch = pos.filter((x) => x.decision === 'WATCH').length;
  $('#depot-summary').innerHTML = `<div class="cards">
    <div class="card"><div class="k">Gewinn seit Kauf</div><div class="v num ${cls(pl)}">${pl == null ? '–' : (pl >= 0 ? '+' : '−') + eur(Math.abs(pl))}</div><div class="k num ${cls(pl)}">${cost ? pct(pl / cost * 100) : ''}</div></div>
    <div class="card"><div class="k">Signale</div><div class="v">${sell ? `<span class="neg">${sell}</span> prüfen` : 'Alles ruhig'}</div><div class="k">${watch} beobachten · ${pos.length - sell - watch} halten</div></div></div>`;
  const order = { SELL: 0, WATCH: 1, HOLD: 2 };
  const list = [...pos].sort((a, b) => (order[a.decision] ?? 3) - (order[b.decision] ?? 3) || (b.value || 0) - (a.value || 0));
  const mode = S.prefs.plMode;
  $('#pl-mode').textContent = mode === 'total' ? 'Seit Kauf ▾' : 'Heute ▾';
  $('#depot-list').innerHTML = list.map((x) => {
    const v = mode === 'total' ? x.pl : x.today;
    return `<button class="row" data-open="${esc(x.r.symbol || '')}" data-sym="${esc(x.r.symbol || '')}">
      <div class="logo">${esc(initials(x.r.name))}</div>
      <div class="mid"><div class="t">${esc(x.r.name || x.r.symbol)}</div><div class="s num">${eur(x.value)}</div></div>
      <div class="r"><div class="t num ${cls(v)}">${v == null ? '–' : arrow(v) + eur(Math.abs(v))}</div><div class="s">${sig(x.decision, DEC)}</div></div></button>`;
  }).join('');
  const missing = S.depot.filter((p) => !S.bySym[p.symbol]);
  $('#depot-note').innerHTML = (missing.length ? `Ohne Kursdaten: ${missing.map((p) => esc(p.symbol)).join(', ')} – Symbol zur Watchlist auf GitHub hinzufügen. ` : '') +
    `Verlauf zeigt die aktuellen Positionen über den gewählten Zeitraum.`;

  const h = await depotHistory(); const n = RANGES[S.prefs.depotRange] || 21;
  const dates = h.dates.slice(-n - 1), vals = h.values.slice(-n - 1);
  const label = { '1W': '1 Woche', '1M': '1 Monat', '6M': '6 Monate', '1J': '1 Jahr', Max: 'Max' }[S.prefs.depotRange];
  const showRange = () => { const c = total - vals[0]; setHero(total, c, vals[0] ? c / vals[0] * 100 : null, `Depotwert · ${label}`); };
  showRange();
  drawChart($('#depot-chart'), [{ values: vals }], (i) => {
    if (i == null) return showRange();
    const c = vals[i] - vals[0]; setHero(vals[i], c, vals[0] ? c / vals[0] * 100 : null, fDate(dates[i], { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' }));
  });
}

// ---------- Ansicht: Watchlist ----------
function watchRow(r, held, k) {
  const star = `<button class="star ${isWatched(r.symbol) ? 'on' : ''}" data-star="${esc(r.symbol)}" aria-label="Watchlist">${STAR}</button>`;
  if (r.error) return `<div class="row-wrap"><div class="row"><div class="logo">!</div><div class="mid"><div class="t">${esc(r.name || r.symbol)}</div><div class="s">${esc(r.symbol)} · keine Daten</div></div></div>${star}</div>`;
  return `<div class="row-wrap"><button class="row" data-open="${esc(r.symbol)}">
      <div class="logo">${esc(initials(r.name))}</div>
      <div class="mid"><div class="t">${esc(r.name)}</div><div class="s">${sig(r.verdict)} ${held.has(r.symbol) ? '· im Depot' : ''}${k === 'earn' && r.next_earnings ? ' · ' + fDate(r.next_earnings.date, { day: '2-digit', month: '2-digit' }) : ''}</div></div>
      ${spark(r.spark)}
      <div class="r"><div class="t num">${money(r.price, r.currency)}</div><div class="s num ${cls(r.change_pct)}">${arrow(r.change_pct)}${pct(Math.abs(r.change_pct ?? 0), 2, false)}</div></div></button>${star}</div>`;
}
function sortRows(rows, k) {
  const vo = { GO: 0, WATCH: 1, NOGO: 2 };
  return rows.sort((a, b) => (a.error ? 1 : 0) - (b.error ? 1 : 0) || (
    k === 'signal' ? (vo[a.verdict] ?? 3) - (vo[b.verdict] ?? 3) || (b.score ?? 0) - (a.score ?? 0) :
    k === 'today' ? (b.change_pct ?? -1e9) - (a.change_pct ?? -1e9) :
    k === 'score' ? (b.score ?? -1) - (a.score ?? -1) :
    k === 'earn' ? (a.next_earnings?.date || '9999').localeCompare(b.next_earnings?.date || '9999') :
    (a.name || '').localeCompare(b.name || '')));
}
function renderWatch() {
  const q = ($('#q').value || '').trim().toLowerCase(), k = S.prefs.sort, mode = S.wmode;
  const held = new Set(S.depot.map((p) => p.symbol)), w = new Set(watchList());
  $$('#watch-mode button').forEach((b) => b.classList.toggle('on', b.dataset.wm === mode));
  $$('#sort-chips button').forEach((b) => b.classList.toggle('on', b.dataset.sort === k));
  const match = (r) => !q || (r.name || '').toLowerCase().includes(q) || r.symbol.toLowerCase().includes(q);
  const sc = $('#sector-chips'), note = $('#watch-note');
  if (mode === 'mine' && !q) {
    sc.hidden = true;
    const rows = sortRows(S.rows.filter((r) => w.has(r.symbol)), k);
    $('#watch-list').innerHTML = rows.length ? rows.map((r) => watchRow(r, held, k)).join('') :
      '<div class="empty">Deine Watchlist ist leer.<br><button class="btn" data-wm="all">Aktien entdecken</button></div>';
    note.textContent = `${rows.length} Werte · Mit dem Stern unter „Alle Aktien“ fügst du weitere hinzu.`;
    return;
  }
  // Alle Aktien (oder Suche): nach Sektoren gruppiert
  const secs = ['Alle', ...[...new Set(S.rows.map((r) => r.sector || 'Sonstige'))].sort((a, b) => a === 'ETFs' ? 1 : b === 'ETFs' ? -1 : a.localeCompare(b, 'de'))];
  if (!secs.includes(S.sector)) S.sector = 'Alle';
  sc.hidden = !!q;
  sc.innerHTML = secs.map((x) => `<button data-sec="${esc(x)}" class="${x === S.sector ? 'on' : ''}">${esc(x)}</button>`).join('');
  const rows = S.rows.filter((r) => match(r) && (q || S.sector === 'Alle' || (r.sector || 'Sonstige') === S.sector));
  const groups = {};
  rows.forEach((r) => (groups[r.sector || 'Sonstige'] ||= []).push(r));
  $('#watch-list').innerHTML = rows.length ? secs.filter((x) => groups[x]).map((x) =>
    `<div class="sector-h"><span>${esc(x)}</span><span>${groups[x].length}</span></div>` + sortRows(groups[x], k).map((r) => watchRow(r, held, k)).join('')).join('')
    : '<div class="empty">Nichts gefunden. Fehlt eine Aktie? Schreib sie in config/pool.json auf GitHub.</div>';
  note.textContent = q ? '' : `${S.rows.length} Aktien im Pool · Stern antippen, um sie auf deine Watchlist zu setzen.`;
}

// ---------- Ansicht: Termine ----------
function renderCal() {
  const held = new Set(S.depot.map((p) => p.symbol)), f = S.prefs.calF;
  const mine = new Set([...watchList(), ...held]);
  const ev = S.events.filter((e) => daysTo(e.date) >= -1 && mine.has(e.symbol) && (f === 'all' || (f === 'earnings' && e.type === 'earnings') || (f === 'div' && e.type !== 'earnings') || (f === 'depot' && held.has(e.symbol))));
  $$('#cal-filter button').forEach((b) => b.classList.toggle('on', b.dataset.f === f));
  let month = '', html = '';
  for (const e of ev) {
    const m = pDate(e.date).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
    if (m !== month) { html += `<div class="month">${m}</div>`; month = m; }
    const d = pDate(e.date);
    html += `<div class="event"><div class="date-box"><div class="m">${d.toLocaleDateString('de-DE', { month: 'short' }).replace('.', '')}</div><div class="d">${d.getDate()}</div></div>
      <button class="mid" data-open="${esc(e.symbol)}" style="text-align:left"><div class="t" style="font-weight:600">${esc(e.name)}</div>
      <div class="s muted" style="font-size:13.5px">${e.type === 'earnings' ? 'Quartalszahlen' : e.type === 'ex_dividend' ? 'Ex-Dividende' : 'Dividendenzahlung'} · ${rel(e.date)}${e.estimate ? ' · geschätzt' : ''}${held.has(e.symbol) ? ' · im Depot' : ''}</div></button>
      <button class="ics" data-ics="${esc(e.uid)}">+ Kalender</button></div>`;
  }
  $('#cal-list').innerHTML = html || '<div class="empty">Keine anstehenden Termine.</div>';
  const base = location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, '');
  $('#sub-earn').href = base.replace(/^https?:/, 'webcal:') + 'data/earnings.ics';
}

// ---------- Ansicht: Mehr ----------
function renderMore() {
  const r = repo(), up = S.meta.updated;
  $('#more').innerHTML = `
    <h3>Daten</h3><div class="box">
      <div class="kv"><span>Stand</span><span class="v">${up ? new Date(up).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' Uhr' : '–'}</span></div>
      <div class="kv"><span>Werte</span><span class="v">${S.rows.filter((x) => !x.error).length} von ${S.rows.length}</span></div>
      <div class="kv"><span>Aktualisierung</span><span class="v">werktags alle 30 Min.</span></div></div>
    <button class="btn ghost wide" data-act="reload">Neu laden</button>
    <h3>Depot</h3><div class="box">
      <div class="kv"><span>Positionen</span><span class="v">${S.depot.length}</span></div>
      <div class="kv"><span>Stand aus GitHub</span><span class="v">${S.depotBase ? fDate(S.depotBase) : '–'}</span></div>
      <div class="kv"><span>Speicherung</span><span class="v">verschlüsselt</span></div></div>
    <div class="actions"><button class="btn ghost" data-act="export">Sichern</button><label class="btn ghost">Wiederherstellen<input type="file" accept="application/json,.json" id="imp" hidden></label></div>
    <button class="btn ghost wide" data-act="reseed">Depot-Stand aus GitHub laden</button>
    <button class="btn danger wide" data-act="clear">Depot auf diesem Gerät leeren</button>
    <h3>Konto</h3><button class="btn ghost wide" style="margin-top:0" data-act="logout">Abmelden</button>
    <h3>Darstellung</h3><div class="seg" style="grid-template-columns:1fr 1fr 1fr">${['system', 'dark', 'light'].map((t) => `<button data-theme="${t}" class="${S.prefs.theme === t ? 'on' : ''}">${{ system: 'Automatisch', dark: 'Dunkel', light: 'Hell' }[t]}</button>`).join('')}</div>
    <h3>Auf GitHub anpassen</h3><div class="box">
      <a class="kv" href="https://github.com/${r}/edit/main/config/watchlist.json" target="_blank" rel="noopener" style="text-decoration:none"><span>Watchlist bearbeiten</span><span class="v">›</span></a>
      <a class="kv" href="https://github.com/${r}/edit/main/config/settings.json" target="_blank" rel="noopener" style="text-decoration:none"><span>Regeln für Signale</span><span class="v">›</span></a>
      <a class="kv" href="https://github.com/${r}/actions/workflows/update.yml" target="_blank" rel="noopener" style="text-decoration:none"><span>Daten jetzt aktualisieren</span><span class="v">›</span></a></div>
    <h3>Als App installieren</h3><div class="box" style="padding:12px 16px;font-size:14.5px">
      <b>iPhone:</b> In Safari auf Teilen tippen und „Zum Home-Bildschirm“ wählen.<br><b>Android:</b> In Chrome ⋮ antippen und „App installieren“ wählen.</div>
    <p class="fine">Signale entstehen aus festen Regeln auf Basis von Yahoo-Finance-Daten und sind keine Anlageberatung. Kurse sind bis zu 30 Minuten verzögert.</p>`;
}

// ---------- Aktien-Detail ----------
async function openStock(sym, push = true) {
  if (!sym) return;
  const sh = $('#detail'); sh.hidden = false; document.body.style.overflow = 'hidden'; sh.scrollTop = 0;
  if (push) history.pushState({ stock: sym }, '', '#stock=' + encodeURIComponent(sym));
  $('#detail-sym').textContent = sym;
  const ds = $('#detail-star'); ds.dataset.star = sym; ds.innerHTML = STAR; ds.classList.toggle('on', isWatched(sym));
  const b = $('#detail-body'); b.innerHTML = '<div class="skeleton" style="width:60%;height:30px"></div><div class="skeleton" style="height:200px"></div><div class="skeleton"></div>';
  try { renderDetail(await detail(sym)); } catch (_) { b.innerHTML = '<div class="empty">Für diese Aktie gibt es noch keine Daten.</div>'; }
}
function closeStock() { $('#detail').hidden = true; document.body.style.overflow = ''; if (S.key) render(); }

function fmtStat(s) {
  const v = s.value;
  switch (s.fmt) {
    case 'pct': return num(v * 100) + ' %';
    case 'pct_raw': return pct(v, 1, false);
    case 'big': return big(v) + (s.unit ? ' ' + s.unit : '');
    case 'num': return num(v) + (s.unit ? ' ' + s.unit : '');
    case 'int': return num(v, 0);
    case 'ratio': return num(v);
    default: return esc(v);
  }
}

function renderDetail(d) {
  const r = d.row, p = d.profile, ev = d.evaluation, b = $('#detail-body');
  const pos = S.depot.find((x) => x.symbol === r.symbol), pe = pos ? evalPos(pos) : null;
  const C = 2 * Math.PI * 27, sc = ev.score ?? 0;
  const groups = [...new Set(ev.criteria.map((c) => c.group))];
  const passed = ev.criteria.filter((c) => c.passed === true).length, checked = ev.criteria.filter((c) => c.passed != null).length;
  b.innerHTML = `
    <div class="d-name">${esc([r.symbol, p.exchange].filter(Boolean).join(' · '))}</div>
    <h1 style="font-size:28px;margin:2px 0 8px">${esc(p.name)}</h1>
    <div id="d-hero"></div>
    <div class="chart-box"><svg id="d-chart" class="chart" preserveAspectRatio="none"></svg></div>
    <div class="ranges" id="d-ranges">${['1M', '3M', '6M', '1J', '2J'].map((x) => `<button data-dr="${x}" class="${x === '6M' ? 'on' : ''}">${x}</button>`).join('')}</div>
    <div class="legend"><span><i></i>Kurs</span><button class="toggle ${S.prefs.lines.s200 ? 'on' : ''}" data-line="s200">200 Tage</button><button class="toggle ${S.prefs.lines.s50 ? 'on' : ''}" data-line="s50">50 Tage</button></div>

    ${pe ? `<h3>Deine Position</h3><div class="box">
      <div class="kv"><span>Empfehlung</span><span class="v">${sig(pe.decision, DEC)}</span></div>
      <div class="kv"><span>Wert</span><span class="v num">${eur(pe.value)}</span></div>
      <div class="kv"><span>Gewinn seit Kauf</span><span class="v num ${cls(pe.pl)}">${pe.pl == null ? '–' : (pe.pl >= 0 ? '+' : '−') + eur(Math.abs(pe.pl))} · ${pct(pe.plPct, 1)}</span></div>
      <div class="kv"><span>Stück · Ø Einstand</span><span class="v num">${num(pe.qty, pe.qty % 1 ? 4 : 0)} · ${eur(pe.buy)}</span></div></div>
      <ul class="reasons">${pe.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      <div class="actions"><button class="btn ghost" data-edit="${esc(r.symbol)}">Bearbeiten</button><button class="btn danger" data-del="${esc(r.symbol)}">Entfernen</button></div>`
      : `<button class="btn ghost wide" data-edit="${esc(r.symbol)}">Zum Depot hinzufügen</button>`}

    <div class="score-card"><div class="score-top">
      <svg class="ring" viewBox="0 0 64 64"><circle class="bg" cx="32" cy="32" r="27"/><circle class="fg" cx="32" cy="32" r="27" stroke-dasharray="${(sc / 100) * C} ${C}"/><text x="32" y="33">${ev.score ?? '–'}</text></svg>
      <div><div>${sig(ev.verdict)}</div><div class="sum">${esc(ev.summary)}</div></div></div>
      <details><summary>${passed} von ${checked} Kriterien erfüllt ›</summary>
      ${groups.map((g) => `<div class="crit-group">${esc(g)}</div>` + ev.criteria.filter((c) => c.group === g).map((c) => `
        <div class="crit"><span class="ic ${c.passed === true ? 'ok' : c.passed === false ? 'bad' : 'na'}">${c.passed === true ? '✓' : c.passed === false ? '✕' : ''}</span><div><div>${esc(c.name)}${c.weight > 1 ? ' <span class="muted">×' + c.weight + '</span>' : ''}</div><div class="d">${esc(c.detail)}</div></div></div>`).join('')).join('')}
      </details></div>

    ${d.events.filter((e) => daysTo(e.date) >= -1).length ? `<h3>Termine</h3><div class="box">${d.events.filter((e) => daysTo(e.date) >= -1).map((e) => { const t = pDate(e.date); const x = e.details || {}; return `
      <div class="event"><div class="date-box"><div class="m">${t.toLocaleDateString('de-DE', { month: 'short' }).replace('.', '')}</div><div class="d">${t.getDate()}</div></div>
      <div class="mid"><div style="font-weight:600">${e.type === 'earnings' ? 'Quartalszahlen' : e.type === 'ex_dividend' ? 'Ex-Dividende' : 'Dividendenzahlung'}</div>
      <div class="muted" style="font-size:13px">${rel(e.date)}${e.estimate ? ' · geschätzt' : ''}${x.eps_avg != null ? ` · EPS-Schätzung ${num(x.eps_avg)} ${esc(x.currency || '')}` : ''}</div></div>
      <button class="ics" data-ics="${esc(e.uid)}">+ Kalender</button></div>`; }).join('')}</div>` : ''}

    ${analystBlock(d)}
    ${d.stats.map((g) => `<h3>${esc(g.group)}</h3><div class="box">${g.items.map((s) => `<div class="kv"><span>${esc(s.label)}</span><span class="v num ${s.fmt === 'pct_raw' && /Jahr|Potenzial|Seit/.test(s.label) ? cls(s.value) : ''}">${fmtStat(s)}</span></div>`).join('')}</div>`).join('')}

    <h3>News</h3><div class="box">${(d.news.items || []).slice(0, 20).map((n) => `
      <a class="news" href="${esc(n.url)}" target="_blank" rel="noopener"><div class="t">${esc(n.title)}</div><div class="s">${n.is_today ? '<b style="color:var(--fg)">Heute</b> · ' : ''}${esc(n.source)} · ${ago(n.published)}</div></a>`).join('') || '<div class="kv"><span class="muted">Keine aktuellen News.</span></div>'}</div>

    ${p.summary ? `<h3>Über das Unternehmen</h3><p style="color:var(--muted);font-size:14.5px;margin:0">${esc(p.summary)}${p.summary.length >= 900 ? '…' : ''}</p>` : ''}
    <p class="fine" style="margin-top:22px">Stand ${esc(fDate(r.last_date))}. Regelbasierte Einordnung, keine Anlageberatung.</p>`;

  const s = d.series;
  const draw = (rk) => {
    const n = RANGES[rk]; const sl = (a) => a.slice(-n);
    const close = sl(s.close), dates = sl(s.dates), extra = [];
    if (S.prefs.lines.s200) extra.push({ values: sl(s.sma200), cls: 'ln2' });
    if (S.prefs.lines.s50) extra.push({ values: sl(s.sma50), cls: 'ln3' });
    const first = close.find((v) => v != null), last = r.price;
    const hero = (v, label) => { const c = v - first; $('#d-hero').innerHTML = `<div class="hero-value num" style="font-size:36px">${money(v, r.currency)}</div>
      <div class="hero-change num ${cls(c)}">${arrow(c)}${pct(Math.abs(c / first * 100), 2, false)} <span class="muted">${label}</span></div>`; };
    const def = () => hero(last, { '1M': '1 Monat', '3M': '3 Monate', '6M': '6 Monate', '1J': '1 Jahr', '2J': '2 Jahre' }[rk]);
    def();
    drawChart($('#d-chart'), [{ values: close }, ...extra], (i) => i == null ? def() : hero(close[i], fDate(dates[i])));
  };
  let cur = '6M'; draw(cur);
  $('#d-ranges').onclick = (e) => { const x = e.target.closest('[data-dr]'); if (!x) return; cur = x.dataset.dr; $$('#d-ranges button').forEach((y) => y.classList.toggle('on', y === x)); draw(cur); };
  $$('[data-line]', b).forEach((t) => t.onclick = () => { const k = t.dataset.line; S.prefs.lines[k] = !S.prefs.lines[k]; lsSet(LS_PREF, S.prefs); t.classList.toggle('on', S.prefs.lines[k]); draw(cur); });
  b._events = d.events;
}

function analystBlock(d) {
  const rec = d.prep?.recommendations, hist = d.prep?.history || [];
  if (!rec && !hist.length) return '';
  let html = '<h3>Analysten</h3><div class="box" style="padding:12px 16px">';
  if (rec) {
    const segs = [['strongBuy', 'Starker Kauf', 1], ['buy', 'Kaufen', .7], ['hold', 'Halten', .4], ['sell', 'Verkaufen', .22], ['strongSell', 'Starker Verkauf', .12]];
    const tot = segs.reduce((s, [k]) => s + (rec[k] || 0), 0);
    if (tot) html += `<div class="recbar">${segs.map(([k, , o]) => rec[k] ? `<div style="width:${rec[k] / tot * 100}%;background:var(--fg);opacity:${o}"></div>` : '').join('')}</div>
      <div class="muted" style="font-size:13px">${segs.filter(([k]) => rec[k]).map(([k, l]) => `${l} ${rec[k]}`).join(' · ')}</div>`;
  }
  if (hist.length) html += `<div style="margin-top:12px;font-size:13px" class="muted">Letzte Quartale: Gewinn je Aktie, Schätzung → Ist</div>` + hist.map((h) => `
    <div class="kv" style="font-size:14px"><span>${fDate(h.quarter, { month: '2-digit', year: 'numeric' })}</span><span class="v num">${num(h.estimate)} → ${num(h.actual)} <span class="${cls(h.surprise_pct)}">(${pct(h.surprise_pct, 1)})</span></span></div>`).join('');
  return html + '</div>';
}

// ---------- Kalender-Datei ----------
function icsFor(e) {
  const esc2 = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const d = e.date.replace(/-/g, ''), d2 = new Date(pDate(e.date).getTime() + 864e5);
  const end = `${d2.getFullYear()}${String(d2.getMonth() + 1).padStart(2, '0')}${String(d2.getDate()).padStart(2, '0')}`;
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Depot-App//DE', 'BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${end}`, `SUMMARY:${esc2(e.title)}`, `DESCRIPTION:${esc2(e.description || '')}`,
    ...(e.url ? [`URL:${e.url}`] : []), 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc2(e.title)}`, 'TRIGGER:-PT15H', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}
function myICS() {
  const mine = new Set([...watchList(), ...S.depot.map((p) => p.symbol)]);
  const ev = S.events.filter((e) => mine.has(e.symbol) && daysTo(e.date) >= 0);
  if (!ev.length) return toast('Keine anstehenden Termine');
  const bodies = ev.map((e) => icsFor(e).split('\r\n').filter((l) => !/^(BEGIN|END):VCALENDAR|^VERSION|^PRODID/.test(l)).join('\r\n'));
  const txt = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Depot-App//DE', 'X-WR-CALNAME:Meine Aktien-Termine', ...bodies, 'END:VCALENDAR'].join('\r\n');
  const a = document.createElement('a'); a.href = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(txt); a.download = 'meine-termine.ics'; document.body.appendChild(a); a.click(); a.remove();
}
function downloadICS(uid) {
  const e = S.events.find((x) => x.uid === uid) || ($('#detail-body')._events || []).find((x) => x.uid === uid); if (!e) return;
  const a = document.createElement('a');
  a.href = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(icsFor(e));
  a.download = `${e.symbol}-${e.date}.ics`; document.body.appendChild(a); a.click(); a.remove();
}

// ---------- Formulare ----------
function modal(html) { $('#modal-card').innerHTML = '<div class="grab"></div>' + html; $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; }

function positionForm(sym) {
  const ex = sym ? S.depot.find((p) => p.symbol === sym) : null;
  const opts = S.rows.filter((r) => !r.error).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  let mode = ex ? 'qty' : 'tr';
  modal(`<h2>${ex ? 'Position bearbeiten' : 'Position hinzufügen'}</h2>
    <div class="field"><label>Aktie oder ETF</label><select id="f-sym">${opts.map((r) => `<option value="${esc(r.symbol)}" ${r.symbol === sym ? 'selected' : ''}>${esc(r.name)} (${esc(r.symbol)})</option>`).join('')}</select></div>
    <div class="seg"><button data-m="tr">Wie in Trade Republic</button><button data-m="qty">Stück &amp; Kaufkurs</button></div>
    <div id="f-tr"><div class="field"><label>Aktueller Wert in €</label><input id="f-val" inputmode="decimal" placeholder="z. B. 771,84"></div>
      <div class="field"><label>Gewinn / Verlust seit Kauf in € (Verlust mit Minus)</label><input id="f-pl" inputmode="decimal" placeholder="z. B. -206,76"></div></div>
    <div id="f-qty"><div class="field"><label>Stück</label><input id="f-q" inputmode="decimal" value="${ex ? String(ex.qty).replace('.', ',') : ''}"></div>
      <div class="field"><label>Ø Kaufkurs in €</label><input id="f-b" inputmode="decimal" value="${ex && ex.buy_price != null ? String(+ex.buy_price.toFixed(4)).replace('.', ',') : ''}"></div></div>
    <div class="calc" id="f-calc"></div>
    <button class="btn wide" id="f-save" style="margin-top:4px">Speichern</button>
    <button class="btn ghost wide" style="margin-top:10px" data-act="close-modal">Abbrechen</button>`);
  const pnum = (s) => { s = String(s || '').trim().replace(/\s|€/g, ''); if (!s) return null; if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); const v = parseFloat(s); return isFinite(v) ? v : null; };
  const calc = () => {
    const r = S.bySym[$('#f-sym').value], p = priceEUR(r);
    if (mode === 'tr') { const v = pnum($('#f-val').value), pl = pnum($('#f-pl').value) ?? 0;
      if (!v || !p) { $('#f-calc').textContent = p ? `Aktueller Kurs: ${eur(p)}` : 'Kein Kurs verfügbar.'; return null; }
      const q = v / p, b = (v - pl) / q; $('#f-calc').textContent = `≈ ${num(q, 4)} Stück zu Ø ${eur(b)} (berechnet mit Kurs ${eur(p)})`; return { qty: q, buy_price: b };
    }
    const q = pnum($('#f-q').value), b = pnum($('#f-b').value);
    $('#f-calc').textContent = q && p ? `Wert aktuell ${eur(q * p)}${b ? ' · ' + pct((p / b - 1) * 100, 1) + ' seit Kauf' : ''}` : '';
    return q ? { qty: q, buy_price: b } : null;
  };
  const setMode = (m) => { mode = m; $$('#modal-card .seg button').forEach((x) => x.classList.toggle('on', x.dataset.m === m)); $('#f-tr').hidden = m !== 'tr'; $('#f-qty').hidden = m !== 'qty'; calc(); };
  setMode(mode);
  $$('#modal-card .seg button').forEach((x) => x.onclick = () => setMode(x.dataset.m));
  $('#modal-card').oninput = calc; $('#f-sym').onchange = calc;
  $('#f-save').onclick = () => {
    const v = calc(); if (!v) return toast('Bitte Werte eintragen');
    const s = $('#f-sym').value; S.depot = S.depot.filter((p) => p.symbol !== s && p.symbol !== sym);
    S.depot.push({ symbol: s, qty: +v.qty.toFixed(6), buy_price: v.buy_price != null ? +v.buy_price.toFixed(4) : null, currency: 'EUR' });
    saveDepot(); closeModal(); toast('Gespeichert'); refresh(); if (!$('#detail').hidden) openStock(s, false);
  };
}

function howtoAdd() {
  const r = repo();
  modal(`<h2>Aktie hinzufügen</h2>
    <div class="step"><b>1</b><div>Öffne die Watchlist-Datei auf GitHub (Anmeldung nötig).</div></div>
    <div class="step"><b>2</b><div>Füge eine Zeile wie <code>{"symbol": "SAP.DE", "name": "SAP"},</code> hinzu. Das Symbol findest du auf finance.yahoo.com.</div></div>
    <div class="step"><b>3</b><div>Auf „Commit changes“ tippen. Nach etwa 3 Minuten ist die Aktie in der App.</div></div>
    <a class="btn wide" href="https://github.com/${r}/edit/main/config/watchlist.json" target="_blank" rel="noopener">Watchlist auf GitHub öffnen</a>
    <button class="btn ghost wide" style="margin-top:10px" data-act="close-modal">Schließen</button>`);
}

// ---------- Navigation & Ereignisse ----------
function showTab(t) {
  S.tab = t; $$('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $$('.view').forEach((v) => (v.hidden = v.id !== 'v-' + t)); window.scrollTo(0, 0); render();
}
function render() { if (!S.key) return; ({ depot: renderDepot, watch: renderWatch, cal: renderCal, more: renderMore })[S.tab](); }
function applyTheme() {
  document.documentElement.dataset.theme = S.prefs.theme;
  const dark = S.prefs.theme === 'dark' || (S.prefs.theme === 'system' && !matchMedia('(prefers-color-scheme: light)').matches);
  $('meta[name=theme-color]').content = dark ? '#000000' : '#ffffff';
}
async function refresh(force) {
  if (force) { S.details = {}; S.depotHist = null; }
  try { await loadAll(); } catch (e) { if (!S.rows.length) { $('#depot-list').innerHTML = '<div class="empty">Daten konnten nicht geladen werden. Läuft der erste GitHub-Job noch? In ein paar Minuten erneut öffnen.</div>'; return; } }
  render();
}

document.addEventListener('click', (e) => {
  const t = e.target;
  const st = t.closest('[data-star]'); if (st) return toggleWatch(st.dataset.star);
  const wm = t.closest('[data-wm]'); if (wm) { S.wmode = wm.dataset.wm; if (S.tab !== 'watch') return showTab('watch'); window.scrollTo(0, 0); return renderWatch(); }
  const sec = t.closest('[data-sec]'); if (sec) { S.sector = sec.dataset.sec; return renderWatch(); }
  const o = t.closest('[data-open]'); if (o && o.dataset.open) return openStock(o.dataset.open);
  const tab = t.closest('[data-tab]'); if (tab) return showTab(tab.dataset.tab);
  const rg = t.closest('[data-range]'); if (rg) { S.prefs.depotRange = rg.dataset.range; lsSet(LS_PREF, S.prefs); return renderDepot(); }
  const so = t.closest('[data-sort]'); if (so) { S.prefs.sort = so.dataset.sort; lsSet(LS_PREF, S.prefs); return renderWatch(); }
  const cf = t.closest('[data-f]'); if (cf) { S.prefs.calF = cf.dataset.f; lsSet(LS_PREF, S.prefs); return renderCal(); }
  const ic = t.closest('[data-ics]'); if (ic) return downloadICS(ic.dataset.ics);
  const ed = t.closest('[data-edit]'); if (ed) return positionForm(ed.dataset.edit);
  const dl = t.closest('[data-del]'); if (dl) { if (confirm('Position aus dem Depot entfernen?')) { S.depot = S.depot.filter((p) => p.symbol !== dl.dataset.del); saveDepot(); toast('Entfernt'); refresh(); openStock(dl.dataset.del, false); } return; }
  const th = t.closest('[data-theme]'); if (th && th.tagName === 'BUTTON') { S.prefs.theme = th.dataset.theme; lsSet(LS_PREF, S.prefs); applyTheme(); return renderMore(); }
  const a = t.closest('[data-act]')?.dataset.act;
  if (a === 'add-position') positionForm(null);
  if (a === 'close-detail') { if (history.state?.stock) history.back(); else { history.replaceState(null, '', location.pathname + location.search); closeStock(); } }
  if (a === 'close-modal') closeModal();
  if (a === 'howto-add') howtoAdd();
  if (a === 'reload') { toast('Lade neu …'); refresh(true); }
  if (a === 'clear') { if (confirm('Alle Positionen auf diesem Gerät löschen?')) { S.depot = []; saveDepot(); render(); toast('Depot gelöscht'); } }
  if (a === 'logout') logout();
  if (a === 'my-ics') myICS();
  if (a === 'reseed') { if (confirm('Lokale Änderungen verwerfen und den Depot-Stand aus GitHub laden?')) { seed().then((sd) => decryptJSON(S.key, sd)).then((r) => { S.depot = r.positions || []; S.depotBase = r.saved; saveDepot(); render(); toast('Depot geladen'); }).catch(() => toast('Laden fehlgeschlagen')); } }
  if (a === 'export') {
    const blob = new Blob([JSON.stringify({ app: 'depot', version: 1, saved: new Date().toISOString(), depot: S.depot }, null, 2)], { type: 'application/json' });
    const l = document.createElement('a'); l.href = URL.createObjectURL(blob); l.download = `depot-${new Date().toISOString().slice(0, 10)}.json`; document.body.appendChild(l); l.click(); l.remove();
  }
});
$('#pl-mode').onclick = () => { S.prefs.plMode = S.prefs.plMode === 'total' ? 'today' : 'total'; lsSet(LS_PREF, S.prefs); renderDepot(); };
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
$('#q').addEventListener('input', renderWatch);
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'imp') return;
  try { const j = JSON.parse(await e.target.files[0].text()); const d = Array.isArray(j) ? j : j.depot; if (!Array.isArray(d)) throw 0;
    S.depot = d.filter((p) => p.symbol && +p.qty > 0); saveDepot(); toast(`${S.depot.length} Positionen geladen`); render(); } catch (_) { toast('Datei nicht lesbar'); }
});
window.addEventListener('popstate', () => { const m = location.hash.match(/stock=([^&]+)/); if (m) openStock(decodeURIComponent(m[1]), false); else closeStock(); });
let lastLoad = Date.now();
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - lastLoad > 10 * 6e4) { lastLoad = Date.now(); refresh(); } });
let rz; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => S.tab === 'depot' && renderDepot(), 200); });

// ---------- Start ----------
S.prefs = { ...S.prefs, ...lsGet(LS_PREF, {}) }; S.prefs.lines = { s200: true, s50: false, ...(S.prefs.lines || {}) };
applyTheme();
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', applyTheme);
$('#login-form').addEventListener('submit', login);
refresh().then(boot).then((ok) => { const m = location.hash.match(/stock=([^&]+)/); if (ok && m) openStock(decodeURIComponent(m[1]), false); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
