// Portfolio analyst routes. A run is created first, then the page asks for
// each bet's two passes and the portfolio view one request at a time; each
// of those streams as Server-Sent Events (text deltas and tool activity).

const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const analyst = require('../services/analystService');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

router.use(optionalAuth);

const requireConfigured = (req, res, next) => {
  if (analyst.isConfigured()) return next();
  res.status(503).json({
    error: 'The analyst is not configured.',
    detail: 'Set ANTHROPIC_API_KEY in backend/.env to enable it.',
  });
};

// Streams `work(send)` as SSE and finishes with a `done` or `error` event.
async function stream(res, label, work) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  try {
    send({ type: 'done', result: await work(send) });
  } catch (error) {
    console.error(`Analyst ${label} error:`, error);
    const message = error.statusCode ? error.message
      : error instanceof Anthropic.APIUserAbortError ? 'This took longer than the time allowed. Run it again.'
      : error instanceof Anthropic.RateLimitError ? 'The Claude API is rate limited right now. Try again in a minute.'
      : 'The request failed. Please try again.';
    send({ type: 'error', message });
  } finally {
    res.end();
  }
}

// Bets a new run would cover, so the page can show them before starting.
router.get('/bets', async (req, res) => {
  try {
    const bets = await analyst.analysableBets(req.user.id);
    res.json(bets.map(b => ({
      bet_id: b.id, name: b.name, type: b.type, tickers: b.tickers || [], status: b.status,
      has_thesis: Boolean(b.thesis?.trim()), has_invalidation: Boolean(b.invalidation?.trim()),
    })));
  } catch (error) {
    console.error('Error listing analyst bets:', error);
    res.status(500).json({ error: 'Failed to list bets' });
  }
});

// Body: { bet_ids?: string[], portfolio_id?: string }. bet_ids limits the
// run to some bets; portfolio_id says whose positions the thesis checks and
// the portfolio view read (default: the user's own).
router.post('/runs', requireConfigured, async (req, res) => {
  try {
    const betIds = Array.isArray(req.body?.bet_ids) ? req.body.bet_ids.filter(id => typeof id === 'string') : null;
    const portfolioId = typeof req.body?.portfolio_id === 'string' ? req.body.portfolio_id : undefined;
    const run = await analyst.createRun(req.user.id, betIds, portfolioId);
    if (run.bets.length === 0) {
      await analyst.deleteRun(req.user.id, run.id);
      return res.status(400).json({ error: 'There are no active bets with tickers to analyse.' });
    }
    res.status(201).json(run);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('Error creating analyst run:', error);
    res.status(500).json({ error: 'Failed to start the analysis' });
  }
});

router.get('/runs', async (req, res) => {
  try {
    res.json(await analyst.listRuns(req.user.id));
  } catch (error) {
    console.error('Error listing analyst runs:', error);
    res.status(500).json({ error: 'Failed to list runs' });
  }
});

router.get('/runs/:id', async (req, res) => {
  try {
    const run = await analyst.loadRun(req.user.id, req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });
    res.json(run);
  } catch (error) {
    console.error('Error loading analyst run:', error);
    res.status(500).json({ error: 'Failed to load run' });
  }
});

router.delete('/runs/:id', async (req, res) => {
  try {
    const removed = await analyst.deleteRun(req.user.id, req.params.id);
    if (!removed) return res.status(404).json({ error: 'Run not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Error deleting analyst run:', error);
    res.status(500).json({ error: 'Failed to delete run' });
  }
});

// Body: { pass: 'research' | 'thesis' }
router.post('/runs/:id/bets/:betId', requireConfigured, (req, res) => {
  const pass = req.body?.pass;
  if (pass !== 'research' && pass !== 'thesis') {
    return res.status(400).json({ error: "pass must be 'research' or 'thesis'" });
  }
  return stream(res, `${pass} pass`, send => analyst.briefBet(req.user.id, req.params.id, req.params.betId, pass, send));
});

router.post('/runs/:id/portfolio', requireConfigured, (req, res) =>
  stream(res, 'portfolio view', send => analyst.portfolioView(req.user.id, req.params.id, send)));

// Body: { query }
router.post('/runs/:id/chat', requireConfigured, (req, res) => {
  const query = req.body?.query;
  if (!query || typeof query !== 'string') return res.status(400).json({ error: 'query is required' });
  return stream(res, 'chat', send => analyst.chat(req.user.id, req.params.id, query, send));
});

module.exports = router;
