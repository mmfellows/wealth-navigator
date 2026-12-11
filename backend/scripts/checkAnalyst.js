// Checks for the portfolio analyst that need no Claude API key.
//
//   node backend/scripts/checkAnalyst.js            offline checks only
//   node backend/scripts/checkAnalyst.js <userId>   also checks the tools
//                                                   against that user's data
//
// Offline: the research pass is blind, and the agent loop runs tools,
// resumes paused turns and collects sources (driven by a scripted client).

const assert = require('node:assert/strict');
const analyst = require('../services/analystService');

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(['ok', name]); } catch (err) { results.push(['FAIL', name, err.message]); }
};

// A scripted stand-in for the SDK client: each call to stream() plays the
// next scripted message as stream events, then resolves it as the final one.
function scriptedClient(script) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        stream(params) {
          calls.push(JSON.parse(JSON.stringify(params)));
          const message = script[calls.length - 1];
          if (!message) throw new Error('script exhausted');
          return {
            async *[Symbol.asyncIterator]() {
              for (let index = 0; index < message.content.length; index++) {
                const block = message.content[index];
                if (block.type === 'text') {
                  yield { type: 'content_block_start', index, content_block: { type: 'text', text: '' } };
                  yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } };
                } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
                  yield { type: 'content_block_start', index, content_block: { type: block.type, name: block.name, id: block.id } };
                  yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } };
                }
                yield { type: 'content_block_stop', index };
              }
            },
            finalMessage: async () => message,
          };
        },
      },
    },
  };
}

const SECRET_BET = {
  id: 'bet123',
  name: 'Zebra-Quasar supercycle',
  type: 'Long',
  tickers: ['nvda', 'AVGO'],
  thesis: 'Hyperscaler capex keeps compounding through xylophone-2029.',
  invalidation: 'Two straight quarters of falling marmalade-datacenter revenue.',
  buy_date: '2024-03-17',
  target_sell_date: '2031-08-09',
};

(async () => {
  await check('research request contains only tickers and horizon', () => {
    const request = analyst.buildResearchRequest(SECRET_BET, null);
    const wire = JSON.stringify(request);
    for (const leak of ['Zebra', 'Quasar', 'xylophone', 'marmalade', 'bet123', '2024-03-17', '2031-08-09']) {
      assert.ok(!wire.includes(leak), `research request leaks "${leak}"`);
    }
    assert.ok(wire.includes('NVDA') && wire.includes('AVGO'));
    assert.ok(wire.includes('multi-year'));
    const toolNames = request.tools.map(t => t.name);
    assert.deepEqual(toolNames, ['web_search', 'web_fetch', 'get_quote', 'get_technicals'], 'research pass must not have a position tool');
  });

  await check('blind view exposes nothing but tickers and horizon', () => {
    assert.deepEqual(Object.keys(analyst.blindView(SECRET_BET)).sort(), ['horizon', 'tickers']);
  });

  await check('thesis request reveals thesis, invalidation text and the position tool', () => {
    const request = analyst.buildThesisRequest(SECRET_BET, '## Risks\n- something');
    const wire = JSON.stringify(request);
    assert.ok(wire.includes('xylophone') && wire.includes('marmalade') && wire.includes('## Risks'));
    assert.ok(request.tools.some(t => t.name === 'get_bet_position'));
  });

  await check('a bet with no invalidation text is passed through as such', () => {
    const request = analyst.buildThesisRequest({ ...SECRET_BET, invalidation: '' }, 'x');
    assert.ok(JSON.stringify(request).includes('(None written.)'));
  });

  await check('prompts carry the objectivity rules', () => {
    const { system } = analyst.buildResearchRequest(SECRET_BET, null);
    for (const phrase of ['Inform, never advise', 'Source every factual claim', 'Inference:', 'Nothing material', 'come only from the tools']) {
      assert.ok(system.includes(phrase), `missing rule: ${phrase}`);
    }
    for (const heading of analyst.RESEARCH_HEADINGS) assert.ok(system.includes(`## ${heading}`), `missing section: ${heading}`);
    assert.ok(analyst.buildThesisRequest(SECRET_BET, 'x').system.includes(`## ${analyst.THESIS_HEADING}`));
  });

  await check('agent loop runs our tools, resumes paused turns and collects sources', async () => {
    const script = [
      { stop_reason: 'pause_turn', usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } }, content: [
        { type: 'text', text: 'Let me look.' },
        { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'NVDA earnings date' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv1', content: [
          { type: 'web_search_result', url: 'https://example.com/a', title: 'A', page_age: 'December 1, 2026' },
          { type: 'web_search_result', url: 'https://example.com/a', title: 'A again' },
        ] },
      ] },
      { stop_reason: 'tool_use', usage: { input_tokens: 20, output_tokens: 5 }, content: [
        { type: 'tool_use', id: 'tu1', name: 'get_quote', input: { ticker: 'NVDA' } },
        { type: 'tool_use', id: 'tu2', name: 'no_such_tool', input: {} },
      ] },
      { stop_reason: 'end_turn', usage: { input_tokens: 30, output_tokens: 50 }, content: [
        { type: 'text', text: '## What changed\n- Nothing material.' },
      ] },
    ];
    const fake = scriptedClient(script);
    analyst.setClientForTests(fake);
    const events = [];
    const seen = [];
    const result = await analyst.runAgent({
      system: 'sys',
      messages: [{ role: 'user', content: 'go' }],
      tools: [],
      handlers: { get_quote: async (input) => { seen.push(input); return { price: 1 }; } },
      onEvent: e => events.push(e),
    });
    analyst.setClientForTests(null);

    assert.equal(fake.calls.length, 3);
    // Paused turn sent back unchanged, with no extra user message.
    assert.equal(fake.calls[1].messages.length, 2);
    assert.equal(fake.calls[1].messages[1].role, 'assistant');
    assert.deepEqual(fake.calls[1].messages[1].content, script[0].content);
    // Both tool results returned in one user message; the unknown tool as an error.
    const toolTurn = fake.calls[2].messages.at(-1);
    assert.equal(toolTurn.role, 'user');
    assert.equal(toolTurn.content.length, 2);
    assert.equal(toolTurn.content[0].tool_use_id, 'tu1');
    assert.equal(toolTurn.content[1].is_error, true);
    assert.deepEqual(seen, [{ ticker: 'NVDA' }]);
    assert.equal(result.stop_reason, 'end_turn');
    assert.equal(result.sources.length, 1);
    assert.deepEqual(result.usage, { input_tokens: 60, output_tokens: 60, web_searches: 1 });
    assert.equal(analyst.trimToBriefing(result.text), '## What changed\n- Nothing material.');
    assert.ok(events.some(e => e.type === 'tool' && e.name === 'web_search' && e.detail === 'NVDA earnings date'));
    assert.ok(events.some(e => e.type === 'tool' && e.name === 'get_quote' && e.detail === 'NVDA'));
    assert.equal(fake.calls[0].model, analyst.MODEL);
  });

  await check('text the API split around citations is joined, not broken into paragraphs', async () => {
    const fake = scriptedClient([{ stop_reason: 'end_turn', usage: {}, content: [
      { type: 'text', text: 'The fund holds ' },
      { type: 'text', text: 'about 50 names' },
      { type: 'text', text: ', per its sponsor.' },
    ] }]);
    analyst.setClientForTests(fake);
    const result = await analyst.runAgent({ system: 's', messages: [{ role: 'user', content: 'go' }], tools: [] });
    analyst.setClientForTests(null);
    assert.equal(result.text, 'The fund holds about 50 names, per its sponsor.');
  });

  await check('a refusal stops the loop without running tools', async () => {
    const fake = scriptedClient([{ stop_reason: 'refusal', usage: {}, content: [{ type: 'tool_use', id: 'x', name: 'get_quote', input: {} }] }]);
    analyst.setClientForTests(fake);
    let ran = false;
    const result = await analyst.runAgent({ system: 's', messages: [{ role: 'user', content: 'go' }], tools: [], handlers: { get_quote: () => { ran = true; } } });
    analyst.setClientForTests(null);
    assert.equal(ran, false);
    assert.equal(result.stop_reason, 'refusal');
    assert.equal(fake.calls.length, 1);
  });

  await check('get_quote rejects junk and returns a price for a real ticker', async () => {
    assert.ok((await analyst.getQuote('not a ticker; drop')).error);
    const quote = await analyst.getQuote('SPY');
    assert.ok(quote.price > 0, JSON.stringify(quote));
    assert.ok(quote.week52_high >= quote.week52_low);
  });

  const userId = process.argv[2];
  if (userId) {
    const { computeByBet } = require('../services/portfolioByBet');
    await check('positions match the Bets page for every bet', async () => {
      const bets = await analyst.analysableBets(userId);
      assert.ok(bets.length > 0, 'user has no analysable bets');
      const { buckets } = await computeByBet(userId);
      const exposure = await analyst.getPortfolioExposure(userId);
      for (const bet of bets) {
        const position = await analyst.getBetPosition(userId, bet.id);
        const bucket = buckets.find(b => b.bet.id === bet.id);
        if (!bucket) { assert.equal(position.held, false); continue; }
        assert.equal(position.current_value, Math.round(bucket.current_value * 100) / 100, bet.name);
        assert.equal(position.holdings.length, bucket.holdings.length, bet.name);
        const inExposure = exposure.buckets.find(b => b.name === bet.name);
        if (inExposure) assert.equal(position.pct_of_invested_total, inExposure.pct_of_invested_total, `${bet.name}: weight differs between the two tools`);
      }
      console.log(`  ${bets.length} bets checked`);
    });
    await check('exposure reports Core as one total with no holdings', async () => {
      const exposure = await analyst.getPortfolioExposure(userId);
      const core = exposure.buckets.find(b => b.type === 'Core');
      if (core) assert.equal(core.tickers, undefined);
      const sum = exposure.buckets.reduce((s, b) => s + b.current_value, 0);
      assert.ok(Math.abs(sum - exposure.invested_total) < 1, 'bucket values do not add up to the total');
      // Same footing as the dashboard: buckets + cash = total assets.
      const { computeSnapshot } = require('../services/snapshotService');
      const snapshot = await computeSnapshot(userId);
      assert.ok(Math.abs(exposure.invested_total + exposure.cash - snapshot.assets.total) < 1, 'invested + cash does not equal total assets');
      const pcts = exposure.buckets.reduce((s, b) => s + b.pct_of_invested_total, 0);
      assert.ok(Math.abs(pcts - 100) < 0.5, 'bucket percentages do not add up to 100');
      const top = exposure.largest_holdings_across_all_accounts;
      for (const h of top.holdings) assert.ok(Math.abs(h.value / top.securities_total * 100 - h.pct) < 0.1, `${h.ticker} pct does not match its stated denominator`);
      assert.ok(!exposure.buckets.some(b => (b.tickers || []).some(t => t.startsWith('CUR:'))), 'idle cash listed as a holding');
    });
    await check('IPS tool never returns the user id', async () => {
      const ips = await analyst.getIps(userId);
      assert.equal(ips.user_id, undefined);
    });
  }

  for (const [status, name, detail] of results) console.log(`${status === 'ok' ? '  ok  ' : '  FAIL'} ${name}${detail ? `\n         ${detail}` : ''}`);
  const failed = results.filter(r => r[0] !== 'ok').length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
