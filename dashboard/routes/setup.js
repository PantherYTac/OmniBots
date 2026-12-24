/**
 * First-Time Setup Wizard Routes (/setup, /api/setup/validate-token, /api/setup/test-db, /api/setup/complete)
 * Locked permanently by setupGuardMiddleware once setupCompleted === true.
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { REST, Routes } = require('discord.js');
const { db, setupState, instanceSettings } = require('../../shared');
const { encrypt } = require('../../shared/config');
const { hashPassword } = require('../../shared/utils/password');
const { isSetupComplete, markSetupCompleteInMemory } = require('../middleware/auth');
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

// Render Zero-Config /setup Wizard Page (redirects cleanly if setup is already complete)
router.get('/setup', async (req, res) => {
  if (await isSetupComplete()) {
    return res.redirect(req.session && req.session.isAdmin === true ? '/dashboard' : '/login');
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

// Test External or Local SQLite Database Connection + Run Migrations & Inspect Restorable State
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
      sqlitePath = '',
      connectionMode = 'uri',
      connectionUri = '',
      host = '',
      port = '',
      database = '',
      user = '',
      dbPassword = '',
      password = '',
      ssl = false,
      dbSsl = false
    } = req.body || {};

    const sslEnabled = Boolean(ssl === true || ssl === 'true' || dbSsl === true || dbSsl === 'true');
    const result = typeof db.inspectConnection === 'function'
      ? await db.inspectConnection({
          driver,
          sqlitePath,
          connectionMode,
          connectionUri,
          host,
          port,
          database,
          user,
          password: dbPassword || password,
          ssl: sslEnabled
        })
      : await db.testConnection({
          driver,
          sqlitePath,
          connectionMode,
          connectionUri,
          host,
          port,
          database,
          user,
          password: dbPassword || password,
          ssl: sslEnabled
        });

    if (result.ok) {
      return res.json({
        success: true,
        driver: result.driver,
        message: result.message || 'Connected successfully',
        restored: result.restored || { found: false }
      });
    }

    return res.status(400).json({
      success: false,
      errorCode: result.errorCode || null,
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
    const useRestoredAdmin = body.useRestoredAdmin === true || body.useRestoredAdmin === 'true';
    const botDisplayName = String(body.botDisplayName || body.panelName || 'OmniBots').trim() || 'OmniBots';
    const panelName = String(body.panelName || botDisplayName || 'OmniBots').trim() || 'OmniBots';
    const rawLogoUrl = String(body.logoUrl || '').trim();
    const logoUrl = (/^(https?:\/\/|\/)/i.test(rawLogoUrl)) ? rawLogoUrl : '';

    // Step 4 optional Discord credentials
    const botToken = String(body.botToken || '').trim();
    let clientId = String(body.clientId || '').trim();
    const clientSecret = String(body.clientSecret || '').trim();
    const callbackUrl = String(body.callbackUrl || '').trim();

    // Step 1/2 Identity & Appearance settings
    const themeMode = ['dark', 'light', 'system'].includes(body.themeMode) ? body.themeMode : 'dark';
    const surfaceDensity = ['comfortable', 'compact'].includes(body.density) ? body.density : 'comfortable';
    const accentColor = instanceSettings.normalizeHexColor(body.accentColor || '#6366F1');
    const accentPreset = String(body.accentPreset || 'indigo').toLowerCase();

    // Pre-validate admin credentials unless explicitly reusing a restored DB admin
    if (!useRestoredAdmin) {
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

    // Step 3: Configure & Initialize Storage Engine
    const dbChoice = body.dbChoice === 'external' ? 'external' : 'sqlite';
    const effectiveDriver = dbChoice === 'sqlite' ? 'sqlite' : String(body.driver || 'mysql').toLowerCase();
    const sslEnabled = dbChoice === 'external' && Boolean(body.ssl === true || body.ssl === 'true' || body.dbSsl === true || body.dbSsl === 'true');
    const customSqlitePath = String(body.sqlitePath || '').trim() || setupState.getDefaultSqlitePath();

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
        password: extPassword,
        ssl: sslEnabled
      });

      if (!testRes.ok) {
        return res.status(400).json({
          success: false,
          errorCode: testRes.errorCode || null,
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
        password: extPassword,
        ssl: sslEnabled
      });

      await db.reconfigureAndInit(databaseUrl);
    } else {
      databaseUrl = `sqlite:${customSqlitePath}`;
      await db.reconfigureAndInit(databaseUrl);
    }

    // Inspect any existing restored config from connected DB
    const existingInst = await db.instanceConfig.get().catch(() => null);
    const existingOAuth = await db.oauthConfig.get().catch(() => ({}));
    const existingBots = await db.managedBots.list().catch(() => []);
    const hasExistingAdmin = await db.admin.hasAdmin({ includeEnv: false }).catch(() => false);

    let activeUsername = username;
    if (useRestoredAdmin && !password) {
      if (!hasExistingAdmin) {
        return res.status(400).json({
          success: false,
          error: 'No existing administrator account was found in the connected database. Please enter an Admin Username & Password.'
        });
      }
      activeUsername = username || 'admin';
    } else {
      // Hash Admin Password via shared hashing utility & Insert into admin_users
      const passwordHash = await hashPassword(password);
      await db.admin.createAdmin(username, passwordHash, panelName);
      activeUsername = username;
    }

    // Merge / Save OAuth2 credentials (preserving existing DB secret/redirectUri unless explicitly updated)
    const effectiveClientId = clientId || existingOAuth?.clientId || existingInst?.discord?.clientId || '';
    const effectiveCallbackUrl = callbackUrl || existingOAuth?.redirectUri || existingInst?.discord?.callbackUrl || '';
    if (effectiveClientId || clientSecret || effectiveCallbackUrl) {
      await db.oauthConfig.set({
        clientId: effectiveClientId,
        clientSecret: clientSecret || undefined,
        redirectUri: effectiveCallbackUrl,
        botId: validatedSelf?.id || existingOAuth?.botId || ''
      });
    }

    // Register new Bot if token supplied, OR restore existing bots from DB
    let primaryBotId = existingInst?.discord?.primaryBotId || existingBots[0]?.id || '';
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

      const { botManager } = require('../../bot/BotManager');
      botManager.startBotFromToken(primaryBotId, botToken, botDisplayName || validatedSelf.username).catch(() => {});
    } else if (existingBots.length > 0) {
      // Automatically boot restored bots saved in the attached database
      const { botManager } = require('../../bot/BotManager');
      botManager.init().catch(() => {});
    }

    const effectiveLogoUrl = logoUrl || existingInst?.branding?.logoUrl || (validatedSelf?.avatar
      ? `https://cdn.discordapp.com/avatars/${validatedSelf.id}/${validatedSelf.avatar}.png?size=128`
      : '');

    // Persist instance configuration (config/instance.json + .env + DB mirror)
    const savedInst = instanceSettings.saveInstanceSettings({
      branding: {
        botDisplayName,
        dashboardTitle: panelName,
        logoUrl: effectiveLogoUrl
      },
      theme: {
        mode: themeMode,
        density: surfaceDensity,
        accentPreset,
        accentColor
      },
      discord: {
        clientId: effectiveClientId,
        clientSecret: clientSecret || undefined,
        callbackUrl: effectiveCallbackUrl,
        primaryBotId
      }
    });

    await db.instanceConfig.set(savedInst).catch(() => {});

    instanceSettings.updateDotEnv({
      ...(botToken ? { DISCORD_TOKEN: botToken } : {}),
      ...(effectiveClientId ? { CLIENT_ID: effectiveClientId } : {}),
      ...(clientSecret ? { CLIENT_SECRET: clientSecret } : {}),
      ...(effectiveCallbackUrl ? { CALLBACK_URL: effectiveCallbackUrl } : {})
    });

    // Persist completed state & immediately flip in-memory cache (no manual restart required)
    setupState.markSetupCompleted({
      username: activeUsername,
      panelName,
      databaseUrl,
      driver: effectiveDriver,
      sqlitePath: dbChoice === 'sqlite' ? customSqlitePath : '',
      ssl: sslEnabled
    });
    markSetupCompleteInMemory(true);

    logger.success(`First-time setup completed by "${activeUsername}" (driver=${db.getDriver()}, theme=${themeMode}/${surfaceDensity}/${accentColor}).`, 'SETUP');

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
      req.session.username = activeUsername.toLowerCase();
      req.session.user = {
        id: 'master_admin',
        username: activeUsername.toLowerCase(),
        global_name: activeUsername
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
