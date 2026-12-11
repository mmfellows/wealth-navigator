import React, { useEffect, useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { authedFetch } from '../services/authRedirect';
import { cn } from '../lib/cn';

// Price trend and RSI for one ticker: a price chart with the investor's
// entry price marked, and a 14-period RSI chart under it on the same dates.
// Two charts, one measure each; a toggle switches both between daily bars
// (six months) and weekly bars (two years).

export interface TechPoint { d: string; c: number; rsi: number | null }
export interface Technicals {
  ticker: string;
  name?: string;
  error?: string;
  price?: number;
  as_of?: string;
  returns?: Record<'1w' | '1m' | '3m' | '6m' | '1y', number | null>;
  week52_high?: number;
  week52_low?: number;
  rsi?: { daily: number | null; weekly: number | null };
  daily?: TechPoint[];
  weekly?: TechPoint[];
}

// Evergreen tokens. One series per chart: price in lime, RSI in violet.
const INK = '#ebf2ec';
const DIM = '#9db3a7';
const GRID = '#2c4d43';
const PRICE = '#c9f04e';
const RSI = '#8b6ff0';
const CARD = '#15221d';

const usd = (n: number | null | undefined) => (n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (n: number | null | undefined) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n}%`);
const shortDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const longDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const monthYear = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'short', year: '2-digit' });

// Round axis values covering [min, max]: steps of 1, 2, 2.5 or 5 times a
// power of ten, about `count` of them.
export function niceTicks(min: number, max: number, count = 4): number[] {
  const span = max - min || Math.abs(max) || 1;
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * pow).find(s => s >= raw) || raw;
  const first = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = first; v < max + step; v += step) ticks.push(Number(v.toFixed(6)));
  return ticks;
}

/** What an RSI reading conventionally means, in words. */
export function rsiLabel(value: number | null | undefined): string {
  if (value == null) return '';
  if (value <= 30) return 'oversold';
  if (value >= 70) return 'overbought';
  return '';
}

/** "34 oversold" / "55" — the reading with its label, never colour alone. */
export const RsiReading: React.FC<{ value: number | null | undefined }> = ({ value }) => {
  if (value == null) return <span className="text-ever-faint">—</span>;
  const label = rsiLabel(value);
  return (
    <span className={cn('tabular-nums', label ? 'text-ever-ink' : 'text-ever-dim')}>
      {Math.round(value)}{label && <span className="ml-1 text-[11px] text-ever-orange">{label}</span>}
    </span>
  );
};

/** Loads technicals for every ticker in the user's open bets (or one bet). */
export function useTechnicals(betId?: string) {
  const [data, setData] = useState<Record<string, Technicals> | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch(`/api/bets/technicals${betId ? `?bet=${encodeURIComponent(betId)}` : ''}`);
        if (!cancelled) setData(res.ok ? await res.json() : {});
      } catch {
        if (!cancelled) setData({});
      }
    })();
    return () => { cancelled = true; };
  }, [betId]);
  return data;
}

/** One line of trend figures: trailing returns and both RSIs. */
export const TrendLine: React.FC<{ tech?: Technicals }> = ({ tech }) => {
  if (!tech || tech.error || !tech.returns) return null;
  return (
    <span className="text-[12.5px] text-ever-dim">
      1m <span className="tabular-nums text-ever-ink">{pct(tech.returns['1m'])}</span>
      {' · '}3m <span className="tabular-nums text-ever-ink">{pct(tech.returns['3m'])}</span>
      {' · '}1y <span className="tabular-nums text-ever-ink">{pct(tech.returns['1y'])}</span>
      {' · '}RSI daily <RsiReading value={tech.rsi?.daily} />
      {' · '}weekly <RsiReading value={tech.rsi?.weekly} />
    </span>
  );
};

type Frame = 'daily' | 'weekly';

interface TipProps { active?: boolean; payload?: { payload: TechPoint }[] }

const Tip: React.FC<TipProps & { frame: Frame }> = ({ active, payload, frame }) => {
  const p = active ? payload?.[0]?.payload : null;
  if (!p) return null;
  return (
    <div className="rounded-[8px] border border-ever-line bg-ever-card px-2.5 py-1.5 text-[12px] shadow-lg">
      <div className="text-ever-dim">{frame === 'weekly' ? 'Week ending ' : ''}{longDate(p.d)}</div>
      <div className="mt-0.5 text-ever-ink">Close <span className="tabular-nums">{usd(p.c)}</span></div>
      <div className="text-ever-ink">RSI <span className="tabular-nums">{p.rsi == null ? '—' : p.rsi}</span>{rsiLabel(p.rsi) ? ` · ${rsiLabel(p.rsi)}` : ''}</div>
    </div>
  );
};

export const TickerChart: React.FC<{ tech?: Technicals; entry?: number | null; loading?: boolean }> = ({ tech, entry, loading }) => {
  const [frame, setFrame] = useState<Frame>('daily');
  const points = useMemo(() => (frame === 'daily' ? tech?.daily : tech?.weekly) || [], [tech, frame]);

  if (loading) return <div className="py-6 text-center text-[12.5px] text-ever-dim">Loading price history…</div>;
  if (!tech || tech.error || points.length < 2) {
    return <div className="py-4 text-[12.5px] text-ever-dim">{tech?.error || 'No price history for this ticker.'}</div>;
  }

  const closes = points.map(p => p.c);
  const lows = entry ? [...closes, entry] : closes;
  const min = Math.min(...lows);
  const max = Math.max(...lows);
  const yTicks = niceTicks(min, max);
  const decimals = yTicks.some(v => !Number.isInteger(v)) ? 2 : 0;
  // About six date labels whatever the number of points.
  const step = Math.max(1, Math.floor(points.length / 6));
  const ticks = points.filter((_, i) => i % step === 0).map(p => p.d);
  const tickDate = frame === 'daily' ? shortDate : monthYear;
  const syncId = `tech-${tech.ticker}`;
  const current = frame === 'daily' ? tech.rsi?.daily : tech.rsi?.weekly;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-[12.5px] text-ever-dim">
          {frame === 'daily' ? 'Daily closes, six months' : 'Weekly closes, two years'}
          {tech.week52_low != null && <> · 52-week range {usd(tech.week52_low)} to {usd(tech.week52_high)}</>}
        </div>
        <div className="flex gap-1 rounded-[9px] border border-ever-line p-0.5" role="tablist" aria-label="Chart timeframe">
          {(['daily', 'weekly'] as const).map(f => (
            <button
              key={f}
              role="tab"
              aria-selected={frame === f}
              onClick={() => setFrame(f)}
              className={cn('rounded-[7px] px-2.5 py-0.5 text-[12px] font-medium transition', frame === f ? 'bg-ever-lime text-ever-lime-ink' : 'text-ever-dim hover:text-ever-ink')}
            >
              {f === 'daily' ? 'Daily' : 'Weekly'}
            </button>
          ))}
        </div>
      </div>

      <div className="text-[11.5px] text-ever-dim">Price · last {usd(tech.price)}</div>
      <div className="h-44" role="img" aria-label={`${tech.ticker} ${frame} closing price, last ${usd(tech.price)}`}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} syncId={syncId} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid stroke={GRID} strokeOpacity={0.6} vertical={false} />
            <XAxis dataKey="d" ticks={ticks} tickFormatter={tickDate} tick={{ fill: DIM, fontSize: 11 }} tickLine={false} axisLine={{ stroke: GRID }} />
            <YAxis domain={[yTicks[0], yTicks[yTicks.length - 1]]} ticks={yTicks} tickFormatter={(v: number) => `$${v.toFixed(decimals)}`} tick={{ fill: DIM, fontSize: 11 }} tickLine={false} axisLine={false} width={52} />
            <Tooltip content={<Tip frame={frame} />} cursor={{ stroke: DIM, strokeWidth: 1 }} isAnimationActive={false} />
            {entry ? (
              <ReferenceLine y={entry} stroke={INK} strokeDasharray="4 4" strokeOpacity={0.7} label={{ value: `Your entry ${usd(entry)}`, position: 'insideTopLeft', fill: INK, fontSize: 11 }} />
            ) : null}
            <Line type="linear" dataKey="c" name="Close" stroke={PRICE} strokeWidth={2} dot={false} activeDot={{ r: 4, stroke: CARD, strokeWidth: 2 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      <div className="mt-3 text-[11.5px] text-ever-dim">
        RSI (14) · now <RsiReading value={current} /> · under 30 is conventionally oversold, over 70 overbought
      </div>
      <div className="h-28" role="img" aria-label={`${tech.ticker} ${frame} RSI, now ${current ?? 'unknown'}`}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} syncId={syncId} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid stroke={GRID} strokeOpacity={0.6} vertical={false} />
            <XAxis dataKey="d" ticks={ticks} tickFormatter={tickDate} tick={{ fill: DIM, fontSize: 11 }} tickLine={false} axisLine={{ stroke: GRID }} />
            <YAxis domain={[0, 100]} ticks={[30, 50, 70]} tick={{ fill: DIM, fontSize: 11 }} tickLine={false} axisLine={false} width={52} />
            <Tooltip content={<Tip frame={frame} />} cursor={{ stroke: DIM, strokeWidth: 1 }} isAnimationActive={false} />
            <ReferenceLine y={70} stroke={DIM} strokeDasharray="4 4" strokeOpacity={0.8} />
            <ReferenceLine y={30} stroke={DIM} strokeDasharray="4 4" strokeOpacity={0.8} />
            <Line type="linear" dataKey="rsi" name="RSI" stroke={RSI} strokeWidth={2} dot={false} activeDot={{ r: 4, stroke: CARD, strokeWidth: 2 }} connectNulls={false} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      {frame === 'weekly' && <div className="mt-1 text-[11px] text-ever-faint">The latest week is still forming until Friday's close.</div>}
    </div>
  );
};
