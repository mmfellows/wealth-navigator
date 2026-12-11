import React, { useCallback, useEffect, useState } from 'react';
import { authedFetch } from '../services/authRedirect';

// Portfolios: the user's own ("Mine") and any they manage for someone else.
// The investing pages share one selection, remembered in this browser.

export interface PortfolioInfo {
  id: string;
  name: string;
  is_default: boolean;
  /** Managed portfolios: the amount handed over to invest. */
  funded: number | null;
  /** Managed portfolios: what the positions cost. */
  invested_cost: number | null;
  /** Managed portfolios: option premium taken in, net of buy-backs. */
  option_income?: number | null;
  /** Managed portfolios: cash tied up behind open or planned puts. */
  pledged_to_puts?: number | null;
  /** Managed portfolios: funded plus option income, less invested cost. */
  cash: number | null;
  /** Managed portfolios: cash less what puts tie up. */
  free_cash?: number | null;
  over_by: number;
}

export const MINE = 'mine';
const STORAGE_KEY = 'wn_portfolio';
const CHANGED = 'wn-portfolio-changed';
const FALLBACK: PortfolioInfo[] = [{ id: MINE, name: 'Mine', is_default: true, funded: null, invested_cost: null, cash: null, over_by: 0 }];

const stored = () => { try { return localStorage.getItem(STORAGE_KEY) || MINE; } catch { return MINE; } };

export function usePortfolios() {
  const [portfolios, setPortfolios] = useState<PortfolioInfo[]>(FALLBACK);
  const [selectedId, setSelectedId] = useState<string>(stored);
  const [ready, setReady] = useState(false);

  const reload = useCallback(async () => {
    try {
      const res = await authedFetch('/api/portfolios');
      if (res.ok) {
        const list: PortfolioInfo[] = await res.json();
        setPortfolios(list);
        // A remembered portfolio that no longer exists falls back to Mine.
        setSelectedId(prev => (list.some(p => p.id === prev) ? prev : MINE));
      }
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

  // Keep every switcher on the page (and in other tabs) in step.
  useEffect(() => {
    const sync = () => setSelectedId(stored());
    window.addEventListener(CHANGED, sync);
    window.addEventListener('storage', sync);
    return () => { window.removeEventListener(CHANGED, sync); window.removeEventListener('storage', sync); };
  }, []);

  const select = useCallback((id: string) => {
    try { localStorage.setItem(STORAGE_KEY, id); } catch { /* selection just won't persist */ }
    setSelectedId(id);
    window.dispatchEvent(new Event(CHANGED));
  }, []);

  const selected = portfolios.find(p => p.id === selectedId) || portfolios[0];
  return { portfolios, selected, select, reload, ready };
}

/** Query string for an API that takes ?portfolio=. Empty for the user's own. */
export const portfolioQuery = (p: PortfolioInfo, first = true) => (p.is_default ? '' : `${first ? '?' : '&'}portfolio=${encodeURIComponent(p.id)}`);

/** Tabs to switch portfolio. With onAdd, also offers to add one. */
export const PortfolioSwitcher: React.FC<{
  portfolios: PortfolioInfo[];
  selected: PortfolioInfo;
  onSelect: (id: string) => void;
  disabled?: boolean;
  onAdd?: () => void;
}> = ({ portfolios, selected, onSelect, disabled, onAdd }) => (
  <div className="flex flex-wrap items-center gap-2">
    {portfolios.length > 1 && (
      <div className="flex gap-1 rounded-[11px] border border-ever-line p-1" role="tablist" aria-label="Portfolio">
        {portfolios.map(p => (
          <button
            key={p.id}
            role="tab"
            aria-selected={p.id === selected.id}
            disabled={disabled}
            onClick={() => onSelect(p.id)}
            className={`rounded-[8px] px-3 py-1 text-[13px] font-medium transition ${p.id === selected.id ? 'bg-ever-lime text-ever-lime-ink' : 'text-ever-dim hover:text-ever-ink'}`}
          >
            {p.name}
          </button>
        ))}
      </div>
    )}
    {onAdd && (
      <button onClick={onAdd} disabled={disabled} className="text-[12.5px] text-ever-teal hover:underline">
        {portfolios.length > 1 ? '+ New portfolio' : '+ Add a portfolio you manage for someone else'}
      </button>
    )}
  </div>
);
