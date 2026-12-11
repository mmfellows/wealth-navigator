const express = require('express');
const { db, docToObj } = require('../services/database');
const stockService = require('../services/stockService');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

const { randomUUID } = require('crypto');
const generateId = () => randomUUID();

// Get company name for ticker
router.get('/company-name/:ticker', optionalAuth, async (req, res) => {
  try {
    const { ticker } = req.params;
    if (!ticker || ticker.length === 0) {
      return res.status(400).json({ error: 'Ticker is required' });
    }
    const companyName = await stockService.getCompanyName(ticker);
    res.json({ ticker: ticker.toUpperCase(), name: companyName });
  } catch (error) {
    console.error('Error fetching company name:', error);
    res.status(500).json({ error: 'Failed to fetch company name' });
  }
});

// Get all ideas
router.get('/', optionalAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { category } = req.query;

    let query = db.collection('ideas').where('user_id', '==', userId);

    if (category && category !== 'all') {
      query = query.where('category', '==', category);
    }

    const snapshot = await query.orderBy('date_added', 'desc').get();
    const ideas = snapshot.docs.map(docToObj);

    // Update current prices and market caps
    const tickers = [...new Set(ideas.map(idea => idea.ticker))];
    if (tickers.length > 0) {
      const currentPrices = await stockService.getMultiplePrices(tickers);

      for (const idea of ideas) {
        const currentPrice = currentPrices[idea.ticker];
        const updateData = {};

        if (currentPrice && currentPrice !== idea.current_price) {
          idea.current_price = currentPrice;
          updateData.current_price = currentPrice;
        }

        if (!idea.market_cap || !idea.market_cap_category) {
          try {
            const marketCap = await stockService.getMarketCap(idea.ticker);
            const marketCapCategory = stockService.getMarketCapCategory(marketCap);
            idea.market_cap = marketCap;
            idea.market_cap_category = marketCapCategory;
            updateData.market_cap = marketCap;
            updateData.market_cap_category = marketCapCategory;
          } catch (error) {
            console.error(`Error updating market cap for ${idea.ticker}:`, error);
          }
        }

        if (Object.keys(updateData).length > 0) {
          await db.collection('ideas').doc(idea.id).update(updateData);
        }
      }
    }

    res.json(ideas);
  } catch (error) {
    console.error('Error fetching ideas:', error);
    res.status(500).json({ error: 'Failed to fetch investment ideas' });
  }
});

// Adding a free-standing watchlist item is retired: tickers enter through a
// bet's basket, and the buy list is derived from bets. Items saved before
// that can still be turned into a bet (promote) or removed.
router.post('/', optionalAuth, (req, res) => {
  res.status(410).json({ error: 'The watchlist is now built from your bets. Start a bet for this ticker instead.' });
});


// Update idea
router.put('/:id', optionalAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const updates = req.body;

    const doc = await db.collection('ideas').doc(id).get();
    if (!doc.exists || doc.data().user_id !== userId) {
      return res.status(404).json({ error: 'Investment idea not found' });
    }

    const allowedFields = ['ticker', 'name', 'category', 'confidence', 'notes', 'price_target', 'intended_bet_type', 'target_buy_price'];
    const updateData = {};

    Object.keys(updates).forEach(key => {
      if (allowedFields.includes(key)) {
        updateData[key] = key === 'ticker' ? updates[key].toUpperCase() : updates[key];
      }
    });

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    await db.collection('ideas').doc(id).update(updateData);

    const updatedDoc = await db.collection('ideas').doc(id).get();
    res.json(docToObj(updatedDoc));
  } catch (error) {
    console.error('Error updating idea:', error);
    res.status(500).json({ error: 'Failed to update investment idea' });
  }
});

// Promote an idea to a bet — the user has actually bought, so the watchlist
// item graduates into a real bet that gets matched against holdings. The
// idea is deleted on success so it doesn't show up in both surfaces.
router.post('/:id/promote', optionalAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    // Promoted items start as planned; a bet turns active when first held.
    const { bet_type, name, buy_date, target_sell_date, status = 'planned' } = req.body || {};

    const doc = await db.collection('ideas').doc(id).get();
    if (!doc.exists || doc.data().user_id !== userId) {
      return res.status(404).json({ error: 'Investment idea not found' });
    }
    const idea = doc.data();

    const type = bet_type || idea.intended_bet_type;
    if (!type || !['Long', 'Mid', 'Short'].includes(type)) {
      return res.status(400).json({ error: 'bet_type (Long/Mid/Short) is required to promote' });
    }

    // Reuse the same collision check as POST /api/bets — this guarantees a
    // promoted idea can't end up overlapping an active bet, which would
    // silently break ticker-based bucketing in the portfolio view.
    const ticker = (idea.ticker || '').toUpperCase();
    if (ticker) {
      const others = await db.collection('bets')
        .where('user_id', '==', userId)
        .where('status', 'in', ['planned', 'active'])
        .get();
      for (const d of others.docs) {
        const b = d.data();
        if (b.type === 'Core') continue;
        if ((b.tickers || []).includes(ticker)) {
          return res.status(409).json({
            error: `${ticker} is already in active bet "${b.name}". Close that bet first or rename this one.`,
          });
        }
      }
    }

    const now = new Date().toISOString();
    const betDoc = {
      user_id: userId,
      name: name || `${ticker} ${type}`,
      type,
      tickers: ticker ? [ticker] : [],
      buy_date: buy_date || (status === 'active' ? now.slice(0, 10) : null),
      target_sell_date: target_sell_date || null,
      actual_sell_date: null,
      thesis: idea.notes || '',
      status,
      is_synthetic: false,
      created_at: now,
      updated_at: now,
    };

    const ref = await db.collection('bets').add(betDoc);
    await doc.ref.delete();

    res.status(201).json({ id: ref.id, ...betDoc });
  } catch (error) {
    console.error('Error promoting idea to bet:', error);
    res.status(500).json({ error: error.message || 'Failed to promote idea to bet' });
  }
});

// Delete idea
router.delete('/:id', optionalAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const doc = await db.collection('ideas').doc(id).get();
    if (!doc.exists || doc.data().user_id !== userId) {
      return res.status(404).json({ error: 'Investment idea not found' });
    }

    await db.collection('ideas').doc(id).delete();
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting idea:', error);
    res.status(500).json({ error: 'Failed to delete investment idea' });
  }
});

module.exports = router;
