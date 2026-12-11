import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Card } from './ui';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';

// Recent headlines for the tickers in your bets, grouped by bet: active
// bets first and open, potential bets folded away and loaded when opened.
// Which publishers appear follows the Research sources setting: by default
// only company filings and company press releases. Headlines link to the
// source; the app does not summarise or judge them.

interface NewsItem { id: string; title: string; publisher: string; url: string; published_at: string | null; tickers: string[]; kind?: 'filing' | 'release' | 'news' }
interface BetNewsGroup { bet: { id: string; name: string; theme: string; tickers: string[] }; items: NewsItem[] }

function ago(iso: string | null): string {
  if (!iso) return '';
  const minutes = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  return days < 14 ? `${days} day${days === 1 ? '' : 's'} ago` : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const Section: React.FC<{ status: 'active' | 'planned'; title: string; empty: React.ReactNode; defaultOpen: boolean }> = ({ status, title, empty, defaultOpen }) => {
  const [open, setOpen] = useState(defaultOpen);
  const [groups, setGroups] = useState<BetNewsGroup[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [openBets, setOpenBets] = useState<Set<string> | null>(null);

  // Loaded the first time the section is opened.
  useEffect(() => {
    if (!open || groups !== null) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch(`/api/bets/news?status=${status}`);
        if (!res.ok) throw new Error();
        const body: BetNewsGroup[] = await res.json();
        if (!cancelled) setGroups(body);
      } catch {
        if (!cancelled) { setFailed(true); setGroups([]); }
      }
    })();
    return () => { cancelled = true; };
  }, [open, groups, status]);

  // A few bets start open; a long list starts folded.
  const expanded = openBets ?? new Set((groups || []).length <= 4 ? (groups || []).map(g => g.bet.id) : []);
  const toggleBet = (id: string) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id); else next.add(id);
    setOpenBets(next);
  };
  const count = (groups || []).reduce((s, g) => s + g.items.length, 0);

  return (
    <div className="border-t border-ever-line first:border-t-0">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center justify-between gap-3 py-3 text-left">
        <span className="flex items-center gap-2 text-[15px] font-semibold text-ever-ink">
          {open ? <ChevronDown className="h-4 w-4 text-ever-faint" /> : <ChevronRight className="h-4 w-4 text-ever-faint" />}
          {title}
        </span>
        {groups && <span className="font-mono text-[11px] text-ever-dim">{groups.length} bet{groups.length === 1 ? '' : 's'} · {count} headline{count === 1 ? '' : 's'}</span>}
      </button>
      {open && (
        <div className="pb-3">
          {groups === null ? (
            <div className="flex items-center gap-2 py-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading headlines…</div>
          ) : failed ? (
            <p className="py-2 text-sm text-ever-orange">Could not load headlines. Try again in a few minutes.</p>
          ) : groups.length === 0 ? (
            <p className="py-2 text-sm text-ever-dim">{empty}</p>
          ) : (
            <div className="space-y-2">
              {groups.map(g => (
                <div key={g.bet.id} className="rounded-[10px] border border-ever-line">
                  <div className="flex items-center justify-between gap-3 px-3 py-2">
                    <button onClick={() => toggleBet(g.bet.id)} aria-expanded={expanded.has(g.bet.id)} className="flex min-w-0 items-center gap-2 text-left">
                      {expanded.has(g.bet.id) ? <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-ever-faint" /> : <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-ever-faint" />}
                      <span className="truncate text-sm font-medium text-ever-ink">{g.bet.name}</span>
                      <span className="flex-shrink-0 text-[12px] text-ever-dim">
                        {g.items.length === 0 ? 'no recent headlines' : `${g.items.length} · latest ${ago(g.items[0].published_at)}`}
                      </span>
                    </button>
                    <Link to={`/bets/${g.bet.id}`} className="flex-shrink-0 text-[12.5px] text-ever-teal hover:underline">Open bet</Link>
                  </div>
                  {expanded.has(g.bet.id) && g.items.length > 0 && (
                    <ul className="divide-y divide-ever-line/60 border-t border-ever-line">
                      {g.items.map(item => (
                        <li key={item.id} className="px-3 py-2">
                          <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-[13.5px] leading-snug text-ever-ink hover:underline">{item.title}</a>
                          <div className="mt-0.5 text-[12px] text-ever-dim">
                            <span className="font-mono text-ever-ink">{item.tickers.join(' ')}</span> · {item.kind === 'release' ? `Company release via ${item.publisher}` : item.publisher} · {ago(item.published_at)}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const BetNews: React.FC = () => (
  <Card>
    <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">News on your bets</h2>
      <Link
        to="/investing-settings"
        onClick={() => { try { localStorage.setItem('investing_settings_tab', 'sources'); } catch { /* opens on the default tab */ } }}
        className="text-[12.5px] text-ever-teal hover:underline"
      >
        Choose sources
      </Link>
    </div>
    <Section status="active" title="Active bets" defaultOpen empty={<>No active bets. Make a bet active on the <Link to="/bets" className="text-ever-teal hover:underline">Bets</Link> page to follow it here.</>} />
    <Section status="planned" title="Potential bets" defaultOpen={false} empty="No potential bets." />
  </Card>
);

export default BetNews;
