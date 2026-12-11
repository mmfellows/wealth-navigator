// Portfolios: the user's own ("Mine") and any they manage for others.
// See services/portfolios.js for the model.

const express = require('express');
const portfolios = require('../services/portfolios');
const analyst = require('../services/analystService');
const buyPlan = require('../services/buyPlan');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

// Name and price for a ticker being added, from the same quote source the
// analyst uses.
const lookup = async (ticker) => {
  const quote = await analyst.getQuote(ticker);
  return quote.error ? { error: quote.error } : { name: quote.name, price: quote.price };
};

const handle = (label, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    console.error(`Portfolios ${label} error:`, error);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

router.get('/', optionalAuth, handle('list', async (req, res) => {
  res.json(await portfolios.list(req.user.id));
}));

router.post('/', optionalAuth, handle('create', async (req, res) => {
  res.status(201).json(await portfolios.create(req.user.id, req.body));
}));

router.put('/:id', optionalAuth, handle('update', async (req, res) => {
  res.json(await portfolios.update(req.user.id, req.params.id, req.body));
}));

router.delete('/:id', optionalAuth, handle('delete', async (req, res) => {
  await portfolios.remove(req.user.id, req.params.id);
  res.json({ success: true });
}));

router.get('/:id/positions', optionalAuth, handle('positions', async (req, res) => {
  res.json(await portfolios.listPositions(req.user.id, req.params.id));
}));

// Record a purchase: { ticker, shares, price, date?, account? }. The ticker
// must be in an open bet's basket. Draws down the portfolio's uninvested
// cash and moves a planned bet to active.
router.post('/:id/buys', optionalAuth, handle('record buy', async (req, res) => {
  const userId = req.user.id;
  const result = await portfolios.recordBuy(userId, req.params.id, req.body || {}, {
    lookup,
    betFor: (ticker) => buyPlan.betForTicker(userId, ticker),
  });
  await buyPlan.syncStatuses(userId);
  res.status(201).json(result);
}));

router.put('/:id/positions/:positionId', optionalAuth, handle('update position', async (req, res) => {
  res.json(await portfolios.updatePosition(req.user.id, req.params.id, req.params.positionId, req.body || {}));
}));

router.delete('/:id/positions/:positionId', optionalAuth, handle('delete position', async (req, res) => {
  await portfolios.removePosition(req.user.id, req.params.id, req.params.positionId);
  res.json({ success: true });
}));

module.exports = router;
