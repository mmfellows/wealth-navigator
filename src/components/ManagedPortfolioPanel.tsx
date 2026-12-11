import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, Label, fmtUSD, toast } from './ui';
import { MoneyInput, parseMoney } from './MoneyInput';
import type { PortfolioInfo } from '../lib/portfolios';
import { Loader2, Pencil, Trash2 } from 'lucide-react';

// Settings for a portfolio managed for someone else: its name, the amount
// handed over to invest, and its positions. Positions are not added here;
// a buy is recorded from the bet whose basket holds the ticker, so every
// position has a thesis behind it.

interface Position {
  id: string;
  ticker: string;
  name: string;
  shares: number;
  cost_per_share: number | null;
  purchase_date: string | null;
  account: string;
}

const inputClass = 'rounded-lg border border-ever-line bg-ever-bg px-3 py-1.5 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none';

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

export const ManagedPortfolioPanel: React.FC<{
  portfolio: PortfolioInfo;
  /** Reload portfolios and the page's holdings after a change. */
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
}> = ({ portfolio, onChanged, onDeleted }) => {
  const base = `/api/portfolios/${portfolio.id}`;
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [editingFunded, setEditingFunded] = useState(false);
  const [funded, setFunded] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(portfolio.name);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState({ shares: '', cost_per_share: '' });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try { setPositions(await call(`${base}/positions`, 'GET')); } catch (err) { toast.error((err as Error).message); setPositions([]); }
  }, [base]);
  useEffect(() => { setPositions(null); load(); }, [load]);

  const run = async (work: () => Promise<void>) => {
    setSaving(true);
    try { await work(); } catch (err) { toast.error((err as Error).message); } finally { setSaving(false); }
  };

  const saveFunded = () => run(async () => {
    await call(base, 'PUT', { funded: parseMoney(funded) ?? 0 });
    setEditingFunded(false);
    await onChanged();
  });

  const saveName = () => run(async () => {
    await call(base, 'PUT', { name });
    setRenaming(false);
    await onChanged();
  });

  const savePosition = (p: Position) => run(async () => {
    await call(`${base}/positions/${p.id}`, 'PUT', { shares: Number(draft.shares), cost_per_share: parseMoney(draft.cost_per_share) ?? 0 });
    setEditingId(null);
    await Promise.all([load(), onChanged()]);
  });

  const removePosition = async (p: Position) => {
    if (!confirm(`Remove ${p.ticker} from ${portfolio.name}? Its cost goes back to uninvested cash.`)) return;
    await run(async () => {
      await call(`${base}/positions/${p.id}`, 'DELETE');
      await Promise.all([load(), onChanged()]);
    });
  };

  const removePortfolio = async () => {
    if (!confirm(`Delete the "${portfolio.name}" portfolio?`)) return;
    await run(async () => { await call(base, 'DELETE'); await onDeleted(); });
  };

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {renaming ? (
          <span className="flex flex-wrap items-center gap-2">
            <input autoFocus value={name} maxLength={60} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') setRenaming(false); }} className={`${inputClass} w-56`} aria-label="Portfolio name" />
            <Button onClick={saveName} disabled={saving} className="px-3 py-1.5 text-[13px]">Save</Button>
            <Button variant="ghost" onClick={() => { setName(portfolio.name); setRenaming(false); }} className="px-3 py-1.5 text-[13px]">Cancel</Button>
          </span>
        ) : (
          <h2 className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-ever-ink">
            {portfolio.name}
            <button onClick={() => { setName(portfolio.name); setRenaming(true); }} title="Rename" aria-label={`Rename ${portfolio.name}`} className="p-1 text-ever-faint hover:text-ever-ink"><Pencil className="h-3.5 w-3.5" /></button>
          </h2>
        )}
        <div className="flex items-center gap-3">
          <Label>Managed for someone else · not in your net worth</Label>
          <button onClick={removePortfolio} title="Delete portfolio" aria-label={`Delete ${portfolio.name}`} className="p-1 text-ever-faint hover:text-ever-neg"><Trash2 className="h-4 w-4" /></button>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div>
          <div className="text-xs uppercase tracking-wide text-ever-dim">Amount to invest</div>
          {editingFunded ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <MoneyInput autoFocus value={funded} onChange={setFunded} onKeyDown={e => { if (e.key === 'Enter') saveFunded(); if (e.key === 'Escape') setEditingFunded(false); }} aria-label="Amount to invest" className={`${inputClass} w-36`} />
              <Button onClick={saveFunded} disabled={saving} className="px-3 py-1.5 text-[13px]">Save</Button>
              <Button variant="ghost" onClick={() => setEditingFunded(false)} className="px-3 py-1.5 text-[13px]">Cancel</Button>
            </div>
          ) : (
            <div className="mt-1 flex items-center gap-2">
              <span className="text-2xl font-bold text-ever-ink">{fmtUSD(portfolio.funded)}</span>
              <button onClick={() => { setFunded(String(portfolio.funded ?? '')); setEditingFunded(true); }} className="text-[12.5px] text-ever-teal hover:underline">Edit</button>
            </div>
          )}
        </div>
        <div>
          <div className="text-xs uppercase tracking-wide text-ever-dim">Bought so far (at cost)</div>
          <div className="mt-1 text-2xl font-bold text-ever-ink">{fmtUSD(portfolio.invested_cost)}</div>
        </div>
        <div>
          <div className="text-xs uppercase tracking-wide text-ever-dim">Uninvested</div>
          <div className="mt-1 text-2xl font-bold text-ever-ink">{fmtUSD(portfolio.cash)}</div>
          {portfolio.pledged_to_puts ? (
            <div className="mt-0.5 text-[12.5px] text-ever-dim">{fmtUSD(portfolio.pledged_to_puts)} of it is behind puts · {fmtUSD(portfolio.free_cash)} free</div>
          ) : null}
        </div>
      </div>
      {portfolio.over_by > 0 && (
        <p className="mt-2 text-sm text-ever-orange">The positions cost {fmtUSD(portfolio.over_by)} more than the amount to invest. Raise the amount if more was put in.</p>
      )}
      <p className="mt-3 text-[12.5px] text-ever-dim">
        Uninvested is worked out: the amount to invest{portfolio.option_income ? `, plus ${fmtUSD(portfolio.option_income)} of option premium,` : ''} less what the positions cost. To record a purchase, open the bet it belongs to and use
        “Record a buy” in its basket, or start from the <Link to="/ideas" className="text-ever-teal hover:underline">watchlist</Link>.
      </p>

      <div className="mt-4">
        {positions === null ? (
          <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading positions…</div>
        ) : positions.length === 0 ? (
          <p className="text-sm text-ever-dim">No positions yet.</p>
        ) : (
          <details>
            <summary className="cursor-pointer select-none text-[13px] text-ever-dim hover:text-ever-ink">Correct a position ({positions.length})</summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ever-line text-left text-[12px] text-ever-dim">
                    <th className="py-1.5 pr-3 font-medium">Ticker</th>
                    <th className="py-1.5 pr-3 font-medium">Name</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Shares</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Average cost</th>
                    <th className="py-1.5 pr-3 font-medium">First bought</th>
                    <th className="py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {positions.map(p => (editingId === p.id ? (
                    <tr key={p.id} className="border-b border-ever-line/60">
                      <td className="py-2 pr-3 font-mono text-ever-ink">{p.ticker}</td>
                      <td className="py-2 pr-3 text-ever-dim">{p.name}</td>
                      <td className="py-2 pr-3 text-right"><input type="number" min="0" step="any" value={draft.shares} onChange={e => setDraft({ ...draft, shares: e.target.value })} aria-label="Shares" className={`${inputClass} w-24 text-right`} /></td>
                      <td className="py-2 pr-3 text-right"><MoneyInput value={draft.cost_per_share} onChange={v => setDraft({ ...draft, cost_per_share: v })} aria-label="Average cost per share" className={`${inputClass} w-24 text-right`} /></td>
                      <td className="py-2 pr-3 text-ever-dim">{p.purchase_date || '—'}</td>
                      <td className="py-2 text-right">
                        <Button onClick={() => savePosition(p)} disabled={saving} className="mr-1 px-2.5 py-1 text-[12.5px]">Save</Button>
                        <Button variant="ghost" onClick={() => setEditingId(null)} className="px-2.5 py-1 text-[12.5px]">Cancel</Button>
                      </td>
                    </tr>
                  ) : (
                    <tr key={p.id} className="border-b border-ever-line/60">
                      <td className="py-2 pr-3 font-mono text-ever-ink">{p.ticker}</td>
                      <td className="py-2 pr-3 text-ever-dim">{p.name}</td>
                      <td className="py-2 pr-3 text-right text-ever-ink">{p.shares.toLocaleString()}</td>
                      <td className="py-2 pr-3 text-right text-ever-ink">{p.cost_per_share != null ? `$${p.cost_per_share.toFixed(2)}` : '—'}</td>
                      <td className="py-2 pr-3 text-ever-dim">{p.purchase_date || '—'}</td>
                      <td className="py-2 text-right">
                        <button onClick={() => { setDraft({ shares: String(p.shares), cost_per_share: p.cost_per_share != null ? String(p.cost_per_share) : '' }); setEditingId(p.id); }} title="Edit" aria-label={`Edit ${p.ticker}`} className="p-1 text-ever-faint hover:text-ever-ink"><Pencil className="h-3.5 w-3.5" /></button>
                        <button onClick={() => removePosition(p)} title="Remove" aria-label={`Remove ${p.ticker}`} className="p-1 text-ever-faint hover:text-ever-neg"><Trash2 className="h-3.5 w-3.5" /></button>
                      </td>
                    </tr>
                  )))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>
    </Card>
  );
};
