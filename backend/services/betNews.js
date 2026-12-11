// News headlines for the tickers in a user's bets.
//
// Headlines come from Yahoo Finance's search feed, one request per ticker,
// kept only when Yahoo itself tags the story with that ticker (the feed
// otherwise pads results with loosely related stories). Grouped by bet,
// newest first. Headlines are links to the publisher's page; nothing is
// summarised or judged here.

const axios = require('axios');
const { db, docToObj } = require('./database');
const sources = require('./researchSources');
const secFilings = require('./secFilings');

const CACHE_MS = 15 * 60 * 1000;
const PER_TICKER = 20; // fetched before filtering; most are dropped in the restricted modes
const PER_BET = 10;
const cache = new Map(); // ticker -> { at, items }

async function forTicker(ticker) {
  const hit = cache.get(ticker);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;
  let items = [];
  try {
    const { data } = await axios.get('https://query1.finance.yahoo.com/v1/finance/search', {
      params: { q: ticker, newsCount: PER_TICKER, quotesCount: 0 },
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    });
    items = (data?.news || [])
      .filter(n => n.title && n.link && Array.isArray(n.relatedTickers) && n.relatedTickers.includes(ticker))
      .map(n => ({
        id: n.uuid || n.link,
        title: n.title,
        publisher: n.publisher || '',
        url: n.link,
        published_at: n.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString() : null,
        tickers: n.relatedTickers,
        kind: sources.WIRE_PUBLISHERS.some(w => (n.publisher || '').toLowerCase().includes(w.toLowerCase())) ? 'release' : 'news',
      }));
  } catch {
    // A ticker with no feed just has no news.
  }
  cache.set(ticker, { at: Date.now(), items });
  return items;
}

// One bet's headlines from its tickers' feeds: each story once, tagged with
// which of the bet's tickers it mentions, newest first. Pure.
function mergeForBet(bet, feeds) {
  const basket = new Set(bet.tickers || []);
  const seen = new Map();
  for (const items of feeds) {
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.set(item.id, { ...item, tickers: item.tickers.filter(t => basket.has(t)) });
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')))
    .slice(0, PER_BET);
}

// Headlines for every open bet with the given status ('active' or
// 'planned'): [{ bet: { id, name, theme, tickers }, items }]. Bets with the
// freshest news come first.
async function forBets(userId, status) {
  const settings = await sources.getSettings(userId);
  const snap = await db.collection('bets').where('user_id', '==', userId).get();
  const bets = snap.docs.map(docToObj).filter(b => !b.is_synthetic && b.status === status);
  const tickers = Array.from(new Set(bets.flatMap(b => b.tickers || [])));
  const feeds = new Map();
  const queue = [...tickers];
  const worker = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      // Headlines only from publishers the investor allows, plus the
      // company's own filings from the SEC.
      const [headlines, filer] = await Promise.all([forTicker(t), secFilings.forTicker(t).catch(() => ({ filings: [] }))]);
      feeds.set(t, [...filer.filings, ...headlines.filter(h => sources.publisherAllowed(settings, h.publisher))]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
  return bets
    .map(bet => ({
      bet: { id: bet.id, name: bet.name, theme: bet.theme || '', tickers: bet.tickers || [] },
      items: mergeForBet(bet, (bet.tickers || []).map(t => feeds.get(t) || [])),
    }))
    .sort((a, b) => String(b.items[0]?.published_at || '').localeCompare(String(a.items[0]?.published_at || '')) || a.bet.name.localeCompare(b.bet.name));
}

module.exports = { forBets, forTicker, mergeForBet };
