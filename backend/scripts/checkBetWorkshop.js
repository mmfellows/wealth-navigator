// Checks for the bet workshop that need no Claude API key and no database
// writes.
//
//   node backend/scripts/checkBetWorkshop.js

const assert = require('node:assert/strict');
const workshop = require('../services/betWorkshopService');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};

const BET = {
  id: 'bet1',
  name: 'Drones',
  type: 'Long',
  status: 'active',
  tickers: ['AVAV', 'KTOS'],
  thesis: 'Cheap drones change how wars are fought, so procurement shifts to them.',
  invalidation: '',
  roles: { AVAV: 'Pure play on small tactical drones.' },
};

check('a proposal for a text section is accepted for review as pending', () => {
  const { proposal, error } = workshop.makeProposal(BET, { field: 'risks', text: '  - Budget cuts  ', reason: 'From the discussion.' });
  assert.equal(error, undefined);
  assert.equal(proposal.field, 'risks');
  assert.equal(proposal.text, '- Budget cuts');
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.ticker, null);
  assert.ok(proposal.id.length >= 8);
});

check('unknown fields, empty text and roles outside the basket are refused', () => {
  assert.ok(workshop.makeProposal(BET, { field: 'tickers', text: 'NVDA', reason: '' }).error);
  assert.ok(workshop.makeProposal(BET, { field: 'name', text: 'x', reason: '' }).error);
  assert.ok(workshop.makeProposal(BET, { field: 'status', text: 'closed', reason: '' }).error);
  assert.ok(workshop.makeProposal(BET, { field: 'thesis', text: '   ', reason: '' }).error);
  assert.ok(workshop.makeProposal(BET, { field: 'role', text: 'x', reason: '' }).error);
  assert.ok(workshop.makeProposal(BET, { field: 'role', ticker: 'NVDA', text: 'x', reason: '' }).error);
  assert.equal(workshop.makeProposal(BET, { field: 'role', ticker: 'ktos', text: 'x', reason: '' }).proposal.ticker, 'KTOS');
});

check('an accepted proposal changes only its own section', () => {
  const risks = workshop.makeProposal(BET, { field: 'risks', text: 'r', reason: '' }).proposal;
  assert.deepEqual(workshop.proposalPatch(BET, risks), { risks: 'r' });
  const role = workshop.makeProposal(BET, { field: 'role', ticker: 'KTOS', text: 'Target drones.', reason: '' }).proposal;
  assert.deepEqual(workshop.proposalPatch(BET, role), { roles: { AVAV: 'Pure play on small tactical drones.', KTOS: 'Target drones.' } });
  for (const field of workshop.FIELDS.filter(f => f !== 'role')) {
    const p = workshop.makeProposal(BET, { field, text: 't', reason: '' }).proposal;
    assert.deepEqual(Object.keys(workshop.proposalPatch(BET, p)), [field]);
  }
});

check('the request carries the current prospectus and marks what is empty', () => {
  const request = workshop.buildRequest(BET, [], 'build', 'Help me.');
  const last = request.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.ok(last.content.includes('Cheap drones change how wars are fought'));
  assert.ok(last.content.includes('- AVAV: Pure play on small tactical drones.'));
  assert.ok(last.content.includes('- KTOS: (no role written)'));
  assert.ok(/<what_would_prove_me_wrong>\n\(empty\)/.test(last.content));
  assert.ok(last.content.endsWith('Help me.'));
});

check('history is trimmed, text only, and opens with a user turn', () => {
  const history = [];
  for (let i = 0; i < 15; i++) {
    history.push({ role: 'user', content: `q${i}` });
    history.push({ role: 'assistant', content: `a${i}`, proposals: [{ id: 'x' }], sources: [{ url: 'u' }] });
  }
  history.push({ role: 'user', content: 'dangling' }, { role: 'assistant', content: '   ' });
  const { messages } = workshop.buildRequest(BET, history, 'build', 'next');
  assert.equal(messages[0].role, 'user');
  assert.ok(messages.length <= 17);
  for (const m of messages) assert.deepEqual(Object.keys(m).sort(), ['content', 'role']);
});

check('the two modes use different instructions and the same guard rails', () => {
  const build = workshop.buildRequest(BET, [], 'build', 'x').system;
  const challenge = workshop.buildRequest(BET, [], 'challenge', 'x').system;
  assert.notEqual(build, challenge);
  assert.ok(challenge.includes('argue against the bet'));
  assert.ok(build.includes('build the case'));
  for (const system of [build, challenge]) {
    for (const phrase of ['Do not say or imply buy, sell', 'price targets', 'Nothing is saved unless they accept', 'come only from the get_bet_position tool', 'Inference:']) {
      assert.ok(system.includes(phrase), `missing: ${phrase}`);
    }
  }
  assert.equal(workshop.buildRequest(BET, [], 'nonsense', 'x').system, build);
});

check('the model gets a propose tool but nothing that writes', () => {
  const names = workshop.buildRequest(BET, [], 'build', 'x').tools.map(t => t.name);
  assert.deepEqual(names, ['web_search', 'web_fetch', 'get_quote', 'get_technicals', 'get_bet_position', 'get_latest_briefing', 'propose_prospectus_update']);
});

for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
const failed = results.filter(r => r[0] !== 'ok').length;
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
