// Grc — ETH/USDT scalp sinyal botu (Telegram)
// Çalıştırma: node grc.mjs   (Node 18+; paket kurulumu gerekmez)
// Gerekli ortam değişkenleri: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID
import { pathToFileURL } from 'node:url';

const E = process.env;
const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? n : d; };

export const CFG = {
  symbol: E.SYMBOL || 'ETHUSDT',
  tfs: (E.TIMEFRAMES || '1m,5m,15m').split(',').map(s => s.trim()).filter(Boolean),
  pollMs: Math.max(1, num(E.POLL_SECONDS, 5)) * 1000,   // kaç saniyede bir kontrol
  maxRunMs: num(E.MAX_RUN_MINUTES, 0) * 60000,          // 0 = süresiz
  minScore: num(E.MIN_SCORE, 3),                        // en düşük sinyal gücü (1-5)
  stopAtr: num(E.STOP_ATR, 1.5),
  targetAtr: num(E.TARGET_ATR, 2),
  feePct: num(E.FEE_PCT, 0.2),                          // gidiş-dönüş komisyon %
  minRoom: num(E.MIN_TARGET_FEE_RATIO, 1.5),            // hedef en az komisyonun kaç katı olmalı
  cooldown: num(E.COOLDOWN_BARS, 3),                    // aynı yönde iki sinyal arası en az mum
  tzHours: num(E.TZ_OFFSET_HOURS, 3),                   // VWAP günlük sıfırlama saati dilimi
};
const TF_MS = { '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3 };
const MAX_HOLD = { '1m': 30, '3m': 30, '5m': 24, '15m': 16, '30m': 12, '1h': 8 };
const TF_LABEL = { '1m': '1 dk', '3m': '3 dk', '5m': '5 dk', '15m': '15 dk', '30m': '30 dk', '1h': '1 saat' };
const SETTLE_MS = 1000; // mum kapandıktan sonra verinin oturması için beklenen süre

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

// ---------------- SİNYAL MOTORU ----------------
export const lastClosedIdx = (cs, tf, now = Date.now()) => {
  let i = cs.length - 1;
  while (i >= 0 && cs[i].t + TF_MS[tf] + SETTLE_MS > now) i--;
  return i;
};

// Tetik (en az biri şart): EMA 9/21 kesişimi, fiyatın VWAP'ı kesmesi, RSI'ın aşırı bölgeden dönmesi
// Güç (0-5): EMA yönü, EMA200 trendi, VWAP tarafı, RSI bölgesi, hacim patlaması — her biri 1 puan
export function detect(cs, ind, i, cfg = CFG) {
  const c = cs[i].c, p = cs[i - 1].c;
  const e9 = ind.ema9[i], e21 = ind.ema21[i], pe9 = ind.ema9[i - 1], pe21 = ind.ema21[i - 1];
  const vw = ind.vwap[i], pvw = ind.vwap[i - 1], r = ind.rsi[i], pr = ind.rsi[i - 1], a = ind.atr[i], e200 = ind.ema200[i], vs = ind.volSma[i];
  if ([e9, e21, pe9, pe21, vw, pvw, r, pr, a].some(x => x == null)) return null;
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
  const dir = best.side === 'long' ? 1 : -1, entry = c;
  const sig = { i, t: cs[i].t, side: best.side, score: best.score, triggers: best.triggers, checks: best.checks, entry, atr: a,
    stop: entry - dir * cfg.stopAtr * a, target: entry + dir * cfg.targetAtr * a };
  sig.targetPct = Math.abs(sig.target - entry) / entry * 100;
  sig.stopPct = Math.abs(sig.stop - entry) / entry * 100;
  if (sig.targetPct < cfg.feePct * cfg.minRoom) return { rejected: true }; // komisyonu çıkarınca anlamsız
  return sig;
}

export function backtest(cs, sig, last, hold, cfg = CFG) {
  const isLong = sig.side === 'long';
  let status = 'open', exit = null, bars = 0;
  for (let j = sig.i + 1; j <= last && j <= sig.i + hold; j++) {
    const k = cs[j]; bars = j - sig.i;
    if (isLong) { if (k.l <= sig.stop) { status = 'loss'; exit = sig.stop; break; } if (k.h >= sig.target) { status = 'win'; exit = sig.target; break; } }
    else { if (k.h >= sig.stop) { status = 'loss'; exit = sig.stop; break; } if (k.l <= sig.target) { status = 'win'; exit = sig.target; break; } }
  }
  if (status === 'open') {
    if (sig.i + hold <= last) { status = 'timeout'; exit = cs[sig.i + hold].c; bars = hold; }
    else exit = last > sig.i ? cs[last].c : sig.entry;
  }
  const raw = (exit - sig.entry) / sig.entry * 100 * (isLong ? 1 : -1);
  return { status, exit, bars, pct: status === 'open' ? raw : raw - cfg.feePct };
}

export function analyze(cs, tf, cfg = CFG, now = Date.now()) {
  const ind = indicators(cs, cfg), last = lastClosedIdx(cs, tf, now), hold = MAX_HOLD[tf] || 24;
  const signals = []; const lastAt = { long: -1e9, short: -1e9 }; let rejected = 0;
  for (let i = 22; i <= last; i++) {
    const s = detect(cs, ind, i, cfg);
    if (!s) continue;
    if (s.rejected) { rejected++; continue; }
    if (i - lastAt[s.side] <= cfg.cooldown) continue;
    lastAt[s.side] = i;
    s.result = backtest(cs, s, last, hold, cfg);
    signals.push(s);
  }
  return { ind, signals, last, rejected };
}

// Geçmiş istatistik: aynı zaman dilimi ve aynı yöndeki (yeterli yoksa tüm) sonuçlanmış sinyaller
export function historyStats(signals, side, beforeIdx) {
  const done = signals.filter(s => s.i < beforeIdx && s.result.status !== 'open');
  const pick = done.filter(s => s.side === side);
  const set = pick.length >= 15 ? pick : done;
  if (!set.length) return null;
  const n = set.length, profit = set.filter(s => s.result.pct > 0).length;
  const hit = set.filter(s => s.result.status === 'win').length;
  const avg = set.reduce((a, s) => a + s.result.pct, 0) / n;
  const avgBars = set.reduce((a, s) => a + s.result.bars, 0) / n;
  return { n, profitRate: profit / n * 100, hitRate: hit / n * 100, avg, avgBars, sameSide: set === pick };
}

// ---------------- BİÇİMLENDİRME ----------------
const f2 = n => Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const f1 = n => Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct = (n, sign = true) => (sign && n > 0 ? '+' : '') + f2(n) + '%';
const hhmm = t => new Date(t).toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' });
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m} dk` : `${Math.floor(m / 60)} sa ${m % 60} dk`; };

export function signalMessage(sig, tf, stats, htf, cfg = CFG) {
  const long = sig.side === 'long';
  const L = [];
  L.push(`${long ? '🟢' : '🔴'} <b>Grc · ${long ? 'AL (LONG)' : 'SAT (SHORT)'}</b> · ETH/USDT · ${TF_LABEL[tf]}`);
  L.push(`Güç: ${'●'.repeat(sig.score)}${'○'.repeat(5 - sig.score)} ${sig.score}/5 · Tetik: ${esc(sig.triggers.join(' + '))}`);
  L.push('');
  L.push(`Giriş: <b>$${f2(sig.entry)}</b>`);
  L.push(`🎯 Hedef: <b>$${f2(sig.target)}</b> (${long ? '+' : '-'}${f2(sig.targetPct)}%) · komisyon sonrası net ${pct(sig.targetPct - cfg.feePct)}`);
  L.push(`🛑 Stop: <b>$${f2(sig.stop)}</b> (${long ? '-' : '+'}${f2(sig.stopPct)}%) · komisyon sonrası net ${pct(-(sig.stopPct + cfg.feePct))}`);
  L.push(`⚖️ Risk/Ödül: ${f1(sig.targetPct / sig.stopPct)} · ATR: $${f2(sig.atr)}`);
  if (htf) L.push(`🧭 ${TF_LABEL[htf.tf]} eğilimi: ${htf.up ? 'yukarı' : 'aşağı'} ${htf.up === long ? '✅ uyumlu' : '⚠️ ters yönde'}`);
  if (stats) {
    L.push('');
    L.push(`📊 <b>Tahmini beklenti</b> (geçmiş ${stats.n} ${stats.sameSide ? (long ? 'AL' : 'SAT') + ' ' : ''}sinyal, ${TF_LABEL[tf]}):`);
    L.push(`• Net kârlı kapanan: %${Math.round(stats.profitRate)} · hedefe ulaşan: %${Math.round(stats.hitRate)}`);
    L.push(`• Ortalama net sonuç: ${pct(stats.avg)} · ortalama süre: ~${Math.round(stats.avgBars)} mum (~${dur(stats.avgBars * TF_MS[tf])})`);
    L.push(`<i>Bu bir tahmin değil, aynı kuralların son dönemdeki sonucudur; garanti vermez.</i>`);
  }
  L.push('');
  L.push(`⏳ En geç ${MAX_HOLD[tf] || 24} mum (~${dur((MAX_HOLD[tf] || 24) * TF_MS[tf])}) içinde sonuçlanmazsa süre dolar.`);
  return L.join('\n');
}
export function resultMessage(o, cfg = CFG) {
  const long = o.sig.side === 'long', s = o.status;
  const head = s === 'win' ? '✅ Hedefe ulaştı' : s === 'loss' ? '❌ Stop oldu' : '⌛ Süre doldu';
  return `${head} · Grc ${long ? 'AL' : 'SAT'} · ${TF_LABEL[o.tf]}\nGiriş $${f2(o.sig.entry)} → çıkış $${f2(o.exit)}\nNet sonuç: <b>${pct(o.pct)}</b> (komisyon dahil) · ${o.bars} mumda (~${dur(o.bars * TF_MS[o.tf])})`;
}

// ---------------- AĞ ----------------
const BASES = (E.BINANCE_BASES || 'https://data-api.binance.vision,https://api.binance.com,https://api1.binance.com').split(',').map(s => s.trim()).filter(Boolean);
let baseIdx = 0;
async function klines(tf, limit) {
  let err;
  for (let n = 0; n < BASES.length; n++) {
    const base = BASES[(baseIdx + n) % BASES.length];
    try {
      const r = await fetch(`${base}/api/v3/klines?symbol=${CFG.symbol}&interval=${tf}&limit=${limit}`, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
      if (!r.ok) throw new Error(`${base} HTTP ${r.status}`);
      const raw = await r.json();
      baseIdx = (baseIdx + n) % BASES.length;
      return raw.map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    } catch (e) { err = e; }
  }
  throw err;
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

const TOKEN = E.TELEGRAM_TOKEN, CHAT = E.TELEGRAM_CHAT_ID ? String(E.TELEGRAM_CHAT_ID).trim() : '';
const TG = `${E.TELEGRAM_BASE || 'https://api.telegram.org'}/bot${TOKEN}`;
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
const say = (text, quiet = false, chat = CHAT) => chat ? tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, disable_notification: quiet }) : null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = m => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

// ---------------- DURUM ----------------
const state = {};    // tf -> { cs, last, ind, signals, rejected, up }
const open = [];     // sonucu beklenen sinyaller
const seen = new Set();
let updOffset = 0;
let muted = false; // true: mesajlar yine gelir ama sessiz (bildirim sesi yok)

async function refresh(tf, full) {
  const st = state[tf] || (state[tf] = { cs: [], last: -1 });
  if (full || !merge(st.cs, await klines(tf, 10), TF_MS[tf])) st.cs = await klines(tf, 1000);
}
function recompute(tf) {
  const st = state[tf], a = analyze(st.cs, tf);
  Object.assign(st, a);
  st.up = a.last >= 0 && a.ind.ema9[a.last] != null ? a.ind.ema9[a.last] > a.ind.ema21[a.last] : null;
}
const htfOf = tf => { const i = CFG.tfs.indexOf(tf); const n = CFG.tfs[i + 1]; return n && state[n] && state[n].up != null ? { tf: n, up: state[n].up } : null; };

async function processTf(tf) {
  const st = state[tf];
  const prevLast = st.last;
  await refresh(tf, false);
  const newLast = lastClosedIdx(st.cs, tf);
  if (newLast > prevLast || st.cs.length !== st.n) { // yeni kapanan mum
    recompute(tf); st.n = st.cs.length;
    for (const s of st.signals) {
      const key = `${tf}:${s.t}:${s.side}`;
      if (s.i <= prevLast || seen.has(key)) continue;
      seen.add(key);
      log(`SİNYAL ${tf} ${s.side} güç ${s.score} @ ${f2(s.entry)}`);
      await say(signalMessage(s, tf, historyStats(st.signals, s.side, s.i), htfOf(tf)), muted);
      open.push({ tf, sig: s });
    }
  }
  // Açık sinyallerin sonucu (oluşmakta olan mum dahil)
  for (let k = open.length - 1; k >= 0; k--) {
    const o = open[k]; if (o.tf !== tf) continue;
    const cs = st.cs, idx = cs.findIndex(x => x.t === o.sig.t);
    if (idx < 0) { open.splice(k, 1); continue; }
    const closedLast = lastClosedIdx(cs, tf), hold = MAX_HOLD[tf] || 24, isLong = o.sig.side === 'long';
    let status = null, exit = null, bars = 0;
    for (let j = idx + 1; j < cs.length; j++) {
      const c = cs[j]; bars = j - idx;
      const hitStop = isLong ? c.l <= o.sig.stop : c.h >= o.sig.stop, hitTgt = isLong ? c.h >= o.sig.target : c.l <= o.sig.target;
      if (hitStop) { status = 'loss'; exit = o.sig.stop; break; }
      if (hitTgt) { status = 'win'; exit = o.sig.target; break; }
      if (j <= closedLast && j - idx >= hold) { status = 'timeout'; exit = c.c; break; }
    }
    if (status) {
      const raw = (exit - o.sig.entry) / o.sig.entry * 100 * (isLong ? 1 : -1);
      open.splice(k, 1);
      log(`SONUÇ ${tf} ${status}`);
      await say(resultMessage({ tf, sig: o.sig, status, exit, bars, pct: raw - CFG.feePct }), status === 'timeout' || muted);
    }
  }
}

function statusText() {
  const L = ['📡 <b>Grc durumu</b> · ETH/USDT'];
  for (const tf of CFG.tfs) {
    const st = state[tf]; if (!st || !st.cs.length) continue;
    const i = st.last, k = st.cs[st.cs.length - 1], r = st.ind?.rsi[i];
    const s = st.signals[st.signals.length - 1];
    L.push(`\n<b>${TF_LABEL[tf]}</b>: $${f2(k.c)} · EMA ${st.up ? '↑' : '↓'} · RSI ${r != null ? f1(r) : '—'}`);
    L.push(s ? `Son sinyal: ${s.side === 'long' ? 'AL' : 'SAT'} ${s.score}/5 · ${hhmm(s.t + TF_MS[tf])} · ${s.result.status === 'open' ? 'açık' : s.result.status === 'win' ? 'hedef' : s.result.status === 'loss' ? 'stop' : 'süre doldu'}` : 'Son sinyal: yok');
  }
  L.push(`\nAçık takip edilen sinyal: ${open.length}`);
  return L.join('\n');
}

const sideTr = s => s.side === 'long' ? 'AL' : 'SAT';
const resTr = r => r.status === 'open' ? `açık (${pct(r.pct)})` : r.status === 'win' ? `hedef ${pct(r.pct)}` : r.status === 'loss' ? `stop ${pct(r.pct)}` : `süre doldu ${pct(r.pct)}`;
const allSignals = () => CFG.tfs.flatMap(tf => (state[tf]?.signals || []).map(s => ({ ...s, tf, closeT: s.t + TF_MS[tf] }))).sort((a, b) => a.closeT - b.closeT);

function lastText() {
  const L = allSignals().slice(-5).reverse();
  if (!L.length) return 'Henüz sinyal yok.';
  return '🕘 <b>Son sinyaller</b>\n' + L.map(s => `${s.side === 'long' ? '🟢' : '🔴'} ${hhmm(s.closeT)} · ${TF_LABEL[s.tf]} · ${sideTr(s)} ${s.score}/5 · $${f2(s.entry)} → ${resTr(s.result)}`).join('\n');
}
function summaryText() {
  const today = dayOf(Date.now(), CFG), L = allSignals().filter(s => dayOf(s.closeT, CFG) === today);
  if (!L.length) return '📅 Bugün henüz sinyal yok.';
  const done = L.filter(s => s.result.status !== 'open'), w = done.filter(s => s.result.status === 'win').length, l = done.filter(s => s.result.status === 'loss').length;
  const t = done.reduce((a, s) => a + s.result.pct, 0);
  return `📅 <b>Bugünün özeti</b> (gece yarısından beri)\nSinyal: ${L.length} (${L.length - done.length} açık)\nHedef: ${w} · Stop: ${l} · Süre dolan: ${done.length - w - l}\nSonuçlanan işlemlerin toplam net sonucu: <b>${pct(t)}</b> (komisyon dahil)`;
}
function priceText() {
  const st = state[CFG.tfs[0]]; const k = st && st.cs[st.cs.length - 1];
  return k ? `ETH/USDT: <b>$${f2(k.c)}</b>` : 'Fiyat henüz alınamadı.';
}
const HELP = 'Komutlar:\n/durum — anlık durum\n/fiyat — ETH fiyatı\n/son — son 5 sinyal\n/ozet — bugünün özeti\n/guc 2 — en düşük sinyal gücünü 1-5 arası değiştir\n/sessiz — mesajlar gelsin ama ses çıkarmasın\n/sesli — bildirim sesini geri aç\n\nNot: /guc ve /sessiz ayarları bot yenilenince (yaklaşık 6 saatte bir) varsayılana döner.';

async function runCommand(cmd, arg) {
  if (cmd === '/durum' || cmd === '/status') return say(statusText());
  if (cmd === '/fiyat') return say(priceText());
  if (cmd === '/son') return say(lastText());
  if (cmd === '/ozet') return say(summaryText());
  if (cmd === '/sessiz') { muted = true; return say('🔕 Sessiz mod açık: sinyaller gelmeye devam eder ama bildirim sesi çıkarmaz. Geri açmak için /sesli', true); }
  if (cmd === '/sesli') { muted = false; return say('🔔 Bildirim sesi açık.'); }
  if (cmd === '/guc') {
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1 || n > 5) return say(`Şu anki en düşük güç: ${CFG.minScore}/5. Değiştirmek için örneğin /guc 2 yaz (1-5 arası).`);
    CFG.minScore = n;
    for (const tf of CFG.tfs) { recompute(tf); for (const s of state[tf].signals) seen.add(`${tf}:${s.t}:${s.side}`); } // eski sinyaller için bildirim gelmesin
    return say(`✅ En düşük sinyal gücü ${n}/5 yapıldı. ${n < 3 ? 'Daha çok ama daha zayıf sinyal gelir.' : n > 3 ? 'Daha az ama daha seçici sinyal gelir.' : 'Varsayılan değer.'}`);
  }
  return say(HELP);
}

async function handleUpdates(firstRun) {
  const res = await tg('getUpdates', { offset: updOffset, timeout: 0, allowed_updates: ['message'] }, 1);
  if (!Array.isArray(res)) return;
  for (const u of res) {
    updOffset = u.update_id + 1;
    if (firstRun && CHAT) continue; // eski mesajları yok say
    const m = u.message; if (!m || !m.chat) continue;
    const chat = String(m.chat.id), parts = (m.text || '').trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase().split('@')[0], arg = parts[1];
    if (chat !== CHAT) { await say(`Chat ID'n: <code>${chat}</code>\nBunu TELEGRAM_CHAT_ID olarak ayarla.`, false, chat); continue; }
    try { await runCommand(cmd, arg); } catch (e) { log(`Komut hatası: ${e.message}`); }
  }
}

// ---------------- ANA DÖNGÜ ----------------
export async function main() {
  if (!TOKEN) { console.error('TELEGRAM_TOKEN tanımlı değil.'); process.exit(1); }
  for (const tf of CFG.tfs) if (!TF_MS[tf]) { console.error(`Desteklenmeyen zaman dilimi: ${tf}`); process.exit(1); }
  const start = Date.now();
  log(`Grc başlıyor · ${CFG.tfs.join(',')} · her ${CFG.pollMs / 1000} sn · min güç ${CFG.minScore}`);
  await handleUpdates(true);
  if (!CHAT) log('TELEGRAM_CHAT_ID yok: kurulum modu (bota mesaj yazınca Chat ID\'ni yanıtlar, sinyal göndermez).');
  for (const tf of CFG.tfs) { await refresh(tf, true); recompute(tf); state[tf].n = state[tf].cs.length; log(`${tf}: ${state[tf].cs.length} mum, geçmiş sinyal ${state[tf].signals.length}, elenen ${state[tf].rejected}`); }
  for (const tf of CFG.tfs) for (const s of state[tf].signals) seen.add(`${tf}:${s.t}:${s.side}`);
  for (const tf of CFG.tfs) for (const s of state[tf].signals) if (s.result.status === 'open') open.push({ tf, sig: s });
  await say(`Grc çalışıyor ✅ · ${CFG.tfs.map(t => TF_LABEL[t]).join(', ')} · her ${CFG.pollMs / 1000} sn kontrol · min güç ${CFG.minScore}/5`, true);

  let fails = 0, warned = false;
  while (!CFG.maxRunMs || Date.now() - start < CFG.maxRunMs) {
    const t0 = Date.now();
    try {
      for (const tf of CFG.tfs) await processTf(tf);
      await handleUpdates(false);
      if (warned) { await say('Veri bağlantısı geri geldi ✅', true); warned = false; }
      fails = 0;
    } catch (e) {
      fails++; if (fails % 12 === 1) log(`Hata: ${e.message}`);
      if (fails === 60 && !warned) { warned = true; await say('⚠️ Grc 5 dakikadır Binance verisine ulaşamıyor.'); }
    }
    await sleep(Math.max(500, CFG.pollMs - (Date.now() - t0)));
  }
  log('Süre doldu, çıkılıyor.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
