import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, Label, toast } from '../components/ui';
import Markdown from '../components/Markdown';
import { usePortfolios, PortfolioSwitcher } from '../lib/portfolios';
import {
  AlertCircle, CheckCircle2, Globe, History, Loader2, Play, Radar, RefreshCw, Send, Trash2,
} from 'lucide-react';

// The portfolio analyst. A run briefs each bet in two passes (blind
// research, then a check against the thesis) and finishes with a
// portfolio view. Each pass is its own streamed request, so the page
// drives the run and a run that was interrupted can be picked up again.

interface AnalystBet {
  bet_id: string;
  name: string;
  type: string;
  tickers: string[];
  status: string;
  has_thesis: boolean;
  has_invalidation: boolean;
}

interface Source { url: string; title: string; page_age: string | null }

interface PassResult {
  text: string;
  sources: Source[];
  usage?: { input_tokens: number; output_tokens: number; web_searches: number };
  stop_reason?: string | null;
  at: string;
}

interface ChatMessage { role: 'user' | 'assistant'; content: string; sources?: Source[] }

interface Run {
  id: string;
  created_at: string;
  portfolio_id?: string;
  portfolio_name?: string;
  model: string;
  bets: AnalystBet[];
  briefings: Record<string, { research?: PassResult; thesis?: PassResult }>;
  portfolio: PassResult | null;
  chat: ChatMessage[];
}

interface RunSummary {
  id: string;
  created_at: string;
  portfolio_name?: string;
  bets: { bet_id: string; name: string }[];
  briefed: number;
  has_portfolio: boolean;
}

interface Live {
  status: 'running' | 'error';
  text: string;
  activity: string | null;
  error?: string;
}

type SseEvent = Record<string, unknown> & { type: string };

const CONCURRENT_BETS = 3;

async function readSse(res: Response, onEvent: (event: SseEvent) => void) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) {
      const line = frame.split('\n').find(l => l.startsWith('data: '));
      if (!line) continue;
      let event: SseEvent;
      try { event = JSON.parse(line.slice(6)); } catch { continue; }
      onEvent(event);
    }
  }
}

const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

function activityLabel(name: string, detail: string | null): string {
  switch (name) {
    case 'web_search': return detail ? `Searching: ${detail}` : 'Searching the web…';
    case 'web_fetch': return detail ? `Reading ${hostOf(detail)}` : 'Reading a page…';
    case 'get_quote': return detail ? `Getting the price of ${detail}` : 'Getting prices…';
    case 'get_technicals': return detail ? `Reading the chart for ${detail}` : 'Reading the charts…';
    case 'get_bet_position': return 'Reading your position…';
    case 'get_portfolio_exposure': return 'Reading your portfolio exposure…';
    case 'get_ips': return 'Reading your investment policy…';
    default: return 'Researching…';
  }
}

// While the model is still researching it may write a line or two before
// the first section; only the briefing itself is shown.
const briefingOnly = (text: string) => {
  const at = text.search(/^## /m);
  return at >= 0 ? text.slice(at) : '';
};

const fmtWhen = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const isComplete = (run: Run) =>
  run.bets.every(b => run.briefings[b.bet_id]?.research?.text && run.briefings[b.bet_id]?.thesis?.text) && Boolean(run.portfolio?.text);

const Analyst: React.FC = () => {
  const [bets, setBets] = useState<AnalystBet[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [live, setLive] = useState<Record<string, Live>>({});
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [chatLive, setChatLive] = useState<{ text: string; activity: string | null } | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const { portfolios, selected: portfolio, select: selectPortfolio } = usePortfolios();

  const loadRuns = useCallback(async () => {
    const res = await authedFetch('/api/analyst/runs');
    if (res.ok) setRuns(await res.json());
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [betsRes] = await Promise.all([authedFetch('/api/analyst/bets'), loadRuns()]);
        if (betsRes.ok) {
          const list: AnalystBet[] = await betsRes.json();
          setBets(list);
          setSelected(new Set(list.map(b => b.bet_id)));
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [loadRuns]);

  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [chatLive, run?.chat.length]);

  const patchLive = (key: string, patch: Partial<Live> | null) => setLive(prev => {
    const next = { ...prev };
    if (patch === null) delete next[key];
    else {
      const current: Live = prev[key] ?? { status: 'running', text: '', activity: null };
      next[key] = { ...current, ...patch };
    }
    return next;
  });

  // Runs one streamed pass and resolves with its saved result, or null if
  // it failed (the failure is left on screen under `key`).
  const streamPass = async (key: string, url: string, body: object): Promise<PassResult | null> => {
    patchLive(key, { status: 'running', text: '', activity: null, error: undefined });
    let collected = '';
    let result: PassResult | null = null;
    try {
      const res = await authedFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok || !res.body) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure?.detail || failure?.error || 'Request failed. Please try again.');
      }
      let failed: string | null = null;
      await readSse(res, (event) => {
        if (event.type === 'text') {
          collected += event.text as string;
          patchLive(key, { text: collected, activity: null });
        } else if (event.type === 'tool') {
          patchLive(key, { activity: activityLabel(event.name as string, (event.detail as string) || null) });
        } else if (event.type === 'done') {
          result = event.result as PassResult;
        } else if (event.type === 'error') {
          failed = event.message as string;
        }
      });
      if (failed) throw new Error(failed);
      if (!result) throw new Error('The connection closed before this finished. Run it again.');
      patchLive(key, null);
      return result;
    } catch (err) {
      patchLive(key, { status: 'error', activity: null, error: (err as Error).message });
      return null;
    }
  };

  // Runs whatever a run is still missing: each bet's research then thesis
  // pass (a few bets at a time), then the portfolio view.
  const continueRun = async (target: Run) => {
    setWorking(true);
    setError(null);
    const base = `/api/analyst/runs/${target.id}`;
    const apply = (update: (r: Run) => Run) => setRun(prev => (prev && prev.id === target.id ? update(prev) : prev));
    const researched = new Set(target.bets.filter(b => target.briefings[b.bet_id]?.research?.text).map(b => b.bet_id));

    const queue = [...target.bets];
    const worker = async () => {
      for (let bet = queue.shift(); bet; bet = queue.shift()) {
        const id = bet.bet_id;
        if (!researched.has(id)) {
          const research = await streamPass(`${id}:research`, `${base}/bets/${id}`, { pass: 'research' });
          if (!research) continue;
          researched.add(id);
          apply(r => ({ ...r, briefings: { ...r.briefings, [id]: { ...r.briefings[id], research } } }));
        }
        if (!target.briefings[id]?.thesis?.text) {
          const thesis = await streamPass(`${id}:thesis`, `${base}/bets/${id}`, { pass: 'thesis' });
          if (thesis) apply(r => ({ ...r, briefings: { ...r.briefings, [id]: { ...r.briefings[id], thesis } } }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENT_BETS, queue.length) }, worker));

    if (researched.size > 0 && !target.portfolio?.text) {
      const portfolio = await streamPass('portfolio', `${base}/portfolio`, {});
      if (portfolio) apply(r => ({ ...r, portfolio }));
    }
    setWorking(false);
    loadRuns();
  };

  const startRun = async () => {
    if (selected.size === 0) return;
    setError(null);
    setWorking(true);
    try {
      const res = await authedFetch('/api/analyst/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bet_ids: Array.from(selected), portfolio_id: portfolio.id }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.detail || body?.error || 'Could not start the analysis.');
      const created: Run = { ...body, briefings: body.briefings || {}, chat: body.chat || [] };
      setLive({});
      setRun(created);
      await continueRun(created);
    } catch (err) {
      setError((err as Error).message);
      setWorking(false);
    }
  };

  const openRun = async (id: string) => {
    if (working) return;
    setError(null);
    const res = await authedFetch(`/api/analyst/runs/${id}`);
    if (!res.ok) { setError('Could not load that run.'); return; }
    const loaded = await res.json();
    setLive({});
    setRun({ ...loaded, briefings: loaded.briefings || {}, chat: loaded.chat || [] });
  };

  const removeRun = async (id: string) => {
    if (working) return;
    const res = await authedFetch(`/api/analyst/runs/${id}`, { method: 'DELETE' });
    if (!res.ok) { toast.error('Could not delete that run.'); return; }
    if (run?.id === id) setRun(null);
    loadRuns();
  };

  const ask = async () => {
    const q = question.trim();
    if (!q || !run || asking) return;
    setAsking(true);
    setQuestion('');
    const runId = run.id;
    setRun(prev => (prev && prev.id === runId ? { ...prev, chat: [...prev.chat, { role: 'user', content: q }] } : prev));
    setChatLive({ text: '', activity: null });
    let collected = '';
    try {
      const res = await authedFetch(`/api/analyst/runs/${runId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q }),
      });
      if (!res.ok || !res.body) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure?.detail || failure?.error || 'Request failed. Please try again.');
      }
      let answer: { text: string; sources: Source[] } | null = null;
      let failed: string | null = null;
      await readSse(res, (event) => {
        if (event.type === 'text') { collected += event.text as string; setChatLive({ text: collected, activity: null }); }
        else if (event.type === 'tool') setChatLive({ text: collected, activity: activityLabel(event.name as string, (event.detail as string) || null) });
        else if (event.type === 'done') answer = event.result as { text: string; sources: Source[] };
        else if (event.type === 'error') failed = event.message as string;
      });
      if (failed) throw new Error(failed);
      const final = answer as { text: string; sources: Source[] } | null;
      const content = (final?.text || collected).trim();
      if (!content) throw new Error('No response received. Please try again.');
      setRun(prev => (prev && prev.id === runId ? { ...prev, chat: [...prev.chat, { role: 'assistant', content, sources: final?.sources }] } : prev));
    } catch (err) {
      toast.error((err as Error).message);
      setRun(prev => (prev && prev.id === runId ? { ...prev, chat: prev.chat.slice(0, -1) } : prev));
      setQuestion(q);
    } finally {
      setChatLive(null);
      setAsking(false);
    }
  };

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const missingCriteria = bets.filter(b => selected.has(b.bet_id) && !b.has_invalidation);
  const incomplete = run && !working && !isComplete(run);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight text-ever-ink md:text-[26px]">
            <Radar className="h-6 w-6 text-ever-lime" /> Analyst
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-ever-dim">
            A briefing on each bet: risks, opportunities, upcoming catalysts, industry trends and macro. It researches each position
            before it sees your thesis, cites what it finds, and never recommends a trade.
          </p>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-ever-orange/30 bg-ever-orange/10 p-3 text-sm text-ever-orange">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[16rem_1fr]">
        <div className="space-y-4">
          <Card className="p-4">
            <Label>New analysis</Label>
            {loading ? (
              <div className="mt-3 flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading bets…</div>
            ) : bets.length === 0 ? (
              <p className="mt-3 text-sm text-ever-dim">
                No active bets with tickers yet. <Link to="/bets" className="text-ever-teal underline">Add a bet</Link> to analyse it.
              </p>
            ) : (
              <>
                <div className="mt-3 space-y-1.5">
                  {bets.map(b => (
                    <label key={b.bet_id} className="flex cursor-pointer items-start gap-2 text-[13px] text-ever-ink">
                      <input
                        type="checkbox"
                        checked={selected.has(b.bet_id)}
                        onChange={() => toggle(b.bet_id)}
                        disabled={working}
                        className="mt-0.5 accent-[var(--ever-lime)]"
                      />
                      <span className="min-w-0">
                        <span className="block leading-snug">{b.name}</span>
                        <span className="block font-mono text-[10.5px] text-ever-dim">{b.type} · {b.tickers.join(', ')}</span>
                      </span>
                    </label>
                  ))}
                </div>
                {missingCriteria.length > 0 && (
                  <p className="mt-3 text-xs text-ever-dim">
                    {missingCriteria.length === 1 ? `${missingCriteria[0].name} has` : `${missingCriteria.length} bets have`} no
                    "what would prove me wrong" criteria, so the thesis check has no yardstick. <Link to="/bets" className="text-ever-teal underline">Add them on Bets</Link>.
                  </p>
                )}
                {portfolios.length > 1 && (
                  <div className="mt-4">
                    <div className="mb-1.5 text-xs text-ever-dim">Check theses against positions in</div>
                    <PortfolioSwitcher portfolios={portfolios} selected={portfolio} onSelect={selectPortfolio} disabled={working} />
                  </div>
                )}
                <Button onClick={startRun} disabled={working || selected.size === 0} className="mt-4 w-full">
                  {working ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                  {working ? 'Analysing…' : 'Run analysis'}
                </Button>
                <p className="mt-2 text-[11px] text-ever-faint">Takes a few minutes per bet. Keep this page open while it runs.</p>
              </>
            )}
          </Card>

          <Card className="p-3">
            <div className="flex items-center gap-1.5 px-1 pb-1"><History className="h-3.5 w-3.5 text-ever-dim" /><Label>Past runs</Label></div>
            {runs.length === 0 && <div className="px-1 py-2 text-xs text-ever-dim">Finished analyses are kept here.</div>}
            <div className="max-h-72 space-y-1 overflow-y-auto">
              {runs.map(r => (
                <div
                  key={r.id}
                  onClick={() => openRun(r.id)}
                  className={`group flex items-start gap-2 rounded-[10px] px-2 py-2 transition ${working ? 'opacity-60' : 'cursor-pointer'} ${r.id === run?.id ? 'bg-white/10' : 'hover:bg-white/5'}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] leading-snug text-ever-ink">{fmtWhen(r.created_at)}</div>
                    <div className="mt-0.5 font-mono text-[10px] text-ever-dim">
                      {portfolios.length > 1 ? `${r.portfolio_name || 'Mine'} · ` : ''}{r.briefed} of {r.bets.length} bet{r.bets.length === 1 ? '' : 's'}{r.has_portfolio ? ' · portfolio' : ''}
                    </div>
                  </div>
                  <button
                    onClick={(e) => { e.stopPropagation(); removeRun(r.id); }}
                    className="p-0.5 text-ever-faint opacity-0 hover:text-ever-neg group-hover:opacity-100"
                    title="Delete run"
                    aria-label="Delete run"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          {!run ? (
            <Card className="border-dashed p-10 text-center text-sm text-ever-dim">
              Run an analysis, or open a past one, to see the briefings here.
            </Card>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-[11px] text-ever-dim">
                  Run started {fmtWhen(run.created_at)}{run.portfolio_id && run.portfolio_id !== 'mine' ? ` · ${run.portfolio_name} portfolio` : ''}
                </div>
                {incomplete && (
                  <Button variant="ghost" onClick={() => continueRun(run)} className="px-3 py-1.5 text-[13px]">
                    <RefreshCw className="h-3.5 w-3.5" /> Finish the missing parts
                  </Button>
                )}
              </div>

              {(run.portfolio?.text || live.portfolio) && (
                <Card>
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Portfolio view</h2>
                    <Label>{run.portfolio_id && run.portfolio_id !== 'mine' ? run.portfolio_name : 'Across all bets'}</Label>
                  </div>
                  <Pass result={run.portfolio || undefined} live={live.portfolio} />
                </Card>
              )}

              {run.bets.map(bet => {
                const briefing = run.briefings[bet.bet_id] || {};
                const research = live[`${bet.bet_id}:research`];
                const thesis = live[`${bet.bet_id}:thesis`];
                const waiting = working && !briefing.research && !research;
                return (
                  <Card key={bet.bet_id}>
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">{bet.name}</h2>
                      <span className="font-mono text-[11px] text-ever-dim">{bet.type} · {bet.tickers.join(', ')}</span>
                    </div>
                    {waiting && <div className="text-sm text-ever-dim">Waiting for its turn…</div>}
                    <Pass result={briefing.research} live={research} />
                    {(briefing.thesis || thesis) && (
                      <div className="mt-4 border-t border-ever-line pt-3">
                        <Pass result={briefing.thesis} live={thesis} />
                      </div>
                    )}
                  </Card>
                );
              })}

              {(run.chat.length > 0 || Object.values(run.briefings).some(b => b.research?.text)) && (
                <Card>
                  <h2 className="mb-3 text-[15px] font-semibold tracking-tight text-ever-ink">Ask about this run</h2>
                  <div className="space-y-3">
                    {run.chat.map((m, i) => (m.role === 'user' ? (
                      <div key={i} className="flex justify-end">
                        <div className="max-w-[80%] whitespace-pre-wrap rounded-[14px] bg-ever-lime px-4 py-2 text-sm text-ever-lime-ink">{m.content}</div>
                      </div>
                    ) : (
                      <div key={i} className="rounded-[14px] border border-ever-line bg-white/5 px-4 py-3">
                        <Markdown text={m.content} className="text-sm text-ever-ink" />
                        <Sources sources={m.sources} />
                      </div>
                    )))}
                    {chatLive && (
                      <div className="rounded-[14px] border border-ever-line bg-white/5 px-4 py-3">
                        {chatLive.text && <Markdown text={chatLive.text} className="text-sm text-ever-ink" />}
                        <Activity text={chatLive.activity} idle={!chatLive.text} />
                      </div>
                    )}
                    <div ref={chatEndRef} />
                  </div>
                  <div className="mt-3 flex items-end gap-2">
                    <textarea
                      value={question}
                      onChange={e => setQuestion(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }}
                      rows={2}
                      placeholder="e.g. Which of these catalysts falls before the next Fed meeting?"
                      className="min-w-0 flex-1 resize-none rounded-[11px] border border-ever-line bg-ever-bg px-4 py-2.5 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:ring-2 focus:ring-ever-lime"
                    />
                    <Button onClick={ask} disabled={asking || !question.trim()} className="h-[3.25rem]">
                      {asking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                      <span className="hidden sm:inline">{asking ? 'Working…' : 'Ask'}</span>
                    </Button>
                  </div>
                </Card>
              )}

              <div className="text-[11px] text-ever-faint">
                Research, not personalised investment advice. Check the linked sources before acting on anything here.
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

const Activity: React.FC<{ text: string | null; idle: boolean }> = ({ text, idle }) => {
  if (text) return <div className="mt-1 flex items-center gap-2 text-sm text-ever-dim"><Globe className="h-4 w-4 flex-shrink-0 animate-pulse" /> <span className="truncate">{text}</span></div>;
  if (idle) return <div className="mt-1 flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Thinking…</div>;
  return null;
};

const Sources: React.FC<{ sources?: Source[] }> = ({ sources }) => {
  if (!sources || sources.length === 0) return null;
  return (
    <details className="mt-3 text-[12.5px] text-ever-dim">
      <summary className="cursor-pointer select-none hover:text-ever-ink">{sources.length} page{sources.length === 1 ? '' : 's'} searched</summary>
      <ul className="mt-2 space-y-1">
        {sources.map(s => (
          <li key={s.url} className="truncate">
            <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-ever-teal hover:underline">{s.title}</a>
            <span className="text-ever-faint"> · {hostOf(s.url)}{s.page_age ? ` · ${s.page_age}` : ''}</span>
          </li>
        ))}
      </ul>
    </details>
  );
};

// One pass of a briefing: the saved result, or its progress while running.
const Pass: React.FC<{ result?: PassResult; live?: Live }> = ({ result, live }) => {
  if (live?.status === 'running') {
    const shown = briefingOnly(live.text);
    return (
      <div>
        {shown && <Markdown text={shown} className="text-sm text-ever-ink" />}
        <Activity text={live.activity} idle={!shown} />
      </div>
    );
  }
  return (
    <div>
      {live?.status === 'error' && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-ever-orange/30 bg-ever-orange/10 p-3 text-sm text-ever-orange">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {live.error}
        </div>
      )}
      {result?.text && (
        <>
          <Markdown text={result.text} className="text-sm text-ever-ink" />
          {result.stop_reason && result.stop_reason !== 'end_turn' && (
            <div className="mt-2 text-xs text-ever-orange">This section was cut short before it finished.</div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-ever-faint">
            <span className="flex items-center gap-1"><CheckCircle2 className="h-3 w-3" /> {fmtWhen(result.at)}</span>
            {result.usage ? <span>{result.usage.web_searches} search{result.usage.web_searches === 1 ? '' : 'es'}</span> : null}
          </div>
          <Sources sources={result.sources} />
        </>
      )}
    </div>
  );
};

export default Analyst;
