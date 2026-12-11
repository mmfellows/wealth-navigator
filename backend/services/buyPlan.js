// Buy plans — how a bet gets from a thesis to a position.
//
// A bet carries, per portfolio, a target for each ticker in its basket:
//
//   bet.plan = { <portfolioId>: { <TICKER>: { target: dollars, entry: price | null } } }
//
// `target` is how much the investor means to put into that ticker in that
// portfolio; `entry` is the price at or below which they want to buy.
// Progress is read from real positions: "bought" is what has been paid for
// the ticker (cost basis; current value where the brokerage gives no basis).
//
// Tickers enter the app through a bet's basket. The buy list is every
// ticker with money still to deploy, across all bets and portfolios.

const { db, docToObj } = require('./database');
const stockService = require('./stockService');
const portfolios = require('./portfolios');
const { computeByBet } = require('./portfolioByBet');

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

// Validates targets from the page against the bet's basket. Returns the
// plan to store for one portfolio. A ticker with no target and no entry
// price is left out.
function cleanTargets(bet, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'targets must be an object of ticker to { target, entry }');
  const basket = new Set(bet.tickers || []);
  const out = {};
  for (const [rawTicker, row] of Object.entries(input)) {
    const ticker = String(rawTicker).trim().toUpperCase();
    if (!basket.has(ticker)) throw fail(400, `${ticker} is not in this bet's basket. Add it to the bet first.`);
    const blank = (v) => v === null || v === undefined || v === '';
    const target = blank(row?.target) ? 0 : Number(row.target);
    const entry = blank(row?.entry) ? null : Number(row.entry);
    if (!Number.isFinite(target) || target < 0) throw fail(400, `Target for ${ticker} must be zero or more`);
    if (entry !== null && (!Number.isFinite(entry) || entry <= 0)) throw fail(400, `Entry price for ${ticker} must be more than zero`);
    if (target === 0 && entry === null) continue;
    out[ticker] = { target: round(target), entry: entry === null ? null : round(entry, 4) };
  }
  return out;
}

// One row per ticker in the basket for one portfolio. Pure: `holdings` are
// that portfolio's holdings bucketed into this bet, `prices` a ticker map.
function planRows(bet, portfolioPlan, holdings, prices) {
  return (bet.tickers || []).map((ticker) => {
    const mine = (holdings || []).filter(h => h.ticker === ticker);
    const shares = mine.reduce((s, h) => s + (h.quantity || 0), 0);
    const value = mine.reduce((s, h) => s + (h.current_value || 0), 0);
    const basisKnown = mine.every(h => h.cost_basis_total != null);
    const cost = basisKnown ? mine.reduce((s, h) => s + (h.cost_basis_total || 0), 0) : null;
    const bought = mine.length === 0 ? 0 : (cost != null ? cost : value);
    const planned = portfolioPlan?.[ticker] || null;
    const target = planned?.target || 0;
    const entry = planned?.entry ?? null;
    const price = prices?.[ticker] ?? (shares > 0 && value > 0 ? value / shares : null);
    const remaining = Math.max(0, target - bought);
    return {
      ticker,
      target: round(target),
      entry,
      shares_held: round(shares, 4),
      value: round(value),
      bought: round(bought),
      bought_is_cost: mine.length === 0 || cost != null,
      remaining: round(remaining),
      price: round(price),
      shares_to_buy: remaining > 0 && price ? round(remaining / price, 2) : null,
      // Negative when the price is under the entry price (in the buy zone).
      pct_from_entry: entry && price ? round((price / entry - 1) * 100, 1) : null,
      at_or_below_entry: Boolean(entry && price && price <= entry),
    };
  });
}

async function pricesFor(tickers) {
  const list = Array.from(new Set(tickers.filter(Boolean)));
  if (list.length === 0) return {};
  try { return await stockService.getMultiplePrices(list); } catch { return {}; }
}

const openBets = (bets) => bets.filter(b => !b.is_synthetic && b.status !== 'closed');

async function loadBets(userId) {
  const snap = await db.collection('bets').where('user_id', '==', userId).get();
  return snap.docs.map(docToObj);
}

// Holdings bucketed by bet, for every portfolio the user has.
async function holdingsByPortfolio(userId) {
  const all = await portfolios.list(userId);
  const byBet = await Promise.all(all.map(p => computeByBet(userId, { portfolioId: p.id })));
  return all.map((portfolio, i) => ({
    portfolio,
    holdingsFor: (betId) => byBet[i].buckets.find(b => b.bet.id === betId)?.holdings || [],
  }));
}

// The plan for one bet in every portfolio: [{ portfolio, rows, totals }].
async function planForBet(userId, bet) {
  const [views, prices] = await Promise.all([holdingsByPortfolio(userId), pricesFor(bet.tickers || [])]);
  return views.map(({ portfolio, holdingsFor }) => {
    const rows = planRows(bet, bet.plan?.[portfolio.id], holdingsFor(bet.id), prices);
    return {
      portfolio,
      rows,
      totals: {
        target: round(rows.reduce((s, r) => s + r.target, 0)),
        bought: round(rows.reduce((s, r) => s + r.bought, 0)),
        remaining: round(rows.reduce((s, r) => s + r.remaining, 0)),
        value: round(rows.reduce((s, r) => s + r.value, 0)),
      },
    };
  });
}

async function savePlan(userId, betId, portfolioId, targets) {
  const doc = await db.collection('bets').doc(String(betId)).get();
  if (!doc.exists || doc.data().user_id !== userId) throw fail(404, 'Bet not found');
  const bet = docToObj(doc);
  if (bet.is_synthetic) throw fail(400, 'The Core bucket has no buy plan.');
  const portfolio = await portfolios.get(userId, portfolioId);
  if (!portfolio) throw fail(404, 'Portfolio not found');
  const plan = { ...(bet.plan || {}), [portfolio.id]: cleanTargets(bet, targets) };
  // Clearing every target removes the portfolio's entry altogether.
  if (Object.keys(plan[portfolio.id]).length === 0) delete plan[portfolio.id];
  await doc.ref.update({ plan, updated_at: new Date().toISOString() });
  return { ...bet, plan };
}

// A planned bet becomes active the first time any portfolio holds some of
// it. Never the other way: selling out is closing the bet, which stays a
// decision. Returns the ids promoted.
async function syncStatuses(userId) {
  const planned = openBets(await loadBets(userId)).filter(b => b.status === 'planned');
  if (planned.length === 0) return [];
  const views = await holdingsByPortfolio(userId);
  const promoted = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const bet of planned) {
    const held = views.some(v => v.holdingsFor(bet.id).some(h => (h.quantity || 0) > 0));
    if (!held) continue;
    await db.collection('bets').doc(bet.id).update({
      status: 'active',
      buy_date: bet.buy_date || today,
      updated_at: new Date().toISOString(),
    });
    promoted.push(bet.id);
  }
  return promoted;
}

// Everything still to buy, across bets and portfolios, nearest its entry
// price first; then basket tickers that have no target anywhere.
async function buyList(userId) {
  const bets = openBets(await loadBets(userId));
  const [views, prices] = await Promise.all([
    holdingsByPortfolio(userId),
    pricesFor(bets.flatMap(b => b.tickers || [])),
  ]);
  const rows = [];
  const unplanned = [];
  for (const bet of bets) {
    const planned = new Set();
    for (const { portfolio, holdingsFor } of views) {
      for (const row of planRows(bet, bet.plan?.[portfolio.id], holdingsFor(bet.id), prices)) {
        if (row.target > 0 || row.entry != null) planned.add(row.ticker);
        if (row.remaining > 0) {
          rows.push({ ...row, bet_id: bet.id, bet_name: bet.name, bet_theme: bet.theme || '', portfolio_id: portfolio.id, portfolio_name: portfolio.name });
        }
      }
    }
    for (const ticker of bet.tickers || []) {
      if (!planned.has(ticker)) unplanned.push({ ticker, bet_id: bet.id, bet_name: bet.name, price: round(prices[ticker] ?? null) });
    }
  }
  // In the buy zone first, then by distance above the entry price; rows
  // with no entry price last.
  const rank = (r) => (r.pct_from_entry == null ? Number.POSITIVE_INFINITY : r.pct_from_entry);
  rows.sort((a, b) => rank(a) - rank(b) || b.remaining - a.remaining);
  return {
    rows,
    unplanned,
    totals: { remaining: round(rows.reduce((s, r) => s + r.remaining, 0)), in_buy_zone: rows.filter(r => r.at_or_below_entry).length },
    portfolios: views.map(v => v.portfolio),
  };
}

// The open bet whose basket holds a ticker, or null. Tickers are unique
// across open bets, so there is at most one.
async function betForTicker(userId, ticker) {
  const symbol = String(ticker || '').trim().toUpperCase();
  return openBets(await loadBets(userId)).find(b => (b.tickers || []).includes(symbol)) || null;
}

module.exports = {
  cleanTargets, planRows, planForBet, savePlan, syncStatuses, buyList, betForTicker,
};
