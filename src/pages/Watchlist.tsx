import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Card, fmtUSD, toast } from '../components/ui';
import { cn } from '../lib/cn';
import { ChevronDown, ChevronRight, Loader2, RefreshCw } from 'lucide-react';
import { RsiReading, TickerChart, useTechnicals } from '../components/TickerChart';
import { describeOption, PlanOption, Stage, STAGE_LABEL } from '../components/BasketPlan';

// The watchlist: every ticker in an active bet, for each portfolio the bet
// is being watched for. A ticker is here because its bet is active; nothing
// is added to this page directly. Tickers at or under their entry price
// come first, then those with targets, then those just being watched.

interface Row {
  ticker: string;
  bet_id: string;
  bet_name: string;
  bet_theme: string;
  portfolio_id: string;
  portfolio_name: string;
  target: number;
  entry: number | null;
  bought: number;
  remaining: number;
  price: number | null;
  shares_to_buy: number | null;
  pct_from_entry: number | null;
  at_or_below_entry: boolean;
  options: PlanOption[];
  pledged_to_puts: number;
  stage: Stage;
}

interface WatchlistData {
  rows: Row[];
  unassigned: { bet_id: string; bet_name: string; tickers: string[] }[];
  totals: { remaining: number; in_buy_zone: number };
  portfolios: { id: string; name: string; is_default: boolean; cash: number | null }[];
}

interface LegacyIdea { id: string; ticker: string; name?: string; notes?: string; current_price?: number | null }

const price = (n: number | null | undefined) => (n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

const Watchlist: React.FC = () => {
  const [data, setData] = useState<WatchlistData | null>(null);
  const [legacy, setLegacy] = useState<LegacyIdea[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [portfolioId, setPortfolioId] = useState<string>('all');
  const technicals = useTechnicals();
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [listRes, ideasRes] = await Promise.all([authedFetch('/api/bets/buy-list'), authedFetch('/api/ideas')]);
      if (!listRes.ok) throw new Error('Could not load the watchlist.');
      setData(await listRes.json());
      setLegacy(ideasRes.ok ? await ideasRes.json() : []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const removeLegacy = async (idea: LegacyIdea) => {
    if (!confirm(`Remove ${idea.ticker} from the old watchlist?`)) return;
    const res = await authedFetch(`/api/ideas/${idea.id}`, { method: 'DELETE' });
    if (!res.ok) { toast.error('Could not remove it.'); return; }
    setLegacy(prev => prev.filter(i => i.id !== idea.id));
  };

  const rows = useMemo(
    () => (data?.rows || []).filter(r => portfolioId === 'all' || r.portfolio_id === portfolioId),
    [data, portfolioId],
  );
  const remaining = rows.reduce((s, r) => s + r.remaining, 0);
  const inZone = rows.filter(r => r.at_or_below_entry).length;
  const several = (data?.portfolios.length || 0) > 1;
  const portfolioName = data?.portfolios.find(p => p.id === portfolioId)?.name;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-ever-ink md:text-[26px]">Watchlist</h1>
          <p className="mt-1 max-w-2xl text-sm text-ever-dim">
            Every ticker in your active bets, for each portfolio the bet is watched for. Watch first; set a target and an entry price on the
            bet when you are ready. Potential bets stay off this list until you make them active on the <Link to="/bets" className="text-ever-teal hover:underline">Bets</Link> page.
          </p>
        </div>
        <button onClick={load} disabled={loading} className="inline-flex items-center gap-1.5 rounded-[11px] border border-ever-line px-3 py-1.5 text-[13px] text-ever-ink hover:bg-white/5">
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} /> Refresh prices
        </button>
      </div>

      {error && <Card className="p-4 text-sm text-ever-orange">{error}</Card>}

      {several && data && (
        <div className="flex w-fit gap-1 rounded-[11px] border border-ever-line p-1" role="tablist" aria-label="Portfolio">
          {[{ id: 'all', name: 'All portfolios' }, ...data.portfolios].map(p => (
            <button
              key={p.id}
              role="tab"
              aria-selected={p.id === portfolioId}
              onClick={() => setPortfolioId(p.id)}
              className={cn('rounded-[8px] px-3 py-1 text-[13px] font-medium transition', p.id === portfolioId ? 'bg-ever-lime text-ever-lime-ink' : 'text-ever-dim hover:text-ever-ink')}
            >
              {p.name}
            </button>
          ))}
        </div>
      )}

      {loading && !data ? (
        <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : data && (
        <>
          <Card>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">{portfolioName ? `Watching for ${portfolioName}` : 'Watching'}</h2>
              {rows.length > 0 && (
                <span className="font-mono text-[11px] text-ever-dim">
                  {rows.length} ticker{rows.length === 1 ? '' : 's'} · {fmtUSD(remaining)} still to buy against targets · {inZone} at or below entry
                </span>
              )}
            </div>
            {rows.length === 0 ? (
              <p className="text-sm text-ever-dim">
                {portfolioName
                  ? <>No active bet is being watched for {portfolioName}. Make a bet active on the Bets page and tick {portfolioName}, or open an active bet and add {portfolioName} under "Watching for".</>
                  : <>Nothing here yet. Make a bet active on the Bets page and its tickers appear here.</>}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ever-line text-left text-[12px] text-ever-dim">
                      <th className="py-1.5 pr-3 font-medium">Ticker</th>
                      <th className="py-1.5 pr-3 font-medium">Bet</th>
                      <th className="py-1.5 pr-3 font-medium">Where it stands</th>
                      {several && <th className="py-1.5 pr-3 font-medium">Portfolio</th>}
                      <th className="py-1.5 pr-3 text-right font-medium">Price</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Your entry</th>
                      <th className="py-1.5 pr-3 font-medium">Against entry</th>
                      <th className="py-1.5 pr-3 text-right font-medium">3 months</th>
                      <th className="py-1.5 pr-3 text-right font-medium">RSI daily</th>
                      <th className="py-1.5 pr-3 text-right font-medium">RSI weekly</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Left to buy</th>
                      <th className="py-1.5 text-right font-medium">Of target</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(r => {
                      const key = `${r.bet_id}:${r.portfolio_id}:${r.ticker}`;
                      const tech = technicals?.[r.ticker];
                      const isOpen = open === key;
                      return (
                      <React.Fragment key={key}>
                      <tr className="border-b border-ever-line/60">
                        <td className="py-2.5 pr-3 font-mono text-ever-ink">
                          <button onClick={() => setOpen(isOpen ? null : key)} aria-expanded={isOpen} title={isOpen ? 'Hide chart' : 'Show chart'} className="inline-flex items-center gap-1 hover:underline">
                            {isOpen ? <ChevronDown className="h-3.5 w-3.5 text-ever-faint" /> : <ChevronRight className="h-3.5 w-3.5 text-ever-faint" />}
                            {r.ticker}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3">
                          <Link to={`/bets/${r.bet_id}`} className="text-ever-teal hover:underline">{r.bet_name}</Link>
                          {r.bet_theme && <div className="text-[11.5px] text-ever-faint">{r.bet_theme}</div>}
                        </td>
                        <td className="max-w-[16rem] py-2.5 pr-3">
                          <div className="text-ever-ink">{STAGE_LABEL[r.stage]}</div>
                          {r.options.map(o => (
                            <div key={o.id} className="mt-0.5 text-[11.5px] leading-snug text-ever-dim">{describeOption(o)}</div>
                          ))}
                        </td>
                        {several && <td className="py-2.5 pr-3 text-ever-dim">{r.portfolio_name}</td>}
                        <td className="py-2.5 pr-3 text-right tabular-nums text-ever-ink">{price(r.price)}</td>
                        <td className="py-2.5 pr-3 text-right tabular-nums text-ever-dim">{price(r.entry)}</td>
                        <td className={cn('py-2.5 pr-3', r.at_or_below_entry ? 'text-ever-pos' : 'text-ever-dim')}>
                          {r.entry == null ? '—'
                            : r.pct_from_entry == null ? 'No price'
                            : r.at_or_below_entry ? (r.pct_from_entry === 0 ? 'At your entry' : `${Math.abs(r.pct_from_entry)}% below: in range`)
                            : `${r.pct_from_entry}% above`}
                        </td>
                        <td className="py-2.5 pr-3 text-right tabular-nums text-ever-dim">
                          {tech?.returns?.['3m'] == null ? '—' : `${tech.returns['3m'] > 0 ? '+' : ''}${tech.returns['3m']}%`}
                        </td>
                        <td className="py-2.5 pr-3 text-right"><RsiReading value={tech?.rsi?.daily} /></td>
                        <td className="py-2.5 pr-3 text-right"><RsiReading value={tech?.rsi?.weekly} /></td>
                        <td className="py-2.5 pr-3 text-right tabular-nums text-ever-ink">
                          {r.target > 0 ? fmtUSD(r.remaining) : '—'}
                          {r.shares_to_buy ? <div className="text-[11.5px] text-ever-faint">about {Math.floor(r.shares_to_buy).toLocaleString()} sh</div> : null}
                        </td>
                        <td className="py-2.5 text-right tabular-nums text-ever-dim">{r.target > 0 ? fmtUSD(r.target) : <Link to={`/bets/${r.bet_id}`} className="text-ever-teal hover:underline">Set target</Link>}</td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-ever-line/60">
                          <td colSpan={several ? 12 : 11} className="px-1 py-3">
                            <TickerChart tech={tech} entry={r.entry} loading={technicals === null} />
                          </td>
                        </tr>
                      )}
                      </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {portfolioId === 'all' && data.unassigned.length > 0 && (
            <Card>
              <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Active, but not watched for any portfolio</h2>
              <p className="mt-1 text-sm text-ever-dim">Open the bet and choose who you are watching it for.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {data.unassigned.map(u => (
                  <Link key={u.bet_id} to={`/bets/${u.bet_id}`} className="rounded-[10px] border border-ever-line px-3 py-1.5 text-[13px] hover:bg-white/5">
                    <span className="text-ever-ink">{u.bet_name}</span>
                    <span className="font-mono text-ever-dim"> · {u.tickers.join(' ')}</span>
                  </Link>
                ))}
              </div>
            </Card>
          )}

          {legacy.length > 0 && (
            <Card>
              <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">From the old watchlist</h2>
              <p className="mt-1 text-sm text-ever-dim">
                These were saved before tickers had to belong to a bet. Start a bet for the ones you still mean, and remove the rest.
              </p>
              <div className="mt-3 divide-y divide-ever-line">
                {legacy.map(idea => (
                  <div key={idea.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <span className="font-mono text-ever-ink">{idea.ticker}</span>
                      <span className="text-sm text-ever-dim"> {idea.name ? `· ${idea.name}` : ''} {idea.current_price ? `· ${price(idea.current_price)}` : ''}</span>
                      {idea.notes && <div className="mt-0.5 truncate text-[12.5px] text-ever-faint">{idea.notes}</div>}
                    </div>
                    <div className="flex items-center gap-3 text-[13px]">
                      <Link to={`/bets?new=${encodeURIComponent(idea.ticker)}`} className="text-ever-teal hover:underline">Start a bet</Link>
                      <button onClick={() => removeLegacy(idea)} className="text-ever-dim hover:text-ever-neg">Remove</button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
};

export default Watchlist;
