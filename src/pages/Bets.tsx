import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, X, Edit2, Trash2, Target, Clock, Archive, AlertCircle, ArrowRight } from 'lucide-react';
import { Card, Button } from '../components/ui';
import { cn } from '../lib/cn';

type BetType = 'Long' | 'Mid' | 'Short' | 'Core';
type BetStatus = 'planned' | 'active' | 'closed';

interface Bet {
  id: string;
  name: string;
  type: BetType;
  tickers: string[];
  buy_date: string | null;
  target_sell_date: string | null;
  actual_sell_date: string | null;
  thesis: string;
  invalidation?: string;
  theme?: string;
  risks?: string;
  catalysts?: string;
  roles?: Record<string, string>;
  status: BetStatus;
  is_synthetic: boolean;
  created_at: string;
  updated_at: string;
}

const TYPE_DESCRIPTIONS: Record<BetType, string> = {
  Long: 'Long Bet — multi-year hold, conviction-driven',
  Mid: 'Mid Bet — months to a couple years',
  Short: 'Short / Speculative Bet — opportunistic, asymmetric upside',
  Core: 'Core / Long-term — auto-bucketed retirement holdings',
};

// Evergreen bet-type accents: violet lead, teal, orange, sand — distinguished by text color.
const TYPE_COLORS: Record<BetType, string> = {
  Long: 'bg-white/5 text-ever-violet border-ever-line',
  Mid: 'bg-white/5 text-ever-teal border-ever-line',
  Short: 'bg-white/5 text-ever-orange border-ever-line',
  Core: 'bg-white/5 text-ever-dim border-ever-line',
};

// How much of the prospectus is written, as the link to it.
const prospectusLabel = (bet: Bet) => {
  const sections = [bet.thesis, bet.invalidation, bet.risks, bet.catalysts];
  const written = sections.filter(s => (s || '').trim()).length;
  return written === sections.length ? 'Open prospectus' : `Prospectus: ${written} of ${sections.length} sections written`;
};

// The thesis as one run of plain text for the card: list dashes and line
// breaks from the prospectus would otherwise show as stray punctuation.
const previewText = (text: string) => text.replace(/^\s*[-*]\s+/gm, '').replace(/\s*\n+\s*/g, ' ').trim();

// What each status is called on screen. 'planned' is the stored value for a
// potential bet: an idea worked up but not yet one you mean to buy.
const STATUS_LABEL: Record<BetStatus, string> = { active: 'Active', planned: 'Potential', closed: 'Closed' };

const emptyForm = {
  name: '',
  theme: '',
  type: 'Long' as BetType,
  tickers: '',
  buy_date: '',
  target_sell_date: '',
  thesis: '',
  invalidation: '',
  status: 'planned' as BetStatus,
};

const Bets: React.FC = () => {
  const [bets, setBets] = useState<Bet[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'active' | 'planned' | 'closed'>('active');
  const [editing, setEditing] = useState<Bet | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await axios.get<Bet[]>('/api/bets');
      setBets(res.data);
    } catch (err) {
      console.error('Failed to load bets:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  // /bets?new=TICKER[,TICKER] opens the form with the basket filled in: the
  // way a ticker from Research, the old watchlist or an unallocated holding
  // becomes a bet.
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const tickers = params.get('new');
    if (tickers === null) return;
    setEditing(null);
    setForm({ ...emptyForm, tickers: tickers.split(',').map(t => t.trim().toUpperCase()).filter(Boolean).join(', ') });
    setSubmitError(null);
    setShowForm(true);
    setParams({}, { replace: true });
  }, [params, setParams]);

  const filtered = useMemo(() => {
    if (tab === 'active') return bets.filter(b => b.status === 'active');
    if (tab === 'planned') return bets.filter(b => b.status === 'planned');
    return bets.filter(b => b.status === 'closed');
  }, [bets, tab]);

  // Bets under their macro theme, themes in name order, the rest last.
  // One unnamed group when no bet on this tab has a theme.
  const groups = useMemo(() => {
    const byTheme = new Map<string, Bet[]>();
    for (const bet of filtered) {
      const theme = bet.is_synthetic ? '' : (bet.theme || '').trim();
      byTheme.set(theme, [...(byTheme.get(theme) || []), bet]);
    }
    const themed = Array.from(byTheme.keys()).filter(Boolean).sort((a, b) => a.localeCompare(b));
    const out = themed.map(theme => ({ theme, bets: byTheme.get(theme)! }));
    if (byTheme.has('')) out.push({ theme: themed.length ? 'No theme' : '', bets: byTheme.get('')! });
    return out;
  }, [filtered]);

  const tabCounts = useMemo(() => ({
    active: bets.filter(b => b.status === 'active').length,
    planned: bets.filter(b => b.status === 'planned').length,
    closed: bets.filter(b => b.status === 'closed').length,
  }), [bets]);

  const startCreate = () => {
    setEditing(null);
    setForm(emptyForm);
    setSubmitError(null);
    setShowForm(true);
  };

  const startEdit = (bet: Bet) => {
    setEditing(bet);
    setForm({
      name: bet.name,
      theme: bet.theme || '',
      type: bet.type,
      tickers: bet.tickers.join(', '),
      buy_date: bet.buy_date || '',
      target_sell_date: bet.target_sell_date || '',
      thesis: bet.thesis || '',
      invalidation: bet.invalidation || '',
      status: bet.status,
    });
    setSubmitError(null);
    setShowForm(true);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const tickers = form.tickers
      .split(/[,\s]+/)
      .map(t => t.trim().toUpperCase())
      .filter(Boolean);

    const payload = {
      name: form.name.trim(),
      theme: form.theme.trim(),
      type: form.type,
      tickers,
      buy_date: form.buy_date || null,
      target_sell_date: form.target_sell_date || null,
      thesis: form.thesis,
      invalidation: form.invalidation,
      status: form.status,
    };

    try {
      if (editing) {
        await axios.put(`/api/bets/${editing.id}`, payload);
      } else {
        await axios.post('/api/bets', payload);
      }
      setShowForm(false);
      load();
    } catch (err: any) {
      setSubmitError(err.response?.data?.error || 'Failed to save bet');
    }
  };

  // Planned and active are the investor's call: active means "I mean to buy
  // this", and puts the basket on the Buy list.
  const setStatus = async (bet: Bet, status: BetStatus) => {
    try {
      await axios.put(`/api/bets/${bet.id}`, { status });
      load();
    } catch (err: any) {
      setSubmitError(err.response?.data?.error || 'Failed to change the status');
    }
  };

  const closeBet = async (bet: Bet) => {
    if (!confirm(`Close "${bet.name}"? Use this when you've sold the position.`)) return;
    await axios.post(`/api/bets/${bet.id}/close`);
    load();
  };

  const deleteBet = async (bet: Bet) => {
    if (!confirm(`Delete "${bet.name}"? Closing is usually preferable so you keep the audit trail.`)) return;
    await axios.delete(`/api/bets/${bet.id}`);
    load();
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-ever-ink md:text-[26px]">Bets</h1>
          <p className="mt-1 text-sm text-ever-dim">Your investment thesis layer — Long, Mid, and Short bets backed by holdings.</p>
        </div>
        <Button onClick={startCreate}>
          <Plus className="h-4 w-4" /> New Bet
        </Button>
      </div>

      <div className="flex gap-2">
        {(['active', 'planned', 'closed'] as const).map(t => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cn(
              'px-4 py-2 rounded-md text-sm font-medium transition',
              tab === t
                ? 'bg-ever-lime text-ever-lime-ink'
                : 'border border-ever-line text-ever-dim hover:text-ever-ink',
            )}
          >
            {t === 'active' && <Target className="h-4 w-4 mr-1 inline" />}
            {t === 'planned' && <Clock className="h-4 w-4 mr-1 inline" />}
            {t === 'closed' && <Archive className="h-4 w-4 mr-1 inline" />}
            {STATUS_LABEL[t]} ({tabCounts[t]})
          </button>
        ))}
      </div>

      {loading ? (
        <div className="text-ever-dim">Loading...</div>
      ) : filtered.length === 0 ? (
        <Card className="border-dashed p-12 text-center text-ever-dim">
          No {STATUS_LABEL[tab].toLowerCase()} bets yet. {tab === 'active' && 'Make a potential bet active when you mean to start buying it.'}
        </Card>
      ) : (
        <div className="space-y-6">
        {groups.map(group => (
        <div key={group.theme}>
        {group.theme && <h2 className="mb-2 text-sm font-semibold text-ever-dim">{group.theme}</h2>}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {group.bets.map(bet => (
            <Card key={bet.id} className="flex h-[14.5rem] flex-col">
              <div className="flex items-start justify-between mb-3">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <h3 className="text-lg font-semibold text-ever-ink">
                      {bet.is_synthetic ? bet.name : <Link to={`/bets/${bet.id}`} className="hover:underline">{bet.name}</Link>}
                    </h3>
                    <span className={`text-xs px-2 py-0.5 rounded-full border ${TYPE_COLORS[bet.type]}`}>
                      {bet.type}
                    </span>
                    {bet.is_synthetic && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-white/5 text-ever-violet border border-ever-line">
                        Auto
                      </span>
                    )}
                  </div>
                  {bet.tickers.length > 0 && (
                    <div className="flex flex-nowrap gap-1 mt-2 overflow-hidden">
                      {bet.tickers.slice(0, 6).map(t => (
                        <span key={t} className="text-xs font-mono bg-ever-track text-ever-dim px-2 py-0.5 rounded">{t}</span>
                      ))}
                      {bet.tickers.length > 6 && <span className="text-xs text-ever-dim px-1 py-0.5">+{bet.tickers.length - 6} more</span>}
                    </div>
                  )}
                </div>
                <div className="flex gap-1 ml-2">
                  <button onClick={() => startEdit(bet)} title="Edit" aria-label={`Edit ${bet.name}`} className="p-1.5 text-ever-faint hover:text-ever-ink">
                    <Edit2 className="h-4 w-4" />
                  </button>
                  {/* Same icons as the tabs above: target = active, clock = potential, box = closed. */}
                  {!bet.is_synthetic && bet.status === 'planned' && (
                    <button onClick={() => setStatus(bet, 'active')} title="Make active" aria-label={`Make ${bet.name} active`} className="p-1.5 text-ever-faint hover:text-ever-lime">
                      <Target className="h-4 w-4" />
                    </button>
                  )}
                  {!bet.is_synthetic && bet.status === 'active' && (
                    <button onClick={() => setStatus(bet, 'planned')} title="Move back to potential" aria-label={`Move ${bet.name} back to potential`} className="p-1.5 text-ever-faint hover:text-ever-ink">
                      <Clock className="h-4 w-4" />
                    </button>
                  )}
                  {!bet.is_synthetic && bet.status !== 'closed' && (
                    <button onClick={() => closeBet(bet)} title="Close" aria-label={`Close ${bet.name}`} className="p-1.5 text-ever-faint hover:text-ever-ink">
                      <Archive className="h-4 w-4" />
                    </button>
                  )}
                  {!bet.is_synthetic && (
                    <button onClick={() => deleteBet(bet)} title="Delete" aria-label={`Delete ${bet.name}`} className="p-1.5 text-ever-faint hover:text-ever-neg">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* A three-line preview; the full text is on the bet's own page. */}
              <p className="line-clamp-3 shrink-0 text-sm text-ever-dim">
                {bet.thesis ? previewText(bet.thesis) : <span className="text-ever-faint">No thesis written yet.</span>}
              </p>

              <div className="mt-auto pt-3 text-xs text-ever-dim space-y-0.5">
                <div>
                  {[
                    bet.buy_date && `Bought ${bet.buy_date}`,
                    bet.target_sell_date && `Target sell ${bet.target_sell_date}`,
                    bet.actual_sell_date && `Closed ${bet.actual_sell_date}`,
                  ].filter(Boolean).join(' · ') || '\u00a0'}
                </div>
              </div>

              {!bet.is_synthetic && (
                <Link to={`/bets/${bet.id}`} className="mt-1.5 inline-flex items-center gap-1 text-sm text-ever-teal hover:underline">
                  {prospectusLabel(bet)} <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              )}
            </Card>
          ))}
        </div>
        </div>
        ))}
        </div>
      )}

      {showForm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-ever-card border border-ever-line rounded-ever text-ever-ink w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-5 border-b border-ever-line">
              <h2 className="text-lg font-semibold text-ever-ink">{editing ? 'Edit Bet' : 'New Bet'}</h2>
              <button onClick={() => setShowForm(false)} className="text-ever-dim hover:text-ever-ink">
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={submit} className="p-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">Name</label>
                <input
                  type="text"
                  required
                  value={form.name}
                  onChange={e => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. AI Infrastructure"
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink placeholder-ever-faint rounded-lg focus:outline-none focus:border-ever-lime"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">
                  Macro theme <span className="text-ever-faint font-normal">(optional)</span>
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={form.theme}
                  onChange={e => setForm({ ...form, theme: e.target.value })}
                  placeholder="e.g. Defense spending"
                  disabled={editing?.is_synthetic}
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink placeholder-ever-faint rounded-lg focus:outline-none focus:border-ever-lime"
                />
                <p className="text-xs text-ever-dim mt-1">The larger trend this bet belongs to. Bets that share one are grouped together.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">Type</label>
                <select
                  value={form.type}
                  onChange={e => setForm({ ...form, type: e.target.value as BetType })}
                  disabled={editing?.is_synthetic}
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink rounded-lg focus:outline-none focus:border-ever-lime"
                >
                  <option value="Long">Long</option>
                  <option value="Mid">Mid</option>
                  <option value="Short">Short / Speculative</option>
                  {editing?.is_synthetic && <option value="Core">Core</option>}
                </select>
                <p className="text-xs text-ever-dim mt-1">{TYPE_DESCRIPTIONS[form.type]}</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">
                  Tickers <span className="text-ever-faint font-normal">(comma- or space-separated; a potential bet can start with none)</span>
                </label>
                <input
                  type="text"
                  value={form.tickers}
                  onChange={e => setForm({ ...form, tickers: e.target.value })}
                  placeholder="NVDA, AVGO, AMD"
                  disabled={editing?.is_synthetic}
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink placeholder-ever-faint rounded-lg focus:outline-none focus:border-ever-lime font-mono"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-ever-dim mb-1">Buy date</label>
                  <input
                    type="date"
                    value={form.buy_date}
                    onChange={e => setForm({ ...form, buy_date: e.target.value })}
                    className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink rounded-lg focus:outline-none focus:border-ever-lime"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-ever-dim mb-1">Target sell date</label>
                  <input
                    type="date"
                    value={form.target_sell_date}
                    onChange={e => setForm({ ...form, target_sell_date: e.target.value })}
                    className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink rounded-lg focus:outline-none focus:border-ever-lime"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">Status</label>
                <select
                  value={form.status}
                  onChange={e => setForm({ ...form, status: e.target.value as BetStatus })}
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink rounded-lg focus:outline-none focus:border-ever-lime"
                >
                  <option value="planned">Potential — an idea I'm working up</option>
                  <option value="active">Active — I mean to buy this</option>
                </select>
                <p className="text-xs text-ever-dim mt-1">Only active bets put their tickers on the Buy list. A bet stays a potential bet until you make it active.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">Thesis</label>
                <textarea
                  rows={4}
                  value={form.thesis}
                  onChange={e => setForm({ ...form, thesis: e.target.value })}
                  placeholder="Why this bet? What's the catalyst, time horizon, exit condition?"
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink placeholder-ever-faint rounded-lg focus:outline-none focus:border-ever-lime"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-ever-dim mb-1">What would prove me wrong</label>
                <textarea
                  rows={3}
                  value={form.invalidation}
                  onChange={e => setForm({ ...form, invalidation: e.target.value })}
                  placeholder="Specific, checkable things. e.g. Two straight quarters of falling data-center revenue; gross margin below 60%."
                  className="w-full px-3 py-2 bg-ever-bg border border-ever-line text-ever-ink placeholder-ever-faint rounded-lg focus:outline-none focus:border-ever-lime"
                />
                <p className="mt-1 text-xs text-ever-faint">The Analyst checks each of these against the evidence when it briefs this bet.</p>
              </div>

              {submitError && (
                <div className="flex items-start gap-2 p-3 bg-white/5 border border-ever-line rounded text-sm text-ever-neg">
                  <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="ghost" onClick={() => setShowForm(false)}>
                  Cancel
                </Button>
                <Button type="submit">
                  {editing ? 'Save' : 'Create Bet'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Bets;
