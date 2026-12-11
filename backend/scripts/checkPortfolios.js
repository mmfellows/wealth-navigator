// Checks for portfolios.
//
//   node backend/scripts/checkPortfolios.js            offline checks only
//   node backend/scripts/checkPortfolios.js <userId>   also creates a
//       throwaway managed portfolio for that user, checks that it never
//       leaks into their own figures, and deletes it again

const assert = require('node:assert/strict');
const portfolios = require('../services/portfolios');

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};
const throwsStatus = (fn, status) => {
  try { fn(); } catch (err) { assert.equal(err.statusCode, status); return; }
  assert.fail('expected an error');
};

(async () => {
  await check('a position with no portfolio is the user\'s own; a tagged one is not', () => {
    assert.equal(portfolios.belongsTo({}), true);
    assert.equal(portfolios.belongsTo({ portfolio_id: null }), true);
    assert.equal(portfolios.belongsTo({ portfolio_id: 'p1' }), false);
    assert.equal(portfolios.belongsTo({ portfolio_id: 'p1' }, 'p1'), true);
    assert.equal(portfolios.belongsTo({}, 'p1'), false);
    assert.equal(portfolios.belongsTo({ portfolio_id: 'p2' }, 'p1'), false);
  });

  await check('position input is validated', () => {
    const ok = portfolios.cleanPosition({ ticker: ' avav ', shares: '10', cost_per_share: '250.5', purchase_date: '2026-12-01', account: ' Schwab ' });
    assert.deepEqual(ok, { ticker: 'AVAV', shares: 10, purchase_price: 250.5, purchase_date: '2026-12-01', platform: 'Schwab' });
    throwsStatus(() => portfolios.cleanPosition({ ticker: 'not a ticker', shares: 1, cost_per_share: 1 }), 400);
    throwsStatus(() => portfolios.cleanPosition({ ticker: 'AVAV', shares: 0, cost_per_share: 1 }), 400);
    throwsStatus(() => portfolios.cleanPosition({ ticker: 'AVAV', shares: 1, cost_per_share: -1 }), 400);
    throwsStatus(() => portfolios.cleanPosition({ ticker: 'AVAV', shares: 1, cost_per_share: 1, purchase_date: 'last week' }), 400);
    assert.deepEqual(portfolios.cleanPosition({ shares: 5 }, { partial: true }), { shares: 5 });
  });

  await check('names and cash are validated', () => {
    assert.equal(portfolios.cleanName('  Parents '), 'Parents');
    throwsStatus(() => portfolios.cleanName(''), 400);
    throwsStatus(() => portfolios.cleanName('mine'), 400);
    assert.equal(portfolios.cleanAmount('1000.456'), 1000.46);
    throwsStatus(() => portfolios.cleanAmount(-1), 400);
    throwsStatus(() => portfolios.cleanAmount('abc'), 400);
  });

  await check('uninvested cash is the funded amount less what positions cost', () => {
    assert.deepEqual(portfolios.view({ id: 'p', name: 'P', funded: 100000 }, 1500), { id: 'p', name: 'P', is_default: false, funded: 100000, invested_cost: 1500, option_income: 0, pledged_to_puts: 0, cash: 98500, free_cash: 98500, over_by: 0 });
    // Premium taken in adds to cash; an open put ties some of it up.
    const withPut = portfolios.view({ id: 'p', name: 'P', funded: 100000 }, 1500, { income: 120, pledged: 14000 });
    assert.equal(withPut.cash, 98620);
    assert.equal(withPut.free_cash, 84620);
    const over = portfolios.view({ id: 'p', name: 'P', funded: 1000 }, 1500);
    assert.equal(over.cash, 0);
    assert.equal(over.over_by, 500);
    // Documents written before `funded` existed stored the amount as cash.
    assert.equal(portfolios.view({ id: 'p', name: 'P', cash: 5000 }, 0).funded, 5000);
  });

  await check('a second buy adds shares and averages the cost', () => {
    const first = portfolios.mergeBuy(null, { shares: 100, price: 10, date: '2026-12-01' });
    assert.deepEqual(first, { shares: 100, purchase_price: 10, buys: [{ shares: 100, price: 10, date: '2026-12-01' }] });
    const second = portfolios.mergeBuy(first, { shares: 50, price: 16, date: '2026-12-10' });
    assert.equal(second.shares, 150);
    assert.equal(second.purchase_price, 12);
    assert.equal(second.buys.length, 2);
  });

  await check('plan rows show target, bought, remaining and distance from the entry price', () => {
    const buyPlan = require('../services/buyPlan');
    const bet = { tickers: ['AAA', 'BBB', 'CCC'] };
    const plan = { AAA: { target: 5000, entry: 20 }, BBB: { target: 1000, entry: null } };
    const holdings = [
      { ticker: 'AAA', quantity: 100, current_value: 1800, cost_basis_total: 2000 },
      { ticker: 'BBB', quantity: 10, current_value: 1500, cost_basis_total: null },
    ];
    const [a, b, c] = buyPlan.planRows(bet, plan, holdings, { AAA: 18, BBB: 150, CCC: 7 });
    assert.equal(a.bought, 2000); assert.equal(a.remaining, 3000); assert.equal(a.pct_from_entry, -10); assert.equal(a.at_or_below_entry, true);
    assert.equal(a.shares_to_buy, 166.67);
    // No cost basis from the brokerage: progress falls back to current value, and the target is met.
    assert.equal(b.bought, 1500); assert.equal(b.bought_is_cost, false); assert.equal(b.remaining, 0); assert.equal(b.pct_from_entry, null);
    assert.equal(c.target, 0); assert.equal(c.remaining, 0); assert.equal(c.price, 7);
  });

  await check('a put on a plan row shows its collateral, days left and where the price sits against the strike', () => {
    const buyPlan = require('../services/buyPlan');
    const put = { id: 'o1', underlying: 'AAA', strategy: 'cash_secured_put', status: 'open', contracts: 2, strike: 20, premium: 0.6, expiration: '2026-12-31' };
    const view = buyPlan.optionView(put, 22, '2026-12-11');
    assert.equal(view.collateral, 4000);
    assert.equal(view.premium_total, 120);
    assert.equal(view.days_to_expiry, 20);
    assert.equal(view.net_cost_per_share, 19.4);
    assert.equal(view.price_vs_strike_pct, 10);
    assert.equal(view.in_the_money, false);
    assert.equal(buyPlan.optionView(put, 19, '2026-12-11').in_the_money, true);
    assert.equal(buyPlan.optionView(put, 19, '2027-01-02').expired, true);

    const bet = { tickers: ['AAA', 'BBB', 'CCC'] };
    const plan = { AAA: { target: 5000, entry: 20 }, BBB: { target: 1000, entry: null }, CCC: { target: 500, entry: null } };
    const holdings = [{ ticker: 'BBB', quantity: 5, current_value: 400, cost_basis_total: 400 }, { ticker: 'CCC', quantity: 5, current_value: 600, cost_basis_total: 500 }];
    const [a, b, c] = buyPlan.planRows(bet, plan, holdings, { AAA: 22, BBB: 80, CCC: 120 }, [put, { ...put, id: 'o2', underlying: 'ZZZ' }]);
    assert.equal(a.options.length, 1);
    assert.equal(a.pledged_to_puts, 4000);
    assert.equal(a.remaining_after_puts, 1000);
    assert.equal(a.stage, 'put_open');
    assert.equal(b.stage, 'partly_bought');
    assert.equal(c.stage, 'filled');
    assert.equal(buyPlan.planRows(bet, plan, [], { AAA: 22 }, [])[0].stage, 'waiting');
  });

  await check('net cost is what was paid for the shares less option premium kept', () => {
    const buyPlan = require('../services/buyPlan');
    const trades = [
      // Assigned put: 100 shares at 20, $60 premium kept.
      { underlying: 'AAA', strategy: 'cash_secured_put', status: 'closed', close_method: 'assigned', contracts: 1, strike: 20, premium: 0.6 },
      // Expired put: $40 kept, no shares.
      { underlying: 'AAA', strategy: 'cash_secured_put', status: 'closed', close_method: 'expired', contracts: 1, strike: 18, premium: 0.4 },
      // Bought back: took in $100, paid $30.
      { underlying: 'AAA', strategy: 'covered_call', status: 'closed', close_method: 'bought_back', contracts: 1, strike: 25, premium: 1.0, close_price: 0.3 },
      // Still open: $50 already received.
      { underlying: 'AAA', strategy: 'cash_secured_put', status: 'open', contracts: 1, strike: 19, premium: 0.5, expiration: '2027-01-15' },
      // Planned: nothing received yet. Another ticker: not counted.
      { underlying: 'AAA', strategy: 'cash_secured_put', status: 'planned', contracts: 1, strike: 17, premium: 9, expiration: '2027-01-15' },
      { underlying: 'ZZZ', strategy: 'cash_secured_put', status: 'open', contracts: 1, strike: 5, premium: 9, expiration: '2027-01-15' },
    ];
    assert.equal(buyPlan.optionPremium(trades, 'AAA'), 220);
    // Own linked accounts: the brokerage has already lowered the basis for the assigned put.
    assert.equal(buyPlan.optionPremium(trades, 'AAA', { brokerAdjusts: true }), 160);

    const holdings = [{ ticker: 'AAA', quantity: 100, current_value: 2100, cost_basis_total: 2000 }];
    const [row] = buyPlan.planRows({ tickers: ['AAA'] }, { AAA: { target: 5000, entry: null } }, holdings, { AAA: 21 }, trades);
    assert.equal(row.bought, 2000);
    assert.equal(row.option_premium, 220);
    assert.equal(row.net_cost, 1780);
    assert.equal(row.net_cost_per_share, 17.8);
    assert.equal(row.cost_per_share, 20);
    // Progress against the target still counts what was paid for shares, not the net.
    assert.equal(row.remaining, 3000);
    // Only options still in play are listed on the row.
    assert.deepEqual(row.options.map(o => o.status).sort(), ['open', 'planned']);
    // Premium with no shares bought is money in.
    const [none] = buyPlan.planRows({ tickers: ['AAA'] }, {}, [], { AAA: 21 }, [trades[1]]);
    assert.equal(none.net_cost, -40);
    assert.equal(none.net_cost_per_share, null);
  });

  await check('a bet is watched for the portfolios chosen, or inferred from its targets', () => {
    const buyPlan = require('../services/buyPlan');
    const ids = ['mine', 'p1', 'p2'];
    assert.deepEqual(buyPlan.watchedFor({ portfolios: ['p1', 'gone'] }, ids), ['p1']);
    assert.deepEqual(buyPlan.watchedFor({ portfolios: [] , plan: { p1: { AAA: { target: 1 } } } }, ids), [], 'an explicit empty list wins');
    assert.deepEqual(buyPlan.watchedFor({ plan: { p2: { AAA: { target: 1 } }, mine: {} } }, ids), ['p2']);
    assert.deepEqual(buyPlan.watchedFor({}, ids), []);
    // A ticker with no target is being watched; held with no target is holding.
    const [watching] = buyPlan.planRows({ tickers: ['AAA'] }, {}, [], { AAA: 5 }, []);
    assert.equal(watching.stage, 'watching');
    const [holding] = buyPlan.planRows({ tickers: ['AAA'] }, {}, [{ ticker: 'AAA', quantity: 3, current_value: 15, cost_basis_total: 12 }], { AAA: 5 }, []);
    assert.equal(holding.stage, 'holding');
  });

  await check('targets must be for tickers in the basket', () => {
    const buyPlan = require('../services/buyPlan');
    const bet = { tickers: ['AAA', 'BBB'] };
    assert.deepEqual(buyPlan.cleanTargets(bet, { aaa: { target: '5000', entry: '' }, BBB: { target: 0, entry: null } }), { AAA: { target: 5000, entry: null } });
    throwsStatus(() => buyPlan.cleanTargets(bet, { ZZZ: { target: 1 } }), 400);
    throwsStatus(() => buyPlan.cleanTargets(bet, { AAA: { target: -1 } }), 400);
    throwsStatus(() => buyPlan.cleanTargets(bet, { AAA: { target: 1, entry: 0 } }), 400);
  });

  const userId = process.argv[2];
  if (userId) {
    const analyst = require('../services/analystService');
    const { computeByBet } = require('../services/portfolioByBet');
    const { computeSnapshot } = require('../services/snapshotService');
    const { ensureSyntheticCoreBet } = require('../routes/bets');
    const lookup = async () => ({ name: 'Check Co', price: 10 });
    await ensureSyntheticCoreBet(userId);

    const before = { snapshot: await computeSnapshot(userId), byBet: await computeByBet(userId) };
    let created = null;
    try {
      await check('a managed portfolio and its positions never reach the user\'s own figures', async () => {
        created = await portfolios.create(userId, { name: `zz-check-${Date.now()}`, funded: 1300 });
        const position = await portfolios.addPosition(userId, created.id, { ticker: 'ZZCHK', shares: 100, cost_per_share: 8 }, lookup);
        assert.equal(position.ticker, 'ZZCHK');

        const snapshot = await computeSnapshot(userId);
        assert.equal(Math.round(snapshot.net_worth), Math.round(before.snapshot.net_worth), 'net worth changed');
        assert.equal(Math.round(snapshot.assets.total), Math.round(before.snapshot.assets.total), 'total assets changed');
        const own = await computeByBet(userId);
        assert.equal(Math.round(own.totals.current_value), Math.round(before.byBet.totals.current_value), 'own holdings total changed');
        assert.ok(!own.buckets.some(b => b.holdings.some(h => h.ticker === 'ZZCHK')), 'managed position shown among own holdings');

        const managed = await computeByBet(userId, { portfolioId: created.id });
        const all = managed.buckets.flatMap(b => b.holdings);
        assert.deepEqual(all.map(h => h.ticker), ['ZZCHK']);
        assert.ok(!managed.buckets.some(b => b.bet.type === 'Core'), 'a managed portfolio has no retirement Core');
        assert.ok(all.every(h => h.source === 'manual'));

        const exposure = await analyst.getPortfolioExposure(userId, created.id);
        assert.equal(exposure.managed_for_someone_else, true);
        assert.equal(exposure.cash, 500);
        assert.equal(exposure.net_worth, undefined);
        assert.ok(Math.abs(exposure.portfolio_total - exposure.invested_total - 500) < 0.01);

        // Funded 1300, 100 shares at 8 bought: 500 left.
        assert.equal((await portfolios.get(userId, created.id)).cash, 500);
        await assert.rejects(
          () => portfolios.recordBuy(userId, created.id, { ticker: 'ZZNOBET', shares: 1, price: 1 }, { lookup, betFor: async () => null }),
          e => e.statusCode === 409,
          'a buy of a ticker in no bet must be refused',
        );
        const bought = await portfolios.recordBuy(userId, created.id, { ticker: 'ZZCHK', shares: 100, price: 4 }, { lookup, betFor: async () => ({ id: 'bet' }) });
        assert.equal(bought.position.shares, 200);
        assert.equal(bought.position.cost_per_share, 6);
        assert.equal(bought.portfolio.cash, 100);

        assert.equal((await portfolios.listPositions(userId, created.id)).length, 1);
        await assert.rejects(() => portfolios.remove(userId, created.id), e => e.statusCode === 409);
        await assert.rejects(() => portfolios.listPositions(userId, 'mine'), e => e.statusCode === 400);
        await assert.rejects(() => portfolios.listPositions('someone-else', created.id), e => e.statusCode === 404);
      });
    } finally {
      if (created) {
        for (const p of await portfolios.listPositions(userId, created.id)) await portfolios.removePosition(userId, created.id, p.id);
        await portfolios.remove(userId, created.id);
      }
    }
    await check('the throwaway portfolio is gone', async () => {
      assert.ok(!(await portfolios.list(userId)).some(p => p.name.startsWith('zz-check-')));
    });
  }

  for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
  const failed = results.filter(r => r[0] !== 'ok').length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
