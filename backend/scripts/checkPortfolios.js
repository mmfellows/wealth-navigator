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
    assert.equal(portfolios.cleanCash('1000.456'), 1000.46);
    throwsStatus(() => portfolios.cleanCash(-1), 400);
    throwsStatus(() => portfolios.cleanCash('abc'), 400);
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
        created = await portfolios.create(userId, { name: `zz-check-${Date.now()}`, cash: 500 });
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
