import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, Label, fmtUSD, toast } from '../components/ui';
import { usePortfolios, PortfolioInfo } from '../lib/portfolios';
import { ArrowLeft, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';

// Portfolios the user manages for someone else. Each holds positions
// entered by hand and an uninvested cash figure. The same bets apply to
// every portfolio; a managed one never counts toward the user's own
// net worth.

interface Position {
  id: string;
  ticker: string;
  name: string;
  shares: number;
  cost_per_share: number | null;
  purchase_date: string | null;
  account: string;
}

const inputClass = 'w-full rounded-lg border border-ever-line bg-ever-bg px-3 py-2 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none';

const emptyDraft = { ticker: '', shares: '', cost_per_share: '', purchase_date: '', account: '' };
type Draft = typeof emptyDraft;

async function call(url: string, method: string, body?: object) {
  const res = await authedFetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Something went wrong. Please try again.');
  return data;
}

const Portfolios: React.FC = () => {
  const { portfolios, reload, select, ready } = usePortfolios();
  const managed = portfolios.filter(p => !p.is_default);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || creating) return;
    setCreating(true);
    try {
      await call('/api/portfolios', 'POST', { name: newName.trim() });
      setNewName('');
      await reload();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <Link to="/portfolio" className="inline-flex items-center gap-1 text-sm text-ever-dim hover:text-ever-ink"><ArrowLeft className="h-4 w-4" /> Portfolio</Link>
        <h1 className="mt-2 text-2xl font-extrabold tracking-tight text-ever-ink md:text-[26px]">Portfolios</h1>
        <p className="mt-1 max-w-2xl text-sm text-ever-dim">
          Money you invest for someone else, kept apart from your own. Your bets apply to every portfolio; each one has its own positions.
          A managed portfolio is never counted in your net worth, cash or allocation.
        </p>
      </div>

      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Mine</h2>
          <Label>Your own</Label>
        </div>
        <p className="mt-1 text-sm text-ever-dim">Filled from your linked accounts. Nothing to enter here.</p>
      </Card>

      {!ready ? (
        <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : managed.map(p => (
        <ManagedPortfolio key={p.id} portfolio={p} onChanged={reload} onOpen={() => select(p.id)} />
      ))}

      <Card>
        <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Add a portfolio</h2>
        <form onSubmit={create} className="mt-3 flex flex-wrap items-end gap-2">
          <div className="min-w-[14rem] flex-1">
            <label htmlFor="new-portfolio" className="mb-1 block text-sm font-medium text-ever-dim">Name</label>
            <input id="new-portfolio" value={newName} maxLength={60} onChange={e => setNewName(e.target.value)} placeholder="e.g. Parents" className={inputClass} />
          </div>
          <Button type="submit" disabled={creating || !newName.trim()}><Plus className="h-4 w-4" /> {creating ? 'Adding…' : 'Add portfolio'}</Button>
        </form>
      </Card>
    </div>
  );
};

const ManagedPortfolio: React.FC<{ portfolio: PortfolioInfo; onChanged: () => Promise<void>; onOpen: () => void }> = ({ portfolio, onChanged, onOpen }) => {
  const base = `/api/portfolios/${portfolio.id}`;
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cash, setCash] = useState(String(portfolio.cash ?? 0));
  const [name, setName] = useState(portfolio.name);
  const [renaming, setRenaming] = useState(false);

  const load = useCallback(async () => {
    try { setPositions(await call(`${base}/positions`, 'GET')); } catch (err) { toast.error((err as Error).message); setPositions([]); }
  }, [base]);
  useEffect(() => { load(); }, [load]);

  const startAdd = () => { setEditingId(null); setDraft(emptyDraft); setShowForm(true); };
  const startEdit = (p: Position) => {
    setEditingId(p.id);
    setDraft({ ticker: p.ticker, shares: String(p.shares), cost_per_share: p.cost_per_share != null ? String(p.cost_per_share) : '', purchase_date: p.purchase_date || '', account: p.account || '' });
    setShowForm(true);
  };

  const savePosition = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = { ticker: draft.ticker, shares: Number(draft.shares), cost_per_share: Number(draft.cost_per_share), purchase_date: draft.purchase_date, account: draft.account };
      if (editingId) await call(`${base}/positions/${editingId}`, 'PUT', body);
      else {
        const added = await call(`${base}/positions`, 'POST', body);
        if (added && added.price_found === false) toast.info(`No price found for ${added.ticker}. It is saved and valued at cost until a price is available.`);
      }
      setShowForm(false);
      await load();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const removePosition = async (p: Position) => {
    if (!confirm(`Remove ${p.ticker} from ${portfolio.name}?`)) return;
    try { await call(`${base}/positions/${p.id}`, 'DELETE'); await load(); } catch (err) { toast.error((err as Error).message); }
  };

  const saveCash = async () => {
    if (Number(cash) === (portfolio.cash ?? 0)) return;
    try { await call(base, 'PUT', { cash: Number(cash) }); await onChanged(); toast.success('Cash updated'); }
    catch (err) { toast.error((err as Error).message); setCash(String(portfolio.cash ?? 0)); }
  };

  const saveName = async () => {
    try { await call(base, 'PUT', { name }); setRenaming(false); await onChanged(); }
    catch (err) { toast.error((err as Error).message); }
  };

  const removePortfolio = async () => {
    if (!confirm(`Delete the "${portfolio.name}" portfolio?`)) return;
    try { await call(base, 'DELETE'); await onChanged(); } catch (err) { toast.error((err as Error).message); }
  };

  const costTotal = (positions || []).reduce((s, p) => s + p.shares * (p.cost_per_share || 0), 0);

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {renaming ? (
          <span className="flex items-center gap-2">
            <input autoFocus value={name} maxLength={60} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') setRenaming(false); }} className={`${inputClass} w-56`} aria-label="Portfolio name" />
            <Button onClick={saveName} className="px-3 py-1.5 text-[13px]">Save</Button>
            <Button variant="ghost" onClick={() => { setName(portfolio.name); setRenaming(false); }} className="px-3 py-1.5 text-[13px]">Cancel</Button>
          </span>
        ) : (
          <h2 className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-ever-ink">
            {portfolio.name}
            <button onClick={() => setRenaming(true)} title="Rename" aria-label={`Rename ${portfolio.name}`} className="p-1 text-ever-faint hover:text-ever-ink"><Pencil className="h-3.5 w-3.5" /></button>
          </h2>
        )}
        <div className="flex items-center gap-3">
          <Label>Managed for someone else</Label>
          <button onClick={removePortfolio} title="Delete portfolio" aria-label={`Delete ${portfolio.name}`} className="p-1 text-ever-faint hover:text-ever-neg"><Trash2 className="h-4 w-4" /></button>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-x-6 gap-y-3">
        <div>
          <label htmlFor={`cash-${portfolio.id}`} className="mb-1 block text-sm font-medium text-ever-dim">Uninvested cash</label>
          <input
            id={`cash-${portfolio.id}`} type="number" min="0" step="0.01" value={cash}
            onChange={e => setCash(e.target.value)} onBlur={saveCash}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            className={`${inputClass} w-40`}
          />
        </div>
        <div className="text-sm text-ever-dim">
          {positions ? `${positions.length} position${positions.length === 1 ? '' : 's'} · ${fmtUSD(costTotal)} at cost` : ''}
        </div>
        <Link to="/portfolio" onClick={onOpen} className="text-sm text-ever-teal hover:underline">See it by bet</Link>
      </div>

      <div className="mt-4">
        {positions === null ? (
          <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading positions…</div>
        ) : positions.length === 0 ? (
          <p className="text-sm text-ever-dim">No positions yet. Add each holding as you buy it.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ever-line text-left text-[12px] text-ever-dim">
                  <th className="py-1.5 pr-3 font-medium">Ticker</th>
                  <th className="py-1.5 pr-3 font-medium">Name</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Shares</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Cost / share</th>
                  <th className="py-1.5 pr-3 font-medium">Bought</th>
                  <th className="py-1.5 pr-3 font-medium">Account</th>
                  <th className="py-1.5" />
                </tr>
              </thead>
              <tbody>
                {positions.map(p => (
                  <tr key={p.id} className="border-b border-ever-line/60">
                    <td className="py-2 pr-3 font-mono text-ever-ink">{p.ticker}</td>
                    <td className="py-2 pr-3 text-ever-dim">{p.name}</td>
                    <td className="py-2 pr-3 text-right text-ever-ink">{p.shares}</td>
                    <td className="py-2 pr-3 text-right text-ever-ink">{p.cost_per_share != null ? `$${p.cost_per_share.toFixed(2)}` : '—'}</td>
                    <td className="py-2 pr-3 text-ever-dim">{p.purchase_date || '—'}</td>
                    <td className="py-2 pr-3 text-ever-dim">{p.account || '—'}</td>
                    <td className="py-2 text-right">
                      <button onClick={() => startEdit(p)} title="Edit" aria-label={`Edit ${p.ticker}`} className="p-1 text-ever-faint hover:text-ever-ink"><Pencil className="h-3.5 w-3.5" /></button>
                      <button onClick={() => removePosition(p)} title="Remove" aria-label={`Remove ${p.ticker}`} className="p-1 text-ever-faint hover:text-ever-neg"><Trash2 className="h-3.5 w-3.5" /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showForm ? (
        <form onSubmit={savePosition} className="mt-4 grid grid-cols-2 gap-3 rounded-[10px] border border-ever-line p-3 md:grid-cols-5">
          <Field label="Ticker"><input required value={draft.ticker} onChange={e => setDraft({ ...draft, ticker: e.target.value.toUpperCase() })} placeholder="AVAV" className={`${inputClass} font-mono`} /></Field>
          <Field label="Shares"><input required type="number" min="0" step="any" value={draft.shares} onChange={e => setDraft({ ...draft, shares: e.target.value })} className={inputClass} /></Field>
          <Field label="Cost per share"><input required type="number" min="0" step="any" value={draft.cost_per_share} onChange={e => setDraft({ ...draft, cost_per_share: e.target.value })} className={inputClass} /></Field>
          <Field label="Bought (optional)"><input type="date" value={draft.purchase_date} onChange={e => setDraft({ ...draft, purchase_date: e.target.value })} className={inputClass} /></Field>
          <Field label="Account (optional)"><input value={draft.account} maxLength={80} onChange={e => setDraft({ ...draft, account: e.target.value })} placeholder="e.g. Schwab joint" className={inputClass} /></Field>
          <div className="col-span-2 flex justify-end gap-2 md:col-span-5">
            <Button type="button" variant="ghost" onClick={() => setShowForm(false)} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? 'Saving…' : editingId ? 'Save' : 'Add position'}</Button>
          </div>
        </form>
      ) : (
        <Button variant="ghost" onClick={startAdd} className="mt-4"><Plus className="h-4 w-4" /> Add a position</Button>
      )}
    </Card>
  );
};

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <label className="block">
    <span className="mb-1 block text-[12.5px] font-medium text-ever-dim">{label}</span>
    {children}
  </label>
);

export default Portfolios;
