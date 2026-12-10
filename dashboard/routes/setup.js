/**
 * First-Time Setup Wizard Routes (/setup, /api/setup/validate-token, /api/setup/test-db, /api/setup/complete)
 * Locked permanently by setupGuardMiddleware once setupCompleted === true.
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const { REST, Routes } = require('discord.js');
const { db, setupState, instanceSettings } = require('../../shared');
const { encrypt } = require('../../shared/config');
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
    defaultSqlitePath: setupState.getDefaultSqlitePath(),
    themeConfig: instanceSettings.getThemeViewContext()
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

// Validate Discord Bot Token live before saving
router.post('/api/setup/validate-token', async (req, res) => {
  if (await isSetupComplete()) {
    return res.status(403).json({
      success: false,
      error: 'Setup is already completed and locked.'
    });
  }

  try {
    const token = String(req.body?.token || '').trim();
    if (!token) {
      return res.status(400).json({ success: false, error: 'Please enter a Discord bot token to validate.' });
    }

    const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(token);
    const selfUser = await rest.get(Routes.user(), { signal: AbortSignal.timeout(8000) });
    const avatarUrl = selfUser.avatar
      ? `https://cdn.discordapp.com/avatars/${selfUser.id}/${selfUser.avatar}.png?size=128`
      : 'https://cdn.discordapp.com/embed/avatars/0.png';

    return res.json({
      success: true,
      bot: {
        id: selfUser.id,
        username: selfUser.username,
        tag: selfUser.discriminator && selfUser.discriminator !== '0'
          ? `${selfUser.username}#${selfUser.discriminator}`
          : selfUser.username,
        avatar: avatarUrl
      }
    });
  } catch (err) {
    return res.status(400).json({
      success: false,
      error: err.message || 'Discord rejected this bot token.'
    });
  }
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

// Complete First-Time Setup (Credentials + DB + Theme + Admin Account)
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
    const botDisplayName = String(body.botDisplayName || body.panelName || 'OmniBots').trim() || 'OmniBots';
    const panelName = String(body.panelName || botDisplayName || 'OmniBots').trim() || 'OmniBots';

    // Step 1 optional Discord credentials
    const botToken = String(body.botToken || '').trim();
    let clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();

    // Step 3 Appearance settings
    const themeMode = ['dark', 'light', 'system'].includes(body.themeMode) ? body.themeMode : 'dark';
    const accentColor = instanceSettings.normalizeHexColor(body.accentColor || '#6366F1');
    const accentPreset = String(body.accentPreset || 'indigo').toLowerCase();

    // Validate Admin Credentials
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

    // Optional live validation when botToken was supplied
    let validatedSelf = null;
    if (botToken) {
      try {
        const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(botToken);
        validatedSelf = await rest.get(Routes.user(), { signal: AbortSignal.timeout(8000) });
        if (!clientId && validatedSelf?.id) {
          clientId = validatedSelf.id;
        }
      } catch (tokErr) {
        return res.status(400).json({
          success: false,
          error: `Discord bot token validation failed: ${tokErr.message}`
        });
      }
    }

    // Configure & Initialize Storage Engine
    const dbChoice = body.dbChoice === 'external' ? 'external' : 'sqlite';
    const effectiveDriver = dbChoice === 'sqlite' ? 'sqlite' : String(body.driver || 'mysql').toLowerCase();

    let databaseUrl = '';
    if (dbChoice === 'external') {
      const extPassword = body.dbPassword !== undefined ? body.dbPassword : '';
      const testRes = await db.testConnection({
        driver: effectiveDriver,
        connectionMode: body.connectionMode || 'fields',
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
        connectionMode: body.connectionMode || 'fields',
        connectionUri: body.connectionUri || '',
        host: body.host || '',
        port: body.port || '',
        database: body.database || '',
        user: body.user || '',
        password: extPassword
      });

      await db.reconfigureAndInit(databaseUrl);
    } else {
      databaseUrl = `sqlite:${setupState.getDefaultSqlitePath()}`;
      await db.reconfigureAndInit(databaseUrl);
    }

    // Hash Admin Password & Insert into admin_users
    const passwordHash = await bcrypt.hash(password, 12);
    await db.admin.createAdmin(username, passwordHash, panelName);

    // Save OAuth2 credentials if supplied
    if (clientId || clientSecret) {
      await db.oauthConfig.set({
        clientId,
        clientSecret,
        redirectUri: '',
        botId: validatedSelf?.id || ''
      });
    }

    // Register Bot if token was provided & validated
    let primaryBotId = '';
    if (botToken && validatedSelf) {
      primaryBotId = `bot_${validatedSelf.id}`;
      await db.managedBots.save(primaryBotId, {
        id: primaryBotId,
        clientId: validatedSelf.id,
        name: botDisplayName || validatedSelf.username,
        tag: validatedSelf.discriminator && validatedSelf.discriminator !== '0'
          ? `${validatedSelf.username}#${validatedSelf.discriminator}`
          : validatedSelf.username,
        avatar: validatedSelf.avatar
          ? `https://cdn.discordapp.com/avatars/${validatedSelf.id}/${validatedSelf.avatar}.png`
          : null,
        tokenEncrypted: encrypt(botToken),
        status: 'starting',
        enabled: true,
        createdAt: Date.now()
      });

      // Boot Discord gateway non-blocking
      const { botManager } = require('../../bot/BotManager');
      botManager.startBotFromToken(primaryBotId, botToken, botDisplayName || validatedSelf.username).catch(() => {});
    }

    // Persist instance configuration (config/instance.json + .env + DB mirror)
    const savedInst = instanceSettings.saveInstanceSettings({
      branding: {
        botDisplayName,
        dashboardTitle: panelName,
        logoUrl: validatedSelf?.avatar
          ? `https://cdn.discordapp.com/avatars/${validatedSelf.id}/${validatedSelf.avatar}.png?size=128`
          : ''
      },
      theme: {
        mode: themeMode,
        accentPreset,
        accentColor
      },
      discord: {
        clientId,
        clientSecret: clientSecret || undefined,
        primaryBotId
      }
    });

    await db.instanceConfig.set(savedInst).catch(() => {});

    instanceSettings.updateDotEnv({
      ...(botToken ? { DISCORD_TOKEN: botToken } : {}),
      ...(clientId ? { CLIENT_ID: clientId } : {}),
      ...(clientSecret ? { CLIENT_SECRET: clientSecret } : {})
    });

    // Lock /setup
    setupState.markSetupCompleted({
      username,
      panelName,
      databaseUrl,
      driver: effectiveDriver
    });

    logger.success(`First-time setup completed by "${username}" (driver=${db.getDriver()}, theme=${themeMode}/${accentColor}).`, 'SETUP');

    // Auto-sign newly created admin into session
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

// Fallback standard form submission
router.post('/setup', setupRateLimiter, (req, res, next) => {
  req.url = '/api/setup/complete';
  next();
});

module.exports = router;
