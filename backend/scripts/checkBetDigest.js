// Checks for the bets digest that need no Claude API key and no database.
//
//   node backend/scripts/checkBetDigest.js

const assert = require('node:assert/strict');
const digest = require('../services/betDigest');
const sources = require('../services/researchSources');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};

const BET = {
  id: 'bet1', name: 'Zebra-Quasar supercycle', type: 'Long', status: 'active', tickers: ['avav', 'KTOS'],
  thesis: 'Procurement shifts to xylophone drones.', invalidation: 'Two quarters of falling marmalade orders.',
};
const WINDOW = { since: '2026-12-07', until: '2026-12-14', days: 7 };
const POLICY = sources.policyFor(sources.cleanSettings({}), []);

check('it is due on Mondays at the chosen frequency and never when off', () => {
  const monday = new Date('2026-12-14T16:00:00Z'); const tuesday = new Date('2026-12-15T16:00:00Z');
  assert.equal(digest.isDue(monday, 'weekly'), true);
  assert.equal(digest.isDue(tuesday, 'weekly'), false);
  assert.equal(digest.isDue(monday, 'off'), false);
  // Every two weeks: one of two consecutive Mondays.
  assert.notEqual(digest.isDue(monday, 'biweekly'), digest.isDue(new Date('2026-12-21T16:00:00Z'), 'biweekly'));
  // Monthly: the first Monday only.
  assert.equal(digest.isDue(new Date('2027-01-04T16:00:00Z'), 'monthly'), true);
  assert.equal(digest.isDue(new Date('2027-01-11T16:00:00Z'), 'monthly'), false);
  assert.deepEqual(digest.windowFor(monday, 'weekly'), WINDOW);
  assert.equal(digest.windowFor(monday, 'biweekly').since, '2026-11-30');
  assert.equal(digest.nextSend('weekly', new Date('2026-12-11T10:00:00Z')), '2026-12-14');
  assert.equal(digest.nextSend('weekly', new Date('2026-12-14T17:00:00Z')), '2026-12-21', 'after the run time, today no longer counts');
  assert.equal(digest.nextSend('off'), null);
});

check('the research request is blind and limited to the approved sources', () => {
  const request = digest.buildResearchRequest(BET, WINDOW, POLICY);
  const wire = JSON.stringify(request);
  for (const leak of ['Zebra', 'Quasar', 'xylophone', 'marmalade', 'bet1']) assert.ok(!wire.includes(leak), `research request leaks "${leak}"`);
  assert.ok(wire.includes('AVAV') && wire.includes('KTOS') && wire.includes('2026-12-07'));
  assert.deepEqual(request.tools.map(t => t.name), ['web_search', 'web_fetch']);
  for (const t of request.tools) assert.deepEqual(t.allowed_domains, POLICY.allowed);
  assert.ok(request.system.includes('Nothing material in this window'));
});

check('the judging request sees the thesis but has no way to search', () => {
  const request = digest.buildJudgeRequest(BET, WINDOW, '## Developments\n- AVAV reported results.');
  const wire = JSON.stringify(request);
  assert.ok(wire.includes('xylophone') && wire.includes('marmalade') && wire.includes('AVAV reported results'));
  assert.deepEqual(request.tools.map(t => t.name), ['submit_update']);
  for (const phrase of ['Do not add developments', 'Do not say or imply buy, sell, hold']) assert.ok(request.system.includes(phrase), phrase);
});

check('what the model hands back is cleaned, and links not in the research are dropped', () => {
  const research = 'AVAV results ([filing, 2026-12-08](https://www.sec.gov/a)).';
  const update = digest.cleanUpdate({
    headline: ' A good week. ', nothing_material: false,
    items: [
      { ticker: 'avav', what: 'Raised guidance.', effect: 'helps', why: 'Orders are real.', source_title: 'filing', source_url: 'https://www.sec.gov/a', source_date: '2026-12-08' },
      { ticker: '', what: 'Rumour.', effect: 'amazing', why: '', source_title: 'blog', source_url: 'https://invented.example/x', source_date: 'last week' },
      { ticker: 'KTOS', what: '', effect: 'hurts', why: 'x', source_title: '', source_url: '', source_date: '' },
    ],
    catalysts: [{ date: '2026-12-20', date_confirmed: true, what: 'Vote.', source_title: 'filing', source_url: 'javascript:alert(1)' }],
    criteria: [{ criterion: 'Falling orders', status: 'banana', evidence: 'none' }],
  }, research);
  assert.equal(update.headline, 'A good week.');
  assert.equal(update.items.length, 2, 'an item with no text is dropped');
  assert.equal(update.items[0].ticker, 'AVAV');
  assert.equal(update.items[0].source_url, 'https://www.sec.gov/a');
  assert.equal(update.items[1].effect, 'neutral');
  assert.equal(update.items[1].source_url, '', 'a link that is not in the research must not survive');
  assert.equal(update.items[1].source_date, '');
  assert.equal(update.catalysts[0].source_url, '');
  assert.equal(update.criteria[0].status, 'cannot_tell');
  assert.deepEqual(digest.cleanUpdate(null).items, []);
});

const DIGEST = {
  window: WINDOW, source_mode: 'primary', skipped: [],
  bets: [
    {
      id: 'b1', name: 'Drones <test>', theme: 'Defense', has_thesis: true, has_criteria: true, ok: true, error: null,
      update: {
        headline: 'Orders grew.', nothing_material: false,
        items: [{ ticker: 'AVAV', what: 'Raised guidance.', effect: 'helps', why: 'Orders are real.', source_title: 'filing', source_url: 'https://www.sec.gov/a', source_date: '2026-12-08' },
          { ticker: 'KTOS', what: 'Lost a contract.', effect: 'hurts', why: 'Fewer orders.', source_title: '', source_url: '', source_date: '' }],
        catalysts: [{ date: '2026-12-20', date_confirmed: true, what: 'Shareholder vote.', source_title: '', source_url: '' }, { date: 'late February 2027', date_confirmed: false, what: 'Results.', source_title: '', source_url: '' }],
        criteria: [{ criterion: 'Falling orders', status: 'partly_met', evidence: 'KTOS orders fell.' }, { criterion: 'Budget cut', status: 'not_met', evidence: '' }],
      },
      tickers: [{ ticker: 'AVAV', price: 250.5, change_1w: -3.2, change_1m: 1, rsi_daily: 40, standing: [
        { portfolio: 'Mine', stage: 'waiting', target: 5000, bought: 0, entry: 260, pct_from_entry: -3.7, at_or_below_entry: true, puts: [{ status: 'open', strike: 240, expiration: '2027-01-15', days_to_expiry: 32, price_vs_strike_pct: 4.4 }] },
      ] }],
    },
    { id: 'b2', name: 'Solar', theme: '', has_thesis: true, has_criteria: false, ok: false, error: 'ran out of time', update: null, tickers: [{ ticker: 'ENPH', price: 20, change_1w: 1, change_1m: null, rsi_daily: null, standing: [] }] },
    { id: 'b3', name: 'Quiet', theme: '', has_thesis: true, has_criteria: false, ok: true, error: null, update: { headline: '', nothing_material: true, items: [], catalysts: [], criteria: [] }, tickers: [] },
  ],
};

check('the top of the email picks out met criteria, entries reached and events within two weeks', () => {
  const a = digest.attention(DIGEST);
  assert.deepEqual(a.criteria.map(c => c.criterion), ['Falling orders']);
  assert.deepEqual(a.entries.map(e => e.ticker), ['AVAV']);
  assert.deepEqual(a.soon.map(s => s.what), ['Shareholder vote.'], 'unconfirmed or distant dates are not flagged');
});

check('the email renders every part, escapes text and never advises', () => {
  const { subject, html } = digest.renderDigest(DIGEST, 'https://app.example');
  assert.ok(subject.includes('Dec 7 to Dec 14') && subject.includes('2 to look at'));
  for (const piece of ['Worth a look first', 'Drones &lt;test&gt;', 'Helps the thesis', 'Hurts the thesis', 'Partly met', 'Not met', 'At or below entry', 'Coming up',
    'date not confirmed', 'ran out of time', 'Nothing material in the approved sources', 'https://app.example/bets/b1', 'put at $240', 'only your approved sources', 'not advice to buy or sell']) {
    assert.ok(html.includes(piece), `missing: ${piece}`);
  }
  assert.ok(!html.includes('<test>'), 'bet names must be escaped');
  assert.ok(!/\b(you should|we recommend|buy now|sell now)\b/i.test(html));
  // No criteria written is said plainly, not left blank.
  assert.ok(html.includes('No "what would prove me wrong" criteria'));
  // An empty digest still renders.
  assert.ok(digest.renderDigest({ ...DIGEST, bets: [] }, 'https://app.example').html.includes('no active bets'));
});

for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
const failed = results.filter(r => r[0] !== 'ok').length;
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
