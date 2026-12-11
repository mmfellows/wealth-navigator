import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, Label, fmtUSD, toast } from '../components/ui';
import Markdown from '../components/Markdown';
import { cn } from '../lib/cn';
import {
  ArrowLeft, Check, Globe, Hammer, Loader2, Pencil, Radar, Send, Swords, Trash2, X,
} from 'lucide-react';

// One bet's prospectus: the thesis, each company's role in the basket, what
// would prove it wrong, risks and catalysts, with the position and the
// analyst's briefings beside them. The thesis partner on the right helps
// write it or argues against it; it can only propose changes, which are
// saved when accepted here.

type TextField = 'thesis' | 'invalidation' | 'risks' | 'catalysts' | 'theme';
type Mode = 'build' | 'challenge';

interface Bet {
  id: string;
  name: string;
  type: string;
  status: string;
  tickers: string[];
  thesis?: string;
  invalidation?: string;
  risks?: string;
  catalysts?: string;
  theme?: string;
  roles?: Record<string, string>;
  buy_date: string | null;
  target_sell_date: string | null;
  is_synthetic: boolean;
}

interface Position {
  held: boolean;
  current_value?: number | null;
  pct_of_invested_total?: number | null;
  cost_basis?: number | null;
  cost_basis_complete?: boolean;
  gain_loss?: number | null;
  gain_loss_pct?: number | null;
  holdings?: { ticker: string; name: string; quantity: number | null; current_value: number | null; account: string }[];
}

interface Source { url: string; title: string; page_age: string | null }
interface PassResult { text: string; sources?: Source[]; at: string }
interface Briefing { run_id: string; at: string; research: PassResult; thesis: PassResult | null }

interface Proposal {
  id: string;
  field: TextField | 'role';
  ticker: string | null;
  text: string;
  reason: string;
  status: 'pending' | 'accepted' | 'dismissed';
}

interface Message {
  role: 'user' | 'assistant';
  mode?: Mode;
  content: string;
  proposals?: Proposal[];
  sources?: Source[];
}

interface Prospectus {
  bet: Bet;
  position: Position | null;
  positions?: { portfolio: { id: string; name: string; is_default: boolean }; position: Position | null }[];
  briefings: Briefing[];
  messages: Message[];
  workshop_available: boolean;
}

type SseEvent = Record<string, unknown> & { type: string };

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
const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function activityLabel(name: string, detail: string | null): string {
  switch (name) {
    case 'web_search': return detail ? `Searching: ${detail}` : 'Searching the web…';
    case 'web_fetch': return detail ? `Reading ${hostOf(detail)}` : 'Reading a page…';
    case 'get_quote': return detail ? `Getting the price of ${detail}` : 'Getting prices…';
    case 'get_bet_position': return 'Reading your position…';
    case 'get_latest_briefing': return 'Reading the latest analyst briefing…';
    case 'propose_prospectus_update': return 'Writing a proposed change…';
    default: return 'Working…';
  }
}

const SECTIONS: { field: Exclude<TextField, 'theme'>; title: string; hint: string; placeholder: string }[] = [
  { field: 'thesis', title: 'Thesis', hint: 'What is changing, why it lasts, and how it reaches these companies.', placeholder: 'What is changing in the world, why it lasts, and how it turns into earnings for these companies.' },
  { field: 'invalidation', title: 'What would prove me wrong', hint: 'Specific and checkable. The Analyst tests each one against the evidence.', placeholder: 'A number, a named event, a date range. e.g. Two straight quarters of falling defense drone orders.' },
  { field: 'risks', title: 'Risks', hint: 'What could hurt the bet even if the thesis is right.', placeholder: 'One per line.' },
  { field: 'catalysts', title: 'Catalysts to watch', hint: 'Events that would show the thesis working or failing.', placeholder: 'One per line, with a date where you know it.' },
];

const STARTERS: Record<Mode, string[]> = {
  build: [
    'Help me write the thesis. Ask me what you need to know.',
    'Draft a first version from the basket and tell me what you assumed.',
    'What part does each company play in this bet?',
  ],
  challenge: [
    'Poke holes in this bet.',
    'Which company fits the thesis least?',
    'How much of this is already priced in?',
  ],
};

const proposalTitle = (p: Proposal) => {
  if (p.field === 'role') return `Role of ${p.ticker}`;
  if (p.field === 'theme') return 'Macro theme';
  return SECTIONS.find(s => s.field === p.field)?.title || p.field;
};

const currentText = (bet: Bet, p: Proposal) =>
  (p.field === 'role' ? bet.roles?.[p.ticker || ''] : bet[p.field]) || '';

const BetDetail: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Prospectus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<Mode>('build');
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [live, setLive] = useState<{ text: string; activity: string | null; proposals: Proposal[] } | null>(null);
  const [resolving, setResolving] = useState<string | null>(null);
  // Which portfolio's position the basket shows.
  const [portfolioId, setPortfolioId] = useState<string>(() => { try { return localStorage.getItem('wn_portfolio') || 'mine'; } catch { return 'mine'; } });
  const chatEndRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    const res = await authedFetch(`/api/bets/${id}/prospectus`);
    if (!res.ok) { setLoadError(res.status === 404 ? 'That bet does not exist.' : 'Could not load this bet.'); return; }
    const body: Prospectus = await res.json();
    setData({ ...body, briefings: body.briefings || [], messages: body.messages || [] });
  }, [id]);

  useEffect(() => { setData(null); load(); }, [load]);
  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [live, data?.messages.length]);

  // Saves one or more fields of the bet and keeps the page in step.
  const saveBet = async (patch: Partial<Bet>): Promise<boolean> => {
    const res = await authedFetch(`/api/bets/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) { toast.error(body?.error || 'Could not save that.'); return false; }
    setData(prev => (prev ? { ...prev, bet: { ...prev.bet, ...body } } : prev));
    return true;
  };

  const ask = async (text?: string) => {
    const q = (text ?? question).trim();
    if (!q || !data || asking) return;
    setAsking(true);
    setQuestion('');
    setData(prev => (prev ? { ...prev, messages: [...prev.messages, { role: 'user', mode, content: q }] } : prev));
    setLive({ text: '', activity: null, proposals: [] });
    let collected = '';
    const proposals: Proposal[] = [];
    try {
      const res = await authedFetch(`/api/bets/${id}/workshop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, mode }),
      });
      if (!res.ok || !res.body) {
        const failure = await res.json().catch(() => null);
        throw new Error(failure?.detail || failure?.error || 'Request failed. Please try again.');
      }
      let reply: Message | null = null;
      let failed: string | null = null;
      await readSse(res, (event) => {
        if (event.type === 'text') { collected += event.text as string; setLive({ text: collected, activity: null, proposals: [...proposals] }); }
        else if (event.type === 'tool') setLive({ text: collected, activity: activityLabel(event.name as string, (event.detail as string) || null), proposals: [...proposals] });
        else if (event.type === 'proposal') { proposals.push(event.proposal as Proposal); setLive({ text: collected, activity: null, proposals: [...proposals] }); }
        else if (event.type === 'done') reply = event.result as Message;
        else if (event.type === 'error') failed = event.message as string;
      });
      if (failed) throw new Error(failed);
      const final = reply as Message | null;
      if (!final) throw new Error('The connection closed before this finished. Ask again.');
      setData(prev => (prev ? { ...prev, messages: [...prev.messages, final] } : prev));
    } catch (err) {
      toast.error((err as Error).message);
      setData(prev => (prev ? { ...prev, messages: prev.messages.slice(0, -1) } : prev));
      setQuestion(q);
    } finally {
      setLive(null);
      setAsking(false);
    }
  };

  const resolve = async (proposal: Proposal, action: 'accept' | 'dismiss') => {
    setResolving(proposal.id);
    try {
      const res = await authedFetch(`/api/bets/${id}/workshop/proposals/${proposal.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || 'Could not save that change.');
      setData(prev => (prev ? { ...prev, bet: body.bet, messages: body.messages } : prev));
      if (action === 'accept') toast.success(`${proposalTitle(proposal)} updated`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setResolving(null);
    }
  };

  const clearChat = async () => {
    if (asking || !confirm('Clear this conversation? The prospectus itself is not affected.')) return;
    const res = await authedFetch(`/api/bets/${id}/workshop`, { method: 'DELETE' });
    if (!res.ok) { toast.error('Could not clear the conversation.'); return; }
    setData(prev => (prev ? { ...prev, messages: [] } : prev));
  };

  if (loadError) {
    return (
      <div className="space-y-4">
        <Link to="/bets" className="inline-flex items-center gap-1 text-sm text-ever-dim hover:text-ever-ink"><ArrowLeft className="h-4 w-4" /> Bets</Link>
        <Card className="border-dashed p-10 text-center text-sm text-ever-dim">{loadError}</Card>
      </div>
    );
  }
  if (!data) return <div className="flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>;

  const { bet, briefings, messages } = data;
  const positions = data.positions && data.positions.length > 0
    ? data.positions
    : [{ portfolio: { id: 'mine', name: 'Mine', is_default: true }, position: data.position }];
  const shown = positions.find(p => p.portfolio.id === portfolioId) || positions[0];
  const position = shown.position;
  const written = SECTIONS.filter(s => (bet[s.field] || '').trim()).length;
  const rolesWritten = bet.tickers.filter(t => (bet.roles?.[t] || '').trim()).length;
  const heldByTicker = new Map<string, { value: number; quantity: number }>();
  for (const h of position?.holdings || []) {
    const prev = heldByTicker.get(h.ticker) || { value: 0, quantity: 0 };
    heldByTicker.set(h.ticker, { value: prev.value + (h.current_value || 0), quantity: prev.quantity + (h.quantity || 0) });
  }
  const betValue = position?.current_value || 0;

  return (
    <div className="space-y-5">
      <div>
        <Link to="/bets" className="inline-flex items-center gap-1 text-sm text-ever-dim hover:text-ever-ink"><ArrowLeft className="h-4 w-4" /> Bets</Link>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-2xl font-extrabold tracking-tight text-ever-ink md:text-[26px]">{bet.name}</h1>
          <span className="font-mono text-[11px] text-ever-dim">{bet.type} · {bet.status}</span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-ever-dim">
          <ThemeEditor value={bet.theme || ''} disabled={bet.is_synthetic} onSave={theme => saveBet({ theme })} />
          {!bet.is_synthetic && (
            <span>{written} of {SECTIONS.length} sections written · {rolesWritten} of {bet.tickers.length} roles</span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <div className="min-w-0 space-y-4">
          <Section
            title={SECTIONS[0].title} hint={SECTIONS[0].hint} placeholder={SECTIONS[0].placeholder}
            value={bet.thesis || ''} onSave={v => saveBet({ thesis: v })}
          />

          {!bet.is_synthetic && (
            <Card>
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">The basket</h2>
                {position?.held ? (
                  <span className="font-mono text-[11px] text-ever-dim">
                    {fmtUSD(betValue)}
                    {position.pct_of_invested_total != null ? ` · ${position.pct_of_invested_total}% of invested` : ''}
                    {position.gain_loss != null ? ` · ${position.gain_loss >= 0 ? '+' : ''}${fmtUSD(position.gain_loss)}` : ''}
                  </span>
                ) : (
                  <span className="font-mono text-[11px] text-ever-dim">{position ? 'No position yet' : 'Position unavailable'}</span>
                )}
              </div>
              {positions.length > 1 && (
                <div className="mb-3 flex flex-wrap gap-1" role="tablist" aria-label="Portfolio">
                  {positions.map(p => (
                    <button
                      key={p.portfolio.id}
                      role="tab"
                      aria-selected={p.portfolio.id === shown.portfolio.id}
                      onClick={() => setPortfolioId(p.portfolio.id)}
                      className={cn(
                        'rounded-[8px] border px-2.5 py-1 text-[12.5px] transition',
                        p.portfolio.id === shown.portfolio.id ? 'border-ever-lime text-ever-ink' : 'border-ever-line text-ever-dim hover:text-ever-ink',
                      )}
                    >
                      {p.portfolio.name}{p.position?.held ? ` · ${fmtUSD(p.position.current_value)}` : ''}
                    </button>
                  ))}
                </div>
              )}
              {bet.tickers.length === 0 ? (
                <p className="text-sm text-ever-dim">No tickers on this bet yet. Add them from the Bets page.</p>
              ) : (
                <div className="divide-y divide-ever-line">
                  {bet.tickers.map(t => {
                    const held = heldByTicker.get(t);
                    return (
                      <div key={t} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-3 py-2.5 sm:grid-cols-[5.5rem_minmax(0,1fr)_8rem]">
                        <div className="font-mono text-[13px] text-ever-ink">{t}</div>
                        <RoleEditor
                          value={bet.roles?.[t] || ''}
                          onSave={text => {
                            const roles = { ...(bet.roles || {}) };
                            if (text) roles[t] = text; else delete roles[t];
                            return saveBet({ roles });
                          }}
                        />
                        <div className="col-start-2 text-[12px] text-ever-dim sm:col-start-3 sm:text-right">
                          {held ? (
                            <>
                              <div className="text-ever-ink">{fmtUSD(held.value)}</div>
                              <div>{betValue > 0 ? `${Math.round((held.value / betValue) * 100)}% of bet` : ''}</div>
                            </>
                          ) : 'Not held'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          {SECTIONS.slice(1).map(s => (
            <Section
              key={s.field} title={s.title} hint={s.hint} placeholder={s.placeholder}
              value={bet[s.field] || ''} onSave={v => saveBet({ [s.field]: v })}
            />
          ))}

          <Card>
            <div className="mb-2 flex items-baseline justify-between gap-3">
              <h2 className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-ever-ink"><Radar className="h-4 w-4 text-ever-lime" /> Analyst briefings</h2>
              <Link to="/analyst" className="text-[12.5px] text-ever-teal hover:underline">Run a new one</Link>
            </div>
            {briefings.length === 0 ? (
              <p className="text-sm text-ever-dim">The Analyst has not briefed this bet yet.</p>
            ) : (
              <div className="space-y-2">
                {briefings.map((b, i) => (
                  <details key={b.run_id} open={i === 0} className="rounded-[10px] border border-ever-line px-3 py-2">
                    <summary className="cursor-pointer select-none text-[13px] text-ever-ink">
                      {fmtDay(b.at)}{i === 0 ? ' · latest' : ''}
                    </summary>
                    <div className="mt-3">
                      <Markdown text={b.research.text} className="text-sm text-ever-ink" />
                      {b.thesis?.text && (
                        <div className="mt-4 border-t border-ever-line pt-3">
                          <Markdown text={b.thesis.text} className="text-sm text-ever-ink" />
                        </div>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </Card>
        </div>

        {!bet.is_synthetic && (
          <div className="min-w-0">
            <Card className="xl:sticky xl:top-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">Thesis partner</h2>
                {messages.length > 0 && (
                  <button onClick={clearChat} title="Clear conversation" aria-label="Clear conversation" className="p-1 text-ever-faint hover:text-ever-neg">
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="mb-3 grid grid-cols-2 gap-1 rounded-[11px] border border-ever-line p-1">
                {([['build', 'Build the case', Hammer], ['challenge', 'Poke holes', Swords]] as const).map(([value, label, Icon]) => (
                  <button
                    key={value}
                    onClick={() => setMode(value)}
                    disabled={asking}
                    className={cn(
                      'flex items-center justify-center gap-1.5 rounded-[8px] px-2 py-1.5 text-[13px] font-medium transition',
                      mode === value ? 'bg-ever-lime text-ever-lime-ink' : 'text-ever-dim hover:text-ever-ink',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" /> {label}
                  </button>
                ))}
              </div>

              {!data.workshop_available ? (
                <p className="text-sm text-ever-dim">The thesis partner needs the Claude API key, which is not set in this environment.</p>
              ) : (
                <>
                  <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
                    {messages.length === 0 && !live && (
                      <div className="space-y-2">
                        <p className="text-[13px] text-ever-dim">
                          {mode === 'build'
                            ? 'Talk the bet through. It asks what it needs, checks what you tell it, and proposes text for each section. Nothing is saved until you accept it.'
                            : 'It argues the strongest case against the bet as written, and proposes additions to your risks and "prove me wrong" criteria.'}
                        </p>
                        {STARTERS[mode].map(s => (
                          <button key={s} onClick={() => ask(s)} className="block w-full rounded-[10px] border border-ever-line px-3 py-2 text-left text-[13px] text-ever-ink hover:bg-white/5">
                            {s}
                          </button>
                        ))}
                      </div>
                    )}
                    {messages.map((m, i) => (m.role === 'user' ? (
                      <div key={i} className="flex justify-end">
                        <div className="max-w-[88%] whitespace-pre-wrap rounded-[14px] bg-ever-lime px-3.5 py-2 text-sm text-ever-lime-ink">{m.content}</div>
                      </div>
                    ) : (
                      <div key={i} className="rounded-[14px] border border-ever-line bg-white/5 px-3.5 py-3">
                        <Markdown text={m.content} className="text-sm text-ever-ink" />
                        {(m.proposals || []).map(p => (
                          <ProposalCard key={p.id} proposal={p} current={currentText(bet, p)} busy={resolving === p.id} onResolve={action => resolve(p, action)} />
                        ))}
                        <Sources sources={m.sources} />
                      </div>
                    )))}
                    {live && (
                      <div className="rounded-[14px] border border-ever-line bg-white/5 px-3.5 py-3">
                        {live.text && <Markdown text={live.text} className="text-sm text-ever-ink" />}
                        {live.proposals.map(p => (
                          <ProposalCard key={p.id} proposal={p} current={currentText(bet, p)} busy />
                        ))}
                        {live.activity ? (
                          <div className="mt-1 flex items-center gap-2 text-sm text-ever-dim"><Globe className="h-4 w-4 flex-shrink-0 animate-pulse" /> <span className="truncate">{live.activity}</span></div>
                        ) : !live.text && (
                          <div className="mt-1 flex items-center gap-2 text-sm text-ever-dim"><Loader2 className="h-4 w-4 animate-spin" /> Thinking…</div>
                        )}
                      </div>
                    )}
                    <div ref={chatEndRef} />
                  </div>

                  <div className="mt-3 flex items-end gap-2">
                    <textarea
                      value={question}
                      onChange={e => setQuestion(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }}
                      rows={3}
                      placeholder={mode === 'build' ? 'Why do you believe in this bet?' : 'What should it attack?'}
                      className="min-w-0 flex-1 resize-none rounded-[11px] border border-ever-line bg-ever-bg px-3.5 py-2.5 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:ring-2 focus:ring-ever-lime"
                    />
                    <Button onClick={() => ask()} disabled={asking || !question.trim()} className="h-[3.25rem]" aria-label="Send">
                      {asking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                    </Button>
                  </div>
                  <p className="mt-2 text-[11px] text-ever-faint">Research and reasoning, not personalised investment advice.</p>
                </>
              )}
            </Card>
          </div>
        )}
      </div>
    </div>
  );
};

const inputClass = 'w-full rounded-lg border border-ever-line bg-ever-bg px-3 py-2 text-sm text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none';

// A prospectus section: shown as text, edited in place.
const Section: React.FC<{ title: string; hint: string; placeholder: string; value: string; onSave: (value: string) => Promise<boolean> }> = ({ title, hint, placeholder, value, onSave }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);

  const start = () => { setDraft(value); setEditing(true); };
  const save = async () => {
    setSaving(true);
    const ok = await onSave(draft.trim());
    setSaving(false);
    if (ok) setEditing(false);
  };

  return (
    <Card>
      <div className="mb-2 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[16px] font-semibold tracking-tight text-ever-ink">{title}</h2>
          {(editing || !value.trim()) && <p className="mt-0.5 text-[12.5px] text-ever-dim">{hint}</p>}
        </div>
        {!editing && (
          <button onClick={start} title={`Edit ${title}`} aria-label={`Edit ${title}`} className="p-1 text-ever-faint hover:text-ever-ink">
            <Pencil className="h-4 w-4" />
          </button>
        )}
      </div>
      {editing ? (
        <>
          <textarea rows={6} autoFocus value={draft} onChange={e => setDraft(e.target.value)} placeholder={placeholder} className={inputClass} />
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>
            <Button onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
          </div>
        </>
      ) : value.trim() ? (
        <Markdown text={value} className="text-sm text-ever-ink" />
      ) : (
        <button onClick={start} className="text-sm text-ever-teal hover:underline">Write this section</button>
      )}
    </Card>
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
        <textarea rows={2} autoFocus value={draft} onChange={e => setDraft(e.target.value)} placeholder="Why it is in the basket and what part it plays." className={inputClass} />
        <div className="mt-1.5 flex gap-2">
          <Button onClick={save} disabled={saving} className="px-3 py-1 text-[12.5px]">{saving ? 'Saving…' : 'Save'}</Button>
          <Button variant="ghost" onClick={() => setEditing(false)} disabled={saving} className="px-3 py-1 text-[12.5px]">Cancel</Button>
        </div>
      </div>
    );
  }
  return (
    <button onClick={() => { setDraft(value); setEditing(true); }} className="text-left text-[13px] leading-snug hover:underline">
      {value.trim() ? <span className="text-ever-ink">{value}</span> : <span className="text-ever-teal">Add its role</span>}
    </button>
  );
};

const ThemeEditor: React.FC<{ value: string; disabled?: boolean; onSave: (value: string) => Promise<boolean> }> = ({ value, disabled, onSave }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (disabled) return null;

  const save = async () => { if (await onSave(draft.trim())) setEditing(false); };

  if (editing) {
    return (
      <span className="flex items-center gap-1.5">
        <input
          autoFocus value={draft} maxLength={80}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false); }}
          placeholder="e.g. Defense spending"
          className="w-56 rounded-md border border-ever-line bg-ever-bg px-2 py-1 text-[13px] text-ever-ink placeholder-ever-faint focus:border-ever-lime focus:outline-none"
        />
        <button onClick={save} aria-label="Save theme" className="p-1 text-ever-dim hover:text-ever-ink"><Check className="h-4 w-4" /></button>
        <button onClick={() => setEditing(false)} aria-label="Cancel" className="p-1 text-ever-dim hover:text-ever-ink"><X className="h-4 w-4" /></button>
      </span>
    );
  }
  return (
    <button onClick={() => { setDraft(value); setEditing(true); }} className="hover:underline">
      {value ? <>Macro theme: <span className="text-ever-ink">{value}</span></> : <span className="text-ever-teal">Add a macro theme</span>}
    </button>
  );
};

const ProposalCard: React.FC<{ proposal: Proposal; current: string; busy?: boolean; onResolve?: (action: 'accept' | 'dismiss') => void }> = ({ proposal, current, busy, onResolve }) => (
  <div className="mt-3 rounded-[10px] border border-ever-line bg-ever-bg p-3">
    <div className="flex items-center justify-between gap-2">
      <Label>Proposed: {proposalTitle(proposal)}</Label>
      {proposal.status === 'accepted' && <span className="flex items-center gap-1 text-[11.5px] text-ever-pos"><Check className="h-3.5 w-3.5" /> Accepted</span>}
      {proposal.status === 'dismissed' && <span className="text-[11.5px] text-ever-faint">Dismissed</span>}
    </div>
    <div className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-ever-ink">{proposal.text}</div>
    {proposal.reason && <div className="mt-2 text-[12px] text-ever-dim">{proposal.reason}</div>}
    {proposal.status === 'pending' && (
      <>
        {current.trim() ? (
          <details className="mt-2 text-[12px] text-ever-dim">
            <summary className="cursor-pointer select-none hover:text-ever-ink">Replaces the current text</summary>
            <div className="mt-1 whitespace-pre-wrap">{current}</div>
          </details>
        ) : null}
        {onResolve && (
          <div className="mt-2.5 flex gap-2">
            <Button onClick={() => onResolve('accept')} disabled={busy} className="px-3 py-1 text-[12.5px]">Accept</Button>
            <Button variant="ghost" onClick={() => onResolve('dismiss')} disabled={busy} className="px-3 py-1 text-[12.5px]">Dismiss</Button>
          </div>
        )}
      </>
    )}
  </div>
);

const Sources: React.FC<{ sources?: Source[] }> = ({ sources }) => {
  if (!sources || sources.length === 0) return null;
  return (
    <details className="mt-3 text-[12.5px] text-ever-dim">
      <summary className="cursor-pointer select-none hover:text-ever-ink">{sources.length} page{sources.length === 1 ? '' : 's'} searched</summary>
      <ul className="mt-2 space-y-1">
        {sources.map(s => (
          <li key={s.url} className="truncate">
            <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-ever-teal hover:underline">{s.title}</a>
            <span className="text-ever-faint"> · {hostOf(s.url)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
};

export default BetDetail;
