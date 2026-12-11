import React, { useState } from 'react';
import { authedFetch } from '../services/authRedirect';
import { Button, fmtUSD, toast } from './ui';
import { cn } from '../lib/cn';
import { MoneyInput, parseMoney } from './MoneyInput';
import { TickerChart, TrendLine, useTechnicals } from './TickerChart';

// A bet's basket as a buy plan, one portfolio at a time: what each company
// is for, how much is meant to go into it, how much has been bought, and
// where the price sits against the entry price. Buys in a managed portfolio
// are recorded here; the user's own fill in from linked accounts.

export interface PlanOption {
  id: string;
  strategy: 'cash_secured_put' | 'covered_call';
  status: 'planned' | 'open';
  contracts: number;
  strike: number;
  premium: number;
  premium_total: number;
  expiration: string | null;
  days_to_expiry: number | null;
  expired: boolean;
  collateral: number;
  net_cost_per_share: number | null;
  price_vs_strike_pct: number | null;
  in_the_money: boolean | null;
}

export type Stage = 'filled' | 'put_open' | 'put_planned' | 'partly_bought' | 'waiting' | 'watching' | 'holding';

export const STAGE_LABEL: Record<Stage, string> = {
  filled: 'In: target filled',
  put_open: 'Put sold: waiting on it',
  put_planned: 'Put planned',
  partly_bought: 'Partly in',
  waiting: 'Waiting for an entry',
  watching: 'Watching: no target yet',
  holding: 'Holding: no target set',
};

const dayMonth = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'no date');

/** A put or call in words: what was sold, how long is left, where the price sits. */
export function describeOption(o: PlanOption): string {
  const kind = o.strategy === 'cash_secured_put' ? 'put' : 'covered call';
  const when = o.days_to_expiry == null ? '' : o.expired ? ' · past expiry: mark what happened' : ` · ${o.days_to_expiry} day${o.days_to_expiry === 1 ? '' : 's'} left`;
  const where = o.price_vs_strike_pct == null ? '' : ` · price ${Math.abs(o.price_vs_strike_pct)}% ${o.price_vs_strike_pct >= 0 ? 'above' : 'below'} the strike${o.in_the_money ? ' (in the money)' : ''}`;
  return `${o.status === 'planned' ? 'Planned' : 'Sold'} ${o.contracts} ${kind}${o.contracts === 1 ? '' : 's'} at a $${o.strike} strike, expiring ${dayMonth(o.expiration)}${when}${where}`;
}

export interface PlanRow {
  ticker: string;
  target: number;
  entry: number | null;
  shares_held: number;
  value: number;
  bought: number;
  bought_is_cost: boolean;
  remaining: number;
  price: number | null;
  shares_to_buy: number | null;
  pct_from_entry: number | null;
  at_or_below_entry: boolean;
  options: PlanOption[];
  option_premium: number;
  net_cost: number;
  net_cost_per_share: number | null;
  cost_per_share: number | null;
  pledged_to_puts: number;
  remaining_after_puts: number;
  stage: Stage;
}

export interface PortfolioPlan {
  portfolio: { id: string; name: string; is_default: boolean; cash: number | null };
  rows: PlanRow[];
  totals: { target: number; bought: number; remaining: number; value: number; option_premium?: number; net_cost?: number };
}

const inputClass = 'w-full rounded-lg border border-ever-line bg-ever-bg px-3 py-1.5 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none';
const price = (n: number | null) => (n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const today = () => new Date().toISOString().slice(0, 10);

async function send(url: string, method: string, body: object) {
  const res = await authedFetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || 'Something went wrong. Please try again.');
  return data;
}

function entryNote(row: PlanRow): { text: string; good: boolean } | null {
  if (row.entry == null) return null;
  if (row.pct_from_entry == null) return { text: `buy at or below ${price(row.entry)}`, good: false };
  if (row.at_or_below_entry) return { text: `at or below your ${price(row.entry)} entry`, good: true };
  return { text: `${row.pct_from_entry}% above your ${price(row.entry)} entry`, good: false };
}

export const BasketPlan: React.FC<{
  betId: string;
  plans: PortfolioPlan[];
  roles: Record<string, string>;
  /** Whether the bet is active. Buys and puts are only recorded on an active bet. */
  active: boolean;
  onSaveRole: (ticker: string, text: string) => Promise<boolean>;
  /** Called after targets are saved or a buy is recorded, to reload the bet. */
  onChanged: () => Promise<void>;
}> = ({ betId, plans, roles, active, onSaveRole, onChanged }) => {
  const [portfolioId, setPortfolioId] = useState<string>(() => { try { return localStorage.getItem('wn_portfolio') || 'mine'; } catch { return 'mine'; } });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, { target: string; entry: string }>>({});
  const [saving, setSaving] = useState(false);
  const [buying, setBuying] = useState<string | null>(null);
  const [buy, setBuy] = useState({ shares: '', price: '', date: today() });
  const [putFor, setPutFor] = useState<string | null>(null);
  const [put, setPut] = useState({ contracts: '1', strike: '', premium: '', expiration: '', sold: true });
  const technicals = useTechnicals(betId);
  // Charts start open for a small basket and closed for a long one.
  const [charts, setCharts] = useState<Set<string> | null>(null);

  const plan = plans.find(p => p.portfolio.id === portfolioId) || plans[0];
  if (!plan) return null;
  const openCharts = charts ?? new Set(plan.rows.length <= 2 ? plan.rows.map(r => r.ticker) : []);
  const toggleChart = (ticker: string) => {
    const next = new Set(openCharts);
    if (next.has(ticker)) next.delete(ticker); else next.add(ticker);
    setCharts(next);
  };
  const managed = !plan.portfolio.is_default;

  const startEdit = () => {
    setDraft(Object.fromEntries(plan.rows.map(r => [r.ticker, { target: r.target ? String(r.target) : '', entry: r.entry != null ? String(r.entry) : '' }])));
    setBuying(null);
    setEditing(true);
  };

  const saveTargets = async () => {
    setSaving(true);
    try {
      const targets = Object.fromEntries(Object.entries(draft).map(([t, v]) => [t, { target: parseMoney(v.target) ?? 0, entry: parseMoney(v.entry) }]));
      await send(`/api/bets/${betId}/plan/${plan.portfolio.id}`, 'PUT', { targets });
      await onChanged();
      setEditing(false);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const startBuy = (row: PlanRow) => {
    setEditing(false);
    setBuy({ shares: row.shares_to_buy ? String(Math.floor(row.shares_to_buy)) : '', price: row.price != null ? String(row.price) : '', date: today() });
    setBuying(row.ticker);
  };

  const recordBuy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!buying) return;
    setSaving(true);
    try {
      await send(`/api/portfolios/${plan.portfolio.id}/buys`, 'POST', { ticker: buying, shares: Number(buy.shares), price: parseMoney(buy.price), date: buy.date });
      toast.success(`Recorded ${buy.shares} ${buying} in ${plan.portfolio.name}`);
      setBuying(null);
      await onChanged();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const buyCost = (Number(buy.shares) || 0) * (parseMoney(buy.price) || 0);

  const startPut = (row: PlanRow) => {
    setEditing(false);
    setBuying(null);
    setPut({ contracts: '1', strike: row.entry != null ? String(row.entry) : '', premium: '', expiration: '', sold: true });
    setPutFor(row.ticker);
  };

  const savePut = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!putFor) return;
    setSaving(true);
    try {
      await send('/api/options', 'POST', {
        underlying: putFor, strategy: 'cash_secured_put', portfolio_id: plan.portfolio.id,
        contracts: Number(put.contracts), strike: parseMoney(put.strike), premium: parseMoney(put.premium) ?? 0,
        expiration: put.expiration, status: put.sold ? 'open' : 'planned',
      });
      toast.success(`${put.sold ? 'Recorded' : 'Planned'} the ${putFor} put in ${plan.portfolio.name}`);
      setPutFor(null);
      await onChanged();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // What happened to an option: it expired, was assigned, was bought back,
  // or (for a planned one) it was sold or dropped.
  const resolveOption = async (o: PlanOption, action: 'expired' | 'assigned' | 'bought_back' | 'sold' | 'delete') => {
    let body: object = { method: action };
    if (action === 'bought_back') {
      const paid = window.prompt('Price paid per share to buy it back?');
      if (paid === null) return;
      const price = parseMoney(paid);
      if (price === null || price < 0) { toast.error('Enter the price paid per share.'); return; }
      body = { method: action, close_price: price };
    }
    if (action === 'delete' && !window.confirm('Remove this planned put?')) return;
    setSaving(true);
    try {
      if (action === 'sold') await send(`/api/options/${o.id}`, 'PUT', { status: 'open' });
      else if (action === 'delete') await send(`/api/options/${o.id}`, 'DELETE', {});
      else {
        const result = await send(`/api/options/${o.id}/close`, 'POST', body);
        if (action === 'assigned') {
          if (result?.shares_recorded) toast.success(`Assigned: ${100 * o.contracts} shares recorded at $${o.strike} in ${plan.portfolio.name}`);
          else if (result?.shares_error) toast.error(result.shares_error);
          else toast.success('Marked as assigned. The shares will arrive from your linked account.');
        }
      }
      await onChanged();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const putCollateral = (Number(put.contracts) || 0) * 100 * (parseMoney(put.strike) || 0);
  const putPremium = (Number(put.contracts) || 0) * 100 * (parseMoney(put.premium) || 0);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Portfolio">
          {plans.length > 1 && plans.map(p => (
            <button
              key={p.portfolio.id}
              role="tab"
              aria-selected={p.portfolio.id === plan.portfolio.id}
              onClick={() => { setPortfolioId(p.portfolio.id); setEditing(false); setBuying(null); }}
              className={cn(
                'rounded-[8px] border px-2.5 py-1 text-[12.5px] transition',
                p.portfolio.id === plan.portfolio.id ? 'border-ever-lime text-ever-ink' : 'border-ever-line text-ever-dim hover:text-ever-ink',
              )}
            >
              {p.portfolio.name}{p.totals.value > 0 ? ` · ${fmtUSD(p.totals.value)}` : ''}
            </button>
          ))}
        </div>
        {!editing && (
          <button onClick={startEdit} className="text-[12.5px] text-ever-teal hover:underline">
            {plan.totals.target > 0 ? 'Edit targets' : 'Set targets'}
          </button>
        )}
      </div>

      <div className="mb-2 text-[12.5px] text-ever-dim">
        {plan.totals.target > 0
          ? <>Plan for {plan.portfolio.name}: <span className="text-ever-ink">{fmtUSD(plan.totals.bought)}</span> bought of <span className="text-ever-ink">{fmtUSD(plan.totals.target)}</span>, {fmtUSD(plan.totals.remaining)} to go.</>
          : <>No targets for {plan.portfolio.name} yet. You can watch first and set how much you want in each company, and the price you would like to pay, when you are ready.</>}
        {managed && plan.portfolio.cash != null && <> {fmtUSD(plan.portfolio.cash)} uninvested in this portfolio.</>}
        {plan.totals.option_premium ? <> Option premium kept on this bet: {fmtUSD(plan.totals.option_premium)}; net cost {fmtUSD(plan.totals.net_cost)}.</> : null}
      </div>

      {!active && (
        <div className="mb-2 text-[12.5px] text-ever-dim">
          This is a potential bet, so nothing here is on the Watchlist yet. Make it active to start watching it.
        </div>
      )}

      <div className="divide-y divide-ever-line">
        {plan.rows.map(row => {
          const note = entryNote(row);
          const pct = row.target > 0 ? Math.min(100, Math.round((row.bought / row.target) * 100)) : 0;
          return (
            <div key={row.ticker} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-mono text-[14px] text-ever-ink">{row.ticker}</span>
                  <span className="text-[12.5px] text-ever-dim">{price(row.price)}</span>
                  {note && <span className={cn('text-[12.5px]', note.good ? 'text-ever-pos' : 'text-ever-dim')}>{note.text}</span>}
                </div>
                {!editing && (
                  <div className="text-right text-[12.5px] text-ever-dim">
                    {row.target > 0 ? (
                      <><span className="text-ever-ink">{fmtUSD(row.bought)}</span> of {fmtUSD(row.target)}{row.pledged_to_puts > 0 ? ` · ${fmtUSD(row.pledged_to_puts)} behind puts` : ''}{row.remaining > 0 && row.shares_to_buy ? ` · about ${Math.floor(row.shares_to_buy).toLocaleString()} shares to go` : row.remaining === 0 ? ' · filled' : ''}</>
                    ) : row.shares_held > 0 ? (
                      <><span className="text-ever-ink">{fmtUSD(row.value)}</span> held · no target</>
                    ) : 'No target'}
                  </div>
                )}
              </div>

              {!editing && row.target > 0 && (
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ever-track" aria-hidden>
                  <div className="h-full rounded-full bg-ever-lime" style={{ width: `${pct}%` }} />
                </div>
              )}

              {/* What this ticker has cost in full: paid for shares, less option premium kept. */}
              {!editing && (row.shares_held > 0 || row.option_premium !== 0) && (
                <div className="mt-1.5 text-[12.5px] text-ever-dim">
                  {row.shares_held > 0 ? (
                    <>Paid <span className="text-ever-ink">{fmtUSD(row.bought)}</span> for {row.shares_held.toLocaleString()} shares{row.cost_per_share != null ? ` (${price(row.cost_per_share)} each)` : ''}</>
                  ) : 'No shares yet'}
                  {row.option_premium !== 0 && (
                    <>
                      {' · '}option premium kept <span className="text-ever-ink">{fmtUSD(row.option_premium)}</span>
                      {row.shares_held > 0 && <>{' · '}net cost <span className="text-ever-ink">{fmtUSD(row.net_cost)}</span>{row.net_cost_per_share != null ? ` (${price(row.net_cost_per_share)} each)` : ''}</>}
                    </>
                  )}
                </div>
              )}

              {editing && (
                <div className="mt-2 grid grid-cols-2 gap-3 sm:max-w-md">
                  <label className="block">
                    <span className="mb-1 block text-[12px] text-ever-dim">Target ($)</span>
                    <MoneyInput value={draft[row.ticker]?.target ?? ''} onChange={v => setDraft({ ...draft, [row.ticker]: { ...draft[row.ticker], target: v } })} placeholder="5,000" className={inputClass} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[12px] text-ever-dim">Buy at or below ($)</span>
                    <MoneyInput value={draft[row.ticker]?.entry ?? ''} onChange={v => setDraft({ ...draft, [row.ticker]: { ...draft[row.ticker], entry: v } })} placeholder="optional" className={inputClass} />
                  </label>
                </div>
              )}

              <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <TrendLine tech={technicals?.[row.ticker]} />
                <button onClick={() => toggleChart(row.ticker)} aria-expanded={openCharts.has(row.ticker)} className="text-[12.5px] text-ever-teal hover:underline">
                  {openCharts.has(row.ticker) ? 'Hide chart' : 'Show chart'}
                </button>
              </div>
              {openCharts.has(row.ticker) && (
                <div className="mt-3 rounded-[10px] border border-ever-line p-3">
                  <TickerChart tech={technicals?.[row.ticker]} entry={row.entry} loading={technicals === null} />
                </div>
              )}

              <div className="mt-2">
                <RoleEditor value={roles[row.ticker] || ''} onSave={text => onSaveRole(row.ticker, text)} />
              </div>

              {row.options.map(o => (
                <div key={o.id} className="mt-2 rounded-[10px] border border-ever-line px-3 py-2">
                  <div className="text-[13px] text-ever-ink">{describeOption(o)}</div>
                  {o.strategy === 'cash_secured_put' && (
                    <div className="mt-0.5 text-[12.5px] text-ever-dim">
                      {fmtUSD(o.premium_total)} premium · ties up {fmtUSD(o.collateral)} · if assigned you own {100 * o.contracts} shares at a net {price(o.net_cost_per_share)}
                    </div>
                  )}
                  <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
                    {o.status === 'planned' ? (
                      <>
                        <button disabled={saving} onClick={() => resolveOption(o, 'sold')} className="text-ever-teal hover:underline">I sold it</button>
                        <button disabled={saving} onClick={() => resolveOption(o, 'delete')} className="text-ever-dim hover:text-ever-neg">Remove</button>
                      </>
                    ) : (
                      <>
                        <button disabled={saving} onClick={() => resolveOption(o, 'expired')} className="text-ever-teal hover:underline">It expired</button>
                        <button disabled={saving} onClick={() => resolveOption(o, 'assigned')} className="text-ever-teal hover:underline">I was assigned</button>
                        <button disabled={saving} onClick={() => resolveOption(o, 'bought_back')} className="text-ever-teal hover:underline">I bought it back</button>
                      </>
                    )}
                  </div>
                </div>
              ))}

              {!editing && active && buying !== row.ticker && putFor !== row.ticker && (
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
                  {managed && <button onClick={() => { setPutFor(null); startBuy(row); }} className="text-ever-teal hover:underline">Record a buy</button>}
                  <button onClick={() => startPut(row)} className="text-ever-teal hover:underline">Sell a put</button>
                </div>
              )}

              {putFor === row.ticker && (
                <form onSubmit={savePut} className="mt-3 rounded-[10px] border border-ever-line p-3">
                  <div className="grid grid-cols-2 gap-3 sm:max-w-2xl sm:grid-cols-4">
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Contracts</span>
                      <input required type="number" min="1" step="1" value={put.contracts} onChange={e => setPut({ ...put, contracts: e.target.value })} className={inputClass} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Strike ($)</span>
                      <MoneyInput required value={put.strike} onChange={v => setPut({ ...put, strike: v })} className={inputClass} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Premium per share ($)</span>
                      <MoneyInput required value={put.premium} onChange={v => setPut({ ...put, premium: v })} className={inputClass} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Expires</span>
                      <input required type="date" value={put.expiration} onChange={e => setPut({ ...put, expiration: e.target.value })} className={inputClass} />
                    </label>
                  </div>
                  <label className="mt-2 flex items-center gap-2 text-[12.5px] text-ever-dim">
                    <input type="checkbox" checked={put.sold} onChange={e => setPut({ ...put, sold: e.target.checked })} className="accent-[var(--ever-lime)]" />
                    I have already sold it (untick to save it as a plan)
                  </label>
                  <div className="mt-2 text-[12.5px] text-ever-dim">
                    {putCollateral > 0
                      ? <>Brings in {fmtUSD(putPremium)} and ties up {fmtUSD(putCollateral)} of {plan.portfolio.name}'s cash until it expires or is assigned.</>
                      : <>A cash-secured put on {row.ticker} in {plan.portfolio.name}. Each contract covers 100 shares.</>}
                  </div>
                  <div className="mt-2.5 flex gap-2">
                    <Button type="submit" disabled={saving} className="px-3 py-1.5 text-[13px]">{saving ? 'Saving…' : put.sold ? 'Record put' : 'Save plan'}</Button>
                    <Button type="button" variant="ghost" onClick={() => setPutFor(null)} disabled={saving} className="px-3 py-1.5 text-[13px]">Cancel</Button>
                  </div>
                </form>
              )}
              {!editing && !managed && row.shares_held === 0 && row.target > 0 && (
                <div className="mt-2 text-[12px] text-ever-faint">Fills in from your linked accounts after you buy.</div>
              )}

              {buying === row.ticker && (
                <form onSubmit={recordBuy} className="mt-3 rounded-[10px] border border-ever-line p-3">
                  <div className="grid grid-cols-3 gap-3 sm:max-w-lg">
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Shares</span>
                      <input required type="number" min="0" step="any" value={buy.shares} onChange={e => setBuy({ ...buy, shares: e.target.value })} className={inputClass} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Price paid ($)</span>
                      <MoneyInput required value={buy.price} onChange={v => setBuy({ ...buy, price: v })} className={inputClass} />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-ever-dim">Date</span>
                      <input required type="date" value={buy.date} onChange={e => setBuy({ ...buy, date: e.target.value })} className={inputClass} />
                    </label>
                  </div>
                  <div className="mt-2 text-[12.5px] text-ever-dim">
                    {buyCost > 0 ? <>Costs {fmtUSD(buyCost)}{plan.portfolio.cash != null ? `, leaving ${fmtUSD(Math.max(0, plan.portfolio.cash - buyCost))} uninvested in ${plan.portfolio.name}` : ''}.{plan.portfolio.cash != null && buyCost > plan.portfolio.cash ? ' That is more than its uninvested cash.' : ''}</> : `Recorded in ${plan.portfolio.name} and taken out of its uninvested cash.`}
                  </div>
                  <div className="mt-2.5 flex gap-2">
                    <Button type="submit" disabled={saving} className="px-3 py-1.5 text-[13px]">{saving ? 'Saving…' : 'Record buy'}</Button>
                    <Button type="button" variant="ghost" onClick={() => setBuying(null)} disabled={saving} className="px-3 py-1.5 text-[13px]">Cancel</Button>
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </div>

      {editing && (
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>
          <Button onClick={saveTargets} disabled={saving}>{saving ? 'Saving…' : 'Save targets'}</Button>
        </div>
      )}
    </div>
  );
};

// One company's role in the basket, edited in its row.
const RoleEditor: React.FC<{ value: string; onSave: (value: string) => Promise<boolean> }> = ({ value, onSave }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    const ok = await onSave(draft.trim());
    setSaving(false);
    if (ok) setEditing(false);
  };

  if (editing) {
    return (
      <div>
        <textarea rows={2} autoFocus value={draft} onChange={e => setDraft(e.target.value)} placeholder="Why it is in the basket and what part it plays." className="w-full rounded-lg border border-ever-line bg-ever-bg px-3 py-2 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none" />
        <div className="mt-1.5 flex gap-2">
          <Button onClick={save} disabled={saving} className="px-3 py-1 text-[12.5px]">{saving ? 'Saving…' : 'Save'}</Button>
          <Button variant="ghost" onClick={() => setEditing(false)} disabled={saving} className="px-3 py-1 text-[12.5px]">Cancel</Button>
        </div>
      </div>
    );
  }
  return (
    <button onClick={() => { setDraft(value); setEditing(true); }} className="text-left text-[13px] leading-snug hover:underline">
      {value.trim() ? <span className="text-ever-dim">{value}</span> : <span className="text-ever-teal">Add its role</span>}
    </button>
  );
};
