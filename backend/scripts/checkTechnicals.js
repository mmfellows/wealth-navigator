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

  await check('moving averages, MACD and Bollinger bands on known series', () => {
    assert.deepEqual(t.smaSeries([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
    assert.deepEqual(t.emaSeries([2, 4, 6, 8], 2).map(v => (v == null ? null : Math.round(v * 1000) / 1000)), [null, 3, 5, 7]);
    // A flat series: no momentum, price mid-band.
    const flat = new Array(60).fill(10);
    assert.equal(t.macd(flat).histogram, 0);
    assert.equal(t.bollinger(flat).percent_b, 0.5);
    // A steady climb: MACD line above zero, price in the upper half of the bands.
    const up = Array.from({ length: 80 }, (_, i) => 10 + i);
    assert.ok(t.macd(up).line > 0);
    assert.ok(t.bollinger(up).percent_b > 0.5);
    assert.equal(t.macd([1, 2, 3]), null);
  });

  await check('support sits below the price and resistance above, nearest first', () => {
    // A range between about 10 and 20, visited twice, ending mid-range at 15.
    const closes = [];
    for (let cycle = 0; cycle < 2; cycle++) {
      for (let v = 15; v <= 20; v += 0.25) closes.push(v);
      for (let v = 20; v >= 10; v -= 0.25) closes.push(v);
      for (let v = 10; v <= 15; v += 0.25) closes.push(v);
    }
    const daily = closes.map((c, i) => ({ d: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), c }));
    const { support, resistance } = t.levels(daily);
    assert.equal(support[0].level, 10); assert.equal(support[0].touches, 2);
    assert.equal(resistance[0].level, 20); assert.equal(resistance[0].touches, 2);
    assert.ok(support[0].pct_from_price < 0 && resistance[0].pct_from_price > 0);
  });

  await check('trend reports the price against its averages and the last 50/200 cross', () => {
    const closes = [...new Array(220).fill(10), ...Array.from({ length: 60 }, (_, i) => 10 + i * 0.5)];
    const daily = closes.map((c, i) => ({ d: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), c }));
    const tr = t.trend(daily, t.smaSeries(closes, 50), t.smaSeries(closes, 200));
    assert.ok(tr.price_vs_ma50_pct > 0 && tr.price_vs_ma200_pct > tr.price_vs_ma50_pct);
    assert.equal(tr.ma50_is_above_ma200, true);
    assert.equal(tr.last_50_200_cross.fifty_day_crossed, 'above');
  });

  await check('the analyst reading carries every indicator and no chart series', async () => {
    const reading = await t.readingFor('SPY');
    assert.equal(reading.daily, undefined); assert.equal(reading.weekly, undefined);
    for (const key of ['rsi', 'trend', 'levels', 'macd', 'bollinger', 'volume', 'returns', 'notes']) assert.ok(reading[key], `missing ${key}`);
    assert.ok(reading.trend.ma200 > 0);
    console.log(`  SPY vs 50d ${reading.trend.price_vs_ma50_pct}% · vs 200d ${reading.trend.price_vs_ma200_pct}% · support ${reading.levels.support.map(l => l.level).join(', ') || 'none'} · resistance ${reading.levels.resistance.map(l => l.level).join(', ') || 'none'} · vol ${reading.volume.ratio_to_avg}x`);
  });

  await check('a split the feed has not adjusted for is corrected, and one it has is left alone', () => {
    const day = (i) => new Date(Date.UTC(2026, 10, 10 + i)).toISOString().slice(0, 10);
    // A 1-for-35 reverse split on day 3, prices not adjusted by the feed.
    const raw = [0.23, 0.16, 0.097, 4.19, 3.8].map((c, i) => ({ d: day(i), c, v: 1000 }));
    const reverse = [{ date: day(3), numerator: 1, denominator: 35 }];
    const fixed = t.adjustForSplits(raw, reverse);
    assert.equal(fixed.applied.length, 1);
    assert.ok(Math.abs(fixed.points[2].c - 0.097 * 35) < 1e-9);
    assert.ok(Math.abs(fixed.points[2].v - 1000 / 35) < 1e-9);
    assert.equal(fixed.points[3].c, 4.19);
    // The step across the split is now an ordinary day's move, not 43 times.
    assert.ok(fixed.points[3].c / fixed.points[2].c < 2);
    // The same split when the feed already adjusted: nothing changes.
    const already = [8.05, 5.6, 3.4, 4.19, 3.8].map((c, i) => ({ d: day(i), c, v: 30 }));
    const untouched = t.adjustForSplits(already, reverse);
    assert.equal(untouched.applied.length, 0);
    assert.deepEqual(untouched.points, already);
    // A 4-for-1 forward split, unadjusted: earlier prices are divided by 4.
    const forward = t.adjustForSplits([400, 404, 101, 102].map((c, i) => ({ d: day(i), c, v: 10 })), [{ date: day(2), numerator: 4, denominator: 1 }]);
    assert.equal(forward.points[1].c, 101);
    assert.equal(forward.points[1].v, 40);
    // A split before the window starts has nothing to correct.
    assert.equal(t.adjustForSplits(raw, [{ date: '2020-01-01', numerator: 1, denominator: 10 }]).applied.length, 0);
    // The input is not modified.
    assert.equal(raw[0].c, 0.23);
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
