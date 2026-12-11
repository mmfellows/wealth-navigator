import React, { useEffect, useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { authedFetch } from '../services/authRedirect';
import { cn } from '../lib/cn';

// Price trend and RSI for one ticker: a price chart with the investor's
// entry price marked, and a 14-period RSI chart under it on the same dates.
// Two charts, one measure each; a toggle switches both between daily bars
// (six months) and weekly bars (two years).

export interface TechPoint { d: string; c: number; rsi: number | null; ma_fast?: number | null; ma_slow?: number | null }
export interface TechLevel { level: number; touches: number; last_date: string; pct_from_price: number }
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
  splits_adjusted?: { date: string; ratio: string }[];
  trend?: { ma50: number | null; ma200: number | null; price_vs_ma50_pct: number | null; price_vs_ma200_pct: number | null; ma50_is_above_ma200: boolean | null };
  levels?: { support: TechLevel[]; resistance: TechLevel[] };
  daily?: TechPoint[];
  weekly?: TechPoint[];
}

// Evergreen tokens. The price chart has three lines: the close in the
// brand lime, the faster average in teal and the slower in violet. The
// three are told apart by dash pattern and a legend as well as by hue
// (checked with the dataviz palette validator against the card surface:
// every pair clears the colour-blind and normal-vision floors; the lime is
// brighter than the validator's band, as it is everywhere in this app).
// The RSI chart has one line, in the neutral ink.
const INK = '#ebf2ec';
const DIM = '#9db3a7';
const GRID = '#2c4d43';
const PRICE = '#c9f04e';
const MA_FAST = '#38a790';
const MA_SLOW = '#8b6ff0';
const RSI = '#ebf2ec';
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
      {Math.round(value)}{label && <span className="ml-1 text-[11px] text-ever-ink">{label}</span>}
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
      {tech.trend?.price_vs_ma50_pct != null && <>{' · '}vs 50-day <span className="tabular-nums text-ever-ink">{pct(tech.trend.price_vs_ma50_pct)}</span></>}
      {tech.trend?.price_vs_ma200_pct != null && <>{' · '}vs 200-day <span className="tabular-nums text-ever-ink">{pct(tech.trend.price_vs_ma200_pct)}</span></>}
      {' · '}RSI daily <RsiReading value={tech.rsi?.daily} />
      {' · '}weekly <RsiReading value={tech.rsi?.weekly} />
    </span>
  );
};

type Frame = 'daily' | 'weekly';

// A legend entry: a short sample of the line, then its name in text ink.
const LegendKey: React.FC<{ color: string; label: string; dash?: string }> = ({ color, label, dash }) => (
  <span className="inline-flex items-center gap-1.5">
    <svg width="18" height="6" aria-hidden><line x1="0" y1="3" x2="18" y2="3" stroke={color} strokeWidth="2" strokeDasharray={dash} /></svg>
    {label}
  </span>
);

interface TipProps { active?: boolean; payload?: { payload: TechPoint }[] }

const Tip: React.FC<TipProps & { frame: Frame }> = ({ active, payload, frame }) => {
  const p = active ? payload?.[0]?.payload : null;
  if (!p) return null;
  return (
    <div className="rounded-[8px] border border-ever-line bg-ever-card px-2.5 py-1.5 text-[12px] shadow-lg">
      <div className="text-ever-dim">{frame === 'weekly' ? 'Week ending ' : ''}{longDate(p.d)}</div>
      <div className="mt-0.5 text-ever-ink">Close <span className="tabular-nums">{usd(p.c)}</span></div>
      {p.ma_fast != null && <div className="text-ever-dim">{frame === 'daily' ? '50-day' : '10-week'} average <span className="tabular-nums text-ever-ink">{usd(p.ma_fast)}</span></div>}
      {p.ma_slow != null && <div className="text-ever-dim">{frame === 'daily' ? '200-day' : '40-week'} average <span className="tabular-nums text-ever-ink">{usd(p.ma_slow)}</span></div>}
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

  // Nearest level under the price and nearest above it, from a year of closes.
  const support = tech.levels?.support?.[0] || null;
  const resistance = tech.levels?.resistance?.[0] || null;
  const fastName = frame === 'daily' ? '50-day average' : '10-week average';
  const slowName = frame === 'daily' ? '200-day average' : '40-week average';
  const hasFast = points.some(p => p.ma_fast != null);
  const hasSlow = points.some(p => p.ma_slow != null);

  // The axis covers everything drawn: closes, averages, the entry price and
  // the two levels.
  const drawn = points.flatMap(p => [p.c, p.ma_fast, p.ma_slow]).filter((v): v is number => v != null);
  for (const v of [entry, support?.level, resistance?.level]) if (v) drawn.push(v);
  const min = Math.min(...drawn);
  const max = Math.max(...drawn);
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

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ever-dim">
        <span>Price · last {usd(tech.price)}</span>
        <LegendKey color={PRICE} label="Close" />
        {hasFast && <LegendKey color={MA_FAST} dash="6 3" label={fastName} />}
        {hasSlow && <LegendKey color={MA_SLOW} dash="2 3" label={slowName} />}
        {(support || resistance) && <LegendKey color={DIM} dash="1 4" label="Support and resistance" />}
      </div>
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
            {resistance ? (
              <ReferenceLine y={resistance.level} stroke={DIM} strokeDasharray="1 4" />
            ) : null}
            {support ? (
              <ReferenceLine y={support.level} stroke={DIM} strokeDasharray="1 4" />
            ) : null}
            {hasSlow && <Line type="linear" dataKey="ma_slow" name={slowName} stroke={MA_SLOW} strokeWidth={1.5} strokeDasharray="2 3" dot={false} activeDot={false} connectNulls={false} isAnimationActive={false} />}
            {hasFast && <Line type="linear" dataKey="ma_fast" name={fastName} stroke={MA_FAST} strokeWidth={1.5} strokeDasharray="6 3" dot={false} activeDot={false} connectNulls={false} isAnimationActive={false} />}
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
      {(support || resistance) && (
        <div className="mt-2 text-[12px] text-ever-dim">
          {support && <>Nearest support {usd(support.level)} ({support.pct_from_price}% away, held {support.touches} time{support.touches === 1 ? '' : 's'}). </>}
          {resistance && <>Nearest resistance {usd(resistance.level)} (+{resistance.pct_from_price}%, {resistance.touches} time{resistance.touches === 1 ? '' : 's'}). </>}
          Levels are turning points in the last year of closing prices.
        </div>
      )}
      {tech.splits_adjusted && tech.splits_adjusted.length > 0 && (
        <div className="mt-1 text-[12px] text-ever-dim">
          Prices before the {tech.splits_adjusted.map(sp => `${sp.ratio} split on ${longDate(sp.date)}`).join(' and the ')} are restated to today's share count, so the split does not show as a price move.
        </div>
      )}
      {frame === 'weekly' && <div className="mt-1 text-[11px] text-ever-faint">The latest week is still forming until Friday's close.</div>}
    </div>
  );
};
