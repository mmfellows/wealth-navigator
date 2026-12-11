import React, { useCallback, useEffect, useState } from 'react';
import { authedFetch } from '../services/authRedirect';
import { Button, Card, toast } from './ui';
import { Loader2, Mail } from 'lucide-react';

// The emailed bets digest: how often it goes out, running one now, and
// reading past ones in the app. Each digest researches every active bet
// from the approved sources, so building one takes a few minutes.

interface DigestSummary { id: string; created_at: string; subject: string; sent_at: string | null; bets: number; failed: number }
interface Status {
  settings: { frequency: string };
  frequencies: Record<string, string>;
  next: string | null;
  email_configured: boolean;
  research_available: boolean;
  last: { last_sent_at?: string | null; last_sent_to?: string | null; last_error?: string | null; last_error_at?: string | null } | null;
  digests: DigestSummary[];
  max_bets: number;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const dayOf = (isoDate: string) => new Date(`${isoDate}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });

const BetDigestCard: React.FC = () => {
  const [status, setStatus] = useState<Status | null>(null);
  const [running, setRunning] = useState<'preview' | 'send' | null>(null);
  const [open, setOpen] = useState<{ id: string; subject: string; html: string } | null>(null);

  const load = useCallback(async () => {
    const res = await authedFetch('/api/bets-digest/status');
    if (res.ok) setStatus(await res.json());
  }, []);
  useEffect(() => { load(); }, [load]);

  const setFrequency = async (frequency: string) => {
    const res = await authedFetch('/api/bets-digest/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ frequency }) });
    if (!res.ok) { toast.error('Could not save that.'); return; }
    await load();
  };

  const read = async (id: string) => {
    if (open?.id === id) { setOpen(null); return; }
    const res = await authedFetch(`/api/bets-digest/${id}`);
    if (!res.ok) { toast.error('Could not open that digest.'); return; }
    const body = await res.json();
    setOpen({ id, subject: body.subject, html: body.html });
  };

  const run = async (send: boolean) => {
    setRunning(send ? 'send' : 'preview');
    try {
      const res = await authedFetch('/api/bets-digest/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ send }) });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || 'The digest could not be built.');
      toast.success(send ? `Digest sent to ${body.to}` : 'Digest built. It is at the top of the list below.');
      await load();
      if (body.id) await read(body.id);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setRunning(null);
    }
  };

  if (!status) return null;
  const off = status.settings.frequency === 'off';

  return (
    <Card>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[16px] font-semibold tracking-tight text-ever-ink"><Mail className="h-4 w-4 text-ever-lime" /> Bets digest email</h2>
        <span className="text-[12.5px] text-ever-dim">
          {off ? 'Switched off' : status.next ? `Next: ${dayOf(status.next)}` : ''}
        </span>
      </div>
      <p className="mt-1 max-w-3xl text-sm text-ever-dim">
        What happened to each active bet since the last one: developments from your approved sources, each marked as helping or hurting the thesis,
        your "prove me wrong" criteria checked, dated events coming up, and any ticker at or below your entry price.
      </p>

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="block">
          <span className="mb-1 block text-[12.5px] font-medium text-ever-dim">How often</span>
          <select
            value={status.settings.frequency}
            onChange={e => setFrequency(e.target.value)}
            className="rounded-lg border border-ever-line bg-ever-bg px-3 py-2 text-sm text-ever-ink focus:border-ever-lime focus:outline-none"
          >
            {Object.entries(status.frequencies).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <Button variant="ghost" onClick={() => run(false)} disabled={running !== null || !status.research_available}>
          {running === 'preview' ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {running === 'preview' ? 'Building…' : 'Build one to read here'}
        </Button>
        <Button onClick={() => run(true)} disabled={running !== null || !status.research_available || !status.email_configured}>
          {running === 'send' ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {running === 'send' ? 'Building and sending…' : 'Send me one now'}
        </Button>
      </div>
      <p className="mt-2 text-[12px] text-ever-faint">
        Building a digest researches every active bet (up to {status.max_bets}), so it takes a few minutes and uses API credit. Keep this page open while it runs.
        {!status.email_configured && ' Email is not set up in this environment, so digests can only be read here.'}
      </p>

      {status.last?.last_error && (
        <p className="mt-2 text-sm text-ever-orange">The last send failed{status.last.last_error_at ? ` on ${when(status.last.last_error_at)}` : ''}: {status.last.last_error}</p>
      )}

      {status.digests.length > 0 && (
        <div className="mt-4">
          <div className="text-[12.5px] font-medium text-ever-dim">Past digests</div>
          <div className="mt-1 divide-y divide-ever-line">
            {status.digests.map(d => (
              <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm text-ever-ink">{d.subject}</div>
                  <div className="text-[12px] text-ever-dim">
                    Built {when(d.created_at)} · {d.bets} bet{d.bets === 1 ? '' : 's'}{d.failed ? ` · ${d.failed} not updated` : ''} · {d.sent_at ? 'emailed' : 'not emailed'}
                  </div>
                </div>
                <button onClick={() => read(d.id)} className="text-[13px] text-ever-teal hover:underline">{open?.id === d.id ? 'Close' : 'Read'}</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {open && (
        // The digest is the email's own HTML, shown in a sandboxed frame so
        // nothing in it can run or reach the app.
        <iframe title={open.subject} sandbox="" srcDoc={open.html} className="mt-3 h-[70vh] w-full rounded-[10px] border border-ever-line bg-white" />
      )}
    </Card>
  );
};

export default BetDigestCard;
