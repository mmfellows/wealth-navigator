// The bets digest: a scheduled email on what happened to each active bet.
//
// For every active bet the digest runs two requests, the same split the
// analyst uses:
//
//   research  blind. The model sees only the tickers, the horizon and the
//             dates to cover. It looks for what the companies reported or
//             announced in that window, using only the investor's approved
//             sources, and for dated events coming up.
//   judge     no web access. The thesis and the "what would prove me wrong"
//             criteria are revealed, and each development is marked as
//             helping, hurting or neutral for the thesis, with the criteria
//             checked against the evidence. The result is handed back
//             through a tool with a fixed shape.
//
// The app adds what it can compute itself (price moves, where each ticker
// stands against its target and entry price). The digest informs; like the
// analyst it never says buy, sell or hold.
//
// Bets are updated in parallel inside one function run. A bet that fails
// or runs out of time is listed as not updated; it never blocks the email.

const { db, docToObj } = require('./database');
const analyst = require('./analystService');
const buyPlan = require('./buyPlan');
const technicals = require('./technicals');
const reports = require('./spendingReports');

const FREQUENCIES = {
  weekly: 'Every week (Mondays)',
  biweekly: 'Every two weeks (Mondays)',
  monthly: 'Once a month (first Monday)',
  off: 'Off',
};
const DEFAULT_SETTINGS = { frequency: 'weekly' };
const DAY_MS = 86400000;
const BIWEEKLY_ANCHOR = Date.UTC(2026, 10, 23); // a Monday; same anchor as the spending check-in
const MAX_BETS = 12;            // updated in parallel inside one 300s function run
const RESEARCH_DEADLINE_MS = 170000;
const JUDGE_DEADLINE_MS = 60000;
const EFFECTS = ['helps', 'hurts', 'neutral'];
const CRITERION_STATUSES = ['met', 'partly_met', 'not_met', 'cannot_tell'];

const settingsRef = () => db.collection('report_settings').doc('bets_digest');
const digests = () => db.collection('bet_digests');

async function loadSettings() {
  const doc = await settingsRef().get();
  const saved = doc.exists ? doc.data() : {};
  return { frequency: saved.frequency in FREQUENCIES ? saved.frequency : DEFAULT_SETTINGS.frequency };
}

async function saveSettings(input = {}) {
  if (!(input.frequency in FREQUENCIES)) return { error: `frequency must be one of ${Object.keys(FREQUENCIES).join(', ')}` };
  const settings = { frequency: input.frequency };
  await settingsRef().set({ ...settings, updated_at: new Date().toISOString() });
  return { settings };
}

// ---------------------------------------------------------------------------
// Schedule (pure)
// ---------------------------------------------------------------------------

const utcDay = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const iso = (t) => new Date(t).toISOString().slice(0, 10);

function isDue(now, frequency) {
  const monday = now.getUTCDay() === 1;
  if (frequency === 'weekly') return monday;
  if (frequency === 'biweekly') {
    const weeks = Math.round((utcDay(now) - BIWEEKLY_ANCHOR) / (7 * DAY_MS));
    return monday && ((weeks % 2) + 2) % 2 === 0;
  }
  if (frequency === 'monthly') return monday && now.getUTCDate() <= 7;
  return false;
}

// The dates a digest sent on `now` covers: from the previous send to today.
function windowFor(now, frequency) {
  const days = frequency === 'biweekly' ? 14 : frequency === 'monthly' ? 31 : 7;
  return { since: iso(utcDay(now) - days * DAY_MS), until: iso(utcDay(now)), days };
}

// The next day a digest goes out ('YYYY-MM-DD'), or null when off. The cron
// runs at 16:00 UTC, so today only counts before then.
function nextSend(frequency, now = new Date()) {
  if (frequency === 'off') return null;
  for (let i = now.getUTCHours() >= 16 ? 1 : 0; i <= 40; i++) {
    const d = new Date(utcDay(now) + i * DAY_MS);
    if (isDue(d, frequency)) return iso(d);
  }
  return null;
}

// ---------------------------------------------------------------------------
// The two requests for one bet (pure builders)
// ---------------------------------------------------------------------------

const HORIZONS = { Long: 'multi-year holding period', Mid: 'holding period of months to a couple of years', Short: 'short-term holding period' };

const RESEARCH_SYSTEM = `You are preparing the factual half of a periodic digest for one self-directed investor. You are given a basket of ticker symbols and a window of dates. Your job is to find what happened in that window that an owner of these securities would need to know, and what dated events are coming. You have not been told why the investor owns them, and that is deliberate.

How to work:
- Report only developments dated inside the window, unless something just before it was not public until inside it. Do not pad a quiet period with background or with older news: "Nothing material in this window" is a complete answer.
- A development is something that happened: results, guidance changes, contracts, financings and share sales, leadership changes, regulatory or court decisions, product milestones, a fund's reconstitution or a change in its terms. Price movement on its own is not a development; the app reports prices separately. Commentary and opinion about a stock are not developments.
- Give each development its source as a markdown link with the source's date, like ([company filing, 2026-12-08](https://...)). If you could not find a source inside the sources you can reach, leave the item out.
- Keep facts and inference apart; start a sentence with "Inference:" when it is your reasoning. Do not say or imply buy, sell, hold, add or trim, and give no price targets.
- Search one company or fund at a time, with plain queries (the company name and "press release" or "8-K", or the month). Read what comes back before searching again; do not spend searches on retries of the same query.
- If the sources could not be searched at all, say so in one line under Developments and stop; do not list each ticker as unchecked.
- Do your research first without writing. Then write the two sections below, beginning directly with the first heading, in short bullets.

## Developments
One bullet per development, the ticker first, then what happened and its source. For a fund, first find its largest holdings on the issuer's page, then check the three largest for news in the window, and cover anything about the fund itself (distributions, index changes, changes to its terms). If you ran out of searches before checking something, end the section with one line naming what was not checked.

## Coming up
Dated events in roughly the next six weeks: results dates, votes, regulatory decisions, launches, deadlines. One per bullet, date first, with its source. Write "date not confirmed" where the date is not confirmed by a source.`;

const JUDGE_SYSTEM = `You are completing a periodic digest for one self-directed investor on one of their bets. You are given the factual research for the period, which was written without knowledge of their thesis, and now also the thesis and their own statement of what would prove it wrong.

Your job is to say what the period's developments mean for the thesis, and to hand the result back by calling the submit_update tool exactly once. Do not write prose outside the tool call.

How to judge:
- Take the developments from the research as they are. Do not add developments, facts or sources of your own, and do not use anything you remember that is not in the research. Copy each source title, link and date exactly from the research; if an item has no link there, leave its source fields empty.
- For each development that bears on the thesis, say whether it helps, hurts or is neutral for the thesis, and why in one plain sentence. "Helps" and "hurts" are about whether the evidence supports the thesis, not about the share price. Leave out developments that do not bear on the thesis at all.
- Hold favourable and unfavourable evidence to the same standard. If the period went against the thesis, say so plainly; if nothing material happened, set nothing_material to true and return no items.
- For each "what would prove me wrong" criterion the investor wrote, give its status from this period's evidence: met, partly_met, not_met, or cannot_tell when the research does not speak to it. Quote the criterion briefly and give the evidence in one sentence. If they wrote none, return an empty list.
- The headline is one sentence on what the period meant for this bet, in plain words, with no advice. Do not say or imply buy, sell, hold, add, trim or wait, and give no price targets.
- Write to the investor directly: "your thesis", "your criteria", never "the investor". Keep the headline to what happened; if the research says it could not check something, say so in a short second sentence.`;

const SUBMIT_TOOL = {
  name: 'submit_update',
  description: 'Hand back the digest update for this bet. Call exactly once.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['headline', 'nothing_material', 'items', 'catalysts', 'criteria'],
    properties: {
      headline: { type: 'string', description: 'What the period meant for this bet, addressed to the investor as "you": one plain sentence, plus a short second one only if something could not be checked.' },
      nothing_material: { type: 'boolean' },
      items: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['ticker', 'what', 'effect', 'why', 'source_title', 'source_url', 'source_date'],
          properties: {
            ticker: { type: 'string', description: 'The ticker it concerns, or an empty string for the whole bet.' },
            what: { type: 'string', description: 'What happened, one or two sentences.' },
            effect: { type: 'string', enum: EFFECTS },
            why: { type: 'string', description: 'Why it helps, hurts or is neutral for the thesis, one sentence.' },
            source_title: { type: 'string' },
            source_url: { type: 'string' },
            source_date: { type: 'string', description: 'YYYY-MM-DD, or empty.' },
          },
        },
      },
      catalysts: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['date', 'date_confirmed', 'what', 'source_title', 'source_url'],
          properties: {
            date: { type: 'string', description: 'YYYY-MM-DD where known, otherwise how the research states it (e.g. "late February 2027").' },
            date_confirmed: { type: 'boolean' },
            what: { type: 'string' },
            source_title: { type: 'string' },
            source_url: { type: 'string' },
          },
        },
      },
      criteria: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['criterion', 'status', 'evidence'],
          properties: {
            criterion: { type: 'string' },
            status: { type: 'string', enum: CRITERION_STATUSES },
            evidence: { type: 'string' },
          },
        },
      },
    },
  },
};

// The research request: tickers, horizon and dates only.
function buildResearchRequest(bet, window, policy) {
  const tickers = (bet.tickers || []).map(t => String(t).toUpperCase());
  const lines = [
    `Today is ${window.until}.`,
    require('./researchSources').sourceNote(policy),
    `Basket: ${tickers.join(', ')}.`,
    `Horizon: ${HORIZONS[bet.type] || 'unspecified holding period'}.`,
    `Window to cover: ${window.since} to ${window.until}.`,
  ];
  return {
    system: RESEARCH_SYSTEM,
    messages: [{ role: 'user', content: lines.join('\n') }],
    // Enough searches for one per ticker plus a few follow-ups; a basket of
    // four with a limit of six ran out before it had read anything.
    tools: [...require('./researchSources').webTools(policy, { searches: Math.min(24, 8 + 3 * tickers.length), fetches: 5 })],
    effort: 'medium',
  };
}

// The judging request: no web tools, only the hand-back tool.
function buildJudgeRequest(bet, window, researchText) {
  const content = [
    `Period: ${window.since} to ${window.until}.`,
    `Bet: ${bet.name} (${(bet.tickers || []).join(', ')}).`,
    '',
    '<thesis>', bet.thesis?.trim() || '(The investor has not written a thesis for this bet.)', '</thesis>',
    '',
    '<what_would_prove_it_wrong>', bet.invalidation?.trim() || '(None written.)', '</what_would_prove_it_wrong>',
    '',
    '<research>', researchText, '</research>',
  ].join('\n');
  return {
    system: JUDGE_SYSTEM,
    messages: [{ role: 'user', content }],
    tools: [SUBMIT_TOOL],
    effort: 'low',
  };
}

// Tidies what the model handed back: known enum values only, links that are
// real http(s) URLs and that appear in the research (so none is invented),
// sensible lengths. Pure.
function cleanUpdate(raw, researchText = '') {
  const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const link = (v) => {
    const url = text(v, 600);
    return /^https?:\/\//i.test(url) && researchText.includes(url) ? url : '';
  };
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    headline: text(raw?.headline, 400),
    nothing_material: Boolean(raw?.nothing_material),
    items: list(raw?.items).slice(0, 12).map(i => ({
      ticker: text(i.ticker, 12).toUpperCase(),
      what: text(i.what, 600),
      effect: EFFECTS.includes(i.effect) ? i.effect : 'neutral',
      why: text(i.why, 400),
      source_title: text(i.source_title, 160),
      source_url: link(i.source_url),
      source_date: /^\d{4}-\d{2}-\d{2}$/.test(text(i.source_date, 10)) ? text(i.source_date, 10) : '',
    })).filter(i => i.what),
    catalysts: list(raw?.catalysts).slice(0, 10).map(c => ({
      date: text(c.date, 40),
      date_confirmed: Boolean(c.date_confirmed),
      what: text(c.what, 400),
      source_title: text(c.source_title, 160),
      source_url: link(c.source_url),
    })).filter(c => c.what),
    criteria: list(raw?.criteria).slice(0, 8).map(c => ({
      criterion: text(c.criterion, 300),
      status: CRITERION_STATUSES.includes(c.status) ? c.status : 'cannot_tell',
      evidence: text(c.evidence, 400),
    })).filter(c => c.criterion),
  };
}

// ---------------------------------------------------------------------------
// One bet
// ---------------------------------------------------------------------------

async function updateBet(userId, bet, window) {
  const started = Date.now();
  try {
    const policy = await analyst.sourcePolicy(userId, bet.tickers);
    const research = await analyst.runAgent({ ...buildResearchRequest(bet, window, policy), deadlineMs: RESEARCH_DEADLINE_MS });
    const researchText = analyst.trimToBriefing(research.text);
    if (!researchText) throw new Error('The research pass returned nothing');

    let submitted = null;
    await analyst.runAgent({
      ...buildJudgeRequest(bet, window, researchText),
      handlers: { submit_update: (input) => { submitted = input; return { received: true }; } },
      deadlineMs: JUDGE_DEADLINE_MS,
    });
    if (!submitted) throw new Error('The judging pass did not hand back an update');

    return {
      bet_id: bet.id, ok: true,
      update: cleanUpdate(submitted, researchText),
      research: researchText,
      searches: research.usage.web_searches,
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } catch (err) {
    console.error(`Bets digest: ${bet.name} failed:`, err.message);
    return { bet_id: bet.id, ok: false, error: err.name === 'APIUserAbortError' ? 'ran out of time' : 'could not be updated', seconds: Math.round((Date.now() - started) / 1000) };
  }
}

// ---------------------------------------------------------------------------
// Building a digest
// ---------------------------------------------------------------------------

async function singleUserId() {
  // Single-tenant app: the digest is for its one user.
  const snap = await db.collection('users').limit(2).get();
  if (snap.size !== 1) throw new Error('The bets digest expects exactly one user');
  return snap.docs[0].id;
}

// Everything the email shows, gathered and stored. `window` defaults to the
// frequency's own.
async function buildDigest(userId, { now = new Date(), frequency, betIds = null } = {}) {
  const settings = await loadSettings();
  const freq = frequency || (settings.frequency === 'off' ? 'weekly' : settings.frequency);
  const window = windowFor(now, freq);

  const snap = await db.collection('bets').where('user_id', '==', userId).get();
  let bets = snap.docs.map(docToObj)
    .filter(b => !b.is_synthetic && b.status === 'active' && (b.tickers || []).length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (betIds) bets = bets.filter(b => betIds.includes(b.id));
  const covered = bets.slice(0, MAX_BETS);
  const skipped = bets.slice(MAX_BETS).map(b => b.name);

  // The model work and the app's own numbers, side by side.
  const [results, watchlist, tech] = await Promise.all([
    Promise.all(covered.map(b => updateBet(userId, b, window))),
    buyPlan.buyList(userId).catch(() => ({ rows: [] })),
    technicals.forBets(userId).catch(() => ({})),
  ]);

  const betsOut = covered.map((bet, i) => {
    const result = results[i];
    const rows = watchlist.rows.filter(r => r.bet_id === bet.id);
    return {
      id: bet.id,
      name: bet.name,
      theme: bet.theme || '',
      has_thesis: Boolean(bet.thesis?.trim()),
      has_criteria: Boolean(bet.invalidation?.trim()),
      ok: result.ok,
      error: result.error || null,
      update: result.update || null,
      research: result.research || null,
      tickers: (bet.tickers || []).map(t => ({
        ticker: t,
        price: tech[t]?.price ?? null,
        change_1w: tech[t]?.returns?.['1w'] ?? null,
        change_1m: tech[t]?.returns?.['1m'] ?? null,
        rsi_daily: tech[t]?.rsi?.daily ?? null,
        // Where it stands in each portfolio the bet is watched for.
        standing: rows.filter(r => r.ticker === t).map(r => ({
          portfolio: r.portfolio_name, stage: r.stage, target: r.target, bought: r.bought, entry: r.entry,
          pct_from_entry: r.pct_from_entry, at_or_below_entry: r.at_or_below_entry,
          puts: r.options.filter(o => o.strategy === 'cash_secured_put').map(o => ({ status: o.status, strike: o.strike, expiration: o.expiration, days_to_expiry: o.days_to_expiry, price_vs_strike_pct: o.price_vs_strike_pct })),
        })),
      })),
    };
  });

  const policy = await analyst.sourcePolicy(userId, []);
  return {
    user_id: userId,
    frequency: freq,
    window,
    created_at: new Date().toISOString(),
    source_mode: policy.mode,
    bets: betsOut,
    skipped,
    searches: results.reduce((s, r) => s + (r.searches || 0), 0),
  };
}

// ---------------------------------------------------------------------------
// The email (pure)
// ---------------------------------------------------------------------------

const C = { bg: '#eef2ee', card: '#ffffff', ink: '#16221d', dim: '#5f7068', line: '#dfe6e0', head: '#20423a', lime: '#c9f04e', pos: '#2f8a4e', neg: '#c2553a', orange: '#b97a1a', teal: '#38a790', soft: '#f5f8f5' };
const FONT = '-apple-system,Segoe UI,Helvetica,Arial,sans-serif';
const MONO = 'Menlo,Consolas,monospace';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const usd = (n) => (n == null ? '—' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const usd0 = (n) => `$${Math.round(n || 0).toLocaleString('en-US')}`;
const pctSigned = (n) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n}%`);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (isoDate) => (/^\d{4}-\d{2}-\d{2}$/.test(isoDate || '') ? `${MONTHS[Number(isoDate.slice(5, 7)) - 1]} ${Number(isoDate.slice(8, 10))}` : (isoDate || ''));

// Effect and status in words first; colour only reinforces.
const EFFECT = { helps: { label: 'Helps the thesis', color: C.pos }, hurts: { label: 'Hurts the thesis', color: C.neg }, neutral: { label: 'Neutral', color: C.dim } };
const CRITERION = { met: { label: 'MET', color: C.neg }, partly_met: { label: 'Partly met', color: C.orange }, not_met: { label: 'Not met', color: C.pos }, cannot_tell: { label: 'No evidence this period', color: C.dim } };
const STAGE = { filled: 'target filled', put_open: 'put sold, waiting on it', put_planned: 'put planned', partly_bought: 'partly in', waiting: 'waiting for an entry', watching: 'watching, no target yet', holding: 'holding, no target set' };

const p = (html, color = C.ink, size = 13) => `<p style="margin:0 0 8px;font:${size}px/1.5 ${FONT};color:${color};">${html}</p>`;
const source = (title, url, date) => {
  const label = esc([title, date ? day(date) : ''].filter(Boolean).join(', ')) || 'source';
  return url ? ` <a href="${esc(url)}" style="color:${C.teal};text-decoration:underline;">${label}</a>` : (title ? ` <span style="color:${C.dim};">(${label})</span>` : '');
};
const tag = (label, color) => `<span style="display:inline-block;padding:1px 7px;border:1px solid ${color};border-radius:9px;font:600 11px/1.5 ${FONT};color:${color};white-space:nowrap;">${esc(label)}</span>`;

// What needs a look first, across all bets. Pure.
function attention(digest) {
  const out = { criteria: [], entries: [], soon: [] };
  const horizon = iso(Date.parse(`${digest.window.until}T00:00:00Z`) + 14 * DAY_MS);
  for (const bet of digest.bets) {
    for (const c of bet.update?.criteria || []) {
      if (c.status === 'met' || c.status === 'partly_met') out.criteria.push({ bet: bet.name, ...c });
    }
    for (const t of bet.tickers) {
      for (const s of t.standing) {
        if (s.at_or_below_entry) out.entries.push({ bet: bet.name, ticker: t.ticker, price: t.price, ...s });
      }
    }
    for (const c of bet.update?.catalysts || []) {
      if (c.date_confirmed && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.date >= digest.window.until && c.date <= horizon) out.soon.push({ bet: bet.name, ...c });
    }
  }
  out.soon.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

function renderBet(bet, appUrl) {
  const head = `
    <div style="font:700 16px/1.3 ${FONT};color:${C.ink};"><a href="${esc(appUrl)}/bets/${esc(bet.id)}" style="color:${C.ink};text-decoration:none;">${esc(bet.name)}</a></div>
    ${bet.theme ? `<div style="font:600 10px/1.4 ${MONO};letter-spacing:.1em;text-transform:uppercase;color:${C.dim};margin-bottom:6px;">${esc(bet.theme)}</div>` : '<div style="height:6px;"></div>'}`;

  const prices = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:6px 0 10px;">${bet.tickers.map(t => {
    const where = t.standing.map(s => {
      const bits = [`${s.portfolio}: ${STAGE[s.stage] || s.stage}`];
      if (s.target > 0) bits.push(`${usd0(s.bought)} of ${usd0(s.target)}`);
      if (s.entry != null && s.pct_from_entry != null) bits.push(s.at_or_below_entry ? `at or below your ${usd(s.entry)} entry` : `${s.pct_from_entry}% above your ${usd(s.entry)} entry`);
      for (const put of s.puts) bits.push(`put at $${put.strike}${put.days_to_expiry != null ? `, ${put.days_to_expiry} days left` : ''}${put.price_vs_strike_pct != null ? `, price ${Math.abs(put.price_vs_strike_pct)}% ${put.price_vs_strike_pct >= 0 ? 'above' : 'below'} strike` : ''}`);
      return bits.join(' · ');
    }).join('<br>');
    return `<tr>
      <td style="padding:4px 8px 4px 0;border-top:1px solid ${C.line};font:600 12px/1.4 ${MONO};color:${C.ink};white-space:nowrap;" valign="top">${esc(t.ticker)}</td>
      <td style="padding:4px 8px 4px 0;border-top:1px solid ${C.line};font:12px/1.4 ${FONT};color:${C.ink};white-space:nowrap;" valign="top">${usd(t.price)} <span style="color:${C.dim};">week ${pctSigned(t.change_1w)}</span></td>
      <td style="padding:4px 0;border-top:1px solid ${C.line};font:12px/1.4 ${FONT};color:${C.dim};" valign="top">${where || ''}</td>
    </tr>`;
  }).join('')}</table>`;

  if (!bet.ok) {
    return `${head}${p(`This bet ${esc(bet.error || 'could not be updated')} this time, so there is no news for it below. Prices are current.`, C.orange)}${prices}`;
  }
  const u = bet.update;
  const items = u.nothing_material || u.items.length === 0
    ? p('Nothing material in the approved sources for this period.', C.dim)
    : u.items.map(i => `<div style="margin:0 0 9px;padding-left:10px;border-left:3px solid ${EFFECT[i.effect].color};">
        <div style="font:13px/1.5 ${FONT};color:${C.ink};">${i.ticker ? `<span style="font:600 12px ${MONO};">${esc(i.ticker)}</span> ` : ''}${esc(i.what)}${source(i.source_title, i.source_url, i.source_date)}</div>
        <div style="font:12.5px/1.45 ${FONT};color:${C.dim};margin-top:2px;">${tag(EFFECT[i.effect].label, EFFECT[i.effect].color)} ${esc(i.why)}</div>
      </div>`).join('');
  const criteria = !bet.has_criteria
    ? p('No "what would prove me wrong" criteria are written for this bet, so there is nothing to check the period against.', C.dim, 12.5)
    : u.criteria.length === 0 ? '' : `<div style="margin-top:10px;font:600 11px/1.4 ${MONO};letter-spacing:.08em;text-transform:uppercase;color:${C.dim};">What would prove you wrong</div>
      ${u.criteria.map(c => `<div style="margin:5px 0 0;font:12.5px/1.45 ${FONT};color:${C.ink};">${tag(CRITERION[c.status].label, CRITERION[c.status].color)} ${esc(c.criterion)}${c.evidence ? ` <span style="color:${C.dim};">${esc(c.evidence)}</span>` : ''}</div>`).join('')}`;
  const coming = u.catalysts.length === 0 ? '' : `<div style="margin-top:10px;font:600 11px/1.4 ${MONO};letter-spacing:.08em;text-transform:uppercase;color:${C.dim};">Coming up</div>
      ${u.catalysts.map(c => `<div style="margin:4px 0 0;font:12.5px/1.45 ${FONT};color:${C.ink};"><b>${esc(day(c.date))}</b>${c.date_confirmed ? '' : ` <span style="color:${C.dim};">(date not confirmed)</span>`} ${esc(c.what)}${source(c.source_title, c.source_url, '')}</div>`).join('')}`;

  return `${head}${u.headline ? p(esc(u.headline), C.ink, 14) : ''}${prices}${items}${criteria}${coming}`;
}

// → { subject, html }
function renderDigest(digest, appUrl) {
  const a = attention(digest);
  const title = `Your bets, ${day(digest.window.since)} to ${day(digest.window.until)}`;
  const failed = digest.bets.filter(b => !b.ok).length;

  const attentionRows = [];
  for (const c of a.criteria) attentionRows.push(`${tag(CRITERION[c.status].label, CRITERION[c.status].color)} <b>${esc(c.bet)}</b>: ${esc(c.criterion)} <span style="color:${C.dim};">${esc(c.evidence)}</span>`);
  for (const e of a.entries) attentionRows.push(`${tag('At or below entry', C.pos)} <b>${esc(e.ticker)}</b> (${esc(e.bet)}, ${esc(e.portfolio)}): ${usd(e.price)} against your ${usd(e.entry)} entry`);
  for (const s of a.soon) attentionRows.push(`${tag(day(s.date), C.teal)} <b>${esc(s.bet)}</b>: ${esc(s.what)}`);
  const attentionBlock = `
  <tr><td style="padding:20px 28px 0;">
    <div style="background:${C.soft};border:1px solid ${C.line};border-radius:10px;padding:14px 16px;">
      <div style="font:700 14px/1.3 ${FONT};color:${C.ink};margin-bottom:8px;">Worth a look first</div>
      ${attentionRows.length
        ? attentionRows.map(r => `<div style="margin:0 0 7px;font:13px/1.5 ${FONT};color:${C.ink};">${r}</div>`).join('')
        : p('None of your criteria were met, nothing is at or below an entry price, and no confirmed event falls in the next two weeks.', C.dim)}
    </div>
  </td></tr>`;

  const betRows = digest.bets.map(b => `<tr><td style="padding:22px 28px 0;"><div style="border-top:2px solid ${C.head};padding-top:14px;">${renderBet(b, appUrl)}</div></td></tr>`).join('');
  const notes = [
    digest.source_mode === 'open' ? 'Research used the open web.' : 'Research used only your approved sources (company filings and releases, regulators, official data).',
    'Each development was researched without your thesis, then judged against it.',
    failed ? `${failed} bet${failed === 1 ? '' : 's'} could not be updated this time.` : '',
    digest.skipped.length ? `Not covered (too many active bets for one run): ${digest.skipped.join(', ')}.` : '',
    'This is research on bets you chose, not advice to buy or sell.',
  ].filter(Boolean).join(' ');

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg};"><tr><td align="center" style="padding:20px 10px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;background:${C.card};border-radius:14px;overflow:hidden;">
  <tr><td style="background:${C.head};padding:22px 28px;">
    <div style="font:600 10px/1.2 ${MONO};letter-spacing:.14em;text-transform:uppercase;color:${C.lime};">Bets digest</div>
    <div style="font:800 22px/1.3 ${FONT};color:#ebf2ec;margin-top:4px;">${esc(title)}</div>
    <div style="font:13px/1.4 ${FONT};color:#b9cdc2;margin-top:4px;">${digest.bets.length} active bet${digest.bets.length === 1 ? '' : 's'}</div>
  </td></tr>
  ${attentionBlock}
  ${betRows || `<tr><td style="padding:22px 28px 0;">${p('You have no active bets, so there is nothing to report. Make a bet active to follow it here.', C.dim)}</td></tr>`}
  <tr><td style="padding:22px 28px 0;"><a href="${esc(appUrl)}/ideas" style="display:inline-block;padding:10px 16px;border-radius:9px;background:${C.head};color:${C.lime};font:700 13px/1 ${FONT};text-decoration:none;">Open the Watchlist</a></td></tr>
  <tr><td style="padding:20px 28px 26px;">
    <div style="border-top:1px solid ${C.line};padding-top:14px;font:11px/1.5 ${FONT};color:${C.dim};">${esc(notes)}</div>
  </td></tr>
</table></td></tr></table></body></html>`;
  const flags = a.criteria.length + a.entries.length;
  return { subject: `Bets digest: ${day(digest.window.since)} to ${day(digest.window.until)}${flags ? ` · ${flags} to look at` : ''}`, html };
}

// ---------------------------------------------------------------------------
// Running, storing and sending
// ---------------------------------------------------------------------------

const appUrl = () => (process.env.APP_URL || process.env.WEBAUTHN_ORIGIN || 'https://wealth-navigator-chi.vercel.app').replace(/\/$/, '');

// Builds a digest, stores it, and emails it unless `send` is false.
// A scheduled digest is recorded by its date so a retried cron run cannot
// send it twice; `force` (a manual "send me one now") bypasses that.
async function runDigest({ userId = null, now = new Date(), send = true, force = false, betIds = null } = {}) {
  const uid = userId || await singleUserId();
  const key = iso(utcDay(now));
  const sentRef = db.collection('report_sends').doc(`bets_digest_${key}`);
  if (send && !force && (await sentRef.get()).exists) return { key, skipped: 'already sent' };

  const digest = await buildDigest(uid, { now, betIds });
  const { subject, html } = renderDigest(digest, appUrl());
  const stored = { ...digest, subject, html, sent_at: null, sent_to: null, manual: force };

  if (send) {
    const statusRef = db.collection('report_sends').doc('status_bets_digest');
    try {
      const to = await reports.recipient();
      if (!to) throw new Error('No recipient: set REPORT_EMAIL_TO');
      const id = await reports.deliver({ to, subject, html });
      stored.sent_at = new Date().toISOString();
      stored.sent_to = to;
      await statusRef.set({ type: 'bets_digest', last_sent_at: stored.sent_at, last_sent_to: to, last_subject: subject, last_sent_manual: force, last_error: null, last_error_at: null }, { merge: true }).catch(() => {});
      if (!force) await sentRef.set({ type: 'bets_digest', key, subject, email_id: id || null, sent_at: stored.sent_at });
    } catch (err) {
      await statusRef.set({ type: 'bets_digest', last_error: err.message, last_error_at: new Date().toISOString(), last_error_manual: force }, { merge: true }).catch(() => {});
      await digests().add(stored).catch(() => {});
      throw err;
    }
  }
  const ref = await digests().add(stored);
  return { id: ref.id, key, subject, sent: Boolean(stored.sent_at), to: stored.sent_to, bets: digest.bets.length, failed: digest.bets.filter(b => !b.ok).length, searches: digest.searches };
}

// Newest first, without the heavy fields.
async function listDigests(userId, limit = 12) {
  const snap = await digests().where('user_id', '==', userId).get();
  return snap.docs.map(docToObj)
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, limit)
    .map(d => ({ id: d.id, created_at: d.created_at, subject: d.subject, window: d.window, sent_at: d.sent_at, bets: (d.bets || []).length, failed: (d.bets || []).filter(b => !b.ok).length }));
}

async function getDigest(userId, id) {
  const doc = await digests().doc(String(id)).get();
  if (!doc.exists || doc.data().user_id !== userId) return null;
  return docToObj(doc);
}

async function status(userId) {
  const [settings, statusDoc, list] = await Promise.all([loadSettings(), db.collection('report_sends').doc('status_bets_digest').get(), listDigests(userId, 8)]);
  return {
    settings,
    frequencies: FREQUENCIES,
    next: nextSend(settings.frequency),
    email_configured: reports.mailProvider() !== null,
    last: statusDoc.exists ? statusDoc.data() : null,
    digests: list,
    max_bets: MAX_BETS,
  };
}

module.exports = {
  FREQUENCIES, loadSettings, saveSettings, isDue, windowFor, nextSend,
  buildResearchRequest, buildJudgeRequest, cleanUpdate, attention, renderDigest,
  buildDigest, runDigest, listDigests, getDigest, status, singleUserId, SUBMIT_TOOL,
};
