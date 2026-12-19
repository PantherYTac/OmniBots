/**
 * Hostinger Web App Node.js Entrypoint
 * Express.js Server + EJS View Engine + Master Admin Access Control
 */

require('dotenv').config();

// Global BigInt JSON serialization polyfill
// Prevents "Do not know how to serialize a BigInt" on Discord bitfields, intents, and permissions
if (typeof BigInt !== 'undefined' && !BigInt.prototype.toJSON) {
  BigInt.prototype.toJSON = function () {
    return this.toString();
  };
}

const path = require('path');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const cors = require('cors');

const { db, setupState, instanceSettings } = require('../shared');
const config = require('../shared/config');
const logger = require('../shared/utils/logger');
const { initAdminCredentials, setupGuardMiddleware } = require('./middleware/auth');
const { withTimeout } = require('./middleware/asyncHandler');
const DatabaseSessionStore = require('./middleware/sessionStore');

// Express App Initialization
const app = express();

// Trust reverse proxy for Hostinger, Nginx, Cloudflare, LiteSpeed & all SSL proxies
app.set('trust proxy', 1);

// Immediate Lightweight Healthcheck (Zero Middleware / Zero Session / Zero Database / Zero Discord API call)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime()
  });
});

// Synchronous Base Locals (ensures error/504 views always have theme tokens even if session/DB stalls)
app.use((req, res, next) => {
  const inst = instanceSettings.getInstanceSettings();
  res.locals.user = null;
  res.locals.isAdmin = false;
  res.locals.currentPath = req.path;
  res.locals.panelName = inst.branding.dashboardTitle || setupState.getPanelName();
  res.locals.botDisplayName = inst.branding.botDisplayName || 'OmniBots';
  res.locals.customLogoUrl = inst.branding.logoUrl || '';
  res.locals.themeConfig = instanceSettings.getThemeViewContext();
  res.locals.aimSetuUrl = 'https://bot.aimsetu.com';
  res.locals.fleetBots = [];
  res.locals.fleetGuilds = [];
  res.locals.selectedBotId = 'primary';
  res.locals.selectedBot = null;
  res.locals.fallbackGuildId = '';
  res.locals.licenseStatus = {
    isPremiumActive: String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true',
    tier: 'free',
    status: 'inactive',
    maskedKey: '',
    hasKey: false,
    expiresAt: 0,
    remainingDays: 0,
    planLabel: 'Free Core',
    showExpiredBanner: false
  };
  next();
});

// Global Request Timeout Middleware (15s cap prevents LiteSpeed/lsnode connection hangs)
app.use((req, res, next) => {
  const timeoutMs = 15000;
  let finished = false;

  const timer = setTimeout(() => {
    if (finished || res.headersSent) return;
    finished = true;
    logger.warn(`Request timed out after ${timeoutMs}ms: ${req.method} ${req.originalUrl}`, 'TIMEOUT_GUARD');
    if (req.path.startsWith('/api/')) {
      return res.status(504).json({
        success: false,
        error: 'Upstream request timed out. Please try again cleanly.'
      });
    }
    try {
      return res.status(504).render('error', {
        status: 504,
        message: 'The request took too long to complete while waiting for an upstream service. Please refresh to continue.',
        user: req.session?.user || null
      });
    } catch {
      return res.status(504).send('<h1>504 Gateway Timeout</h1><p>The request timed out. Please refresh to continue.</p>');
    }
  }, timeoutMs);
  if (timer.unref) timer.unref();

  const cleanup = () => {
    finished = true;
    clearTimeout(timer);
  };
  res.on('finish', cleanup);
  res.on('close', cleanup);
  next();
});

// View Engine Setup (EJS)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Core Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(cors());

// Static Assets
app.use(express.static(path.join(__dirname, 'public')));

// Persistent Database Session Store Setup
// Persists sessions across Hostinger container restarts without memory leaks
const sessionStore = new DatabaseSessionStore();

app.use(session({
  store: sessionStore,
  name: 'omnibots_admin_sid',
  secret: config.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    httpOnly: true, // Mitigate XSS cookie theft
    sameSite: 'lax', // Mitigate CSRF
    secure: 'auto' // Seamlessly adapts to HTTPS proxies and local HTTP without login redirect loops
  }
}));

// Global Template Locals (including Fleet Bots & Guilds, Panel Branding & Dynamic Theme Engine)
app.use(async (req, res, next) => {
  const inst = instanceSettings.getInstanceSettings();
  const themeCtx = instanceSettings.getThemeViewContext();
  res.locals.user = req.session?.user || null;
  res.locals.isAdmin = req.session?.isAdmin === true;
  res.locals.currentPath = req.path;
  res.locals.panelName = inst.branding.dashboardTitle || setupState.getPanelName();
  res.locals.botDisplayName = inst.branding.botDisplayName || 'OmniBots';
  res.locals.customLogoUrl = inst.branding.logoUrl || '';
  res.locals.themeConfig = themeCtx;
  res.locals.aimSetuUrl = 'https://bot.aimsetu.com';
  res.locals.fleetBots = [];
  res.locals.fleetGuilds = [];
  res.locals.selectedBotId = req.query.bot || req.cookies?.omnibots_active_bot || 'primary';
  res.locals.selectedBot = null;
  res.locals.fallbackGuildId = '';

  if (req.path === '/health' || req.path.startsWith('/css/') || req.path.startsWith('/js/') || req.path.startsWith('/images/')) {
    return next();
  }

  try {
    if (req.session?.isAdmin === true) {
      const { botManager } = require('../bot/BotManager');
      const { getBotGuilds } = require('./middleware/botClient');
      const { getLicenseStatusView } = require('../services/licenseManager');
      const [bots, guilds, licStatus] = await Promise.all([
        withTimeout(botManager.listBots().catch(() => []), 2000, []),
        withTimeout(getBotGuilds().catch(() => []), 2000, []),
        withTimeout(getLicenseStatusView().catch(() => res.locals.licenseStatus), 1200, res.locals.licenseStatus)
      ]);
      res.locals.fleetBots = bots;
      res.locals.selectedBot = bots.find(b => b.id === res.locals.selectedBotId) || bots[0] || null;
      if (res.locals.selectedBot) {
        res.locals.selectedBotId = res.locals.selectedBot.id;
      }

      res.locals.fleetGuilds = guilds;
      if (guilds.length > 0) {
        res.locals.fallbackGuildId = guilds[0].id;
      }
      if (licStatus) {
        res.locals.licenseStatus = licStatus;
      }
    }
  } catch {}
  next();
});

// Global Setup Guard Middleware (redirects to /setup until setupCompleted === true; locks /setup after)
app.use(setupGuardMiddleware);

// Mount Routes
app.use('/', require('./routes/setup'));     // /setup, /api/setup/*
app.use('/', require('./routes/auth'));      // /login, /logout, /auth/discord
app.use('/', require('./routes/index'));     // /, /servers, /health, /leaderboard, /transcript, /premium-preview/*
app.use('/dashboard', require('./routes/servers'));
app.use('/dashboard', require('./routes/manage'));
app.use('/api', require('./routes/api'));

// 404 Handler
app.use((req, res) => {
  res.status(404).render('error', {
    status: 404,
    message: 'Page not found. The requested dashboard route does not exist.',
    user: req.session?.user || { username: 'Administrator' }
  });
});

// 500 Global Error Handler
app.use((err, req, res, next) => {
  logger.error('Unhandled Dashboard Server Error', err, 'EXPRESS');
  res.status(500).render('error', {
    status: 500,
    message: 'An unexpected internal error occurred on the dashboard server.',
    user: req.session?.user || { username: 'Administrator' }
  });
});

// Global Process Crash-Guards: Prevent unhandled Discord API / Gateway errors from crashing web app
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Promise Rejection safely trapped:', reason, 'CRASH_GUARD');
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception safely trapped:', err, 'CRASH_GUARD');
});

// Server Starter
async function startDashboard(options = {}) {
  try {
    const PORT = parseInt(process.env.PORT, 10) || 3000;
    const HOST = '0.0.0.0'; // Essential for Hostinger reverse proxy routing
    const shouldRunBotWorker =
      !options.skipBotInit &&
      process.env.RUN_BOT_WORKER !== 'false' &&
      (process.env.APP_MODE || '').toLowerCase() !== 'dashboard';

    // 1. Start Express HTTP Server FIRST so the website is immediately accessible
    const server = app.listen(PORT, HOST, () => {
      logger.success(`OmniBots Web Dashboard online and listening on ${HOST}:${PORT}`, 'HOSTINGER_DASHBOARD');
      logger.info(`Master Admin Login Gate active at http://${HOST}:${PORT}/login`, 'HOSTINGER_DASHBOARD');
      logger.info(`Hostinger Entrypoint: dashboard/server.js ready (worker=${shouldRunBotWorker})`, 'HOSTINGER_DASHBOARD');
    });

    // 2. Initialize Database & Bot Fleet asynchronously in the background
    (async () => {
      try {
        await db.init();
        await initAdminCredentials();
        logger.success('Shared database and Master Admin initialized.', 'STARTUP');
      } catch (dbErr) {
        logger.error('Non-fatal error during database initialization:', dbErr, 'STARTUP');
      }

      if (shouldRunBotWorker) {
        try {
          const { botManager } = require('../bot/BotManager');
          await botManager.init();
          logger.success('BotManager fleet initialization completed.', 'STARTUP');
        } catch (botErr) {
          logger.error('Non-fatal error during BotManager fleet initialization:', botErr, 'STARTUP');
        }
      } else {
        logger.info('Running in Dashboard-Only mode (RUN_BOT_WORKER=false); skipping in-process bot gateway startup.', 'STARTUP');
      }

      // 3. Start License verification & 6-hour expiry warning scheduler asynchronously after boot
      const licDelay = setTimeout(() => {
        try {
          const { runLicenseMaintenanceCycle, startLicenseScheduler } = require('../services/licenseManager');
          runLicenseMaintenanceCycle().catch(() => {});
          startLicenseScheduler();
        } catch (licErr) {
          logger.warn(`License monitor boot warning: ${licErr.message}`, 'STARTUP');
        }
      }, 7000);
      if (typeof licDelay.unref === 'function') licDelay.unref();
    })();

    return server;
  } catch (err) {
    logger.error('Failed to bind Dashboard server port', err, 'HOSTINGER_DASHBOARD');
    throw err;
  }
}

// Auto-start if executed directly (node dashboard/server.js) or loaded by Hostinger LiteSpeed (lsnode)
const isLiteSpeedEntry = Boolean(
  process.env.LSNODE ||
  process.env.PASSENGER_BASE_URI ||
  typeof globalThis.PhusionPassenger !== 'undefined'
);
if (require.main === module || isLiteSpeedEntry) {
  const runDash = process.env.RUN_DASHBOARD !== 'false';
  if (runDash) {
    startDashboard();
  } else {
    const { startBot } = require('../bot/index');
    startBot();
  }
}

module.exports = { app, startDashboard };
