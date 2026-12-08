// Grc — Binance scalp sinyal botu (Telegram)  ·  sürüm 2
// Çalıştırma: node grc.mjs   (Node 18+; paket kurulumu gerekmez)
// Gerekli ortam değişkenleri: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID
import { pathToFileURL } from 'node:url';

const E = process.env;
const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; };

// Sıklık ayarları: sinyal gücü eşiği ve iki sinyal arası bekleme (çarpan)
export const PRESETS = {
  cok:    { minScore: 2, cd: 0.5, label: 'çok sık' },
  normal: { minScore: 3, cd: 1,   label: 'normal' },
  az:     { minScore: 4, cd: 1.5, label: 'seçici' },
};
const SCAN_PRESETS = {
  cok:    { minScore: 3, needHtf: false, perRound: 5, label: 'çok sık' },
  normal: { minScore: 4, needHtf: false, perRound: 3, label: 'normal' },
  az:     { minScore: 4, needHtf: true,  perRound: 2, label: 'seçici' },
};
const presetKey = (v, d) => (PRESETS[v] ? v : d);

export const CFG = {
  symbol: E.SYMBOL || 'ETHUSDT',
  tfs: (E.TIMEFRAMES || '1m,5m,15m').split(',').map(s => s.trim()).filter(Boolean),
  pollMs: Math.max(1, num(E.POLL_SECONDS, 5)) * 1000,
  maxRunMs: num(E.MAX_RUN_MINUTES, 0) * 60000,
  preset: presetKey(E.PRESET, 'cok'),
  minScore: 0, cd: 1,                       // aşağıda presetten doldurulur
  stopAtr: num(E.STOP_ATR, 1.5),
  tpAtr: (E.TP_ATR || '1,1.8,2.8').split(',').map(Number).filter(Number.isFinite),
  feePct: num(E.FEE_PCT, 0.2),              // gidiş-dönüş komisyon %
  minRoom: num(E.MIN_TARGET_FEE_RATIO, 1.2),// TP1, komisyonun en az kaç katı olmalı
  tzHours: num(E.TZ_OFFSET_HOURS, 3),
};
if (CFG.tpAtr.length !== 3) CFG.tpAtr = [1, 1.8, 2.8];
const applyPreset = key => { CFG.preset = key; CFG.minScore = PRESETS[key].minScore; CFG.cd = PRESETS[key].cd; };
applyPreset(CFG.preset);
if (E.MIN_SCORE) CFG.minScore = num(E.MIN_SCORE, CFG.minScore);

export const SCAN = {
  on: E.SCAN !== '0',
  top: Math.max(5, num(E.SCAN_TOP, 30)),
  tfs: (E.SCAN_TIMEFRAMES || '5m,15m').split(',').map(s => s.trim()).filter(Boolean),
  preset: SCAN_PRESETS[E.SCAN_PRESET] ? E.SCAN_PRESET : 'az',
  symbols: [], symAt: 0, done: {}, last: new Map(), log: [],
};

const TF_MS = { '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '4h': 14400e3 };
const MAX_HOLD = { '1m': 30, '3m': 30, '5m': 24, '15m': 16, '30m': 12, '1h': 8, '4h': 6 };
const CD_BASE = { '1m': 6, '3m': 4, '5m': 3, '15m': 2, '30m': 2, '1h': 1, '4h': 1 };
const HTF_MAP = { '1m': '5m', '3m': '15m', '5m': '15m', '15m': '1h', '30m': '1h', '1h': '4h' };
const TF_LABEL = { '1m': '1 dk', '3m': '3 dk', '5m': '5 dk', '15m': '15 dk', '30m': '30 dk', '1h': '1 saat', '4h': '4 saat' };
const SETTLE_MS = 1000;
const cdBars = (tf, cfg) => Math.max(1, Math.round((CD_BASE[tf] || 3) * cfg.cd));

// ---------------- İNDİKATÖRLER ----------------
function ema(src, p) {
  const out = new Array(src.length).fill(null);
  if (src.length < p) return out;
  let v = 0; for (let i = 0; i < p; i++) v += src[i];
  v /= p; out[p - 1] = v;
  const k = 2 / (p + 1);
  for (let i = p; i < src.length; i++) { v = src[i] * k + v * (1 - k); out[i] = v; }
  return out;
}
function sma(src, p) {
  const out = new Array(src.length).fill(null); let s = 0;
  for (let i = 0; i < src.length; i++) { s += src[i]; if (i >= p) s -= src[i - p]; if (i >= p - 1) out[i] = s / p; }
  return out;
}
function rsi(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= p; l /= p; out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function atr(cs, p = 14) {
  const out = new Array(cs.length).fill(null);
  if (cs.length < p) return out;
  const tr = cs.map((k, i) => i === 0 ? k.h - k.l : Math.max(k.h - k.l, Math.abs(k.h - cs[i - 1].c), Math.abs(k.l - cs[i - 1].c)));
  let a = 0; for (let i = 0; i < p; i++) a += tr[i];
  a /= p; out[p - 1] = a;
  for (let i = p; i < cs.length; i++) { a = (a * (p - 1) + tr[i]) / p; out[i] = a; }
  return out;
}
const dayOf = (t, cfg) => Math.floor((t + cfg.tzHours * 3600e3) / 86400e3);
function vwap(cs, cfg) {
  let day = null, pv = 0, vv = 0;
  return cs.map(k => {
    const d = dayOf(k.t, cfg);
    if (d !== day) { day = d; pv = 0; vv = 0; }
    pv += (k.h + k.l + k.c) / 3 * k.v; vv += k.v;
    return vv > 0 ? pv / vv : k.c;
  });
}
export function indicators(cs, cfg = CFG) {
  const c = cs.map(k => k.c), v = cs.map(k => k.v);
  return { ema9: ema(c, 9), ema21: ema(c, 21), ema200: ema(c, 200), rsi: rsi(c, 14), atr: atr(cs, 14), vwap: vwap(cs, cfg), volSma: sma(v, 20) };
}
export const lastClosedIdx = (cs, tf, now = Date.now()) => {
  let i = cs.length - 1;
  while (i >= 0 && cs[i].t + TF_MS[tf] + SETTLE_MS > now) i--;
  return i;
};

// ---------------- SEVİYELER (giriş aralığı, stop, 3 TP) ----------------
// Son mumlardaki tepe/dip (pivot) noktaları; TP'ler direnç/destek önünde, stop yapının arkasında
export function pivots(cs, i, w = 3, span = 120) {
  const hi = [], lo = [];
  for (let p = Math.max(w, i - span); p <= i - w; p++) {
    let isH = true, isL = true;
    for (let q = p - w; q <= p + w; q++) {
      if (q === p) continue;
      if (cs[q].h >= cs[p].h) isH = false;
      if (cs[q].l <= cs[p].l) isL = false;
    }
    if (isH) hi.push(cs[p].h);
    if (isL) lo.push(cs[p].l);
  }
  return { hi, lo };
}
export function levelsFor(cs, i, side, entry, a, cfg = CFG) {
  const dir = side === 'long' ? 1 : -1;
  const { hi, lo } = pivots(cs, i);
  const ahead = (dir === 1 ? hi : lo).filter(L => dir * (L - entry) > 0.3 * a).sort((x, y) => dir * (x - y));   // hedef yönündeki seviyeler, yakın olan önce
  const behind = (dir === 1 ? lo : hi).filter(L => dir * (entry - L) > 0).sort((x, y) => dir * (y - x));       // stop yönündeki seviyeler, yakın olan önce
  let stop = entry - dir * cfg.stopAtr * a;
  const near = behind.find(L => { const d = dir * (entry - L); return d >= 0.8 * a && d <= 2.5 * a; });
  if (near !== undefined) stop = near - dir * 0.2 * a;
  const tps = []; let prev = entry;
  for (const m of cfg.tpAtr) {
    let tp = entry + dir * m * a;
    const hit = ahead.find(L => dir * (L - prev) > 0.5 * a && dir * (L - tp) <= 0);
    if (hit !== undefined) tp = hit - dir * 0.05 * a;
    if (dir * (tp - prev) < 0.3 * a) tp = prev + dir * 0.3 * a;
    tps.push(tp); prev = tp;
  }
  const zone = dir === 1 ? { lo: entry - 0.25 * a, hi: entry + 0.10 * a } : { lo: entry - 0.10 * a, hi: entry + 0.25 * a };
  return { stop, tps, zone };
}

// ---------------- SİNYAL MOTORU ----------------
// Tetik (en az biri şart): EMA 9/21 kesişimi, fiyatın VWAP'ı kesmesi, RSI'ın aşırı bölgeden dönmesi
// Güç (0-5): EMA yönü, EMA200 trendi, VWAP tarafı, RSI bölgesi, hacim patlaması — her biri 1 puan
export function detect(cs, ind, i, cfg = CFG) {
  const c = cs[i].c, p = cs[i - 1].c;
  const e9 = ind.ema9[i], e21 = ind.ema21[i], pe9 = ind.ema9[i - 1], pe21 = ind.ema21[i - 1];
  const vw = ind.vwap[i], pvw = ind.vwap[i - 1], r = ind.rsi[i], pr = ind.rsi[i - 1], a = ind.atr[i], e200 = ind.ema200[i], vs = ind.volSma[i];
  if ([e9, e21, pe9, pe21, vw, pvw, r, pr, a].some(x => x == null) || !(a > 0)) return null;
  const sameDay = dayOf(cs[i].t, cfg) === dayOf(cs[i - 1].t, cfg);
  const volOk = vs != null && vs > 0 && Math.max(cs[i].v, cs[i - 1].v) >= 1.5 * vs;
  const dirs = {
    long: {
      triggers: [pe9 <= pe21 && e9 > e21 ? 'EMA kesişimi' : null, sameDay && p <= pvw && c > vw ? 'VWAP yukarı kesti' : null, pr < 30 && r >= 30 ? 'RSI dipten döndü' : null],
      checks: { ema: e9 > e21, trend: e200 != null && c > e200, vwap: c > vw, rsi: r >= 45 && r <= 70, vol: volOk }
    },
    short: {
      triggers: [pe9 >= pe21 && e9 < e21 ? 'EMA kesişimi' : null, sameDay && p >= pvw && c < vw ? 'VWAP aşağı kesti' : null, pr > 70 && r <= 70 ? 'RSI tepeden döndü' : null],
      checks: { ema: e9 < e21, trend: e200 != null && c < e200, vwap: c < vw, rsi: r >= 30 && r <= 55, vol: volOk }
    }
  };
  let best = null;
  for (const side of ['long', 'short']) {
    const triggers = dirs[side].triggers.filter(Boolean);
    if (!triggers.length) continue;
    const score = Object.values(dirs[side].checks).filter(Boolean).length;
    if (!best || score > best.score) best = { side, triggers, checks: dirs[side].checks, score };
  }
  if (!best || best.score < cfg.minScore) return null;
  const entry = c, lv = levelsFor(cs, i, best.side, entry, a, cfg);
  const sig = { i, t: cs[i].t, side: best.side, score: best.score, triggers: best.triggers, checks: best.checks, entry, atr: a, ...lv };
  sig.tpPct = sig.tps.map(x => Math.abs(x - entry) / entry * 100);
  sig.stopPct = Math.abs(sig.stop - entry) / entry * 100;
  if (sig.tpPct[0] < cfg.feePct * cfg.minRoom) return { rejected: true }; // komisyonu çıkarınca anlamsız
  return sig;
}

// Pozisyon 3 eşit parçaya bölünür: TP1, TP2, TP3'te birer parça kapanır.
// TP1 gelince stop girişe, TP2 gelince TP1'e çekilir. Aynı mumda önce stop kontrol edilir (temkinli).
export function simulate(cs, sig, endIdx, closedLast, hold, cfg = CFG) {
  const dir = sig.side === 'long' ? 1 : -1, start = sig.i, tps = sig.tps;
  let stage = 0, stopL = sig.stop, exit = null, bars = 0, status = 'open';
  for (let j = start + 1; j <= endIdx && j <= start + hold; j++) {
    const k = cs[j]; bars = j - start;
    if (dir === 1 ? k.l <= stopL : k.h >= stopL) { exit = stopL; status = stage === 0 ? 'loss' : 'partial'; break; }
    while (stage < 3 && (dir === 1 ? k.h >= tps[stage] : k.l <= tps[stage])) { stage++; stopL = stage === 1 ? sig.entry : tps[stage - 2]; }
    if (stage === 3) { status = 'win'; exit = tps[2]; break; }
  }
  if (status === 'open') {
    if (start + hold <= closedLast && endIdx >= start + hold) { status = 'timeout'; exit = cs[start + hold].c; bars = hold; }
    else exit = endIdx > start ? cs[endIdx].c : sig.entry;
  }
  const part = x => (x - sig.entry) / sig.entry * 100 * dir;
  let raw = 0;
  for (let n = 0; n < 3; n++) raw += part(n < stage ? tps[n] : exit) / 3;
  return { status, stage, exit, bars, pct: status === 'open' ? raw : raw - cfg.feePct };
}

export function analyze(cs, tf, cfg = CFG, now = Date.now()) {
  const ind = indicators(cs, cfg), last = lastClosedIdx(cs, tf, now), hold = MAX_HOLD[tf] || 24, cd = cdBars(tf, cfg);
  const signals = []; const lastAt = { long: -1e9, short: -1e9 }; let rejected = 0;
  for (let i = 22; i <= last; i++) {
    const s = detect(cs, ind, i, cfg);
    if (!s) continue;
    if (s.rejected) { rejected++; continue; }
    if (i - lastAt[s.side] <= cd) continue;
    lastAt[s.side] = i;
    s.result = simulate(cs, s, last, last, hold, cfg);
    signals.push(s);
  }
  return { ind, signals, last, rejected };
}

// Geçmiş istatistik: aynı zaman dilimindeki sonuçlanmış sinyaller
export function historyStats(signals, beforeT) {
  const done = signals.filter(s => s.t < beforeT && s.result.status !== 'open');
  if (!done.length) return null;
  const n = done.length, rate = k => done.filter(s => s.result.stage >= k).length / n * 100;
  return { n, stops: done.filter(s => s.result.status === 'loss').length, tp1: rate(1), tp2: rate(2), tp3: rate(3), avg: done.reduce((a, s) => a + s.result.pct, 0) / n };
}

// Üst zaman dilimi ile uyum ve ek puanlarla sinyal kalitesi
export function quality(score, htf, long) {
  const q = score + (htf ? (htf.up === long ? 1 : -1) : 0);
  if (q >= 6) return { label: 'Çok güçlü sinyal', stars: '⭐⭐', q };
  if (q === 5) return { label: 'Güçlü sinyal', stars: '⭐', q };
  if (q === 4) return { label: 'Orta güçte sinyal', stars: '', q };
  return { label: 'Zayıf sinyal', stars: '', q };
}

// ---------------- BİÇİMLENDİRME ----------------
const nf = (n, d) => Number(n).toLocaleString('tr-TR', { minimumFractionDigits: d, maximumFractionDigits: d });
const f2 = n => nf(n, 2), f1 = n => nf(n, 1);
const fp = n => { const a = Math.abs(n); return nf(n, a >= 100 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : a >= 0.1 ? 5 : a >= 0.01 ? 6 : 8); };
const pct = (n, sign = true) => (sign && n > 0 ? '+' : '') + f2(n) + '%';
const hhmm = t => new Date(t).toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' });
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pair = sym => sym.replace(/USDT$/, '') + '/USDT';
const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m} dk` : `${Math.floor(m / 60)} sa ${m % 60} dk`; };

const dur3 = ms => { const t = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(t / 3600)} saat ${Math.floor(t % 3600 / 60)} dk ${t % 60} sn`; };
export function statsLines(stats) {
  if (!stats || stats.n < 1) return [];
  return [`🧿 Geçmiş ${stats.n} sinyalde${stats.n < 10 ? ' (az veri)' : ''}:`,
    `TP alamadan stop olanlar: ${stats.stops} işlem`,
    `TP1'e: %${Math.round(stats.tp1)} | TP2'ye: %${Math.round(stats.tp2)} | TP3'e: %${Math.round(stats.tp3)}`];
}
export function signalMessage(sig, sym, tf, htf, stats) {
  const long = sig.side === 'long', q = quality(sig.score, htf, long), L = [];
  L.push(`${long ? '🟢' : '🔴'} <b>${long ? 'LONG' : 'SHORT'}</b> · ${esc(pair(sym))} · ${TF_LABEL[tf]}`);
  L.push(`${q.stars ? q.stars + ' ' : ''}<b>${q.label}</b> (${sig.score}/5${htf ? (htf.up === long ? ' ✅' : ' ⚠️') : ''})`);
  L.push(`📍 Giriş aralığı: <b>$${fp(sig.zone.lo)} – $${fp(sig.zone.hi)}</b>`);
  L.push(`🛑 Stop: <b>$${fp(sig.stop)}</b> (-${f2(sig.stopPct)}%)`);
  sig.tps.forEach((tp, n) => L.push(`🎯 TP${n + 1}: <b>$${fp(tp)}</b> (+${f2(sig.tpPct[n])}%)`));
  const sl = statsLines(stats); if (sl.length) L.push('', ...sl);
  return L.join('\n');
}
const resText = r => r.status === 'open' ? `açık${r.stage ? ` · TP${r.stage}` : ''} (${pct(r.pct)})` : r.status === 'win' ? `TP3 ${pct(r.pct)}` : r.status === 'loss' ? `stop ${pct(r.pct)}` : r.status === 'partial' ? `TP${r.stage} sonrası stop ${pct(r.pct)}` : `süre doldu ${pct(r.pct)}`;
export function progressMessage(o, stage, ms) {
  const side = o.sig.side === 'long' ? 'LONG' : 'SHORT';
  return `${esc(pair(o.sym))} ${side}\n🎯${'⭐'.repeat(stage)} <b>TP${stage} geldi</b> · $${fp(o.sig.tps[stage - 1])} - ${dur3(ms)}\n➡️ ${stage === 1 ? 'Stop\'u girişe çek' : 'Stop\'u TP1\'e çek'}`;
}
export function finalMessage(o, r, ms) {
  const side = o.sig.side === 'long' ? 'LONG' : 'SHORT', route = `Giriş $${fp(o.sig.entry)} → çıkış $${fp(r.exit)}`;
  if (r.status === 'win') return `🏆⭐⭐⭐ <b>Tüm hedefler geldi</b>\n${esc(pair(o.sym))} ${side} - ${dur3(ms)}\n${route}\nNet sonuç: <b>${pct(r.pct)}</b>`;
  const head = r.status === 'loss' ? '❌ Stop oldu' : r.status === 'partial' ? `⛔ TP${r.stage} sonrası stop` : '⌛ Süre doldu';
  const route2 = r.status === 'partial' ? `Giriş $${fp(o.sig.entry)} → kalan kısım $${fp(r.exit)}'de kapandı (TP${r.stage} kârı alındı)` : route;
  return `${head} · ${esc(pair(o.sym))} ${side}\n${route2}\nNet sonuç: <b>${pct(r.pct)}</b> - ${dur3(ms)}`;
}

// ---------------- AĞ ----------------
const BASES = (E.BINANCE_BASES || 'https://data-api.binance.vision,https://api.binance.com,https://api1.binance.com').split(',').map(s => s.trim()).filter(Boolean);
let baseIdx = 0;
async function bget(path) {
  let err;
  for (let n = 0; n < BASES.length; n++) {
    const base = BASES[(baseIdx + n) % BASES.length];
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(10000), cache: 'no-store' });
      if (r.status === 400) throw Object.assign(new Error('HTTP 400'), { status: 400 });
      if (!r.ok) throw new Error(`${base} HTTP ${r.status}`);
      const j = await r.json(); baseIdx = (baseIdx + n) % BASES.length; return j;
    } catch (e) { if (e.status === 400) throw e; err = e; }
  }
  throw err;
}
async function klinesFor(sym, tf, limit) {
  const raw = await bget(`/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${limit}`);
  return raw.map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
}
function merge(arr, fresh, tfMs) {
  for (const k of fresh) {
    const last = arr[arr.length - 1];
    if (!last) { arr.push(k); continue; }
    if (k.t === last.t) arr[arr.length - 1] = k;
    else if (k.t > last.t) { if (k.t - last.t > tfMs) return false; arr.push(k); }
    else { const j = arr.findIndex(x => x.t === k.t); if (j >= 0) arr[j] = k; }
  }
  if (arr.length > 1100) arr.splice(0, arr.length - 1100);
  return true;
}
const books = new Map(); // "SEMBOL:tf" -> { cs, at }
async function sync(sym, tf, maxAge, fullLimit) {
  const key = `${sym}:${tf}`; let b = books.get(key);
  if (!b) { b = { cs: await klinesFor(sym, tf, fullLimit), at: Date.now() }; books.set(key, b); return b; }
  if (Date.now() - b.at < maxAge) return b;
  const fresh = await klinesFor(sym, tf, 10);
  if (!merge(b.cs, fresh, TF_MS[tf])) b.cs = await klinesFor(sym, tf, fullLimit);
  b.at = Date.now(); return b;
}

// Bir coinin bir zaman diliminde yön oyları (EMA, trend, VWAP, RSI)
const biasCache = new Map();
export async function getBias(sym, tf, maxAge = 60000) {
  const key = `${sym}:${tf}`, hit = biasCache.get(key);
  if (hit && Date.now() - hit.at < maxAge) return hit.v;
  const cs = await klinesFor(sym, tf, 300), ind = indicators(cs), i = lastClosedIdx(cs, tf);
  if (i < 30) throw new Error('veri yetersiz');
  const c = cs[i].c, e9 = ind.ema9[i], e21 = ind.ema21[i], e200 = ind.ema200[i], vw = ind.vwap[i], r = ind.rsi[i];
  const votes = [[e9 > e21, e9 < e21], [e200 != null && c > e200, e200 != null && c < e200], [c > vw, c < vw], [r > 50, r < 50]];
  const v = { tf, sym, up: e9 > e21, longV: votes.filter(x => x[0]).length, shortV: votes.filter(x => x[1]).length,
    rsi: r, ema: e9 > e21 ? '↑' : '↓', trend: e200 == null ? '—' : c > e200 ? '↑' : '↓', vwap: c > vw ? '↑' : '↓', price: cs[cs.length - 1].c };
  biasCache.set(key, { at: Date.now(), v });
  return v;
}
const biasWord = b => { const d = b.longV - b.shortV; return d >= 2 ? '🟢 LONG baskın' : d <= -2 ? '🔴 SHORT baskın' : d === 1 ? '🟢 hafif LONG' : d === -1 ? '🔴 hafif SHORT' : '⚪ dengede'; };

const TOKEN = E.TELEGRAM_TOKEN, CHAT = E.TELEGRAM_CHAT_ID ? String(E.TELEGRAM_CHAT_ID).trim() : '';
const TG = `${E.TELEGRAM_BASE || 'https://api.telegram.org'}/bot${TOKEN}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
async function tg(method, body, tries = 4) {
  for (let n = 1; n <= tries; n++) {
    try {
      const r = await fetch(`${TG}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) return j.result;
      if (r.status === 429 && j.parameters?.retry_after) { await sleep((j.parameters.retry_after + 1) * 1000); continue; }
      if (r.status >= 400 && r.status < 500 && r.status !== 429) { log(`Telegram ${method} reddedildi: ${j.description || r.status}`); return null; }
    } catch (e) { /* tekrar dene */ }
    await sleep(1000 * n);
  }
  log(`Telegram ${method} gönderilemedi`);
  return null;
}
let muted = false; // true: mesajlar yine gelir ama sessiz (bildirim sesi yok)
const say = (text, quiet = false, chat = CHAT) => chat ? tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, disable_notification: quiet }) : null;
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------------- DURUM ----------------
const estate = {};   // tf -> { procT, signals, ind, last, rejected }  (ana coin)
const open = [];     // sonucu beklenen sinyaller: { sym, tf, sig, stage }
const seen = new Set();
const alertedAt = new Map();
let updOffset = 0;

const htfOf = async (sym, tf) => { const h = HTF_MAP[tf]; if (!h) return null; try { return await getBias(sym, h); } catch (e) { return null; } };
const hasOpen = sym => open.some(o => o.sym === sym); // bir coinde aynı anda tek açık işlem

async function emit(sym, tf, sig, htf, stats) {
  log(`SİNYAL ${sym} ${tf} ${sig.side} güç ${sig.score}`);
  await say(signalMessage(sig, sym, tf, htf, stats), muted);
  open.push({ sym, tf, sig, stage: 0, sigT: sig.t + TF_MS[tf] });
}

// Ana coin: yeni kapanan mumlardaki sinyal adaylarını toplar (göndermez)
async function processTf(tf) {
  const sym = CFG.symbol, b = await sync(sym, tf, 0, 1000), cs = b.cs, out = [];
  const last = lastClosedIdx(cs, tf); if (last < 0) return out;
  const st = estate[tf] || (estate[tf] = { procT: 0, signals: [] });
  const lastT = cs[last].t;
  if (lastT <= st.procT) return out; // yeni kapanan mum yok
  const prevT = st.procT;
  Object.assign(st, analyze(cs, tf, CFG));
  st.procT = lastT;
  for (const s of st.signals) {
    const key = `${sym}:${tf}:${s.t}:${s.side}`;
    if (s.t <= prevT || seen.has(key)) continue;
    seen.add(key);
    const prevAlert = alertedAt.get(`${tf}:${s.side}`);
    if (prevAlert && s.t - prevAlert < cdBars(tf, CFG) * TF_MS[tf]) continue; // pencere kaymasından doğan tekrarı engelle
    out.push({ tf, s });
  }
  return out;
}
// Aynı anda birden fazla zaman diliminde sinyal çıkarsa en kaliteli olanı gönderir; açık işlem varsa hiçbirini göndermez
async function emitBest(cands) {
  if (!cands.length) return;
  if (hasOpen(CFG.symbol)) { log(`Açık işlem var, ${cands.length} yeni sinyal atlandı`); return; }
  let best = null;
  for (const c of cands) {
    c.htf = await htfOf(CFG.symbol, c.tf); c.q = quality(c.s.score, c.htf, c.s.side === 'long').q;
    if (!best || c.q > best.q || (c.q === best.q && TF_MS[c.tf] > TF_MS[best.tf])) best = c;
  }
  alertedAt.set(`${best.tf}:${best.s.side}`, best.s.t);
  await emit(CFG.symbol, best.tf, best.s, best.htf, historyStats(estate[best.tf]?.signals || [], best.s.t));
}

// Açık sinyallerin TP / stop takibi (oluşmakta olan mum dahil)
async function trackOpen() {
  for (let k = open.length - 1; k >= 0; k--) {
    const o = open[k];
    let b;
    try { b = await sync(o.sym, o.tf, o.sym === CFG.symbol ? 2000 : 15000, 400); } catch (e) { continue; }
    const cs = b.cs, idx = cs.findIndex(x => x.t === o.sig.t);
    if (idx < 0) { open.splice(k, 1); continue; }
    const sig = { ...o.sig, i: idx }, closed = lastClosedIdx(cs, o.tf), hold = MAX_HOLD[o.tf] || 24;
    const r = simulate(cs, sig, cs.length - 1, closed, hold, CFG), ms = Date.now() - o.sigT;
    if (r.status !== 'open') {
      open.splice(k, 1);
      log(`SONUÇ ${o.sym} ${o.tf} ${r.status} TP${r.stage}`);
      await say(finalMessage(o, r, ms), r.status === 'timeout' || muted);
    } else if (r.stage > o.stage) {
      for (let st = o.stage + 1; st <= r.stage; st++) await say(progressMessage(o, st, ms), muted);
      o.stage = r.stage;
    }
  }
}

// ---------------- BİNANCE TARAMASI ----------------
const STABLE = new Set(['USDC', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'USDP', 'USDD', 'USD1', 'USDE', 'BFUSD', 'XUSD', 'AEUR', 'EURI', 'EUR', 'TRY', 'GBP', 'USDS', 'PYUSD', 'RLUSD']);
async function scanSymbols() {
  if (SCAN.symbols.length && Date.now() - SCAN.symAt < 3600e3) return SCAN.symbols;
  const all = await bget('/api/v3/ticker/24hr');
  SCAN.symbols = all.filter(t => /USDT$/.test(t.symbol) && !STABLE.has(t.symbol.slice(0, -4)) && Number(t.lastPrice) > 0 && Number(t.count) > 0)
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume)).slice(0, SCAN.top + 1).map(t => t.symbol).filter(s => s !== CFG.symbol).slice(0, SCAN.top);
  SCAN.symAt = Date.now();
  return SCAN.symbols;
}
async function scanRound(tf, boundary) {
  const sp = SCAN_PRESETS[SCAN.preset], cfgS = { ...CFG, minScore: sp.minScore };
  const syms = await scanSymbols(), found = []; let errs = 0;
  await pool(syms, 6, async sym => {
    try {
      const cs = await klinesFor(sym, tf, 400);
      const last = lastClosedIdx(cs, tf); if (cs.length < 250 || last < 205) return;
      const s = detect(cs, indicators(cs, cfgS), last, cfgS);
      if (!s || s.rejected) return;
      const lk = `${sym}:${tf}:${s.side}`, prev = SCAN.last.get(lk);
      if (prev && boundary - prev < cdBars(tf, { cd: 3 }) * TF_MS[tf]) return;
      found.push({ sym, s, cs });
    } catch (e) { errs++; }
  });
  found.sort((a, b) => b.s.score - a.s.score);
  const ranked = [];
  for (const f of found.slice(0, 10)) {
    const htf = await htfOf(f.sym, tf), q = quality(f.s.score, htf, f.s.side === 'long');
    if (sp.needHtf && !(htf && htf.up === (f.s.side === 'long'))) continue;
    ranked.push({ ...f, htf, q: q.q });
  }
  ranked.sort((a, b) => b.q - a.q || b.s.score - a.s.score);
  log(`TARAMA ${tf}: ${syms.length} coin, ${found.length} aday${errs ? `, ${errs} hata` : ''}`);
  let sent = 0;
  for (const f of ranked) {
    if (sent >= sp.perRound) break;
    if (hasOpen(f.sym)) continue; // bu coinde zaten açık işlem var
    sent++;
    SCAN.last.set(`${f.sym}:${tf}:${f.s.side}`, boundary);
    SCAN.log.push({ t: Date.now(), sym: f.sym, tf, side: f.s.side });
    books.set(`${f.sym}:${tf}`, { cs: f.cs, at: Date.now() });
    const stats = historyStats(analyze(f.cs, tf, cfgS).signals, f.s.t);
    await emit(f.sym, tf, f.s, f.htf, stats);
  }
}

async function scanTick() {
  if (!SCAN.on) return;
  for (const tf of SCAN.tfs) {
    const boundary = Math.floor(Date.now() / TF_MS[tf]) * TF_MS[tf];
    if (SCAN.done[tf] === undefined) { SCAN.done[tf] = boundary; continue; } // başlangıçta eski mumu tarama
    if (Date.now() >= boundary + 4000 && SCAN.done[tf] !== boundary) { SCAN.done[tf] = boundary; await scanRound(tf, boundary); }
  }
}

// ---------------- KOMUTLAR ----------------
const normSym = a => { if (!a) return CFG.symbol; const s = a.toUpperCase().replace(/[^A-Z0-9]/g, ''); return s.endsWith('USDT') ? s : s + 'USDT'; };
const allSignals = () => CFG.tfs.flatMap(tf => (estate[tf]?.signals || []).map(s => ({ ...s, tf, closeT: s.t + TF_MS[tf] }))).sort((a, b) => a.closeT - b.closeT);
const settingsText = () => `⚙️ <b>Ayarlar</b>\nETH sinyal sıklığı: <b>${PRESETS[CFG.preset]?.label || 'özel'}</b> (min güç ${CFG.minScore}/5)\nTarama: <b>${SCAN.on ? 'açık · ' + SCAN_PRESETS[SCAN.preset].label : 'kapalı'}</b> · ${SCAN.top} coin · ${SCAN.tfs.map(t => TF_LABEL[t]).join(', ')}\nKomisyon: %${f2(CFG.feePct)} · Bildirim sesi: ${muted ? 'kapalı' : 'açık'}\nKontrol: her ${CFG.pollMs / 1000} sn`;

async function statusText(sym) {
  const [b15, b1h] = await Promise.all([getBias(sym, '15m', 20000), getBias(sym, '1h', 20000)]);
  const d = (b15.longV - b15.shortV) + (b1h.longV - b1h.shortV);
  const overall = d >= 3 ? '🟢 <b>LONG baskın</b>' : d <= -3 ? '🔴 <b>SHORT baskın</b>' : d > 0 ? '🟢 hafif LONG yönlü' : d < 0 ? '🔴 hafif SHORT yönlü' : '⚪ <b>Dengede / kararsız</b>';
  const line = (label, b) => `${label}: ${biasWord(b)}\n   EMA ${b.ema} · Trend ${b.trend} · VWAP ${b.vwap} · RSI ${f1(b.rsi)}`;
  const L = [`📡 <b>${esc(pair(sym))}</b> · $${fp(b15.price)}`, '', line('15 dk', b15), line('1 saat', b1h), '', `➡️ Genel: ${overall}`];
  if (sym === CFG.symbol) {
    const s = allSignals().slice(-1)[0];
    if (s) L.push('', `Son sinyal: ${s.side === 'long' ? 'LONG' : 'SHORT'} · ${TF_LABEL[s.tf]} · ${hhmm(s.closeT)} · ${resText(s.result)}`);
    L.push(`Takipteki açık işlem: ${open.length}${open.length ? ' (/islemler)' : ''}`);
  }
  return L.join('\n');
}
function lastText() {
  const L = allSignals().slice(-5).reverse();
  let t = L.length ? '🕘 <b>Son sinyaller</b>\n' + L.map(s => `${s.side === 'long' ? '🟢' : '🔴'} ${hhmm(s.closeT)} · ${TF_LABEL[s.tf]} · ${s.side === 'long' ? 'LONG' : 'SHORT'} ${s.score}/5 · $${fp(s.entry)} → ${resText(s.result)}`).join('\n') : 'Henüz ETH sinyali yok.';
  const sc = SCAN.log.slice(-3).reverse();
  if (sc.length) t += '\n\n🔎 <b>Son tarama sinyalleri</b>\n' + sc.map(s => `${s.side === 'long' ? '🟢' : '🔴'} ${hhmm(s.t)} · ${pair(s.sym)} · ${TF_LABEL[s.tf]} · ${s.side === 'long' ? 'LONG' : 'SHORT'}`).join('\n');
  return t;
}
function summaryText() {
  const today = dayOf(Date.now(), CFG), L = allSignals().filter(s => dayOf(s.closeT, CFG) === today);
  const sc = SCAN.log.filter(s => dayOf(s.t, CFG) === today).length;
  if (!L.length) return `📅 Bugün henüz ETH sinyali yok.${sc ? `\n🔎 Tarama sinyali: ${sc}` : ''}`;
  const done = L.filter(s => s.result.status !== 'open');
  const t = done.reduce((a, s) => a + s.result.pct, 0);
  return `📅 <b>Bugünün özeti</b> (ETH, gece yarısından beri)\nSinyal: ${L.length} (${L.length - done.length} açık)\nTP1'e ulaşan: ${done.filter(s => s.result.stage >= 1).length} · TP3'e ulaşan: ${done.filter(s => s.result.stage >= 3).length} · Stop (zararla): ${done.filter(s => s.result.status === 'loss').length}\nSonuçlananların toplam net sonucu: <b>${pct(t)}</b> (komisyon dahil)${sc ? `\n🔎 Tarama sinyali: ${sc}` : ''}`;
}
const HELP = `Komutlar (dokunarak kullan):
/durum — 15 dk ve 1 saatlik yön (long/short baskın)
/islemler — açık işlemler, giriş, anlık fiyat ve kâr/zarar
/son — son sinyaller
/ozet — bugünün özeti
/fiyat — ETH fiyatı

Sıklık (ETH): /sik_cok  /sik_normal  /sik_az
Tarama: /tara_ac  /tara_kapat  /tara_az  /tara_normal  /tara_cok  /tara_liste
Sinyal gücü: /guc_1  /guc_2  /guc_3  /guc_4  /guc_5
Komisyon: /komisyon_spot (%0,2)  /komisyon_vadeli (%0,08)
Başka coin: /durum_btc  /durum_sol  /fiyat_btc (ya da /durum_xrp gibi kendin yaz)
Ses: /sessiz  /sesli
Ayarlar: /ayar

Net sonuçlar komisyon dahildir. Ayarlar bot yenilenince (yaklaşık 6 saatte bir) varsayılana döner.`;
const MENU = [['durum', '15 dk ve 1 saatlik yön (long/short)'], ['islemler', 'Açık işlemler ve anlık kâr/zarar'], ['son', 'Son sinyaller'], ['ozet', 'Bugünün özeti'], ['fiyat', 'Anlık fiyat'],
  ['sik_cok', 'ETH: çok sık sinyal'], ['sik_normal', 'ETH: normal sıklık'], ['sik_az', 'ETH: seçici'], ['tara_ac', 'Binance taramasını aç'], ['tara_kapat', 'Binance taramasını kapat'],
  ['tara_liste', 'Taranan coinler'], ['ayar', 'Ayarlar'], ['yardim', 'Komut listesi']];

function resetSignals() { // ayar değişince eski sinyaller için bildirim gelmesin
  for (const tf of CFG.tfs) { const b = books.get(`${CFG.symbol}:${tf}`); if (!b) continue; const st = estate[tf] || (estate[tf] = { procT: 0 }); Object.assign(st, analyze(b.cs, tf, CFG)); for (const s of st.signals) seen.add(`${CFG.symbol}:${tf}:${s.t}:${s.side}`); }
}
async function openTradesText() {
  if (!open.length) return '📋 Şu an açık işlem yok.';
  const L = [`📋 <b>Açık işlemler</b> (${open.length})`]; let n = 0;
  for (const o of open.slice().sort((a, b) => a.sigT - b.sigT)) {
    let b; try { b = await sync(o.sym, o.tf, 5000, 400); } catch (e) { b = books.get(`${o.sym}:${o.tf}`); }
    if (!b) continue;
    const dir = o.sig.side === 'long' ? 1 : -1, cur = b.cs[b.cs.length - 1].c, p = (cur - o.sig.entry) / o.sig.entry * 100 * dir;
    const stopNow = o.stage === 0 ? o.sig.stop : o.stage === 1 ? o.sig.entry : o.sig.tps[0];
    const stat = o.stage === 0 ? 'TP bekleniyor' : o.stage === 1 ? 'TP1 ✅' : 'TP1 ✅ TP2 ✅';
    L.push('', `${++n}) ${dir === 1 ? '🟢 LONG' : '🔴 SHORT'} · ${esc(pair(o.sym))} · ${TF_LABEL[o.tf]}`,
      `Giriş $${fp(o.sig.entry)} → Anlık $${fp(cur)}`,
      `${p >= 0 ? '📈' : '📉'} <b>${pct(p)}</b> · ${stat}`,
      `Stop $${fp(stopNow)} · Sıradaki hedef: TP${o.stage + 1} $${fp(o.sig.tps[o.stage])}`,
      `⏱ ${dur3(Date.now() - o.sigT)} önce`);
  }
  L.push('', 'Kâr/zarar komisyon hariç, tüm pozisyon tutuluyormuş gibi hesaplanır.');
  return L.join('\n');
}
const PRESET_WORDS = { cok: 'cok', normal: 'normal', az: 'az', secici: 'az' };
async function runCommand(cmd, args) {
  const a1 = args[0];
  try {
    if (cmd === '/durum' || cmd === '/status') return say(await statusText(normSym(a1)));
    if (cmd === '/fiyat') { const sym = normSym(a1), cs = await klinesFor(sym, '1m', 2); return say(`${esc(pair(sym))}: <b>$${fp(cs[cs.length - 1].c)}</b>`); }
  } catch (e) { return say(e.status === 400 ? 'Bu coin Binance\'te bulunamadı. Örnek: /durum_btc' : 'Veri şu an alınamadı, biraz sonra tekrar dene.'); }
  if (cmd === '/islemler' || cmd === '/islem') return say(await openTradesText());
  if (cmd === '/son') return say(lastText());
  if (cmd === '/ozet') return say(summaryText());
  if (cmd === '/ayar') return say(settingsText());
  if (cmd === '/sessiz') { muted = true; return say('🔕 Sessiz mod açık: mesajlar gelmeye devam eder ama bildirim sesi çıkarmaz.\nGeri açmak için: /sesli', true); }
  if (cmd === '/sesli') { muted = false; return say('🔔 Bildirim sesi açık.'); }
  if (cmd === '/sik') {
    const k = PRESET_WORDS[a1];
    if (!k) return say(`Şu an: <b>${PRESETS[CFG.preset]?.label || 'özel'}</b> (min güç ${CFG.minScore}/5)\n/sik_cok — en sık (zayıf sinyaller de gelir)\n/sik_normal\n/sik_az — seçici (daha az ama güçlü)`);
    applyPreset(k); resetSignals();
    return say(`✅ ETH sinyal sıklığı: <b>${PRESETS[k].label}</b> (min güç ${PRESETS[k].minScore}/5). Sonraki sinyallerden itibaren geçerli.`);
  }
  if (cmd === '/guc') {
    const n = Number(a1);
    if (!Number.isInteger(n) || n < 1 || n > 5) return say(`Şu anki en düşük güç: ${CFG.minScore}/5.\n/guc_1  /guc_2  /guc_3  /guc_4  /guc_5`);
    CFG.minScore = n; resetSignals(); return say(`✅ En düşük sinyal gücü ${n}/5 yapıldı.`);
  }
  if (cmd === '/komisyon') {
    const n = a1 === 'spot' ? 0.2 : a1 === 'vadeli' ? 0.08 : args.length ? Number(args.join('.').replace(',', '.')) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > 2) return say(`Şu anki komisyon: %${f2(CFG.feePct)} (gidiş-dönüş).\n/komisyon_spot (%0,2)\n/komisyon_vadeli (%0,08)`);
    CFG.feePct = n; resetSignals(); return say(`✅ Komisyon %${f2(n)} olarak ayarlandı. Düşük komisyonda küçük hedefli (özellikle 1 dk) sinyaller de geçer.`);
  }
  if (cmd === '/tara') {
    if (a1 === 'ac') { SCAN.on = true; return say('🔎 Tarama açıldı.'); }
    if (a1 === 'kapat') { SCAN.on = false; return say('🔎 Tarama kapatıldı.'); }
    const k = PRESET_WORDS[a1];
    if (k) { SCAN.preset = k; SCAN.on = true; return say(`🔎 Tarama sıklığı: <b>${SCAN_PRESETS[k].label}</b> (her turda en çok ${SCAN_PRESETS[k].perRound} sinyal).`); }
    if (a1 === 'liste') { try { const l = await scanSymbols(); return say(`🔎 Taranan ${l.length} coin (24s hacme göre):\n${l.map(s => s.replace(/USDT$/, '')).join(', ')}`); } catch (e) { return say('Liste şu an alınamadı.'); } }
    return say(`${settingsText()}\n\n/tara_ac  /tara_kapat\n/tara_cok  /tara_normal  /tara_az\n/tara_liste`);
  }
  return say(HELP);
}
const asc = t => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');

async function handleUpdates(firstRun) {
  const res = await tg('getUpdates', { offset: updOffset, timeout: 0, allowed_updates: ['message'] }, 1);
  if (!Array.isArray(res)) return;
  for (const u of res) {
    updOffset = u.update_id + 1;
    if (firstRun && CHAT) continue; // eski mesajları yok say
    const m = u.message; if (!m || !m.chat) continue;
    const chat = String(m.chat.id);
    if (chat !== CHAT) { await say(`Chat ID'n: <code>${chat}</code>\nBunu TELEGRAM_CHAT_ID olarak ayarla.`, false, chat); continue; }
    const toks = asc((m.text || '').trim()).replace(/@\w+/, '').split(/[\s_]+/).filter(Boolean); // boşluk ve _ ikisi de ayırıcı
    try { await runCommand(toks[0] || '', toks.slice(1)); } catch (e) { log(`Komut hatası: ${e.message}`); }
  }
}

// ---------------- ANA DÖNGÜ ----------------
export async function main() {
  if (!TOKEN) { console.error('TELEGRAM_TOKEN tanımlı değil.'); process.exit(1); }
  for (const tf of [...CFG.tfs, ...SCAN.tfs]) if (!TF_MS[tf]) { console.error(`Desteklenmeyen zaman dilimi: ${tf}`); process.exit(1); }
  const start = Date.now();
  log(`Grc başlıyor · ${CFG.symbol} ${CFG.tfs.join(',')} · her ${CFG.pollMs / 1000} sn · sıklık ${CFG.preset} · tarama ${SCAN.on ? SCAN.preset + ' ' + SCAN.tfs.join(',') : 'kapalı'}`);
  await handleUpdates(true);
  if (!CHAT) log('TELEGRAM_CHAT_ID yok: kurulum modu (bota mesaj yazınca Chat ID\'ni yanıtlar, sinyal göndermez).');
  const restore = []; // başlangıçta açık görünen eski sinyaller
  for (const tf of CFG.tfs) {
    const b = await sync(CFG.symbol, tf, 0, 1000), st = estate[tf] = { procT: 0, signals: [] };
    Object.assign(st, analyze(b.cs, tf, CFG));
    st.procT = st.last >= 0 ? b.cs[st.last].t : 0;
    for (const s of st.signals) { seen.add(`${CFG.symbol}:${tf}:${s.t}:${s.side}`); if (s.result.status === 'open') restore.push({ sym: CFG.symbol, tf, sig: s, stage: s.result.stage, sigT: s.t + TF_MS[tf] }); }
    log(`${tf}: ${b.cs.length} mum, geçmiş sinyal ${st.signals.length}, elenen ${st.rejected}`);
  }
  if (restore.length) { restore.sort((a, b) => b.sigT - a.sigT); open.push(restore[0]); } // bir coinde tek açık işlem: en yenisini takip et
  await tg('setMyCommands', { commands: MENU.map(([command, description]) => ({ command, description })) }, 1);
  await say(`Grc çalışıyor ✅ · ${CFG.symbol.replace('USDT', '')} ${CFG.tfs.map(t => TF_LABEL[t]).join(', ')} · sıklık: ${PRESETS[CFG.preset].label}${SCAN.on ? ` · tarama: ${SCAN_PRESETS[SCAN.preset].label}` : ''}\nKomutlar: /yardim`, true);

  let fails = 0, warned = false;
  while (!CFG.maxRunMs || Date.now() - start < CFG.maxRunMs) {
    const t0 = Date.now();
    try {
      const cands = [];
      for (const tf of CFG.tfs) cands.push(...await processTf(tf));
      await trackOpen();      // önce kapanan işlemler
      await emitBest(cands);  // sonra yeni sinyal (açık işlem yoksa)
      await scanTick();
      await handleUpdates(false);
      if (warned) { await say('Veri bağlantısı geri geldi ✅', true); warned = false; }
      fails = 0;
    } catch (e) {
      fails++; if (fails % 12 === 1) log(`Hata: ${e.message}`);
      if (fails === 60 && !warned) { warned = true; await say('⚠️ Grc 5 dakikadır Binance verisine ulaşamıyor.'); }
      try { await handleUpdates(false); } catch (e2) { /* yok say */ }
    }
    await sleep(Math.max(500, CFG.pollMs - (Date.now() - t0)));
  }
  log('Süre doldu, çıkılıyor.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
