// Checks for research source control. No network, no database.
//
//   node backend/scripts/checkSources.js

const assert = require('node:assert/strict');
const sources = require('../services/researchSources');
const sec = require('../services/secFilings');
const analyst = require('../services/analystService');
const workshop = require('../services/betWorkshopService');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};
const BET = { id: 'b', name: 'Drones', type: 'Long', status: 'planned', tickers: ['AVAV'], thesis: 't', invalidation: '' };
const webOf = (request) => request.tools.filter(t => t.name === 'web_search' || t.name === 'web_fetch');

check('site names are normalised and junk is refused', () => {
  assert.equal(sources.cleanDomain('https://www.Reuters.com/markets/'), 'reuters.com');
  assert.equal(sources.cleanDomain('ir.rocketlabusa.com'), 'ir.rocketlabusa.com');
  for (const bad of ['', 'localhost', 'gov', '10.0.0.1', 'not a site', 'http://']) assert.equal(sources.cleanDomain(bad), null, bad);
  const s = sources.cleanSettings({ mode: 'nonsense', domains: 'reuters.com\nft.com, reuters.com\nbad site', publishers: ['Reuters', ' '] });
  assert.equal(s.mode, 'primary');
  assert.deepEqual(s.domains, ['reuters.com', 'ft.com']);
  assert.deepEqual(s.publishers, ['Reuters']);
});

check('primary mode allows only primary sources and the companies\' own sites', () => {
  const policy = sources.policyFor(sources.cleanSettings({ mode: 'primary', domains: 'reuters.com' }), ['https://www.avinc.com']);
  assert.ok(policy.allowed.includes('sec.gov') && policy.allowed.includes('businesswire.com') && policy.allowed.includes('avinc.com'));
  assert.ok(!policy.allowed.includes('reuters.com'), 'a chosen site must not leak into primary mode');
  for (const noisy of ['fool.com', 'zacks.com', 'seekingalpha.com', '247wallst.com', 'finance.yahoo.com']) assert.ok(!policy.allowed.includes(noisy), noisy);
  assert.equal(policy.blocked, null);
  assert.ok(policy.allowed.length <= sources.MAX_DOMAINS);
});

check('chosen mode adds the investor\'s sites and keeps them under the cap', () => {
  const many = Array.from({ length: 40 }, (_, i) => `site${i}.com`);
  const policy = sources.policyFor(sources.cleanSettings({ mode: 'chosen', domains: many }), []);
  assert.equal(policy.allowed.length, sources.MAX_DOMAINS);
  for (const d of many) assert.ok(policy.allowed.includes(d), `${d} was cut`);
  assert.ok(policy.allowed.includes('sec.gov'));
});

check('open mode restricts nothing unless sites are blocked', () => {
  assert.deepEqual(sources.policyFor(sources.cleanSettings({ mode: 'open' })), { mode: 'open', allowed: null, blocked: null });
  assert.deepEqual(sources.policyFor(sources.cleanSettings({ mode: 'open', blocked_domains: 'fool.com' })).blocked, ['fool.com']);
});

check('the web tools carry the list, and never both lists', () => {
  const primary = sources.webTools(sources.policyFor(sources.cleanSettings({})), { searches: 8, fetches: 4 });
  assert.equal(primary.length, 2);
  for (const t of primary) { assert.ok(Array.isArray(t.allowed_domains) && t.allowed_domains.length > 0); assert.equal(t.blocked_domains, undefined); }
  const open = sources.webTools(sources.policyFor(sources.cleanSettings({ mode: 'open', blocked_domains: 'fool.com' })), { searches: 3 });
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].blocked_domains, ['fool.com']);
  assert.equal(open[0].allowed_domains, undefined);
});

check('every analyst and thesis-partner request is built with the policy', () => {
  const policy = sources.policyFor(sources.cleanSettings({}), ['avinc.com']);
  const run = { created_at: '2026-12-11', bets: [{ bet_id: 'b', name: 'Drones', type: 'Long', tickers: ['AVAV'] }], briefings: {}, chat: [] };
  const requests = [
    analyst.buildResearchRequest(BET, null, policy),
    analyst.buildThesisRequest(BET, '## Risks\n- x', null, policy),
    analyst.buildPortfolioRequest(run, policy),
    analyst.buildChatRequest(run, 'q', policy),
    workshop.buildRequest(BET, [], 'build', 'q', policy),
  ];
  for (const request of requests) {
    const web = webOf(request);
    assert.ok(web.length >= 1);
    for (const t of web) assert.deepEqual(t.allowed_domains, policy.allowed);
    assert.ok(JSON.stringify(request.messages).includes('restricted research to sources they trust'), 'the request does not tell the model about its sources');
  }
  // The blind research pass still reveals nothing about the investor.
  assert.ok(!JSON.stringify(analyst.buildResearchRequest({ ...BET, thesis: 'xylophone' }, null, policy)).includes('xylophone'));
});

check('headlines: company releases always, other outlets only when chosen or open', () => {
  const primary = sources.cleanSettings({});
  assert.equal(sources.publisherAllowed(primary, 'Business Wire'), true);
  assert.equal(sources.publisherAllowed(primary, 'GlobeNewswire'), true);
  for (const p of ['Motley Fool', 'Zacks', '24/7 Wall St.', 'Benzinga', 'Reuters']) assert.equal(sources.publisherAllowed(primary, p), false, p);
  const chosen = sources.cleanSettings({ mode: 'chosen', publishers: 'Reuters' });
  assert.equal(sources.publisherAllowed(chosen, 'Reuters'), true);
  assert.equal(sources.publisherAllowed(chosen, 'Motley Fool'), false);
  assert.equal(sources.publisherAllowed(sources.cleanSettings({ mode: 'open' }), 'Motley Fool'), true);
});

check('SEC filings are described in plain words and not requested without an identity', () => {
  assert.equal(sec.describe('8-K', '2.02,9.01'), 'Current report: results');
  assert.equal(sec.describe('8-K', '5.02,5.02'), 'Current report: officer or director change');
  assert.equal(sec.describe('10-Q', ''), 'Quarterly report');
  assert.ok(!sec.FORMS.has('4') && !sec.FORMS.has('144'), 'insider-trade forms should not be in the feed');
  if (!process.env.SEC_USER_AGENT) assert.equal(sec.isConfigured(), false);
});

for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
const failed = results.filter(r => r[0] !== 'ok').length;
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
