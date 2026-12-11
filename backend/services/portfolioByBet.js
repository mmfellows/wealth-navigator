// Holdings bucketed into bets, with value, cost basis and gain/loss per
// bucket. Shared by GET /api/portfolio/by-bet (the Bets page) and the
// portfolio analyst, so both always show the same position numbers.
//
// Bucketing rule:
//   1. If a holding lives in a retirement-type account -> Core (always wins)
//   2. Otherwise: first user-defined bet whose tickers include the symbol
//   3. Otherwise: Unallocated

const { db, docToObj } = require('./database');
const stockService = require('./stockService');
const { MINE, belongsTo } = require('./portfolios');

// Account subtypes that auto-route into the synthetic Core bet.
// Plaid normalizes subtypes to lowercase strings.
const RETIREMENT_SUBTYPES = new Set([
  '401k', '401a', '403b', 'ira', 'roth', 'roth 401k',
  'sep ira', 'simple ira', 'sarsep', 'tsp', 'thrift savings plan',
  '529', 'hsa', 'pension', 'retirement',
]);

const isRetirementAccount = (account) => {
  if (!account) return false;
  return RETIREMENT_SUBTYPES.has((account.subtype || '').toLowerCase());
};

// `live: true` re-prices every Plaid holding with a fresh quote; otherwise
// the institution's stored price is used. Callers must have ensured the
// synthetic Core bet exists (routes/bets.ensureSyntheticCoreBet).
//
// `portfolioId` picks whose money is bucketed. The default is the user's
// own: linked accounts plus their hand-entered positions. A managed
// portfolio holds only its own hand-entered positions, has no retirement
// Core, and its bets are the same bets.
async function computeByBet(userId, { live = false, portfolioId = MINE } = {}) {
  const own = portfolioId === MINE;
  const [betsSnap, holdingsSnap, securitiesSnap, accountsSnap, manualSnap] = await Promise.all([
    db.collection('bets').where('user_id', '==', userId).get(),
    db.collection('plaid_holdings').where('user_id', '==', userId).get(),
    db.collection('plaid_securities').where('user_id', '==', userId).get(),
    db.collection('plaid_accounts').where('user_id', '==', userId).get(),
    db.collection('investments').where('user_id', '==', userId).get(),
  ]);

  const bets = betsSnap.docs.map(docToObj);
  const plaidHoldings = own ? holdingsSnap.docs : [];
  const manualDocs = manualSnap.docs.filter(d => belongsTo(d.data(), portfolioId));
  const securitiesById = new Map(securitiesSnap.docs.map(d => [d.data().security_id, d.data()]));
  const accountsById = new Map(accountsSnap.docs.map(d => [d.data().account_id, d.data()]));

  // Index ticker → bet for fast bucketing. Closed bets are excluded.
  const tickerToBet = new Map();
  let coreBet = null;
  const userBets = [];
  for (const bet of bets) {
    if (bet.is_synthetic && bet.type === 'Core') { if (own) coreBet = bet; continue; }
    if (bet.status === 'closed') continue;
    userBets.push(bet);
    for (const t of bet.tickers || []) {
      if (!tickerToBet.has(t)) tickerToBet.set(t, bet);
    }
  }

  // Initialize buckets
  const initBucket = (bet) => ({
    bet,
    holdings: [],
    cost_basis: 0,
    current_value: 0,
  });
  const buckets = new Map();
  if (coreBet) buckets.set(coreBet.id, initBucket(coreBet));
  for (const bet of userBets) buckets.set(bet.id, initBucket(bet));
  const unallocated = initBucket({
    id: '__unallocated__',
    name: 'Unallocated',
    type: 'Unallocated',
    tickers: [],
    status: 'active',
    is_synthetic: true,
  });

  // Refresh stock prices. Manual investments always use best-effort live
  // prices. Plaid holdings use the institution's stored price unless the
  // caller asks for live with ?live=true, in which case we pull fresh
  // quotes for every distinct ticker.
  const useLive = Boolean(live);
  const tickersToPrice = new Set();
  manualDocs.forEach(d => {
    const inv = d.data();
    if (inv.ticker) tickersToPrice.add(inv.ticker.toUpperCase());
  });
  if (useLive) {
    for (const doc of plaidHoldings) {
      const sec = securitiesById.get(doc.data().security_id);
      const t = (sec?.ticker_symbol || '').toUpperCase();
      if (t && !t.startsWith('CUR:')) tickersToPrice.add(t);
    }
  }
  let livePrices = {};
  try {
    livePrices = await stockService.getMultiplePrices(Array.from(tickersToPrice));
  } catch (e) {
    // non-fatal — fall back to stored current_price
  }

  // Plaid holdings → buckets
  for (const doc of plaidHoldings) {
    const h = doc.data();
    const sec = securitiesById.get(h.security_id);
    const acct = accountsById.get(h.account_id);
    const ticker = (sec?.ticker_symbol || '').toUpperCase();
    const livePrice = useLive ? livePrices[ticker] : null;
    const price = livePrice ?? h.institution_price ?? sec?.close_price ?? null;
    const value = livePrice != null && h.quantity != null
      ? livePrice * h.quantity
      : (h.institution_value ?? (price != null && h.quantity != null ? price * h.quantity : null));
    // Plaid returns `cost_basis` as the position's total cost basis (not
    // per-share) for the brokerages we support (Schwab, E*TRADE). Treat it
    // as total and derive per-share from quantity.
    const costBasis = h.cost_basis ?? null;
    const costBasisPerShare = costBasis != null && h.quantity ? costBasis / h.quantity : null;

    const holdingRow = {
      source: 'plaid',
      holding_id: doc.id,
      ticker,
      name: sec?.name || ticker || 'Unknown',
      type: sec?.type || '',
      quantity: h.quantity,
      cost_basis_per_share: costBasisPerShare,
      cost_basis_total: costBasis,
      current_price: price,
      current_value: value,
      account_name: acct?.name || acct?.official_name || '',
      account_subtype: acct?.subtype || '',
      institution_name: acct?.institution_name || '',
      is_retirement: isRetirementAccount(acct),
    };

    let bucket;
    if (isRetirementAccount(acct) && coreBet) {
      bucket = buckets.get(coreBet.id);
    } else if (ticker && tickerToBet.has(ticker)) {
      bucket = buckets.get(tickerToBet.get(ticker).id);
    } else {
      bucket = unallocated;
    }

    bucket.holdings.push(holdingRow);
    if (value != null) bucket.current_value += value;
    if (costBasis != null) bucket.cost_basis += costBasis;
  }

  // Manual investments → buckets (off-platform holdings keep working)
  for (const doc of manualDocs) {
    const inv = doc.data();
    const ticker = (inv.ticker || '').toUpperCase();
    const price = livePrices[ticker] ?? inv.current_price ?? inv.purchase_price;
    const value = (inv.shares || 0) * (price || 0);
    const costBasis = (inv.shares || 0) * (inv.purchase_price || 0);

    const holdingRow = {
      source: 'manual',
      holding_id: doc.id,
      ticker,
      name: inv.name || ticker,
      type: inv.category || '',
      quantity: inv.shares,
      cost_basis_per_share: inv.purchase_price,
      cost_basis_total: costBasis,
      current_price: price,
      current_value: value,
      account_name: inv.platform || '',
      account_subtype: inv.category === 'retirement' ? 'ira' : '',
      institution_name: inv.platform || '',
      is_retirement: inv.category === 'retirement',
    };

    let bucket;
    if (inv.category === 'retirement' && coreBet) {
      bucket = buckets.get(coreBet.id);
    } else if (ticker && tickerToBet.has(ticker)) {
      bucket = buckets.get(tickerToBet.get(ticker).id);
    } else {
      bucket = unallocated;
    }

    bucket.holdings.push(holdingRow);
    bucket.current_value += value;
    bucket.cost_basis += costBasis;
  }

  // Finalize each bucket: compute pnl + sort holdings
  const finalize = (b) => {
    const pnl = b.current_value - b.cost_basis;
    const pnlPct = b.cost_basis > 0 ? (pnl / b.cost_basis) * 100 : 0;
    b.holdings.sort((a, c) => (c.current_value || 0) - (a.current_value || 0));
    return { ...b, pnl, pnl_pct: pnlPct };
  };

  const buckets_out = [];
  if (coreBet) buckets_out.push(finalize(buckets.get(coreBet.id)));
  for (const bet of userBets) {
    const b = buckets.get(bet.id);
    // A bet shows here when it holds something, or when it is active (the
    // user means to buy it, so an empty row is a prompt). Potential bets
    // with nothing bought stay off the page.
    if (b.holdings.length > 0 || bet.status === 'active') buckets_out.push(finalize(b));
  }
  if (unallocated.holdings.length > 0) buckets_out.push(finalize(unallocated));

  // Top-line totals so the UI doesn't have to re-sum
  const totals = buckets_out.reduce((acc, b) => {
    acc.cost_basis += b.cost_basis;
    acc.current_value += b.current_value;
    return acc;
  }, { cost_basis: 0, current_value: 0 });
  totals.pnl = totals.current_value - totals.cost_basis;
  totals.pnl_pct = totals.cost_basis > 0 ? (totals.pnl / totals.cost_basis) * 100 : 0;

  return { buckets: buckets_out, totals };
}

module.exports = { computeByBet, isRetirementAccount, RETIREMENT_SUBTYPES };
