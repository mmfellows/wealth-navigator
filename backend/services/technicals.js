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
function summarise(ticker, name, daily) {
  const closes = daily.map(p => p.c);
  const price = closes[closes.length - 1];
  const back = (days) => (closes.length > days ? round((price / closes[closes.length - 1 - days] - 1) * 100, 1) : null);
  const lastYear = closes.slice(-252);
  const dailyRsi = rsiSeries(closes);
  const weekly = toWeekly(daily);
  const weeklyRsi = rsiSeries(weekly.map(p => p.c));
  const withRsi = (points, rsi) => points.map((p, i) => ({ d: p.d, c: round(p.c), rsi: round(rsi[i], 1) }));
  return {
    ticker,
    name,
    price: round(price),
    as_of: daily[daily.length - 1].d,
    returns: { '1w': back(5), '1m': back(21), '3m': back(63), '6m': back(126), '1y': back(252) },
    week52_high: round(Math.max(...lastYear)),
    week52_low: round(Math.min(...lastYear)),
    rsi: { daily: round(dailyRsi[dailyRsi.length - 1], 1), weekly: round(weeklyRsi[weeklyRsi.length - 1], 1) },
    // The current week's bar is still forming until Friday's close.
    daily: withRsi(daily, dailyRsi).slice(-DAILY_POINTS),
    weekly: withRsi(weekly, weeklyRsi),
  };
}

async function fetchDaily(ticker) {
  const { data } = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`, {
    params: { range: '2y', interval: '1d' },
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
  });
  const result = data?.chart?.result?.[0];
  const stamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const daily = [];
  for (let i = 0; i < stamps.length; i++) {
    if (closes[i] == null) continue;
    daily.push({ d: new Date(stamps[i] * 1000).toISOString().slice(0, 10), c: closes[i] });
  }
  return { name: result?.meta?.longName || result?.meta?.shortName || ticker, daily };
}

async function forTicker(ticker) {
  const symbol = String(ticker || '').toUpperCase().trim();
  if (!TICKER_RE.test(symbol)) return { ticker: symbol, error: 'Not a valid ticker symbol' };
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  try {
    const { name, daily } = await fetchDaily(symbol);
    if (daily.length < 2) return { ticker: symbol, error: 'No price history found' };
    const data = summarise(symbol, name, daily);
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

module.exports = { forBets, forTicker, rsiSeries, toWeekly, weekOf, summarise };
