/**
 * First-Time Setup Wizard Routes (/setup, /api/setup/test-db, /api/setup/complete)
 * Locked permanently by setupGuardMiddleware once setupCompleted === true.
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { db, setupState } = require('../../shared');
const { isSetupComplete } = require('../middleware/auth');
const logger = require('../../shared/utils/logger');

// Brute-force / abuse rate limiter for setup completion (max 10 attempts per 15 min per IP)
const setupRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    return res.status(429).json({
      success: false,
      error: 'Too many setup attempts from this IP. Please wait 15 minutes before retrying.'
    });
  }
});

// Render Zero-Config /setup Wizard Page
router.get('/setup', async (req, res) => {
  if (await isSetupComplete()) {
    return res.status(403).render('error', {
      status: 403,
      message: 'First-time setup has already been completed and is permanently locked.',
      user: req.session?.user || null
    });
  }

  return res.render('setup', {
    error: req.query.error ? String(req.query.error) : null,
    defaultSqlitePath: setupState.getDefaultSqlitePath()
  });
});

// Status check (only accessible while setup is pending; locked after completion)
router.get('/api/setup/status', async (req, res) => {
  const completed = await isSetupComplete();
  return res.json({
    setupCompleted: completed,
    driver: db.getDriver()
  });
});

// Test External or Local SQLite Database Connection
router.post('/api/setup/test-db', async (req, res) => {
  if (await isSetupComplete()) {
    return res.status(403).json({
      success: false,
      error: 'Setup is already completed and locked.'
    });
  }

  try {
    const {
      driver = 'sqlite',
      connectionMode = 'uri',
      connectionUri = '',
      host = '',
      port = '',
      database = '',
      user = '',
      dbPassword = '',
      password = ''
    } = req.body || {};

    const result = await db.testConnection({
      driver,
      connectionMode,
      connectionUri,
      host,
      port,
      database,
      user,
      password: dbPassword || password
    });

    if (result.ok) {
      return res.json({
        success: true,
        driver: result.driver,
        message: result.message || 'Connected successfully'
      });
    }

    return res.status(400).json({
      success: false,
      error: result.error || 'Connection failed'
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: err.message || 'Unexpected database connection error'
    });
  }
});

// Complete First-Time Setup (Create Admin Account, Initialize Tables, Lock /setup, Auto-Sign In)
router.post('/api/setup/complete', setupRateLimiter, async (req, res) => {
  if (await isSetupComplete()) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden: Setup has already been completed and cannot be re-executed.'
    });
  }

  try {
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const confirmPassword = String(body.confirmPassword || '');
    const panelName = String(body.panelName || 'OmniBots').trim() || 'OmniBots';

    // 1. Validate Admin Credentials
    if (!username || username.length < 3) {
      return res.status(400).json({ success: false, error: 'Admin username must be at least 3 characters long.' });
    }
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
      return res.status(400).json({ success: false, error: 'Username may only contain letters, numbers, and underscores.' });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ success: false, error: 'Admin password must be at least 8 characters long.' });
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Password exceeds maximum allowable limit of 72 bytes.' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ success: false, error: 'Passwords do not match.' });
    }

    // 2. Database Configuration (Local SQLite vs External MySQL / PostgreSQL)
    const dbChoice = body.dbChoice === 'external' ? 'external' : 'sqlite';
    const effectiveDriver = dbChoice === 'sqlite' ? 'sqlite' : String(body.driver || 'mysql').toLowerCase();

    let databaseUrl = '';
    if (dbChoice === 'external') {
      const extPassword = body.dbPassword !== undefined ? body.dbPassword : '';
      const testRes = await db.testConnection({
        driver: effectiveDriver,
        connectionMode: body.connectionMode || 'uri',
        connectionUri: body.connectionUri || '',
        host: body.host || '',
        port: body.port || '',
        database: body.database || '',
        user: body.user || '',
        password: extPassword
      });

      if (!testRes.ok) {
        return res.status(400).json({
          success: false,
          error: `Database connection failed: ${testRes.error}`
        });
      }

      databaseUrl = setupState.buildDatabaseUrl({
        driver: effectiveDriver,
        connectionMode: body.connectionMode || 'uri',
        connectionUri: body.connectionUri || '',
        host: body.host || '',
        port: body.port || '',
        database: body.database || '',
        user: body.user || '',
        password: extPassword
      });

      // Reconfigure active DB connection and create all SQL tables cleanly
      await db.reconfigureAndInit(databaseUrl);
    } else {
      databaseUrl = `sqlite:${setupState.getDefaultSqlitePath()}`;
      await db.reconfigureAndInit(databaseUrl);
    }

    // 3. Hash Password (bcrypt cost factor 12) & Insert into admin_users
    const passwordHash = await bcrypt.hash(password, 12);
    await db.admin.createAdmin(username, passwordHash, panelName);

    // 4. Mark setupCompleted = true in /data/setup.json
    setupState.markSetupCompleted({
      username,
      panelName,
      databaseUrl,
      driver: effectiveDriver
    });

    logger.success(`First-time setup completed by "${username}" (driver=${db.getDriver()}, panel="${panelName}").`, 'SETUP');

    // 5. Auto-sign newly created admin into an authenticated session
    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regeneration warning after setup', err, 'SETUP');
        return res.json({
          success: true,
          redirectUrl: '/login?notice=' + encodeURIComponent('Setup completed. Please sign in.')
        });
      }

      req.session.isAdmin = true;
      req.session.username = username.toLowerCase();
      req.session.user = {
        id: 'master_admin',
        username: username.toLowerCase(),
        global_name: username
      };

      req.session.save(() => {
        return res.json({
          success: true,
          message: 'Setup completed successfully.',
          redirectUrl: '/dashboard/bots?welcome=1'
        });
      });
    });
  } catch (err) {
    logger.error('Failed completing first-time setup', err, 'SETUP');
    return res.status(500).json({
      success: false,
      error: err.message || 'Internal error completing setup.'
    });
  }
});

// Fallback standard form submission for non-JS POST /setup
router.post('/setup', setupRateLimiter, (req, res, next) => {
  req.url = '/api/setup/complete';
  next();
});

module.exports = router;
