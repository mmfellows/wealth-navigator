// Portfolios — separate pools of money that share one set of bets.
//
//   mine      the default. Everything that comes from linked accounts, plus
//             hand-entered positions that carry no portfolio. It has no
//             document; it always exists.
//   managed   money the user invests for someone else (e.g. "Parents").
//             A document in `portfolios`, with positions entered by hand as
//             `investments` documents that carry its id in `portfolio_id`,
//             and an uninvested cash figure on the portfolio itself.
//
// A managed portfolio is never part of the user's own net worth, cash,
// allocation or options coverage: every reader of `investments` goes through
// belongsTo() so that stays true in one place.

const { randomUUID } = require('crypto');
const { db, docToObj } = require('./database');

const MINE = 'mine';
const MINE_PORTFOLIO = { id: MINE, name: 'Mine', is_default: true, cash: null };
const TICKER_RE = /^[A-Z0-9.\-^=]{1,12}$/;

const col = () => db.collection('portfolios');

// Whether a hand-entered position belongs to a portfolio.
const belongsTo = (investment, portfolioId = MINE) => (investment.portfolio_id || MINE) === portfolioId;

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

async function list(userId) {
  const snap = await col().where('user_id', '==', userId).get();
  const managed = snap.docs.map(docToObj)
    .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))
    .map(p => ({ id: p.id, name: p.name, is_default: false, cash: p.cash || 0 }));
  return [MINE_PORTFOLIO, ...managed];
}

// The portfolio, or null if the id is not one of this user's.
async function get(userId, id) {
  if (!id || id === MINE) return MINE_PORTFOLIO;
  const doc = await col().doc(String(id)).get();
  if (!doc.exists || doc.data().user_id !== userId) return null;
  const p = docToObj(doc);
  return { id: p.id, name: p.name, is_default: false, cash: p.cash || 0 };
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

function cleanCash(raw) {
  const cash = Number(raw);
  if (!Number.isFinite(cash) || cash < 0) throw fail(400, 'Cash must be zero or more');
  return Math.round(cash * 100) / 100;
}

async function create(userId, body) {
  const name = cleanName(body?.name);
  const existing = await list(userId);
  if (existing.some(p => p.name.toLowerCase() === name.toLowerCase())) throw fail(409, `There is already a portfolio called "${name}"`);
  const now = new Date().toISOString();
  const data = { user_id: userId, name, cash: body?.cash != null ? cleanCash(body.cash) : 0, created_at: now, updated_at: now };
  const ref = await col().add(data);
  return { id: ref.id, name, is_default: false, cash: data.cash };
}

async function update(userId, id, body) {
  const portfolio = await requireManaged(userId, id);
  const patch = {};
  if (body?.name !== undefined) {
    patch.name = cleanName(body.name);
    const others = (await list(userId)).filter(p => p.id !== portfolio.id);
    if (others.some(p => p.name.toLowerCase() === patch.name.toLowerCase())) throw fail(409, `There is already a portfolio called "${patch.name}"`);
  }
  if (body?.cash !== undefined) patch.cash = cleanCash(body.cash);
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

// `lookup(ticker)` resolves { name, price } or { error }; injected so the
// route can use the quote service and checks can run without the network.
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

async function updatePosition(userId, id, positionId, body, lookup) {
  const portfolio = await requireManaged(userId, id);
  const doc = await loadPosition(userId, portfolio.id, positionId);
  const fields = cleanPosition(body, { partial: true });
  if (Object.keys(fields).length === 0) throw fail(400, 'Nothing to update');
  if (fields.ticker && fields.ticker !== doc.data().ticker) {
    const quote = await lookup(fields.ticker).catch(() => ({ error: true }));
    fields.name = quote?.name || fields.ticker;
    fields.current_price = quote?.price ?? null;
  }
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
  listPositions, addPosition, updatePosition, removePosition,
  // exported for checks
  cleanPosition, cleanName, cleanCash,
};
