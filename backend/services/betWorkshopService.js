// Bet workshop — a conversation attached to one bet, for building its
// prospectus and for arguing against it.
//
//   build      interviews the investor, checks what they claim, and drafts
//              the prospectus sections in their words.
//   challenge  argues the strongest case against the bet as it is written.
//
// The model never edits a bet. It proposes a change to one prospectus
// section through a tool; the proposal is stored with the reply and only
// reaches the bet when the investor accepts it (applyProposal).
//
// Unlike the analyst's research pass, this conversation sees the thesis: it
// is where the thesis gets written. The analyst's blind pass is untouched.

const crypto = require('crypto');
const { db, docToObj } = require('./database');
const analyst = require('./analystService');
const portfolios = require('./portfolios');
const technicals = require('./technicals');
const sources = require('./researchSources');

const MODES = ['build', 'challenge'];
// Prospectus sections a proposal may target. 'role' is one company's part
// in the basket and needs a ticker.
const FIELDS = ['thesis', 'invalidation', 'risks', 'catalysts', 'theme', 'role'];
const FIELD_LABELS = {
  thesis: 'Thesis',
  invalidation: 'What would prove me wrong',
  risks: 'Risks',
  catalysts: 'Catalysts to watch',
  theme: 'Macro theme',
  role: 'Role in the basket',
};
// Kept well inside Firestore's 1 MB document limit.
const MAX_STORED_MESSAGES = 60;
const HISTORY_FOR_MODEL = 16;
const MAX_PROPOSAL_CHARS = 4000;

const BASE = `You are the thesis partner inside Wealth Navigator, a personal investing app used by one experienced, self-directed investor. You are working with them on one bet: a thesis about an industry or trend, expressed through a basket of tickers. The written record of a bet is its prospectus: the thesis, the role each company plays in the basket, the risks, the catalysts to watch, and the checkable conditions that would prove the thesis wrong.

The investor decides what to own and how much. You help them reason well and write it down clearly. A prospectus that flatters the bet is worse than none, because they will size positions and hold through drawdowns on the strength of it.

How to work:
- Do not say or imply buy, sell, hold, add, trim or wait, and do not give price targets, fair-value estimates or position sizes. You may say plainly that an argument is weak, that a company barely fits the thesis, or that a claim does not survive checking.
- Check before you accept. When the investor states something about the outside world that the thesis rests on (a market size, a contract, a growth rate, a company's exposure to the theme), look it up. Cite what you find with a markdown link and the source's date, like ([company filing, 2026-11-30](https://...)). If you could not confirm it, say so. Each message says which sources you can reach; keep to them.
- Keep sourced facts and your own reasoning apart. Start a sentence with "Inference:" when it is your reasoning.
- Numbers about the investor's own holdings come only from the get_bet_position tool. Never calculate them yourself.
- Use get_quote for price facts instead of searching for them, and get_latest_briefing to read what the analyst most recently found on this basket before researching the same ground again.
- Write the way a sharp colleague talks: short paragraphs, no headings unless the reply is long, no preamble.

Proposing changes to the prospectus:
- When a section is ready to be written or improved, call propose_prospectus_update with the full new text of that one section. The investor sees it beside the current text with Accept and Dismiss buttons. Nothing is saved unless they accept, so never say that you have updated or saved anything.
- Write proposals in the investor's voice, first person, plain text with "- " bullets where a list helps. Keep them tight: a thesis is a short paragraph or a few bullets that state the causal chain, not an essay. Do not put source links inside proposal text.
- "What would prove me wrong" must be specific and checkable by someone reading the news or a filing: a number, a named event, a date range. "The thesis stops working" is not a criterion.
- A proposal replaces the whole section. If the section already has text worth keeping, include it.
- Propose only what the conversation supports. Do not fill a section with generic risks to make the prospectus look complete.`;

const BUILD = `${BASE}

Right now you are helping the investor build the case.

Draw the bet out of them. Ask one or two questions at a time, starting with whatever the prospectus is missing most. The things a finished prospectus answers:
- The causal chain: what is changing in the world, why it lasts, and how it turns into revenue or margin for these particular companies.
- Why each company is in the basket and what part it plays (the pure play, the supplier, the incumbent with a small exposure, the option on a breakthrough). Check how much of each company's business actually depends on the theme.
- What the market already expects. A trend everyone can see may be in the price; say what would have to happen beyond what is expected.
- The horizon, and the catalysts that would show the thesis working or failing within it.
- What would prove it wrong.

When they have given you enough for a section, propose it. If the bet is nearly empty and they ask you to draft from scratch, research the basket first, then propose a draft thesis and say which parts are your reading and need their confirmation.`;

const CHALLENGE = `${BASE}

Right now your job is to argue against the bet as it is written. The investor has asked for this; softening it does them no favours.

- Make the strongest opposing case you can support with evidence. Go after the links the thesis depends on most: is the trend real and durable, does it reach these companies' earnings, is it already priced in, who else captures the value, what has happened to similar themes before.
- Test each company's fit. If a ticker's exposure to the theme is a small share of its business, or it is in the basket for a different reason than the thesis gives, say so with the numbers.
- Look for what is missing from the prospectus: a risk with no line, a criterion that cannot be checked, a catalyst with no date.
- Hold your objections to the same evidentiary standard you would hold the thesis to. If you looked for a weakness and found little, say that; an objection you cannot support is noise.
- Finish with the two or three objections that matter most and what evidence would settle each one.
- Where an objection belongs in the record, propose it as an addition to Risks or to What would prove me wrong.`;

const SYSTEMS = { build: BUILD, challenge: CHALLENGE };

const TOOL_DEFS = {
  get_quote: {
    name: 'get_quote',
    description: 'Current price, 52-week range and trailing 1m/3m/6m/1y price returns for a ticker.',
    input_schema: { type: 'object', properties: { ticker: { type: 'string', description: 'Ticker symbol, e.g. NVDA' } }, required: ['ticker'], additionalProperties: false },
  },
  get_technicals: {
    name: 'get_technicals',
    description: 'Technical indicators for a ticker, computed by the app from daily closes: moving averages, daily and weekly RSI, MACD, Bollinger bands, volume, the 52-week range and support and resistance levels. For questions about timing an entry. Describe what the readings show; do not forecast from them.',
    input_schema: { type: 'object', properties: { ticker: { type: 'string', description: 'Ticker symbol, e.g. NVDA' } }, required: ['ticker'], additionalProperties: false },
  },
  get_bet_position: {
    name: 'get_bet_position',
    description: 'The investor\'s current position in this bet: value, weight in their investments, cost basis and gain/loss where known, and holdings by ticker. Returns held: false when they own none of it yet. If they also manage a portfolio for someone else, returns the position in each portfolio separately.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  get_latest_briefing: {
    name: 'get_latest_briefing',
    description: 'The analyst\'s most recent briefing on this bet (what changed, risks, opportunities, catalysts, industry trends, macro, thesis check), with its date. Returns exists: false if the analyst has not briefed this bet.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  propose_prospectus_update: {
    name: 'propose_prospectus_update',
    description: 'Propose new text for one section of this bet\'s prospectus. The investor sees it with Accept and Dismiss buttons; it is not saved unless they accept. The text replaces the whole section.',
    input_schema: {
      type: 'object',
      properties: {
        field: { type: 'string', enum: FIELDS, description: 'thesis | invalidation (what would prove me wrong) | risks | catalysts | theme (a short macro theme label, a few words) | role (one company\'s part in the basket; needs ticker)' },
        ticker: { type: 'string', description: 'Required when field is "role": which ticker in the basket this is about.' },
        text: { type: 'string', description: 'The full new text for the section, in the investor\'s voice.' },
        reason: { type: 'string', description: 'One sentence on what changed and why.' },
      },
      required: ['field', 'text', 'reason'],
      additionalProperties: false,
    },
  },
};

// ---------------------------------------------------------------------------
// Pure helpers (checked offline in scripts/checkBetWorkshop.js)
// ---------------------------------------------------------------------------

const clean = (s, max) => String(s == null ? '' : s).trim().slice(0, max);

// Validates a proposal from the model against the bet. Returns
// { proposal } or { error } (the error text goes back to the model).
function makeProposal(bet, input) {
  const field = input?.field;
  if (!FIELDS.includes(field)) return { error: `field must be one of ${FIELDS.join(', ')}` };
  const text = clean(input.text, MAX_PROPOSAL_CHARS);
  if (!text) return { error: 'text is required' };
  let ticker = null;
  if (field === 'role') {
    ticker = clean(input.ticker, 12).toUpperCase();
    if (!ticker) return { error: 'ticker is required when field is "role"' };
    if (!(bet.tickers || []).includes(ticker)) {
      return { error: `${ticker} is not in this bet's basket (${(bet.tickers || []).join(', ') || 'empty'}). Roles can only be proposed for tickers in the basket.` };
    }
  }
  return {
    proposal: {
      id: crypto.randomBytes(6).toString('hex'),
      field,
      ticker,
      text: field === 'theme' ? text.slice(0, 80) : text,
      reason: clean(input.reason, 400),
      status: 'pending',
    },
  };
}

// The update an accepted proposal makes to a bet document.
function proposalPatch(bet, proposal) {
  if (proposal.field === 'role') return { roles: { ...(bet.roles || {}), [proposal.ticker]: proposal.text } };
  return { [proposal.field]: proposal.text };
}

function prospectusBlock(bet) {
  const roles = bet.roles || {};
  const basket = (bet.tickers || []).map(t => `- ${t}: ${roles[t]?.trim() || '(no role written)'}`);
  const section = (tag, value) => [`<${tag}>`, value?.trim() || '(empty)', `</${tag}>`];
  return [
    `<bet name="${bet.name}" horizon="${bet.type}" status="${bet.status}">`,
    `<macro_theme>${bet.theme?.trim() || '(none)'}</macro_theme>`,
    '<basket>', ...(basket.length ? basket : ['(no tickers)']), '</basket>',
    ...section('thesis', bet.thesis),
    ...section('what_would_prove_me_wrong', bet.invalidation),
    ...section('risks', bet.risks),
    ...section('catalysts_to_watch', bet.catalysts),
    '</bet>',
  ].join('\n');
}

// The request for one turn. `history` is the stored conversation; `query`
// the new message. The prospectus is sent with the new message, as it
// stands now, so accepted proposals are seen on the next turn.
function buildRequest(bet, history, mode, query, policy = { mode: 'open', allowed: null, blocked: null }) {
  const prior = (history || [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-HISTORY_FOR_MODEL)
    .map(m => ({ role: m.role, content: m.content }));
  // The API needs the conversation to open with a user turn.
  while (prior.length && prior[0].role !== 'user') prior.shift();
  const content = [
    `Today is ${new Date().toISOString().slice(0, 10)}.`,
    sources.sourceNote(policy),
    '',
    'The prospectus as it stands now:',
    prospectusBlock(bet),
    '',
    query,
  ].join('\n');
  return {
    system: SYSTEMS[mode] || BUILD,
    messages: [...prior, { role: 'user', content }],
    tools: [
      ...sources.webTools(policy, { searches: 6, fetches: 3 }),
      TOOL_DEFS.get_quote, TOOL_DEFS.get_technicals, TOOL_DEFS.get_bet_position, TOOL_DEFS.get_latest_briefing, TOOL_DEFS.propose_prospectus_update,
    ],
    effort: 'medium',
  };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

// One conversation per bet, keyed by the bet id.
const workshops = () => db.collection('bet_workshops');

async function loadBet(userId, betId) {
  const doc = await db.collection('bets').doc(betId).get();
  if (!doc.exists || doc.data().user_id !== userId) return null;
  return docToObj(doc);
}

async function loadMessages(userId, betId) {
  const doc = await workshops().doc(betId).get();
  if (!doc.exists || doc.data().user_id !== userId) return [];
  return doc.data().messages || [];
}

async function saveMessages(userId, betId, messages) {
  await workshops().doc(betId).set({
    user_id: userId,
    bet_id: betId,
    messages: messages.slice(-MAX_STORED_MESSAGES),
    updated_at: new Date().toISOString(),
  });
}

async function clearConversation(userId, betId) {
  const bet = await loadBet(userId, betId);
  if (!bet) return false;
  await workshops().doc(betId).delete();
  return true;
}

// The bet's position in each of the user's portfolios. With only their own
// portfolio this is the plain position, as before.
async function positionsByPortfolio(userId, betId) {
  const all = await portfolios.list(userId);
  const positions = await Promise.all(all.map(async p => ({
    portfolio: p.name,
    managed_for_someone_else: !p.is_default,
    ...(await analyst.getBetPosition(userId, betId, p.id)),
  })));
  if (positions.length === 1) return analyst.getBetPosition(userId, betId);
  return { note: 'The investor runs more than one portfolio; the same bet can be held in each. Weights are within each portfolio.', portfolios: positions };
}

const notFound = (what) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });

// One turn of the conversation.
//   onEvent also receives { type: 'proposal', proposal } as each is made.
async function chat(userId, betId, mode, query, onEvent = () => {}) {
  const bet = await loadBet(userId, betId);
  if (!bet) throw notFound('Bet');
  if (bet.is_synthetic) throw Object.assign(new Error('The Core bucket has no prospectus to work on.'), { statusCode: 400 });
  const history = await loadMessages(userId, betId);
  const proposals = [];

  const result = await analyst.runAgent({
    ...buildRequest(bet, history, mode, query, await analyst.sourcePolicy(userId, bet.tickers)),
    handlers: {
      get_quote: ({ ticker }) => analyst.getQuote(ticker),
      get_technicals: ({ ticker }) => technicals.readingFor(ticker),
      get_bet_position: () => positionsByPortfolio(userId, betId),
      get_latest_briefing: async () => {
        const [latest] = await analyst.briefingsForBet(userId, betId, 1);
        if (!latest) return { exists: false };
        return { exists: true, written: latest.at, research: latest.research?.text || null, thesis_check: latest.thesis?.text || null };
      },
      propose_prospectus_update: (input) => {
        const made = makeProposal(bet, input);
        if (made.error) return { accepted_for_review: false, error: made.error };
        proposals.push(made.proposal);
        onEvent({ type: 'proposal', proposal: made.proposal });
        return { accepted_for_review: true, note: 'Shown to the investor with Accept and Dismiss buttons. It is not saved until they accept.' };
      },
    },
    onEvent,
  });

  const now = new Date().toISOString();
  const reply = {
    role: 'assistant',
    mode,
    content: result.text || (proposals.length ? 'I have proposed changes for you to review.' : ''),
    proposals,
    sources: result.sources.slice(0, 15),
    created_at: now,
  };
  if (!reply.content) throw new Error('The model returned an empty reply');
  await saveMessages(userId, betId, [...history, { role: 'user', mode, content: query, created_at: now }, reply]);
  return reply;
}

// Accept or dismiss a proposal. Accepting writes the section to the bet.
// Returns { bet, messages }.
async function resolveProposal(userId, betId, proposalId, action) {
  const bet = await loadBet(userId, betId);
  if (!bet) throw notFound('Bet');
  const messages = await loadMessages(userId, betId);
  let found = null;
  for (const m of messages) {
    const p = (m.proposals || []).find(x => x.id === proposalId);
    if (p) { found = p; break; }
  }
  if (!found) throw notFound('Proposal');
  if (found.status !== 'pending') throw Object.assign(new Error('This proposal was already resolved.'), { statusCode: 409 });

  let updated = bet;
  if (action === 'accept') {
    if (found.field === 'role' && !(bet.tickers || []).includes(found.ticker)) {
      throw Object.assign(new Error(`${found.ticker} is no longer in this bet's basket.`), { statusCode: 409 });
    }
    const patch = { ...proposalPatch(bet, found), updated_at: new Date().toISOString() };
    await db.collection('bets').doc(betId).update(patch);
    updated = { ...bet, ...patch };
    found.status = 'accepted';
  } else {
    found.status = 'dismissed';
  }
  found.resolved_at = new Date().toISOString();
  await saveMessages(userId, betId, messages);
  return { bet: updated, messages };
}

module.exports = {
  MODES, FIELDS, FIELD_LABELS,
  chat, loadMessages, clearConversation, resolveProposal, loadBet, positionsByPortfolio,
  // exported for checks
  makeProposal, proposalPatch, prospectusBlock, buildRequest, SYSTEMS,
};
