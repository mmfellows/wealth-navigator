// Portfolios — separate pools of money that share one set of bets.
//
//   mine      the default. Everything that comes from linked accounts, plus
//             hand-entered positions that carry no portfolio. It has no
//             document; it always exists.
//   managed   money the user invests for someone else (e.g. "Parents").
//             A document in `portfolios`, with positions entered by hand as
//             `investments` documents that carry its id in `portfolio_id`,
//             and `funded`: the amount handed over to invest. Uninvested
//             cash is worked out, funded minus what the positions cost, so
//             recording a buy draws it down.
//
// Positions are added by recording a buy of a ticker that is in a bet's
// basket; there is no way to add a ticker that no bet explains.
//
// A managed portfolio is never part of the user's own net worth, cash,
// allocation or options coverage: every reader of `investments` goes through
// belongsTo() so that stays true in one place.

const { randomUUID } = require('crypto');
const { db, docToObj } = require('./database');

const MINE = 'mine';
const MINE_PORTFOLIO = { id: MINE, name: 'Mine', is_default: true, funded: null, invested_cost: null, option_income: null, pledged_to_puts: null, cash: null, free_cash: null, over_by: 0 };
const TICKER_RE = /^[A-Z0-9.\-^=]{1,12}$/;

const col = () => db.collection('portfolios');

// Whether a hand-entered position belongs to a portfolio.
const belongsTo = (investment, portfolioId = MINE) => (investment.portfolio_id || MINE) === portfolioId;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const cents = (n) => Math.round(n * 100) / 100;

// What a managed portfolio's positions cost, by portfolio id.
async function costByPortfolio(userId) {
  const snap = await db.collection('investments').where('user_id', '==', userId).get();
  const cost = new Map();
  for (const doc of snap.docs) {
    const inv = doc.data();
    if (!inv.portfolio_id) continue;
    cost.set(inv.portfolio_id, (cost.get(inv.portfolio_id) || 0) + (inv.shares || 0) * (inv.purchase_price || 0));
  }
  return cost;
}

// Option money by managed portfolio: premium taken in (less anything paid
// to buy an option back), and cash tied up behind open or planned puts.
async function optionsByPortfolio(userId) {
  const snap = await db.collection('option_trades').where('user_id', '==', userId).get();
  const out = new Map();
  for (const doc of snap.docs) {
    const t = doc.data();
    if (!t.portfolio_id) continue;
    const entry = out.get(t.portfolio_id) || { income: 0, pledged: 0 };
    const shares = 100 * (t.contracts || 0);
    // Premium is received when the option is sold, not while it is planned.
    if (t.status !== 'planned') entry.income += (t.premium || 0) * shares;
    if (t.status === 'closed' && t.close_method === 'bought_back') entry.income -= (t.close_price || 0) * shares;
    if (t.status !== 'closed' && t.strategy === 'cash_secured_put') entry.pledged += (t.strike || 0) * shares;
    out.set(t.portfolio_id, entry);
  }
  return out;
}

// `funded` is the amount handed over to invest (older documents called it
// cash). Uninvested cash is funded, plus option premium taken in, less what
// the positions cost. Free cash is that less what open puts tie up.
function view(p, investedCost, options = { income: 0, pledged: 0 }) {
  const funded = p.funded ?? p.cash ?? 0;
  const available = funded + options.income - investedCost;
  return {
    id: p.id,
    name: p.name,
    is_default: false,
    funded: cents(funded),
    invested_cost: cents(investedCost),
    option_income: cents(options.income),
    pledged_to_puts: cents(options.pledged),
    cash: cents(Math.max(0, available)),
    free_cash: cents(Math.max(0, available - options.pledged)),
    // More bought than was funded: the funded amount needs raising.
    over_by: cents(Math.max(0, -available)),
  };
}

async function list(userId) {
  const [snap, cost, options] = await Promise.all([col().where('user_id', '==', userId).get(), costByPortfolio(userId), optionsByPortfolio(userId)]);
  const managed = snap.docs.map(docToObj)
    .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))
    .map(p => view(p, cost.get(p.id) || 0, options.get(p.id)));
  return [MINE_PORTFOLIO, ...managed];
}

// The portfolio, or null if the id is not one of this user's.
async function get(userId, id) {
  if (!id || id === MINE) return MINE_PORTFOLIO;
  const doc = await col().doc(String(id)).get();
  if (!doc.exists || doc.data().user_id !== userId) return null;
  const [cost, options] = await Promise.all([costByPortfolio(userId), optionsByPortfolio(userId)]);
  return view(docToObj(doc), cost.get(doc.id) || 0, options.get(doc.id));
}

async function requireManaged(userId, id) {
  const portfolio = await get(userId, id);
  if (!portfolio) throw fail(404, 'Portfolio not found');
  if (portfolio.is_default) throw fail(400, 'Mine is filled from your linked accounts and cannot be edited here.');
  return portfolio;
}

function cleanName(raw) {
  const name = String(raw || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'A name is required');
  if (name.toLowerCase() === 'mine') throw fail(400, '"Mine" is taken by your own portfolio');
  return name;
}

function cleanAmount(raw) {
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) throw fail(400, 'The amount to invest must be zero or more');
  return Math.round(amount * 100) / 100;
}

async function create(userId, body) {
  const name = cleanName(body?.name);
  const existing = await list(userId);
  if (existing.some(p => p.name.toLowerCase() === name.toLowerCase())) throw fail(409, `There is already a portfolio called "${name}"`);
  const now = new Date().toISOString();
  const data = { user_id: userId, name, funded: body?.funded != null ? cleanAmount(body.funded) : 0, created_at: now, updated_at: now };
  const ref = await col().add(data);
  return view({ id: ref.id, ...data }, 0);
}

async function update(userId, id, body) {
  const portfolio = await requireManaged(userId, id);
  const patch = {};
  if (body?.name !== undefined) {
    patch.name = cleanName(body.name);
    const others = (await list(userId)).filter(p => p.id !== portfolio.id);
    if (others.some(p => p.name.toLowerCase() === patch.name.toLowerCase())) throw fail(409, `There is already a portfolio called "${patch.name}"`);
  }
  if (body?.funded !== undefined) patch.funded = cleanAmount(body.funded);
  if (Object.keys(patch).length === 0) throw fail(400, 'Nothing to update');
  patch.updated_at = new Date().toISOString();
  await col().doc(portfolio.id).update(patch);
  return get(userId, portfolio.id);
}

async function positionDocs(userId, portfolioId) {
  const snap = await db.collection('investments').where('user_id', '==', userId).get();
  return snap.docs.map(docToObj).filter(inv => belongsTo(inv, portfolioId));
}

// Only an empty portfolio can be removed, so positions are never orphaned
// into the user's own.
async function remove(userId, id) {
  const portfolio = await requireManaged(userId, id);
  const trades = await db.collection('option_trades').where('user_id', '==', userId).get();
  if (trades.docs.some(d => d.data().portfolio_id === portfolio.id)) throw fail(409, `"${portfolio.name}" has option trades recorded. Delete those first.`);
  const positions = await positionDocs(userId, portfolio.id);
  if (positions.length > 0) throw fail(409, `Remove the ${positions.length} position${positions.length === 1 ? '' : 's'} in "${portfolio.name}" first.`);
  await col().doc(portfolio.id).delete();
}

// Validates a position from the page. `partial` allows a subset of fields.
function cleanPosition(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.ticker !== undefined) {
    const ticker = String(body.ticker || '').trim().toUpperCase();
    if (!TICKER_RE.test(ticker)) throw fail(400, 'Enter a ticker symbol, e.g. AVAV');
    out.ticker = ticker;
  }
  if (!partial || body.shares !== undefined) {
    const shares = Number(body.shares);
    if (!Number.isFinite(shares) || shares <= 0) throw fail(400, 'Shares must be more than zero');
    out.shares = shares;
  }
  if (!partial || body.cost_per_share !== undefined) {
    const cost = Number(body.cost_per_share);
    if (!Number.isFinite(cost) || cost < 0) throw fail(400, 'Cost per share must be zero or more');
    out.purchase_price = cost;
  }
  if (body.purchase_date !== undefined) {
    const date = String(body.purchase_date || '').trim();
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, 'Purchase date must be YYYY-MM-DD');
    out.purchase_date = date || null;
  }
  if (body.account !== undefined) out.platform = String(body.account || '').trim().slice(0, 80);
  return out;
}

const positionView = (inv) => ({
  id: inv.id,
  ticker: inv.ticker,
  name: inv.name || inv.ticker,
  shares: inv.shares,
  cost_per_share: inv.purchase_price ?? null,
  purchase_date: inv.purchase_date || null,
  account: inv.platform || '',
});

async function listPositions(userId, id) {
  const portfolio = await requireManaged(userId, id);
  return (await positionDocs(userId, portfolio.id))
    .sort((a, b) => (a.ticker || '').localeCompare(b.ticker || ''))
    .map(positionView);
}

// What a position looks like after one more buy: shares add up and the cost
// per share becomes the average paid. Pure.
function mergeBuy(existing, buy) {
  const shares = (existing?.shares || 0) + buy.shares;
  const cost = (existing?.shares || 0) * (existing?.purchase_price || 0) + buy.shares * buy.price;
  return {
    shares,
    purchase_price: shares > 0 ? cost / shares : 0,
    buys: [...(existing?.buys || []), { shares: buy.shares, price: buy.price, date: buy.date }],
  };
}

// Records a purchase in a managed portfolio. `betFor(ticker)` resolves the
// bet the purchase belongs to, or throws or returns null when there is
// none it may be bought under, so every position has a thesis behind it.
// Adds to the position if one exists.
async function recordBuy(userId, id, body, { lookup, betFor }) {
  const portfolio = await requireManaged(userId, id);
  const fields = cleanPosition({ ticker: body.ticker, shares: body.shares, cost_per_share: body.price, purchase_date: body.date, account: body.account });
  const bet = await betFor(fields.ticker);
  if (!bet) throw fail(409, `${fields.ticker} is not in any open bet. Add it to a bet's basket first, then record the buy.`);
  const buy = { shares: fields.shares, price: fields.purchase_price, date: fields.purchase_date || new Date().toISOString().slice(0, 10) };

  const existing = (await positionDocs(userId, portfolio.id)).find(p => p.ticker === fields.ticker);
  if (existing) {
    const merged = mergeBuy(existing, buy);
    const patch = { ...merged };
    if (fields.platform) patch.platform = fields.platform;
    await db.collection('investments').doc(existing.id).update(patch);
    return { position: positionView({ ...existing, ...patch }), bet_id: bet.id, portfolio: await get(userId, portfolio.id) };
  }
  const quote = await lookup(fields.ticker).catch(() => ({ error: true }));
  const data = {
    user_id: userId,
    portfolio_id: portfolio.id,
    ticker: fields.ticker,
    name: quote?.name || fields.ticker,
    ...mergeBuy(null, buy),
    purchase_date: buy.date,
    platform: fields.platform ?? '',
    category: 'growth',
    current_price: quote?.price ?? null,
    created_at: new Date().toISOString(),
  };
  const docId = randomUUID();
  await db.collection('investments').doc(docId).set(data);
  return { position: positionView({ id: docId, ...data }), bet_id: bet.id, portfolio: await get(userId, portfolio.id) };
}

// `lookup(ticker)` resolves { name, price } or { error }; injected so the
// route can use the quote service and checks can run without the network.
// Used by checks and scripts; the page records buys instead.
async function addPosition(userId, id, body, lookup) {
  const portfolio = await requireManaged(userId, id);
  const fields = cleanPosition(body);
  const quote = await lookup(fields.ticker).catch(() => ({ error: true }));
  const now = new Date().toISOString();
  const data = {
    user_id: userId,
    portfolio_id: portfolio.id,
    ticker: fields.ticker,
    name: quote?.name || fields.ticker,
    shares: fields.shares,
    purchase_price: fields.purchase_price,
    purchase_date: fields.purchase_date ?? null,
    platform: fields.platform ?? '',
    // Managed positions are plain taxable holdings: they are bucketed by
    // ticker into bets, never into the retirement Core.
    category: 'growth',
    current_price: quote?.price ?? null,
    created_at: now,
  };
  const docId = randomUUID();
  await db.collection('investments').doc(docId).set(data);
  return { ...positionView({ id: docId, ...data }), price_found: quote?.price != null };
}

async function loadPosition(userId, portfolioId, positionId) {
  const doc = await db.collection('investments').doc(String(positionId)).get();
  if (!doc.exists || doc.data().user_id !== userId || !belongsTo(doc.data(), portfolioId)) throw fail(404, 'Position not found');
  return doc;
}

async function updatePosition(userId, id, positionId, body) {
  const portfolio = await requireManaged(userId, id);
  const doc = await loadPosition(userId, portfolio.id, positionId);
  const fields = cleanPosition(body, { partial: true });
  if (Object.keys(fields).length === 0) throw fail(400, 'Nothing to update');
  // A position's ticker is fixed: a different ticker is a different buy,
  // recorded from its bet.
  if (fields.ticker && fields.ticker !== doc.data().ticker) throw fail(400, 'A position cannot change ticker. Remove it and record the buy from the bet instead.');
  await doc.ref.update(fields);
  return positionView({ id: doc.id, ...doc.data(), ...fields });
}

async function removePosition(userId, id, positionId) {
  const portfolio = await requireManaged(userId, id);
  const doc = await loadPosition(userId, portfolio.id, positionId);
  await doc.ref.delete();
}

module.exports = {
  MINE, MINE_PORTFOLIO, belongsTo,
  list, get, create, update, remove,
  listPositions, addPosition, updatePosition, removePosition, recordBuy,
  // exported for checks
  cleanPosition, cleanName, cleanAmount, mergeBuy, view,
};
