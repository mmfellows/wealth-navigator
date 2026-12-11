// Which sources research and news may use.
//
// The investor picks one of three modes (stored per user in
// `research_settings`):
//
//   primary  (default) only primary sources: SEC filings, company press
//            releases carried by the wire services, regulators, central
//            banks, official statistics and fund issuers, plus the
//            companies' own sites where the SEC lists one.
//   chosen   the primary set plus sites and news outlets the investor has
//            added by hand.
//   open     the open web, minus any sites the investor has blocked.
//
// The restriction is enforced where the request is built: the web search
// and web fetch tools are given an allow-list (or block-list) of domains,
// so in `primary` and `chosen` modes the model cannot reach anything else.
// It is not left to the prompt.

const { db } = require('./database');

const MODES = ['primary', 'chosen', 'open'];
const MAX_DOMAINS = 64; // the web tools accept at most 64 hosts in a list

// Primary sources, by what they are. A domain covers its subdomains.
const PRIMARY = [
  { group: 'Company filings', domains: ['sec.gov'] },
  { group: 'Company press releases (wire services)', domains: ['businesswire.com', 'globenewswire.com', 'prnewswire.com', 'accessnewswire.com', 'newsfilecorp.com'] },
  { group: 'US regulators and agencies', domains: ['federalreserve.gov', 'treasury.gov', 'irs.gov', 'bls.gov', 'bea.gov', 'census.gov', 'eia.gov', 'energy.gov', 'ferc.gov', 'fcc.gov', 'fda.gov', 'nrc.gov', 'defense.gov', 'usgs.gov', 'bis.gov', 'ustr.gov', 'justice.gov', 'ftc.gov', 'congress.gov', 'federalregister.gov', 'whitehouse.gov'] },
  { group: 'International bodies and central banks', domains: ['imf.org', 'worldbank.org', 'oecd.org', 'iea.org', 'nato.int', 'europa.eu', 'gov.uk', 'bankofengland.co.uk', 'rbi.org.in', 'bcb.gov.br'] },
  { group: 'Fund issuers', domains: ['ishares.com', 'vaneck.com', 'invesco.com', 'globalxetfs.com', 'sprott.com', 'sprottetfs.com', 'rexshares.com'] },
];
const PRIMARY_DOMAINS = PRIMARY.flatMap(g => g.domains);

// News publishers that carry the company's own words (press releases).
const WIRE_PUBLISHERS = ['Business Wire', 'GlobeNewswire', 'PR Newswire', 'ACCESS Newswire', 'Newsfile', 'Accesswire'];

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

// "https://www.Reuters.com/markets/" -> "reuters.com". Null if it is not a
// plain public hostname.
function cleanDomain(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^www\./, '');
  return DOMAIN_RE.test(host) ? host : null;
}

const uniq = (list) => Array.from(new Set(list));

function cleanSettings(body = {}) {
  const mode = MODES.includes(body.mode) ? body.mode : 'primary';
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,]+/));
  const domains = uniq(list(body.domains).map(cleanDomain).filter(Boolean)).slice(0, 40);
  const blocked = uniq(list(body.blocked_domains).map(cleanDomain).filter(Boolean)).slice(0, MAX_DOMAINS);
  const publishers = uniq(list(body.publishers).map(p => String(p).trim().slice(0, 60)).filter(Boolean)).slice(0, 40);
  return { mode, domains, blocked_domains: blocked, publishers };
}

const DEFAULTS = { mode: 'primary', domains: [], blocked_domains: [], publishers: [] };

async function getSettings(userId) {
  const doc = await db.collection('research_settings').doc(userId).get();
  return doc.exists ? { ...DEFAULTS, ...cleanSettings(doc.data()) } : { ...DEFAULTS };
}

async function saveSettings(userId, body) {
  const settings = cleanSettings(body);
  await db.collection('research_settings').doc(userId).set({ ...settings, user_id: userId, updated_at: new Date().toISOString() });
  return settings;
}

// What the web tools may reach for a piece of research.
//   companySites: sites of the companies being researched (from the SEC),
//   added in the restricted modes.
// Returns { mode, allowed: string[] | null, blocked: string[] | null }.
// Pure.
function policyFor(settings, companySites = []) {
  if (settings.mode === 'open') {
    return { mode: 'open', allowed: null, blocked: settings.blocked_domains.length ? settings.blocked_domains : null };
  }
  const chosen = settings.mode === 'chosen' ? settings.domains : [];
  const sites = companySites.map(cleanDomain).filter(Boolean);
  // The investor's own picks first, so they are never the ones cut by the cap.
  const allowed = uniq([...chosen, ...sites, ...PRIMARY_DOMAINS]).slice(0, MAX_DOMAINS);
  return { mode: settings.mode, allowed, blocked: null };
}

// The web tool definitions for a policy. Allow and block lists are mutually
// exclusive on these tools.
function webTools(policy, { searches, fetches }) {
  const scope = policy.allowed ? { allowed_domains: policy.allowed } : policy.blocked ? { blocked_domains: policy.blocked } : {};
  const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: searches, ...scope }];
  if (fetches) tools.push({ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: fetches, ...scope });
  return tools;
}

// What the model is told about its sources, so it reports gaps instead of
// reaching for memory or guessing.
function sourceNote(policy) {
  if (policy.mode === 'open') {
    return 'Sources: you may search the open web. Prefer primary sources (company filings and releases, regulators, official statistics) over commentary, and name the publisher of anything that is opinion.';
  }
  return [
    'Sources: the investor has restricted research to sources they trust. Your web tools can only reach company filings at the SEC, company press releases on the wire services, the companies\' own sites, regulators, central banks, official statistics and fund issuers'
      + (policy.mode === 'chosen' ? ', plus a short list of sites the investor chose by hand.' : '.'),
    'News sites, analyst commentary, stock blogs and investing media are out of reach on purpose. Do not report analyst ratings, consensus estimates or price targets, and do not fill a gap from memory: if the approved sources do not cover something, say that they do not.',
  ].join(' ');
}

// Whether a news headline's publisher is allowed in the feed. Pure.
function publisherAllowed(settings, publisher) {
  if (settings.mode === 'open') return true;
  const name = String(publisher || '').toLowerCase();
  const allowed = [...WIRE_PUBLISHERS, ...(settings.mode === 'chosen' ? settings.publishers : [])];
  return allowed.some(p => name === p.toLowerCase() || name.includes(p.toLowerCase()));
}

module.exports = {
  MODES, PRIMARY, PRIMARY_DOMAINS, WIRE_PUBLISHERS, MAX_DOMAINS,
  getSettings, saveSettings, cleanSettings, cleanDomain, policyFor, webTools, sourceNote, publisherAllowed,
};
