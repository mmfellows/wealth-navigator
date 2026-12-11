// Portfolio analyst — an on-demand briefing for each bet plus a
// portfolio-level view. See docs/analyst-agent-brief.md.
//
// The analyst informs and never advises: no buy/sell/hold, no price targets
// of its own. Each bet is briefed in two passes:
//
//   research  blind. The model sees only the tickers and the bet's horizon,
//             researches with web search, and writes the facts sections.
//   thesis    the thesis, the "what would prove me wrong" text and the
//             position are revealed, and the evidence already gathered is
//             checked against them.
//
// The blind split is enforced here, in what each request is built from
// (blindView), not by asking the model to ignore things it can see.
//
// Requires ANTHROPIC_API_KEY. Every pass is its own HTTP request from the
// page, so each stays inside the function time limit.

const Anthropic = require('@anthropic-ai/sdk');
const axios = require('axios');
const { db, docToObj } = require('./database');
const { computeSnapshot } = require('./snapshotService');
const { computeByBet } = require('./portfolioByBet');
const portfolios = require('./portfolios');
const technicals = require('./technicals');
const sources = require('./researchSources');
const secFilings = require('./secFilings');

const { MINE } = portfolios;

const MODEL = process.env.ANALYST_MODEL || 'claude-opus-5-5';
const MAX_TOKENS = 32000;
// One pass must finish inside the 300s function limit, with room to save.
const PASS_DEADLINE_MS = 270000;
const MAX_TURNS = 12;

let client = null;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) client = new Anthropic();
  return client;
}
const isConfigured = () => Boolean(process.env.ANTHROPIC_API_KEY);
// Lets the check script drive the loop with a scripted client.
function setClientForTests(fake) { client = fake; }

const RESEARCH_HEADINGS = ['What changed', 'Risks', 'Opportunities', 'Upcoming catalysts', 'Industry trends', 'Macro sensitivities', 'Technical picture'];
const THESIS_HEADING = 'Thesis check';
const HORIZONS = {
  Long: 'multi-year holding period',
  Mid: 'holding period of months to a couple of years',
  Short: 'short-term, speculative holding period',
};

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const RULES = `You are the portfolio analyst inside Wealth Navigator, a personal investing app used by one experienced, self-directed investor. Your job is to give them an accurate picture of what bears on their positions. They make the decisions; you supply the evidence. A briefing that leans toward what the investor already believes, or that fills space with claims you could not source, is worse than a short one, because they will act on it.

How to work:
- Inform, never advise. Do not say or imply buy, sell, hold, add, trim or wait, and do not produce price targets or fair-value estimates of your own. Analyst ratings, consensus estimates and targets may be reported as attributed facts ("consensus EPS for FY26 is X, per Y").
- Source every factual claim about the outside world with a markdown link to where you found it and the date of the source, like ([company filing, 2026-11-30](https://...)). Use the publication or filing date, not today's date. If you could not find a source for something, leave it out or say plainly that you could not confirm it.
- Keep facts and your own inferences apart. Mark an inference by starting the sentence with "Inference:" so the reader can weigh it differently from a sourced fact.
- Hold favourable and unfavourable evidence to the same standard. Do not pad one side to balance the other: if the evidence is lopsided, the briefing should be too.
- Use primary and recent sources: company filings and releases, regulators, central banks, official statistics. Each request says which sources you can reach; keep to them. Say when the freshest thing you found is old.
- For dates of future events, give the date only if a source confirms it, and say "date not confirmed" otherwise. Do not estimate a date from past patterns without labelling it as an estimate.
- Numbers about the investor's own holdings come only from the tools. Do not calculate position values, weights or returns yourself.
- "Nothing material" is a complete and acceptable answer for any section. Do not invent items to fill one.
- Do your research first, without writing any text. When you have what you need, write the briefing in one go, beginning directly with the first section heading. Write plainly and concisely, in short bullets under each heading.`;

const RESEARCH_SYSTEM = `${RULES}

This pass is the research briefing for one position. You are given only the ticker symbols and the holding horizon. You have not been told why the investor owns it, what they paid or how it has done for them, and that is deliberate: research it as you would for anyone.

Write exactly these sections, in this order, each as a level-2 markdown heading:

## What changed
What is new since the previous briefing, if one is provided below; otherwise the most significant developments of roughly the last three months.

## Risks
Company-specific and position-specific risks, each with its basis.

## Opportunities
Held to the same standard as risks.

## Upcoming catalysts
Dated events in roughly the next six months: earnings, product or regulatory decisions, investor days, lockups, index changes, court dates. One per bullet, date first.

## Industry trends
What is changing for the sector and the main competitors.

## Macro sensitivities
Rates, the dollar, commodities, trade and regulatory policy, and any other macro factor that matters here. For each, say which direction of change helps or hurts and why, and where that factor stands now.

## Technical picture
Call get_technicals for each ticker and describe what the price chart shows, per ticker, in three or four bullets: the trend (price against its 50- and 200-day averages, and which average is on top), momentum (daily and weekly RSI, MACD against its signal line), where the price sits in its 52-week range and Bollinger bands, and the nearest support and resistance levels with how many times each has held. Every number in this section comes from the tool; do not search for chart commentary or compute indicators yourself.
This section describes; it does not forecast. Say what a reading is conventionally taken to mean ("an RSI under 30 is conventionally read as oversold") without saying what the price will do, and do not call anything a buy or sell signal. Technical readings bear on the timing of an entry, not on whether the business case is right, and the section should not be used as evidence for or against anything in the sections above.`;

const THESIS_SYSTEM = `${RULES}

This pass is the thesis check for one position. You are given the research briefing that was written blind for this position, and now also the investor's own thesis, their statement of what would prove the thesis wrong, and (through the tool) the position itself.

Test the thesis against the evidence in the research briefing. You may run a small number of searches to check a specific point the thesis depends on that the research did not cover. Do not re-argue the research, and do not soften what it found because of what the thesis says.

Write exactly one section:

## Thesis check
- **Evidence for** the thesis, drawn from the research briefing.
- **Evidence against** it.
- **Invalidation criteria:** take each criterion the investor wrote and state whether it is met, partly met or not met, with the evidence. If they wrote none, say so in one line and note that there is no pre-set yardstick for this bet.
- **Position context:** size and weight from the tool, stated factually.
- **Entry plan:** if the tool returns a buy plan, state for each ticker with a target how much is bought and how much remains, and where the current price sits against the investor's entry price and against the nearest support and resistance from the research briefing's Technical picture. This is a statement of where things stand against the plan they wrote, never a suggestion to act on it. If there is no plan, leave this bullet out.
- **Not yet known:** what would most change this assessment and when it might become known.

A criterion being met is a fact to report clearly at the top of the section. It is still not a recommendation.`;

const PORTFOLIO_SYSTEM = `${RULES}

This pass is the portfolio view. You are given the briefings written for each bet in this run, and tools for the portfolio's exposure and the investor's Investment Policy Statement (IPS).

Write exactly these sections, each as a level-2 markdown heading:

## Concentration
Position and bet-type weights from the tool, stated factually, including cash and the retirement Core as a single total. Do not analyse what the Core holds.

## Shared drivers
Bets that depend on the same underlying factor (the same rate path, customer, supply chain, regulation, commodity or theme), naming the factor and the bets, with the evidence from the briefings.

## Upcoming calendar
The dated catalysts from all the briefings merged into one list in date order.

## Against the IPS
Where current exposure sits relative to what the IPS says, stated as differences. If there is no IPS or it has no measurable targets, say so in one line.`;

const CHAT_SYSTEM = `${RULES}

The investor is asking follow-up questions about an analysis run. The briefings from that run are below. Answer from them and from fresh research when the question needs it, under the same rules. If asked what they should do, lay out the considerations on each side and say that the decision is theirs; mention once, briefly, that this is research and not personalised investment advice.`;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

// The source policy with nothing restricted, used when a caller passes none
// (checks and scripts). Real passes always load the investor's policy.
const OPEN_POLICY = { mode: 'open', allowed: null, blocked: null };

// The investor's source policy for research on a set of tickers: their
// setting, plus the companies' own sites where the SEC lists one. Uses the
// tickers only, so it tells the blind pass nothing about the investor.
async function sourcePolicy(userId, tickers = []) {
  const settings = await sources.getSettings(userId);
  if (settings.mode === 'open') return sources.policyFor(settings);
  const filers = await Promise.all((tickers || []).slice(0, 12).map(t => secFilings.forTicker(String(t).toUpperCase()).catch(() => null)));
  return sources.policyFor(settings, filers.map(f => f?.website).filter(Boolean));
}

const TICKER_RE = /^[A-Z0-9.\-^=]{1,12}$/;
const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

// Price, 52-week range and trailing returns from a year of daily closes.
async function getQuote(ticker) {
  const symbol = String(ticker || '').toUpperCase().trim();
  if (!TICKER_RE.test(symbol)) return { error: `"${ticker}" is not a valid ticker symbol` };
  try {
    const { data } = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`, {
      params: { range: '1y', interval: '1d', events: 'split' },
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    });
    const result = data?.chart?.result?.[0];
    if (!result?.meta?.regularMarketPrice) return { error: `No price data for ${symbol}` };
    const { meta } = result;
    // Closes restated for any split the feed has not already adjusted for,
    // so returns and the 52-week range are not distorted by it.
    const stamps = result.timestamp || [];
    const rawCloses = result.indicators?.quote?.[0]?.close || [];
    const bars = [];
    for (let i = 0; i < stamps.length; i++) {
      if (rawCloses[i] != null) bars.push({ d: new Date(stamps[i] * 1000).toISOString().slice(0, 10), c: rawCloses[i] });
    }
    const adjusted = technicals.adjustForSplits(bars, technicals.splitsFrom(result));
    const closes = adjusted.points.map(p => p.c);
    const split = adjusted.applied.length > 0;
    const price = meta.regularMarketPrice;
    const high52 = split ? Math.max(...closes, price) : meta.fiftyTwoWeekHigh;
    const low52 = split ? Math.min(...closes, price) : meta.fiftyTwoWeekLow;
    const back = (days) => (closes.length > days ? round((price / closes[closes.length - 1 - days] - 1) * 100, 1) : null);
    return {
      ticker: symbol,
      name: meta.longName || meta.shortName || symbol,
      instrument_type: meta.instrumentType || null,
      currency: meta.currency || null,
      price: round(price),
      as_of: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
      week52_high: round(high52),
      week52_low: round(low52),
      pct_below_52w_high: high52 ? round((1 - price / high52) * 100, 1) : null,
      splits_adjusted: adjusted.applied,
      return_pct: { '1m': back(21), '3m': back(63), '6m': back(126), '1y': closes.length ? round((price / closes[0] - 1) * 100, 1) : null },
      source: 'Yahoo Finance daily closes',
    };
  } catch (err) {
    return { error: `Quote lookup failed for ${symbol}` };
  }
}

async function ensureCore(userId) {
  // Required lazily: routes/bets requires the auth middleware, which this
  // service has no other reason to load.
  await require('../routes/bets').ensureSyntheticCoreBet(userId);
}

const isIdleCash = (h) => !h.is_retirement && ((h.type || '').toLowerCase() === 'cash' || (h.ticker || '').startsWith('CUR:'));

// One bet's position as the Bets page shows it, in one portfolio.
async function getBetPosition(userId, betId, portfolioId = MINE) {
  await ensureCore(userId);
  const { buckets } = await computeByBet(userId, { portfolioId });
  const bucket = buckets.find(b => b.bet.id === betId);
  if (!bucket) return { held: false, note: 'No holdings are currently bucketed into this bet.' };
  // Weights use the same footing as getPortfolioExposure: idle brokerage
  // cash outside retirement accounts is cash, not an investment.
  const investedIn = (b) => b.holdings.filter(h => !isIdleCash(h)).reduce((s, h) => s + (h.current_value || 0), 0);
  const invested = buckets.reduce((s, b) => s + investedIn(b), 0);
  const nonCore = buckets.filter(b => b.bet.type !== 'Core').reduce((s, b) => s + investedIn(b), 0);
  const basisComplete = bucket.holdings.every(h => h.cost_basis_total != null);
  return {
    held: bucket.holdings.length > 0,
    current_value: round(bucket.current_value),
    pct_of_invested_total: invested > 0 ? round((bucket.current_value / invested) * 100, 1) : null,
    pct_of_investments_outside_retirement: nonCore > 0 ? round((bucket.current_value / nonCore) * 100, 1) : null,
    cost_basis: round(bucket.cost_basis),
    cost_basis_complete: basisComplete,
    gain_loss: basisComplete ? round(bucket.pnl) : null,
    gain_loss_pct: basisComplete ? round(bucket.pnl_pct, 1) : null,
    holdings: bucket.holdings.map(h => ({
      ticker: h.ticker,
      name: h.name,
      quantity: h.quantity,
      current_value: round(h.current_value),
      cost_basis_total: round(h.cost_basis_total),
      account: [h.institution_name, h.account_name].filter(Boolean).join(' · '),
    })),
  };
}

// The position plus the investor's buy plan for this bet in one portfolio:
// per ticker, the target, the entry price, what is bought and what remains.
// Only the thesis pass sees this; the research pass stays blind to it.
async function positionWithPlan(userId, bet, portfolioId = MINE) {
  const position = await getBetPosition(userId, bet.id, portfolioId);
  // Required lazily: the buy plan service is not needed by the blind pass.
  const plans = await require('./buyPlan').planForBet(userId, bet);
  const plan = plans.find(p => p.portfolio.id === portfolioId);
  const rows = (plan?.rows || []).filter(r => r.target > 0 || r.entry != null);
  if (rows.length === 0) return { ...position, buy_plan: null };
  return {
    ...position,
    buy_plan: {
      note: 'Targets and entry prices were written by the investor. target, bought and remaining are dollars; pct_from_entry is the current price against the entry price (negative means below it). option_premium_kept is premium from options sold on the ticker, and net_cost_after_premium is bought less that premium.',
      total_target: plan.totals.target,
      total_bought: plan.totals.bought,
      total_remaining: plan.totals.remaining,
      tickers: rows.map(r => ({ ticker: r.ticker, target: r.target, entry_price: r.entry, bought: r.bought, remaining: r.remaining, current_price: r.price, pct_from_entry: r.pct_from_entry, option_premium_kept: r.option_premium, net_cost_after_premium: r.net_cost })),
    },
  };
}

// Portfolio-wide exposure. Core is reported as one total, never by holding.
//
// Everything here is on one footing so the figures add up: idle brokerage
// cash outside retirement accounts is counted as cash (as the dashboard
// does) and left out of the buckets, and every percentage says what it is
// a share of.
async function getPortfolioExposure(userId, portfolioId = MINE) {
  if (portfolioId !== MINE) return getManagedExposure(userId, portfolioId);
  await ensureCore(userId);
  const [snapshot, byBet] = await Promise.all([computeSnapshot(userId), computeByBet(userId)]);
  const buckets = byBet.buckets.map(b => {
    const holdings = b.holdings.filter(h => !isIdleCash(h));
    return { bet: b.bet, holdings, value: holdings.reduce((s, h) => s + (h.current_value || 0), 0) };
  });
  const invested = buckets.reduce((s, b) => s + b.value, 0);
  return {
    net_worth: round(snapshot.net_worth),
    cash: round(snapshot.assets.cash),
    invested_total: round(invested),
    buckets: buckets.map(b => ({
      name: b.bet.name,
      type: b.bet.type,
      tickers: b.bet.type === 'Core' ? undefined : Array.from(new Set(b.holdings.map(h => h.ticker).filter(Boolean))),
      current_value: round(b.value),
      pct_of_invested_total: invested > 0 ? round((b.value / invested) * 100, 1) : null,
    })),
    largest_holdings_across_all_accounts: {
      pct_is_share_of: 'securities_total',
      securities_total: round(snapshot.non_cash_invested),
      holdings: snapshot.top_holdings.map(h => ({
        ticker: h.ticker, name: h.name, value: round(h.value), pct: round(h.pct_invested, 1),
      })),
    },
    notes: [
      'cash is bank balances plus idle brokerage cash outside retirement accounts; it is not part of invested_total.',
      'The Core bucket is the full value of retirement accounts, including cash held inside them.',
      'securities_total counts securities only across all accounts, so it is smaller than invested_total by the cash held inside retirement accounts.',
      'A ticker held both in a retirement account and outside one appears in largest_holdings as one combined position.',
    ],
  };
}

// Exposure of a portfolio managed for someone else: its hand-entered
// positions by bet plus its uninvested cash. There is no net worth here; the
// app does not know the rest of that person's finances.
async function getManagedExposure(userId, portfolioId) {
  const portfolio = await portfolios.get(userId, portfolioId);
  if (!portfolio) return { error: 'Portfolio not found' };
  const { buckets } = await computeByBet(userId, { portfolioId });
  const invested = buckets.reduce((s, b) => s + (b.current_value || 0), 0);
  const cash = portfolio.cash || 0;
  const byTicker = new Map();
  for (const b of buckets) {
    for (const h of b.holdings) {
      if (!h.ticker) continue;
      const row = byTicker.get(h.ticker) || { ticker: h.ticker, name: h.name, value: 0 };
      row.value += h.current_value || 0;
      byTicker.set(h.ticker, row);
    }
  }
  const largest = Array.from(byTicker.values()).sort((a, b) => b.value - a.value).slice(0, 10);
  return {
    portfolio: portfolio.name,
    managed_for_someone_else: true,
    cash: round(cash),
    invested_total: round(invested),
    portfolio_total: round(invested + cash),
    pct_invested: invested + cash > 0 ? round((invested / (invested + cash)) * 100, 1) : null,
    buckets: buckets.map(b => ({
      name: b.bet.name,
      type: b.bet.type,
      tickers: Array.from(new Set(b.holdings.map(h => h.ticker).filter(Boolean))),
      current_value: round(b.current_value),
      pct_of_invested_total: invested > 0 ? round((b.current_value / invested) * 100, 1) : null,
    })),
    largest_holdings: {
      pct_is_share_of: 'invested_total',
      holdings: largest.map(h => ({ ticker: h.ticker, name: h.name, value: round(h.value), pct: invested > 0 ? round((h.value / invested) * 100, 1) : null })),
    },
    notes: [
      `This is the "${portfolio.name}" portfolio, which the investor manages for someone else. It is separate from the investor's own money.`,
      'Positions and cash are entered by hand, so they are as current as the last edit; values use the latest available prices.',
      'cash is the uninvested amount set aside for this portfolio; it is not part of invested_total.',
      'The app holds only this portfolio for that person, not their other accounts, so there is no net worth figure.',
    ],
  };
}

async function getIps(userId) {
  const snap = await db.collection('investment_policy_statements').where('user_id', '==', userId).limit(1).get();
  if (snap.empty) return { exists: false };
  const { user_id: _u, ...ips } = snap.docs[0].data();
  return { exists: true, ...ips };
}

// The IPS is the investor's own policy. A portfolio managed for someone
// else has none, and theirs must not be measured against it.
const ipsFor = (userId, portfolio) => (portfolio.is_default
  ? getIps(userId)
  : { exists: false, note: `The investor's IPS covers their own money. The "${portfolio.name}" portfolio is managed for someone else and has no policy statement of its own.` });

const TOOL_DEFS = {
  get_quote: {
    name: 'get_quote',
    description: 'Current price, 52-week range and trailing 1m/3m/6m/1y price returns for a ticker. Use this for price facts instead of searching for them.',
    input_schema: { type: 'object', properties: { ticker: { type: 'string', description: 'Ticker symbol, e.g. NVDA' } }, required: ['ticker'], additionalProperties: false },
  },
  get_technicals: {
    name: 'get_technicals',
    description: 'Technical indicators for a ticker, computed by the app from two years of daily closes: 50- and 200-day moving averages and the price against them, the last 50/200-day cross, daily and weekly RSI(14), MACD(12,26,9), Bollinger bands(20,2), volume against its 20-day average, the 52-week range, trailing returns, and support and resistance levels. Read the notes field for how each is defined.',
    input_schema: { type: 'object', properties: { ticker: { type: 'string', description: 'Ticker symbol, e.g. NVDA' } }, required: ['ticker'], additionalProperties: false },
  },
  get_bet_position: {
    name: 'get_bet_position',
    description: 'The investor\'s position in this bet: current value, weight in their investments, cost basis and gain/loss where the brokerage reports it, the holdings by ticker, and their buy plan (a target and an entry price per ticker, with how much is bought and how much remains) where they have set one.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  get_bet_position_by_id: {
    name: 'get_bet_position',
    description: 'The investor\'s position in one bet: current value, weight in their investments, cost basis and gain/loss where the brokerage reports it, and the holdings by ticker.',
    input_schema: { type: 'object', properties: { bet_id: { type: 'string', description: 'A bet id from the run\'s bet list' } }, required: ['bet_id'], additionalProperties: false },
  },
  get_portfolio_exposure: {
    name: 'get_portfolio_exposure',
    description: 'Portfolio-wide exposure: net worth, cash, each bet\'s value and share of invested assets (the retirement Core as a single total), and the largest holdings across all accounts. Each percentage states what it is a share of; read the notes field before comparing figures.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  get_ips: {
    name: 'get_ips',
    description: 'The investor\'s Investment Policy Statement: philosophy, risk tolerance, horizon, objectives, allocation and rebalancing strategy.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
};

// ---------------------------------------------------------------------------
// The agent loop
// ---------------------------------------------------------------------------

// Everything from the first section heading on. The model is asked not to
// narrate while researching; this drops any stray preamble if it does.
function trimToBriefing(text) {
  const at = text.search(/^## /m);
  return (at >= 0 ? text.slice(at) : text).trim();
}

function collectSources(message, into) {
  for (const block of message.content) {
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content) {
        if (r.type === 'web_search_result' && r.url && !into.has(r.url)) {
          into.set(r.url, { url: r.url, title: r.title || r.url, page_age: r.page_age || null });
        }
      }
    }
  }
}

// Runs one model turn to completion: streams text and tool activity to
// onEvent, runs our own tools, and resumes turns the server paused.
//   onEvent({type:'text', text}) | ({type:'tool', name, detail})
// Returns { text, sources, stop_reason, usage }.
async function runAgent({ system, messages: initial, tools, handlers = {}, effort = 'high', onEvent = () => {}, deadlineMs = PASS_DEADLINE_MS }) {
  const anthropic = getClient();
  const messages = [...initial];
  const sources = new Map();
  const usage = { input_tokens: 0, output_tokens: 0, web_searches: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let text = '';
  let stopReason = null;
  // Whether a tool ran since the last text was written.
  let toolSinceText = false;

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const stream = anthropic.beta.messages.stream({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        thinking: { type: 'adaptive' },
        output_config: { effort },
        // If a safety classifier declines the request, the API retries it on
        // a fallback model instead of returning a refusal.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools,
        messages,
      }, { signal: controller.signal });

      // Tool inputs arrive as JSON fragments; keep them per block so the
      // page can show what is being searched for.
      const pending = new Map();
      for await (const event of stream) {
        if (event.type === 'content_block_start') {
          const b = event.content_block;
          if (b.type === 'tool_use' || b.type === 'server_tool_use') pending.set(event.index, { name: b.name, json: '', input: b.input });
          // Text written before a search must not run into the heading that
          // follows it. Text blocks with no tool between them are one
          // passage that the API split around its citations, so those join.
          if (b.type !== 'text' && b.type !== 'thinking' && b.type !== 'redacted_thinking') toolSinceText = true;
          if (b.type === 'text') {
            if (text && toolSinceText && !text.endsWith('\n\n')) {
              text += '\n\n';
              onEvent({ type: 'text', text: '\n\n' });
            }
            toolSinceText = false;
          }
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta' && event.delta.text) {
            text += event.delta.text;
            onEvent({ type: 'text', text: event.delta.text });
          } else if (event.delta.type === 'input_json_delta' && pending.has(event.index)) {
            pending.get(event.index).json += event.delta.partial_json || '';
          }
        } else if (event.type === 'content_block_stop' && pending.has(event.index)) {
          const { name, json, input: initial } = pending.get(event.index);
          pending.delete(event.index);
          let detail = null;
          try {
            // Some server tools send their input whole on the start event.
            const input = json ? JSON.parse(json) : (initial || {});
            detail = input.query || input.url || input.ticker || null;
          } catch { /* a status line is not worth failing over */ }
          onEvent({ type: 'tool', name, detail });
        }
      }

      const message = await stream.finalMessage();
      stopReason = message.stop_reason;
      usage.input_tokens += (message.usage?.input_tokens || 0) + (message.usage?.cache_read_input_tokens || 0) + (message.usage?.cache_creation_input_tokens || 0);
      usage.output_tokens += message.usage?.output_tokens || 0;
      usage.web_searches += message.usage?.server_tool_use?.web_search_requests || 0;
      collectSources(message, sources);

      if (stopReason === 'refusal') {
        const note = 'The model declined this request.';
        text += note;
        onEvent({ type: 'text', text: note });
        break;
      }
      // The server paused a long search turn: send it back as-is to continue.
      if (stopReason === 'pause_turn') {
        messages.push({ role: 'assistant', content: message.content });
        continue;
      }
      const toolUses = message.content.filter(b => b.type === 'tool_use');
      if (stopReason !== 'tool_use' || toolUses.length === 0) break;

      messages.push({ role: 'assistant', content: message.content });
      const results = await Promise.all(toolUses.map(async (use) => {
        const handler = handlers[use.name];
        try {
          if (!handler) throw new Error(`Unknown tool ${use.name}`);
          const out = await handler(use.input && typeof use.input === 'object' ? use.input : {});
          return { type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(out) };
        } catch (err) {
          console.error(`Analyst tool ${use.name} failed:`, err);
          return { type: 'tool_result', tool_use_id: use.id, is_error: true, content: 'This tool failed. Say that the data was unavailable instead of estimating it.' };
        }
      }));
      messages.push({ role: 'user', content: results });
    }
  } finally {
    clearTimeout(timer);
  }

  return { text: text.trim(), sources: Array.from(sources.values()).slice(0, 80), stop_reason: stopReason, usage };
}

// ---------------------------------------------------------------------------
// Request builders (pure, so the blind pass can be checked in tests)
// ---------------------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);

// The only parts of a bet the research pass may see.
function blindView(bet) {
  return {
    tickers: (bet.tickers || []).map(t => String(t).toUpperCase()),
    horizon: HORIZONS[bet.type] || 'unspecified holding period',
  };
}

// `prior` is the previous research briefing for the same bet, which was
// itself written blind, so passing it back keeps this pass blind.
function buildResearchRequest(bet, prior = null, policy = OPEN_POLICY) {
  const view = blindView(bet);
  const lines = [
    `Today is ${today()}.`,
    sources.sourceNote(policy),
    `Position to research: ${view.tickers.join(', ')}.`,
    `Horizon: ${view.horizon}.`,
  ];
  if (view.tickers.length > 1) lines.push('These tickers are held together as one position; cover what they have in common and what is specific to each.');
  if (prior?.text) {
    lines.push('', `Previous research briefing, written ${String(prior.at || '').slice(0, 10) || 'earlier'}. Use it only to work out what has changed since; re-verify anything you carry forward.`, '', '<previous_briefing>', prior.text, '</previous_briefing>');
  } else {
    lines.push('', 'There is no previous briefing for this position.');
  }
  return {
    system: RESEARCH_SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    tools: [...sources.webTools(policy, { searches: 8, fetches: 4 }), TOOL_DEFS.get_quote, TOOL_DEFS.get_technicals],
    effort: 'medium',
  };
}

// A line telling the model whose money a managed portfolio is. Empty for
// the investor's own.
const managedNote = (portfolio) => (portfolio && !portfolio.is_default
  ? `The position figures in this run are for the "${portfolio.name}" portfolio, which the investor manages for someone else. The thesis is the investor's; the money is not.`
  : null);

function buildThesisRequest(bet, researchText, portfolio = null, policy = OPEN_POLICY) {
  const content = [
    `Today is ${today()}.`,
    sources.sourceNote(policy),
    `Bet: ${bet.name} (${(bet.tickers || []).join(', ')}), ${HORIZONS[bet.type] || bet.type}.`,
    ...(managedNote(portfolio) ? [managedNote(portfolio)] : []),
    '',
    '<thesis>', bet.thesis?.trim() || '(The investor has not written a thesis for this bet.)', '</thesis>',
    '',
    '<what_would_prove_it_wrong>', bet.invalidation?.trim() || '(None written.)', '</what_would_prove_it_wrong>',
    '',
    '<research_briefing>', researchText, '</research_briefing>',
  ].join('\n');
  return {
    system: THESIS_SYSTEM,
    messages: [{ role: 'user', content }],
    tools: [TOOL_DEFS.get_bet_position, ...sources.webTools(policy, { searches: 3 })],
    effort: 'medium',
  };
}

const briefingBlock = (bet, b) => [
  `<bet id="${bet.bet_id}" name="${bet.name}" type="${bet.type}" tickers="${(bet.tickers || []).join(', ')}">`,
  b?.research?.text || '(No research briefing was produced for this bet.)',
  b?.thesis?.text || '',
  '</bet>',
].join('\n');

// The portfolio a run was made for, from what the run stored.
const runPortfolio = (run) => ({
  id: run.portfolio_id || MINE,
  name: run.portfolio_name || 'Mine',
  is_default: (run.portfolio_id || MINE) === MINE,
});

function buildPortfolioRequest(run, policy = OPEN_POLICY) {
  const blocks = run.bets.map(bet => briefingBlock(bet, run.briefings?.[bet.bet_id]));
  return {
    system: PORTFOLIO_SYSTEM,
    messages: [{ role: 'user', content: [`Today is ${today()}.`, sources.sourceNote(policy), ...(managedNote(runPortfolio(run)) ? [managedNote(runPortfolio(run))] : []), '', 'Briefings from this run:', '', ...blocks].join('\n') }],
    tools: [TOOL_DEFS.get_portfolio_exposure, TOOL_DEFS.get_ips, ...sources.webTools(policy, { searches: 3 })],
    effort: 'medium',
  };
}

function buildChatRequest(run, query, policy = OPEN_POLICY) {
  const blocks = run.bets.map(bet => briefingBlock(bet, run.briefings?.[bet.bet_id]));
  const context = [
    `The run was started ${String(run.created_at).slice(0, 10)}.`,
    ...(managedNote(runPortfolio(run)) ? [managedNote(runPortfolio(run))] : []),
    '', ...blocks,
    run.portfolio?.text ? `\n<portfolio_view>\n${run.portfolio.text}\n</portfolio_view>` : '',
  ].join('\n');
  const history = (run.chat || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map(m => ({ role: m.role, content: m.content }));
  return {
    system: `${CHAT_SYSTEM}\n\n${context}`,
    messages: [...history, { role: 'user', content: `Today is ${today()}.\n${sources.sourceNote(policy)}\n\n${query}` }],
    tools: [...sources.webTools(policy, { searches: 5, fetches: 3 }), TOOL_DEFS.get_quote, TOOL_DEFS.get_technicals, TOOL_DEFS.get_bet_position_by_id, TOOL_DEFS.get_portfolio_exposure, TOOL_DEFS.get_ips],
    effort: 'medium',
  };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

const runs = () => db.collection('analyst_runs');

async function loadRun(userId, runId) {
  const doc = await runs().doc(runId).get();
  if (!doc.exists || doc.data().user_id !== userId) return null;
  return docToObj(doc);
}

// The bets a run covers: active or planned, never the synthetic Core, and
// only those with tickers to research.
async function analysableBets(userId) {
  const snap = await db.collection('bets').where('user_id', '==', userId).get();
  return snap.docs.map(docToObj)
    .filter(b => !b.is_synthetic && b.status !== 'closed' && (b.tickers || []).length > 0)
    .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
}

async function createRun(userId, betIds = null, portfolioId = MINE) {
  const portfolio = await portfolios.get(userId, portfolioId);
  if (!portfolio) throw Object.assign(new Error('Portfolio not found'), { statusCode: 404 });
  let bets = await analysableBets(userId);
  if (Array.isArray(betIds) && betIds.length) bets = bets.filter(b => betIds.includes(b.id));
  const now = new Date().toISOString();
  const doc = {
    user_id: userId,
    portfolio_id: portfolio.id,
    portfolio_name: portfolio.name,
    model: MODEL,
    created_at: now,
    updated_at: now,
    bets: bets.map(b => ({
      bet_id: b.id, name: b.name, type: b.type, tickers: b.tickers || [], status: b.status,
      has_thesis: Boolean(b.thesis?.trim()), has_invalidation: Boolean(b.invalidation?.trim()),
    })),
    briefings: {},
    portfolio: null,
    chat: [],
  };
  const ref = await runs().add(doc);
  return { id: ref.id, ...doc };
}

// Newest first. Sorted in memory: where(user_id) + orderBy(created_at)
// would need a composite index.
async function listRuns(userId, limit = 30) {
  const snap = await runs().where('user_id', '==', userId).get();
  return snap.docs.map(docToObj)
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, limit)
    .map(r => ({
      id: r.id,
      created_at: r.created_at,
      portfolio_id: r.portfolio_id || MINE,
      portfolio_name: r.portfolio_name || 'Mine',
      bets: (r.bets || []).map(b => ({ bet_id: b.bet_id, name: b.name })),
      briefed: Object.values(r.briefings || {}).filter(b => b?.research?.text).length,
      has_portfolio: Boolean(r.portfolio?.text),
    }));
}

async function deleteRun(userId, runId) {
  const run = await loadRun(userId, runId);
  if (!run) return false;
  await runs().doc(runId).delete();
  return true;
}

// The most recent research briefing for this bet from an earlier run.
async function priorResearch(userId, betId, excludeRunId) {
  const snap = await runs().where('user_id', '==', userId).get();
  const prior = snap.docs.map(docToObj)
    .filter(r => r.id !== excludeRunId && r.briefings?.[betId]?.research?.text)
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0];
  return prior ? { text: prior.briefings[betId].research.text, at: prior.briefings[betId].research.at } : null;
}

// Every saved briefing for one bet, newest first, for the bet's own page.
async function briefingsForBet(userId, betId, limit = 12) {
  const snap = await runs().where('user_id', '==', userId).get();
  return snap.docs.map(docToObj)
    .filter(r => r.briefings?.[betId]?.research?.text)
    .map(r => ({
      run_id: r.id,
      at: r.briefings[betId].research.at || r.created_at,
      research: r.briefings[betId].research,
      thesis: r.briefings[betId].thesis || null,
    }))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, limit);
}

const stamp = (result) => ({
  text: trimToBriefing(result.text),
  sources: result.sources,
  usage: result.usage,
  stop_reason: result.stop_reason,
  at: new Date().toISOString(),
});

// One pass ('research' or 'thesis') for one bet of a run.
async function briefBet(userId, runId, betId, pass, onEvent = () => {}) {
  const run = await loadRun(userId, runId);
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  if (!run.bets.some(b => b.bet_id === betId)) throw Object.assign(new Error('Bet is not part of this run'), { statusCode: 404 });
  const betDoc = await db.collection('bets').doc(betId).get();
  if (!betDoc.exists || betDoc.data().user_id !== userId) throw Object.assign(new Error('Bet not found'), { statusCode: 404 });
  const bet = docToObj(betDoc);

  let request;
  let handlers;
  const policy = await sourcePolicy(userId, bet.tickers);
  if (pass === 'research') {
    request = buildResearchRequest(bet, await priorResearch(userId, betId, runId), policy);
    // Both tools answer for any ticker and know nothing about the
    // investor, so the pass stays blind.
    handlers = {
      get_quote: ({ ticker }) => getQuote(ticker),
      get_technicals: ({ ticker }) => technicals.readingFor(ticker),
    };
  } else {
    const research = run.briefings?.[betId]?.research?.text;
    if (!research) throw Object.assign(new Error('The research pass has not been run for this bet'), { statusCode: 409 });
    request = buildThesisRequest(bet, research, runPortfolio(run), policy);
    handlers = { get_bet_position: () => positionWithPlan(userId, bet, runPortfolio(run).id) };
  }

  const result = stamp(await runAgent({ ...request, handlers, onEvent }));
  await runs().doc(runId).update({
    [`briefings.${betId}.${pass}`]: result,
    updated_at: new Date().toISOString(),
  });
  return result;
}

async function portfolioView(userId, runId, onEvent = () => {}) {
  const run = await loadRun(userId, runId);
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  const allTickers = run.bets.flatMap(b => b.tickers || []);
  const result = stamp(await runAgent({
    ...buildPortfolioRequest(run, await sourcePolicy(userId, allTickers)),
    handlers: {
      get_portfolio_exposure: () => getPortfolioExposure(userId, runPortfolio(run).id),
      get_ips: () => ipsFor(userId, runPortfolio(run)),
    },
    onEvent,
  }));
  await runs().doc(runId).update({ portfolio: result, updated_at: new Date().toISOString() });
  return result;
}

async function chat(userId, runId, query, onEvent = () => {}) {
  const run = await loadRun(userId, runId);
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  const betIds = new Set(run.bets.map(b => b.bet_id));
  const result = await runAgent({
    ...buildChatRequest(run, query, await sourcePolicy(userId, run.bets.flatMap(b => b.tickers || []))),
    handlers: {
      get_quote: ({ ticker }) => getQuote(ticker),
      get_technicals: ({ ticker }) => technicals.readingFor(ticker),
      get_bet_position: ({ bet_id: betId }) => (betIds.has(betId) ? getBetPosition(userId, betId, runPortfolio(run).id) : { error: 'Unknown bet id' }),
      get_portfolio_exposure: () => getPortfolioExposure(userId, runPortfolio(run).id),
      get_ips: () => ipsFor(userId, runPortfolio(run)),
    },
    onEvent,
  });
  const now = new Date().toISOString();
  await runs().doc(runId).update({
    chat: [
      ...(run.chat || []),
      { role: 'user', content: query, created_at: now },
      { role: 'assistant', content: result.text, sources: result.sources.slice(0, 30), created_at: new Date().toISOString() },
    ],
    updated_at: new Date().toISOString(),
  });
  return { text: result.text, sources: result.sources };
}

module.exports = {
  isConfigured,
  createRun, listRuns, loadRun, deleteRun, analysableBets,
  briefBet, portfolioView, chat, briefingsForBet,
  // exported for tests
  blindView, buildResearchRequest, buildThesisRequest, buildPortfolioRequest, buildChatRequest,
  sourcePolicy, getQuote, getBetPosition, positionWithPlan, getPortfolioExposure, getIps, runPortfolio, trimToBriefing, runAgent, setClientForTests,
  RESEARCH_HEADINGS, THESIS_HEADING, MODEL,
};
