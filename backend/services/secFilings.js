// Company filings from the SEC's EDGAR system, for the news feed, and the
// company's own website where EDGAR lists one.
//
// The SEC asks automated clients to identify themselves with a contact in
// the User-Agent header. That identity is the owner's to give, so it is
// read from SEC_USER_AGENT (for example "Jane Doe jane@example.com") and
// nothing is requested without it: isConfigured() is false and the feed
// simply has no filings.

const axios = require('axios');

const DAY_MS = 24 * 60 * 60 * 1000;
const userAgent = () => (process.env.SEC_USER_AGENT || '').trim();
const isConfigured = () => userAgent().length > 0;
const headers = () => ({ 'User-Agent': userAgent(), Accept: 'application/json' });

// Filings worth a line in a news feed. Insider trades (Forms 3, 4, 144)
// and routine fund paperwork are left out.
const FORMS = new Set(['8-K', '10-Q', '10-K', '6-K', '20-F', '40-F', 'S-1', 'S-3', 'F-3', '424B5', '424B3', 'DEF 14A', 'SC 13D', 'SC 13G', 'NT 10-Q', 'NT 10-K', '8-K/A', '10-Q/A', '10-K/A']);
const FORM_LABEL = {
  '8-K': 'Current report', '8-K/A': 'Current report (amended)', '10-Q': 'Quarterly report', '10-K': 'Annual report', '6-K': 'Report by a foreign company', '20-F': 'Annual report (foreign company)', '40-F': 'Annual report (Canadian company)',
  'S-1': 'Registration of new shares', 'S-3': 'Shelf registration of securities', 'F-3': 'Shelf registration (foreign company)', '424B5': 'Prospectus for a securities offering', '424B3': 'Prospectus supplement',
  'DEF 14A': 'Proxy statement', 'SC 13D': 'Large shareholder filing (activist)', 'SC 13G': 'Large shareholder filing', 'NT 10-Q': 'Notice of a late quarterly report', 'NT 10-K': 'Notice of a late annual report',
};
// What the numbered items in an 8-K mean.
const ITEM_LABEL = {
  '1.01': 'material agreement', '1.02': 'agreement terminated', '1.03': 'bankruptcy', '2.01': 'acquisition or disposal completed', '2.02': 'results', '2.03': 'new debt', '2.04': 'debt accelerated', '2.05': 'restructuring',
  '2.06': 'impairment', '3.01': 'listing notice', '3.02': 'unregistered share sale', '4.01': 'auditor change', '4.02': 'earlier financials not reliable', '5.02': 'officer or director change', '5.03': 'bylaw change', '5.07': 'shareholder vote results',
  '7.01': 'disclosure', '8.01': 'other event',
};

// Title for a filing as the feed shows it. Pure.
function describe(form, items) {
  const label = FORM_LABEL[form] || form;
  const parts = String(items || '').split(',').map(i => ITEM_LABEL[i.trim()]).filter(Boolean);
  const detail = Array.from(new Set(parts));
  return detail.length ? `${label}: ${detail.join(', ')}` : label;
}

let tickerMap = null; // { at, map: Map<ticker, cik> }
async function cikFor(ticker) {
  if (!tickerMap || Date.now() - tickerMap.at > DAY_MS) {
    const { data } = await axios.get('https://www.sec.gov/files/company_tickers.json', { timeout: 10000, headers: headers() });
    tickerMap = { at: Date.now(), map: new Map(Object.values(data).map(row => [String(row.ticker).toUpperCase(), row.cik_str])) };
  }
  // EDGAR writes share classes with a dash (BRK-B).
  return tickerMap.map.get(ticker) ?? tickerMap.map.get(ticker.replace('.', '-')) ?? null;
}

const cache = new Map(); // ticker -> { at, data }
const CACHE_MS = 30 * 60 * 1000;

// { website, filings: [{ id, title, publisher, url, published_at, tickers, kind }] }
// for a ticker; empty when the SEC has no such filer (funds, foreign
// over-the-counter names) or no identity is configured.
async function forTicker(ticker) {
  const empty = { website: null, filings: [] };
  if (!isConfigured()) return empty;
  const hit = cache.get(ticker);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  let data = empty;
  try {
    const cik = await cikFor(ticker);
    if (cik != null) {
      const { data: sub } = await axios.get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, { timeout: 10000, headers: headers() });
      const r = sub.filings?.recent || {};
      const filings = [];
      for (let i = 0; i < (r.form || []).length && filings.length < 6; i++) {
        if (!FORMS.has(r.form[i])) continue;
        const accession = r.accessionNumber[i];
        filings.push({
          id: `sec:${accession}`,
          title: `${sub.name}: ${describe(r.form[i], r.items?.[i])}`,
          publisher: `SEC filing (${r.form[i]})`,
          url: `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, '')}/${r.primaryDocument[i]}`,
          published_at: r.acceptanceDateTime?.[i] || (r.filingDate[i] ? `${r.filingDate[i]}T12:00:00.000Z` : null),
          tickers: [ticker],
          kind: 'filing',
        });
      }
      data = { website: sub.website || sub.investorWebsite || null, filings };
    }
  } catch {
    // The SEC being unreachable just means no filings this time.
  }
  cache.set(ticker, { at: Date.now(), data });
  return data;
}

module.exports = { isConfigured, forTicker, describe, FORMS };
