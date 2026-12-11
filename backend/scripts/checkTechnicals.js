// Checks for price history and RSI.
//
//   node backend/scripts/checkTechnicals.js

const assert = require('node:assert/strict');
const t = require('../services/technicals');

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};

(async () => {
  await check('RSI matches the textbook worked example', () => {
    // Wilder's own example series (New Concepts in Technical Trading Systems),
    // as reproduced in most references: first RSI 70.46, then 66.25, 66.48.
    const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03];
    const rsi = t.rsiSeries(closes, 14);
    assert.equal(rsi[13], null);
    assert.ok(Math.abs(rsi[14] - 70.46) < 0.1, `first RSI ${rsi[14]}`);
    assert.ok(Math.abs(rsi[15] - 66.25) < 0.1, `second RSI ${rsi[15]}`);
    assert.ok(Math.abs(rsi[16] - 66.48) < 0.1, `third RSI ${rsi[16]}`);
  });

  await check('RSI is 100 for a series that only rises, 0 for one that only falls, null without enough history', () => {
    const up = Array.from({ length: 30 }, (_, i) => 10 + i);
    const down = Array.from({ length: 30 }, (_, i) => 100 - i);
    assert.equal(t.rsiSeries(up).at(-1), 100);
    assert.equal(t.rsiSeries(down).at(-1), 0);
    assert.ok(t.rsiSeries([1, 2, 3]).every(v => v === null));
  });

  await check('weekly closes are the last close of each Monday-to-Friday week', () => {
    assert.equal(t.weekOf('2026-12-11'), '2026-12-07'); // a Friday
    assert.equal(t.weekOf('2026-12-07'), '2026-12-07'); // a Monday
    const daily = [
      { d: '2026-11-30', c: 1 }, { d: '2026-12-04', c: 2 },
      { d: '2026-12-07', c: 3 }, { d: '2026-12-08', c: 4 }, { d: '2026-12-11', c: 5 },
    ];
    assert.deepEqual(t.toWeekly(daily), [{ d: '2026-12-04', c: 2 }, { d: '2026-12-11', c: 5 }]);
  });

  await check('a real ticker returns history, returns and both RSIs', async () => {
    const spy = await t.forTicker('SPY');
    assert.equal(spy.error, undefined, spy.error);
    assert.ok(spy.price > 0);
    assert.ok(spy.daily.length > 100 && spy.daily.length <= 130);
    assert.ok(spy.weekly.length > 90, `weekly points ${spy.weekly.length}`);
    for (const key of ['daily', 'weekly']) assert.ok(spy.rsi[key] > 0 && spy.rsi[key] < 100, `${key} RSI ${spy.rsi[key]}`);
    assert.equal(spy.daily.at(-1).rsi, spy.rsi.daily);
    assert.equal(spy.weekly.at(-1).rsi, spy.rsi.weekly);
    assert.ok(spy.week52_high >= spy.price && spy.week52_low <= spy.price);
    assert.ok((await t.forTicker('not a ticker')).error);
    console.log(`  SPY ${spy.price} · RSI daily ${spy.rsi.daily}, weekly ${spy.rsi.weekly} · 3m ${spy.returns['3m']}%`);
  });

  for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
  const failed = results.filter(r => r[0] !== 'ok').length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
