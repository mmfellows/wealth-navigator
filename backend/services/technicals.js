// Price history and RSI for the tickers in a user's bets.
//
// Two years of daily closes from Yahoo Finance, from which come the weekly
// closes (last close of each Monday-to-Friday week), trailing returns and a
// 14-period RSI on each timeframe (Wilder's smoothing, the standard one).
// Only tickers that are in an open bet's basket are served.

const axios = require('axios');
const { db, docToObj } = require('./database');

const TICKER_RE = /^[A-Z0-9.\-^=]{1,12}$/;
const RSI_PERIOD = 14;
const DAILY_POINTS = 130;   // about six months of trading days on the chart
const CACHE_MS = 15 * 60 * 1000;
const cache = new Map();    // ticker -> { at, data }

const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

// Wilder RSI. Returns an array aligned with `closes`; entries before there
// is enough history are null. Pure.
function rsiSeries(closes, period = RSI_PERIOD) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gain += change; else loss -= change;
  }
  gain /= period;
  loss /= period;
  const value = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = value();
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = value();
  }
  return out;
}

// Simple moving average aligned with `values`; null until `period` values
// exist. Pure.
function smaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

// Exponential moving average, seeded with the simple average of the first
// `period` values. Pure.
function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

// MACD (12, 26, 9): the line, its signal line, the histogram, and how many
// bars ago the line last crossed the signal. Pure.
function macd(closes) {
  const fast = emaSeries(closes, 12);
  const slow = emaSeries(closes, 26);
  const line = closes.map((_, i) => (fast[i] != null && slow[i] != null ? fast[i] - slow[i] : null));
  const start = line.findIndex(v => v != null);
  if (start < 0) return null;
  const signalTail = emaSeries(line.slice(start), 9);
  const signal = line.map((_, i) => (i >= start ? signalTail[i - start] : null));
  const last = closes.length - 1;
  if (signal[last] == null) return null;
  const above = (i) => line[i] > signal[i];
  let barsSinceCross = null;
  for (let i = last; i > 0 && signal[i - 1] != null; i--) {
    if (above(i) !== above(i - 1)) { barsSinceCross = last - i; break; }
  }
  return {
    line: line[last],
    signal: signal[last],
    histogram: line[last] - signal[last],
    line_is_above_signal: above(last),
    bars_since_cross: barsSinceCross,
  };
}

// Bollinger bands (20, 2) at the latest bar. percent_b is 0 at the lower
// band and 1 at the upper. Pure.
function bollinger(closes, period = 20, width = 2) {
  if (closes.length < period) return null;
  const window = closes.slice(-period);
  const mid = window.reduce((a, b) => a + b, 0) / period;
  const sd = Math.sqrt(window.reduce((a, b) => a + (b - mid) ** 2, 0) / period);
  const upper = mid + width * sd;
  const lower = mid - width * sd;
  const price = closes[closes.length - 1];
  return { middle: mid, upper, lower, percent_b: upper === lower ? 0.5 : (price - lower) / (upper - lower), band_width_pct: mid ? ((upper - lower) / mid) * 100 : null };
}

// Support and resistance from the last year of closes: turning points (a
// close that is the highest or lowest of the `span` closes either side),
// with points within `tolerance` of each other merged into one level.
// Levels below the price are support, above it resistance, nearest first.
// Closing prices only, so intraday spikes are not counted. Pure.
function levels(daily, { span = 10, tolerance = 0.03, lookback = 252 } = {}) {
  const points = daily.slice(-lookback);
  const price = points[points.length - 1].c;
  const pivots = [];
  for (let i = span; i < points.length - span; i++) {
    const window = points.slice(i - span, i + span + 1).map(p => p.c);
    const c = points[i].c;
    // The first bar at the extreme counts; a repeat of the same close on
    // following days is the same turning point, not another touch.
    const isFirst = window.indexOf(c) === span;
    if (isFirst && (c === Math.max(...window) || c === Math.min(...window))) pivots.push(points[i]);
  }
  const clusters = [];
  for (const pivot of pivots.sort((a, b) => a.c - b.c)) {
    const last = clusters[clusters.length - 1];
    if (last && pivot.c <= last.level * (1 + tolerance)) {
      last.level = (last.level * last.touches + pivot.c) / (last.touches + 1);
      last.touches += 1;
      if (pivot.d > last.last_date) last.last_date = pivot.d;
    } else {
      clusters.push({ level: pivot.c, touches: 1, last_date: pivot.d });
    }
  }
  const shape = (c) => ({ level: round(c.level), touches: c.touches, last_date: c.last_date, pct_from_price: round((c.level / price - 1) * 100, 1) });
  return {
    support: clusters.filter(c => c.level < price).sort((a, b) => b.level - a.level).slice(0, 3).map(shape),
    resistance: clusters.filter(c => c.level > price).sort((a, b) => a.level - b.level).slice(0, 3).map(shape),
  };
}

// Where the price sits against its 50- and 200-day averages, and when the
// 50-day last crossed the 200-day. Pure.
function trend(daily, ma50, ma200) {
  const last = daily.length - 1;
  const price = daily[last].c;
  const vs = (ma) => (ma == null ? null : round((price / ma - 1) * 100, 1));
  let cross = null;
  for (let i = last; i > 0 && ma200[i - 1] != null; i--) {
    if ((ma50[i] > ma200[i]) !== (ma50[i - 1] > ma200[i - 1])) {
      cross = { date: daily[i].d, fifty_day_crossed: ma50[i] > ma200[i] ? 'above' : 'below' };
      break;
    }
  }
  return {
    ma50: round(ma50[last]),
    ma200: round(ma200[last]),
    price_vs_ma50_pct: vs(ma50[last]),
    price_vs_ma200_pct: vs(ma200[last]),
    ma50_is_above_ma200: ma50[last] != null && ma200[last] != null ? ma50[last] > ma200[last] : null,
    last_50_200_cross: cross,
  };
}

// Puts prices from before a stock split on the same footing as prices after
// it, so a split does not look like a price move.
//
// `splits` are { date: 'YYYY-MM-DD', numerator, denominator } as the price
// feed reports them (a 1-for-35 reverse split is numerator 1, denominator
// 35; a 4-for-1 split is numerator 4, denominator 1). Bars before the split
// date are scaled by denominator / numerator, and volume the other way.
//
// The feed usually adjusts history itself, but not always, and adjusting
// twice would be as wrong as not adjusting. So each split is applied only
// when the prices show it: the step from the last bar before the split to
// the first bar after it has to look more like the split ratio than like
// an ordinary day. Pure.
function adjustForSplits(points, splits = []) {
  let out = points.map(p => ({ ...p }));
  const applied = [];
  for (const split of [...splits].sort((a, b) => a.date.localeCompare(b.date))) {
    const factor = split.denominator / split.numerator;
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) continue;
    const at = out.findIndex(p => p.d >= split.date);
    if (at <= 0) continue; // nothing before the split in this window
    const step = out[at].c / out[at - 1].c;
    const looksUnadjusted = Math.abs(Math.log(step / factor)) < Math.abs(Math.log(step));
    if (!looksUnadjusted) continue;
    out = out.map((p, i) => (i < at ? { ...p, c: p.c * factor, v: p.v == null ? p.v : p.v / factor } : p));
    applied.push({ date: split.date, ratio: `${split.numerator}-for-${split.denominator}` });
  }
  return { points: out, applied };
}

// The splits in a price-feed chart response, in the shape adjustForSplits takes.
function splitsFrom(result) {
  return Object.values(result?.events?.splits || {})
    .filter(s => s.date && s.numerator > 0 && s.denominator > 0)
    .map(s => ({ date: new Date(s.date * 1000).toISOString().slice(0, 10), numerator: s.numerator, denominator: s.denominator }));
}

// The Monday (UTC) of the week a date falls in, as YYYY-MM-DD.
function weekOf(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// Daily points [{ d, c }] -> weekly points, each the last close of its
// week, dated by that last trading day. Pure.
function toWeekly(daily) {
  const weeks = new Map();
  for (const point of daily) weeks.set(weekOf(point.d), point); // input is date-ordered
  return Array.from(weeks.values());
}

// Everything the page shows for one ticker, from its daily closes. Pure.
function summarise(ticker, name, daily, splits = []) {
  const closes = daily.map(p => p.c);
  const price = closes[closes.length - 1];
  const back = (days) => (closes.length > days ? round((price / closes[closes.length - 1 - days] - 1) * 100, 1) : null);
  const lastYear = closes.slice(-252);
  const dailyRsi = rsiSeries(closes);
  const weekly = toWeekly(daily);
  const weeklyRsi = rsiSeries(weekly.map(p => p.c));
  // Moving averages for the charts: 50- and 200-day on daily bars, and
  // their weekly counterparts (10 and 40 weeks) on weekly bars.
  const ma50 = smaSeries(closes, 50);
  const ma200 = smaSeries(closes, 200);
  const weeklyCloses = weekly.map(p => p.c);
  const ma10w = smaSeries(weeklyCloses, 10);
  const ma40w = smaSeries(weeklyCloses, 40);
  const withRsi = (points, rsi, fast, slow) => points.map((p, i) => ({ d: p.d, c: round(p.c), rsi: round(rsi[i], 1), ma_fast: round(fast[i]), ma_slow: round(slow[i]) }));
  const volumes = daily.map(p => p.v).filter(v => v != null);
  const avgVolume = volumes.length >= 21 ? volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20 : null;
  const m = macd(closes);
  const bb = bollinger(closes);
  return {
    ticker,
    name,
    price: round(price),
    as_of: daily[daily.length - 1].d,
    // Splits in the window that were corrected for, so the history is
    // comparable across them.
    splits_adjusted: splits,
    returns: { '1w': back(5), '1m': back(21), '3m': back(63), '6m': back(126), '1y': back(252) },
    week52_high: round(Math.max(...lastYear)),
    week52_low: round(Math.min(...lastYear)),
    rsi: { daily: round(dailyRsi[dailyRsi.length - 1], 1), weekly: round(weeklyRsi[weeklyRsi.length - 1], 1) },
    // The current week's bar is still forming until Friday's close.
    trend: trend(daily, ma50, ma200),
    levels: levels(daily),
    macd: m && { line: round(m.line, 3), signal: round(m.signal, 3), histogram: round(m.histogram, 3), line_is_above_signal: m.line_is_above_signal, bars_since_cross: m.bars_since_cross },
    bollinger: bb && { upper: round(bb.upper), middle: round(bb.middle), lower: round(bb.lower), percent_b: round(bb.percent_b, 2), band_width_pct: round(bb.band_width_pct, 1) },
    volume: avgVolume ? {
      last: volumes[volumes.length - 1],
      avg_20d: Math.round(avgVolume),
      ratio_to_avg: round(volumes[volumes.length - 1] / avgVolume, 2),
      // Today's bar is still filling while the market is open.
      latest_session_may_be_partial: daily[daily.length - 1].d === new Date().toISOString().slice(0, 10),
    } : null,
    daily: withRsi(daily, dailyRsi, ma50, ma200).slice(-DAILY_POINTS),
    weekly: withRsi(weekly, weeklyRsi, ma10w, ma40w),
  };
}

async function fetchDaily(ticker) {
  const { data } = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`, {
    params: { range: '2y', interval: '1d', events: 'split' },
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  const result = data?.chart?.result?.[0];
  const stamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const volumes = result?.indicators?.quote?.[0]?.volume || [];
  const daily = [];
  for (let i = 0; i < stamps.length; i++) {
    if (closes[i] == null) continue;
    daily.push({ d: new Date(stamps[i] * 1000).toISOString().slice(0, 10), c: closes[i], v: volumes[i] ?? null });
  }
  const adjusted = adjustForSplits(daily, splitsFrom(result));
  return { name: result?.meta?.longName || result?.meta?.shortName || ticker, daily: adjusted.points, splits: adjusted.applied };
}

async function forTicker(ticker) {
  const symbol = String(ticker || '').toUpperCase().trim();
  if (!TICKER_RE.test(symbol)) return { ticker: symbol, error: 'Not a valid ticker symbol' };
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  try {
    const { name, daily, splits } = await fetchDaily(symbol);
    if (daily.length < 2) return { ticker: symbol, error: 'No price history found' };
    const data = summarise(symbol, name, daily, splits);
    cache.set(symbol, { at: Date.now(), data });
    return data;
  } catch (err) {
    return { ticker: symbol, error: 'Price history is unavailable right now' };
  }
}

// Technicals for every ticker in the user's open bets (or one bet's
// basket), keyed by ticker.
async function forBets(userId, betId = null) {
  const snap = await db.collection('bets').where('user_id', '==', userId).get();
  const bets = snap.docs.map(docToObj).filter(b => !b.is_synthetic && b.status !== 'closed' && (!betId || b.id === betId));
  const tickers = Array.from(new Set(bets.flatMap(b => b.tickers || [])));
  const out = {};
  // A few at a time, so a 30-name list does not open 30 connections at once.
  const queue = [...tickers];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) out[t] = await forTicker(t);
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  return out;
}

// The figures without the chart series: what the analyst reads.
async function readingFor(ticker) {
  const data = await forTicker(ticker);
  if (data.error) return data;
  const { daily: _d, weekly: _w, ...reading } = data;
  return {
    ...reading,
    notes: [
      'All figures are computed by the app from daily closing prices (Yahoo Finance), two years of history. Levels are on a closing basis. Prices before any split listed in splits_adjusted have been restated to the current share count.',
      'rsi is the 14-period Wilder RSI on daily and on weekly bars; the latest weekly bar is still forming until Friday.',
      'macd is 12/26/9 on daily closes; bars_since_cross counts trading days since the line last crossed its signal line.',
      'bollinger is 20-day, 2 standard deviations; percent_b is 0 at the lower band and 1 at the upper.',
      'levels are turning points in the last year of closes, merged when within 3%; touches is how many turning points formed the level.',
      'volume.ratio_to_avg compares the latest session to the average of the 20 before it. When latest_session_may_be_partial is true the session is still trading, so do not read a low ratio as light volume.',
    ],
  };
}

module.exports = { forBets, forTicker, readingFor, adjustForSplits, splitsFrom, rsiSeries, smaSeries, emaSeries, macd, bollinger, levels, trend, toWeekly, weekOf, summarise };
