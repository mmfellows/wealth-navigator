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
    assert.deepEqual(portfolios.view({ id: 'p', name: 'P', funded: 100000 }, 1500), { id: 'p', name: 'P', is_default: false, funded: 100000, invested_cost: 1500, cash: 98500, over_by: 0 });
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
