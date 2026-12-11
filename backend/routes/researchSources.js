// The investor's choice of research and news sources.
// See services/researchSources.js.

const express = require('express');
const sources = require('../services/researchSources');
const secFilings = require('../services/secFilings');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

const view = (settings) => ({
  settings,
  primary: sources.PRIMARY,
  wire_publishers: sources.WIRE_PUBLISHERS,
  sec_filings_enabled: secFilings.isConfigured(),
  // What the analyst's web tools would be limited to right now, before any
  // company sites are added.
  effective: sources.policyFor(settings),
});

router.get('/', optionalAuth, async (req, res) => {
  try {
    res.json(view(await sources.getSettings(req.user.id)));
  } catch (error) {
    console.error('Error loading research sources:', error);
    res.status(500).json({ error: 'Failed to load source settings' });
  }
});

// Body: { mode, domains, blocked_domains, publishers }
router.put('/', optionalAuth, async (req, res) => {
  try {
    res.json(view(await sources.saveSettings(req.user.id, req.body || {})));
  } catch (error) {
    console.error('Error saving research sources:', error);
    res.status(500).json({ error: 'Failed to save source settings' });
  }
});

module.exports = router;
