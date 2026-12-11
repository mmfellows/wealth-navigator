// A bet's prospectus page and its workshop conversation. Mounted at
// /api/bets alongside routes/bets.js, which keeps plain bet CRUD.
//
//   GET    /:id/prospectus                 bet, position, briefing history, conversation
//   POST   /:id/workshop                   one chat turn, streamed as SSE
//   DELETE /:id/workshop                   clear the conversation
//   POST   /:id/workshop/proposals/:pid    { action: 'accept' | 'dismiss' }

const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const analyst = require('../services/analystService');
const workshop = require('../services/betWorkshopService');
const buyPlan = require('../services/buyPlan');
const technicals = require('../services/technicals');
const betNews = require('../services/betNews');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

router.get('/:id/prospectus', optionalAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const bet = await workshop.loadBet(userId, req.params.id);
    if (!bet) return res.status(404).json({ error: 'Bet not found' });
    // Which portfolios the bet is watched for, explicit or inferred.
    const allPortfolios = await require('../services/portfolios').list(userId);
    bet.watched_for = buyPlan.watchedFor(bet, allPortfolios.map(p => p.id));
    const [positions, briefings, messages] = await Promise.all([
      // One entry per portfolio, the user's own first: the position and the
      // buy plan's progress against it.
      bet.is_synthetic ? [] : buyPlan.planForBet(userId, bet).then(plans => Promise.all(plans.map(async plan => ({
        ...plan,
        position: await analyst.getBetPosition(userId, bet.id, plan.portfolio.id).catch((err) => {
          console.error('Prospectus position failed:', err);
          return null;
        }),
      })))),
      analyst.briefingsForBet(userId, bet.id, 12),
      workshop.loadMessages(userId, bet.id),
    ]);
    res.json({ bet, position: positions[0]?.position || null, positions, briefings, messages, workshop_available: analyst.isConfigured() });
  } catch (error) {
    console.error('Error loading prospectus:', error);
    res.status(500).json({ error: 'Failed to load this bet' });
  }
});

// Price history and daily/weekly RSI for the tickers in the user's open
// bets. ?bet=<id> limits it to one bet's basket.
router.get('/technicals', optionalAuth, async (req, res) => {
  try {
    res.json(await technicals.forBets(req.user.id, typeof req.query.bet === 'string' ? req.query.bet : null));
  } catch (error) {
    console.error('Error loading technicals:', error);
    res.status(500).json({ error: 'Failed to load price history' });
  }
});

// Recent headlines for the tickers in the user's bets, grouped by bet.
// ?status=active (default) or planned (shown as "potential").
router.get('/news', optionalAuth, async (req, res) => {
  try {
    res.json(await betNews.forBets(req.user.id, req.query.status === 'planned' ? 'planned' : 'active'));
  } catch (error) {
    console.error('Error loading bet news:', error);
    res.status(500).json({ error: 'Failed to load news' });
  }
});

// The watchlist: every ticker in an active bet, per portfolio it is watched for.
router.get('/buy-list', optionalAuth, async (req, res) => {
  try {
    res.json(await buyPlan.buyList(req.user.id));
  } catch (error) {
    console.error('Error building buy list:', error);
    res.status(500).json({ error: 'Failed to build the buy list' });
  }
});

// Body: { targets: { TICKER: { target, entry } } } for one portfolio.
router.put('/:id/plan/:portfolioId', optionalAuth, async (req, res) => {
  try {
    const bet = await buyPlan.savePlan(req.user.id, req.params.id, req.params.portfolioId, req.body?.targets);
    res.json({ bet, positions: await buyPlan.planForBet(req.user.id, bet) });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('Error saving buy plan:', error);
    res.status(500).json({ error: 'Failed to save the plan' });
  }
});

// Body: { query, mode: 'build' | 'challenge' }
router.post('/:id/workshop', optionalAuth, async (req, res) => {
  if (!analyst.isConfigured()) {
    return res.status(503).json({ error: 'The thesis partner is not configured.', detail: 'Set ANTHROPIC_API_KEY in backend/.env to enable it.' });
  }
  const query = typeof req.body?.query === 'string' ? req.body.query.trim().slice(0, 8000) : '';
  const mode = workshop.MODES.includes(req.body?.mode) ? req.body.mode : 'build';
  if (!query) return res.status(400).json({ error: 'query is required' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  try {
    send({ type: 'done', result: await workshop.chat(req.user.id, req.params.id, mode, query, send) });
  } catch (error) {
    console.error('Bet workshop error:', error);
    const message = error.statusCode ? error.message
      : error instanceof Anthropic.APIUserAbortError ? 'This took longer than the time allowed. Ask again, or ask for less at once.'
      : error instanceof Anthropic.RateLimitError ? 'The Claude API is rate limited right now. Try again in a minute.'
      : 'The request failed. Please try again.';
    send({ type: 'error', message });
  } finally {
    res.end();
  }
});

router.delete('/:id/workshop', optionalAuth, async (req, res) => {
  try {
    const cleared = await workshop.clearConversation(req.user.id, req.params.id);
    if (!cleared) return res.status(404).json({ error: 'Bet not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Error clearing bet workshop:', error);
    res.status(500).json({ error: 'Failed to clear the conversation' });
  }
});

router.post('/:id/workshop/proposals/:pid', optionalAuth, async (req, res) => {
  const action = req.body?.action;
  if (action !== 'accept' && action !== 'dismiss') return res.status(400).json({ error: "action must be 'accept' or 'dismiss'" });
  try {
    res.json(await workshop.resolveProposal(req.user.id, req.params.id, req.params.pid, action));
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error('Error resolving proposal:', error);
    res.status(500).json({ error: 'Failed to save that change' });
  }
});

module.exports = router;
