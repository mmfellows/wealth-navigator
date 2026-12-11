import React, { useEffect, useState } from 'react';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, Label, toast } from './ui';
import { cn } from '../lib/cn';
import { Loader2 } from 'lucide-react';

// Which sources the Analyst, the thesis partner and the news feed may use.
// The choice is enforced when a request is built: in the two restricted
// modes the web tools are handed a list of allowed sites and cannot reach
// anything else.

type Mode = 'primary' | 'chosen' | 'open';

interface SourcesView {
  settings: { mode: Mode; domains: string[]; blocked_domains: string[]; publishers: string[] };
  primary: { group: string; domains: string[] }[];
  wire_publishers: string[];
  sec_filings_enabled: boolean;
  effective: { mode: Mode; allowed: string[] | null; blocked: string[] | null };
}

const MODES: { id: Mode; title: string; detail: string }[] = [
  { id: 'primary', title: 'Primary sources only', detail: 'Company filings at the SEC, company press releases, the companies\' own sites, regulators, central banks, official statistics and fund issuers. No news sites, analyst commentary or investing media.' },
  { id: 'chosen', title: 'Primary sources plus the ones I choose', detail: 'The primary set, plus sites and news outlets you add below.' },
  { id: 'open', title: 'Open web', detail: 'Anything a web search finds, minus sites you block. This is how research ran before this setting existed.' },
];

const inputClass = 'w-full rounded-lg border border-ever-line bg-ever-bg px-3 py-2 font-mono text-[13px] text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none';
const toLines = (list: string[]) => list.join('\n');

const ResearchSources: React.FC = () => {
  const [view, setView] = useState<SourcesView | null>(null);
  const [mode, setMode] = useState<Mode>('primary');
  const [domains, setDomains] = useState('');
  const [publishers, setPublishers] = useState('');
  const [blocked, setBlocked] = useState('');
  const [saving, setSaving] = useState(false);

  const adopt = (v: SourcesView) => {
    setView(v);
    setMode(v.settings.mode);
    setDomains(toLines(v.settings.domains));
    setPublishers(toLines(v.settings.publishers));
    setBlocked(toLines(v.settings.blocked_domains));
  };

  useEffect(() => {
    (async () => {
      const res = await authedFetch('/api/research-sources');
      if (res.ok) adopt(await res.json());
    })();
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const res = await authedFetch('/api/research-sources', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, domains, publishers, blocked_domains: blocked }),
      });
      if (!res.ok) throw new Error();
      const saved: SourcesView = await res.json();
      adopt(saved);
      // Anything typed that is not a plain site name is dropped on save.
      toast.success('Sources saved');
    } catch {
      toast.error('Could not save the sources.');
    } finally {
      setSaving(false);
    }
  };

  if (!view) return <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>;

  return (
    <div className="space-y-4">
      <Card>
        <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Research and news sources</h2>
        <p className="mt-1 max-w-3xl text-sm text-ever-dim">
          What the Analyst, the thesis partner and the news feed are allowed to read. In the first two modes the limit is enforced by the app:
          web search and page fetching are given a list of allowed sites and cannot reach anything else.
        </p>

        <div className="mt-4 space-y-2" role="radiogroup" aria-label="Source mode">
          {MODES.map(m => (
            <label key={m.id} className={cn('flex cursor-pointer items-start gap-3 rounded-[10px] border p-3', mode === m.id ? 'border-ever-lime' : 'border-ever-line')}>
              <input type="radio" name="source-mode" checked={mode === m.id} onChange={() => setMode(m.id)} className="mt-1 accent-[var(--ever-lime)]" />
              <span>
                <span className="block text-sm font-medium text-ever-ink">{m.title}</span>
                <span className="block text-[13px] text-ever-dim">{m.detail}</span>
              </span>
            </label>
          ))}
        </div>

        {mode === 'chosen' && (
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-sm font-medium text-ever-dim">Sites the Analyst and thesis partner may also read</span>
              <textarea rows={5} value={domains} onChange={e => setDomains(e.target.value)} placeholder={'one per line, e.g.\nreuters.com\nft.com'} className={inputClass} />
              <span className="mt-1 block text-[12px] text-ever-faint">Site names only (reuters.com). A site covers its sub-sites.</span>
            </label>
            <label className="block">
              <span className="mb-1 block text-sm font-medium text-ever-dim">News outlets to include in the headlines</span>
              <textarea rows={5} value={publishers} onChange={e => setPublishers(e.target.value)} placeholder={'one per line, e.g.\nReuters\nBloomberg'} className={inputClass} />
              <span className="mt-1 block text-[12px] text-ever-faint">The outlet's name as it appears under a headline.</span>
            </label>
          </div>
        )}

        {mode === 'open' && (
          <label className="mt-4 block md:max-w-md">
            <span className="mb-1 block text-sm font-medium text-ever-dim">Sites to block</span>
            <textarea rows={4} value={blocked} onChange={e => setBlocked(e.target.value)} placeholder={'one per line, e.g.\nfool.com\nzacks.com'} className={inputClass} />
            <span className="mt-1 block text-[12px] text-ever-faint">Applies to the Analyst and thesis partner. The news feed shows every outlet in this mode.</span>
          </label>
        )}

        <div className="mt-4 flex justify-end">
          <Button onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save sources'}</Button>
        </div>
      </Card>

      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[15px] font-semibold tracking-tight text-ever-ink">What counts as a primary source</h3>
          <Label>Fixed list</Label>
        </div>
        <div className="mt-3 space-y-3">
          {view.primary.map(g => (
            <div key={g.group}>
              <div className="text-[13px] text-ever-ink">{g.group}</div>
              <div className="mt-0.5 font-mono text-[12px] leading-relaxed text-ever-dim">{g.domains.join(' · ')}</div>
            </div>
          ))}
          <div>
            <div className="text-[13px] text-ever-ink">Each company's own website</div>
            <div className="mt-0.5 text-[12.5px] text-ever-dim">Added automatically for the tickers being researched, where the SEC lists one for the company.</div>
          </div>
        </div>
      </Card>

      <Card>
        <h3 className="text-[15px] font-semibold tracking-tight text-ever-ink">Where each kind of data comes from</h3>
        <div className="mt-3 space-y-2 text-[13px] text-ever-dim">
          <p><span className="text-ever-ink">Analyst briefings and the thesis partner:</span> Claude's web search and page fetching, limited to the sources above. They cite a link and date for each outside fact.</p>
          <p><span className="text-ever-ink">Headlines on your bets:</span> company press releases from the wire services ({view.wire_publishers.slice(0, 4).join(', ')}), taken from Yahoo Finance's feed and filtered to those publishers
            {view.sec_filings_enabled ? ', plus each company\'s filings straight from the SEC.' : '. Company filings from the SEC are not switched on yet: the SEC asks automated readers to identify themselves, so the app needs a contact name and email set as SEC_USER_AGENT on the server.'}</p>
          <p><span className="text-ever-ink">Prices, charts and technical indicators:</span> daily closing prices from Yahoo Finance; every indicator is calculated by the app from those prices.</p>
          <p><span className="text-ever-ink">Your positions:</span> your linked accounts through Plaid, and what you record by hand.</p>
        </div>
      </Card>
    </div>
  );
};

export default ResearchSources;
