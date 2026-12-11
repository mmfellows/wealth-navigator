// The bets digest, on demand: settings, past digests, and "run one now".
// The scheduled send lives in routes/internal.js.

const express = require('express');
const digest = require('../services/betDigest');
const analyst = require('../services/analystService');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();
router.use(optionalAuth);

router.get('/status', async (req, res) => {
  try {
    res.json({ ...(await digest.status(req.user.id)), research_available: analyst.isConfigured() });
  } catch (error) {
    console.error('Error loading digest status:', error);
    res.status(500).json({ error: 'Failed to load the digest status' });
  }
});

// Body: { frequency }
router.put('/settings', async (req, res) => {
  try {
    const result = await digest.saveSettings(req.body || {});
    if (result.error) return res.status(400).json(result);
    res.json({ ...result, next: digest.nextSend(result.settings.frequency) });
  } catch (error) {
    console.error('Error saving digest settings:', error);
    res.status(500).json({ error: 'Failed to save the digest settings' });
  }
});

// The stored digest, including its HTML, for reading in the app.
router.get('/:id', async (req, res) => {
  try {
    const found = await digest.getDigest(req.user.id, req.params.id);
    if (!found) return res.status(404).json({ error: 'Digest not found' });
    res.json({ id: found.id, subject: found.subject, html: found.html, created_at: found.created_at, sent_at: found.sent_at, window: found.window });
  } catch (error) {
    console.error('Error loading digest:', error);
    res.status(500).json({ error: 'Failed to load the digest' });
  }
});

// Run one now. Body: { send: boolean }. Researches every active bet, so it
// takes a few minutes and uses API credit. With send: false it is only
// stored, to read in the app.
router.post('/run', async (req, res) => {
  if (!analyst.isConfigured()) return res.status(503).json({ error: 'The digest needs the Claude API key, which is not set in this environment.' });
  try {
    res.json(await digest.runDigest({ userId: req.user.id, send: req.body?.send === true, force: true }));
  } catch (error) {
    console.error('Error running digest:', error);
    res.status(502).json({ error: error.message || 'The digest could not be built' });
  }
});

module.exports = router;
