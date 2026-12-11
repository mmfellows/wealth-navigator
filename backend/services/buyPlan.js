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
// Tickers enter the app through a bet's basket. A bet is a potential bet
// (stored as 'planned') until the investor makes it active, and making it
// active is when it is committed to portfolios: `bet.portfolios` lists the
// ones it is being watched for. The watchlist is every ticker in an active
// bet, for each portfolio the bet is watched for, whether or not a target
// has been set yet: watching comes first, targets and entry prices later.
// Potential bets are a library of worked-up ideas and stay off the list.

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

const DAY_MS = 24 * 60 * 60 * 1000;

// An option trade as a plan row shows it: what was sold, what it ties up,
// and where the share price sits against the strike. There is no live
// option quote; "how it is doing" is the share price against the strike
// and the time left. Pure.
function optionView(trade, price, todayIso = new Date().toISOString().slice(0, 10)) {
  const isPut = trade.strategy === 'cash_secured_put';
  const shares = 100 * (trade.contracts || 0);
  const days = trade.expiration ? Math.round((Date.parse(`${trade.expiration.slice(0, 10)}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) / DAY_MS) : null;
  const inTheMoney = price == null ? null : (isPut ? price < trade.strike : price > trade.strike);
  return {
    id: trade.id,
    strategy: trade.strategy,
    status: trade.status,
    contracts: trade.contracts,
    strike: trade.strike,
    premium: trade.premium,
    premium_total: round((trade.premium || 0) * shares),
    expiration: trade.expiration ? trade.expiration.slice(0, 10) : null,
    days_to_expiry: days,
    expired: days != null && days < 0,
    // Cash a put ties up; what it would cost if assigned.
    collateral: isPut ? round((trade.strike || 0) * shares) : 0,
    // What assignment would cost per share once the premium is counted.
    net_cost_per_share: isPut ? round((trade.strike || 0) - (trade.premium || 0)) : null,
    price_vs_strike_pct: price != null && trade.strike ? round((price / trade.strike - 1) * 100, 1) : null,
    in_the_money: inTheMoney,
  };
}

// Where a ticker is on its way into the portfolio. Pure.
function stageOf(row) {
  if (row.target > 0 && row.remaining === 0) return 'filled';
  if (row.options.some(o => o.strategy === 'cash_secured_put' && o.status === 'open')) return 'put_open';
  if (row.options.some(o => o.strategy === 'cash_secured_put' && o.status === 'planned')) return 'put_planned';
  // No target yet: either just being watched, or held with no plan.
  if (row.target === 0) return row.shares_held > 0 ? 'holding' : 'watching';
  if (row.bought > 0) return 'partly_bought';
  return 'waiting';
}

// The portfolios a bet is being watched for. The explicit list when the
// investor has set one; otherwise (bets from before this existed) every
// portfolio that has a target or entry price on the bet. Pure.
function watchedFor(bet, portfolioIds) {
  if (Array.isArray(bet.portfolios)) return portfolioIds.filter(id => bet.portfolios.includes(id));
  return portfolioIds.filter(id => Object.keys(bet.plan?.[id] || {}).length > 0);
}

// Option premium kept on a ticker: what was taken in for every option sold
// (still open or closed), less anything paid to buy one back. Planned
// options have earned nothing yet.
//
// `brokerAdjusts` is for the investor's own linked accounts, where the
// brokerage already lowers the cost basis of shares acquired through an
// assigned put by that put's premium; counting it again here would double
// it, so assigned puts are left out. Pure.
function optionPremium(trades, ticker, { brokerAdjusts = false } = {}) {
  let total = 0;
  for (const t of trades) {
    if (t.underlying !== ticker || t.status === 'planned') continue;
    if (brokerAdjusts && t.strategy === 'cash_secured_put' && t.close_method === 'assigned') continue;
    const shares = 100 * (t.contracts || 0);
    total += (t.premium || 0) * shares;
    if (t.close_method === 'bought_back') total -= (t.close_price || 0) * shares;
  }
  return total;
}

// One row per ticker in the basket for one portfolio. Pure: `holdings` are
// that portfolio's holdings bucketed into this bet, `prices` a ticker map,
// `trades` every option trade in that portfolio (open, planned and closed).
function planRows(bet, portfolioPlan, holdings, prices, trades = [], { brokerAdjusts = false } = {}) {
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
    const options = trades.filter(t => t.underlying === ticker && t.status !== 'closed').map(t => optionView(t, price));
    // The whole story of what this ticker has cost: what was paid for the
    // shares, less option premium kept along the way.
    const premium = optionPremium(trades, ticker, { brokerAdjusts });
    const netCost = bought - premium;
    // Cash already promised to open or planned puts on this ticker: money
    // that will buy the shares if the puts are assigned.
    const pledged = options.filter(o => o.strategy === 'cash_secured_put').reduce((s, o) => s + o.collateral, 0);
    const row = {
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
      options,
      option_premium: round(premium),
      // Paid for the shares, less premium kept. Can be negative: premium
      // collected with no shares bought is money in.
      net_cost: round(netCost),
      net_cost_per_share: shares > 0 ? round(netCost / shares) : null,
      cost_per_share: shares > 0 && cost != null ? round(cost / shares) : null,
      pledged_to_puts: round(pledged),
      // What is left of the target once the puts' cash is counted.
      remaining_after_puts: round(Math.max(0, remaining - pledged)),
    };
    return { ...row, stage: stageOf(row) };
  });
}

// Every option trade, closed ones included, grouped by portfolio id.
async function openOptionTrades(userId) {
  const snap = await db.collection('option_trades').where('user_id', '==', userId).get();
  const byPortfolio = new Map();
  for (const doc of snap.docs) {
    const t = docToObj(doc);
    const key = t.portfolio_id || portfolios.MINE;
    byPortfolio.set(key, [...(byPortfolio.get(key) || []), t]);
  }
  return byPortfolio;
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
  const [views, prices, trades] = await Promise.all([holdingsByPortfolio(userId), pricesFor(bet.tickers || []), openOptionTrades(userId)]);
  return views.map(({ portfolio, holdingsFor }) => {
    const rows = planRows(bet, bet.plan?.[portfolio.id], holdingsFor(bet.id), prices, trades.get(portfolio.id) || [], { brokerAdjusts: portfolio.is_default });
    return {
      portfolio,
      rows,
      totals: {
        target: round(rows.reduce((s, r) => s + r.target, 0)),
        bought: round(rows.reduce((s, r) => s + r.bought, 0)),
        remaining: round(rows.reduce((s, r) => s + r.remaining, 0)),
        value: round(rows.reduce((s, r) => s + r.value, 0)),
        option_premium: round(rows.reduce((s, r) => s + r.option_premium, 0)),
        net_cost: round(rows.reduce((s, r) => s + r.net_cost, 0)),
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

// The watchlist: every ticker in an active bet, once for each portfolio the
// bet is watched for (plus any portfolio where it already has a target, a
// position or an option). Ordered by how close it is to being bought: at
// or under the entry price, then by distance above it, then tickers with a
// target but no entry price, then those just being watched.
async function buyList(userId) {
  const bets = openBets(await loadBets(userId)).filter(b => b.status === 'active');
  const [views, prices, trades] = await Promise.all([
    holdingsByPortfolio(userId),
    pricesFor(bets.flatMap(b => b.tickers || [])),
    openOptionTrades(userId),
  ]);
  const ids = views.map(v => v.portfolio.id);
  const rows = [];
  const unassigned = [];
  for (const bet of bets) {
    const watched = watchedFor(bet, ids);
    let shown = false;
    for (const { portfolio, holdingsFor } of views) {
      for (const row of planRows(bet, bet.plan?.[portfolio.id], holdingsFor(bet.id), prices, trades.get(portfolio.id) || [], { brokerAdjusts: portfolio.is_default })) {
        const involved = row.target > 0 || row.entry != null || row.options.length > 0 || row.shares_held > 0;
        if (!watched.includes(portfolio.id) && !involved) continue;
        shown = true;
        rows.push({ ...row, bet_id: bet.id, bet_name: bet.name, bet_theme: bet.theme || '', portfolio_id: portfolio.id, portfolio_name: portfolio.name });
      }
    }
    // Active but watched for no one: nothing would list it, so say so.
    if (!shown && (bet.tickers || []).length) unassigned.push({ bet_id: bet.id, bet_name: bet.name, tickers: bet.tickers });
  }
  const rank = (r) => {
    if (r.stage === 'filled') return 4e9;
    if (r.stage === 'watching' || r.stage === 'holding') return 3e9;
    if (r.pct_from_entry == null) return 2e9;
    return r.pct_from_entry;
  };
  rows.sort((a, b) => rank(a) - rank(b) || b.remaining - a.remaining || a.ticker.localeCompare(b.ticker));
  return {
    rows,
    unassigned,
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

// The bet a new purchase or put belongs to. Throws unless the ticker is in
// a bet the investor has made active.
async function activeBetForTicker(userId, ticker) {
  const symbol = String(ticker || '').trim().toUpperCase();
  const bet = await betForTicker(userId, symbol);
  if (!bet) throw fail(409, `${symbol} is not in any open bet. Add it to a bet's basket first.`);
  if (bet.status !== 'active') throw fail(409, `${symbol} is in "${bet.name}", which is still a potential bet. Make that bet active before buying into it.`);
  return bet;
}

module.exports = {
  cleanTargets, planRows, optionView, optionPremium, stageOf, watchedFor, planForBet, savePlan, buyList, betForTicker, activeBetForTicker,
};
