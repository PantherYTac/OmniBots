/**
 * Hostinger Web App Node.js Entrypoint
 * Express.js Server + EJS View Engine + Master Admin Access Control
 *
 * Calls app.listen() synchronously and unconditionally at module load (< 1s)
 * so Hostinger Node.js / LiteSpeed always detects the bound port immediately.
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
const logger = require('../shared/utils/logger');

// Global Process Crash-Guards: Prevent unhandled Discord API / Gateway errors from crashing web app
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection safely trapped:', reason, 'CRASH_GUARD');
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception safely trapped:', err, 'CRASH_GUARD');
});

// Express App Initialization
const app = express();

// Trust reverse proxy for Hostinger, Nginx, Cloudflare, LiteSpeed & all SSL proxies
app.set('trust proxy', 1);

// Immediate Lightweight Healthchecks (Zero Middleware / Zero Session / Zero Database / Zero Discord API call)
app.head('/ping', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).end();
});

app.get('/ping', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'ok',
    service: 'omnibots',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

let getDbHealthSnapshot = () => ({
  driver: 'initializing',
  ready: false,
  unavailable: false,
  error: null
});

app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    db: getDbHealthSnapshot()
  });
});

// Bind HTTP Server IMMEDIATELY and UNCONDITIONALLY (no require.main guard, no async await before listen)
const parsedPort = parseInt(process.env.PORT, 10);
const PORT = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;
const HOST = '0.0.0.0'; // Essential for Hostinger reverse proxy routing

const server = app.listen(PORT, HOST, () => {
  logger.success(`OmniBots Web Dashboard online and listening on ${HOST}:${PORT}`, 'HOSTINGER_DASHBOARD');
  logger.info(`Master Admin Login Gate active at http://${HOST}:${PORT}/login`, 'HOSTINGER_DASHBOARD');
  logger.info('Hostinger Entrypoint: dashboard/server.js bound immediately', 'HOSTINGER_DASHBOARD');
});

server.on('error', (err) => {
  logger.error('Dashboard HTTP server error:', err, 'HOSTINGER_DASHBOARD');
});

// Load remaining dependencies & attach middleware/routes synchronously right after listen()
const { db, setupState, instanceSettings } = require('../shared');
getDbHealthSnapshot = () => {
  try {
    if (typeof db.getHealthInfo === 'function') return db.getHealthInfo();
    return {
      driver: db.getDriver(),
      ready: !db.isUnavailable(),
      unavailable: db.isUnavailable(),
      error: db.getLastError() ? { code: 'DB_UNAVAILABLE', message: db.getLastError() } : null
    };
  } catch (err) {
    return { driver: 'unknown', ready: false, unavailable: true, error: { code: 'HEALTH_ERR', message: err.message } };
  }
};
const config = require('../shared/config');
const { initAdminCredentials, setupGuardMiddleware } = require('./middleware/auth');
const { withTimeout } = require('./middleware/asyncHandler');
const DatabaseSessionStore = require('./middleware/sessionStore');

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
  const premCfg = config.getPremiumConfig();
  res.locals.premiumConfig = premCfg;
  res.locals.isPremiumEdition = Boolean(premCfg.isActive);
  res.locals.aimSetuUrl = 'https://bot.aimsetu.com';
  res.locals.fleetBots = [];
  res.locals.fleetGuilds = [];
  res.locals.selectedBotId = 'primary';
  res.locals.selectedBot = null;
  res.locals.fallbackGuildId = '';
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
    httpOnly: true, // Mitigate XSS cookie theft
    sameSite: 'lax', // Mitigate CSRF
    secure: process.env.NODE_ENV === 'production' ? 'auto' : false, // Adapts cleanly over Hostinger HTTPS proxy & local HTTP
    maxAge: 1000 * 60 * 60 * 24 * 7 // 7 days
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
  const premCfg = config.getPremiumConfig();
  res.locals.premiumConfig = premCfg;
  res.locals.isPremiumEdition = Boolean(premCfg.isActive);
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
      const [bots, guilds] = await Promise.all([
        withTimeout(botManager.listBots().catch(() => []), 2000, []),
        withTimeout(getBotGuilds().catch(() => []), 2000, [])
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

// Async background bootstrap (runs strictly AFTER app.listen() so HTTP never stalls)
let bootstrapStarted = false;
async function runBackgroundBootstrap(options = {}) {
  if (bootstrapStarted) return;
  bootstrapStarted = true;

  const shouldRunBotWorker =
    !options.skipBotInit &&
    process.env.RUN_BOT_WORKER !== 'false' &&
    (process.env.APP_MODE || '').toLowerCase() !== 'dashboard';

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
}

setImmediate(() => {
  runBackgroundBootstrap();
});

// Kept for backward compatibility with orchestrators (does not re-bind port)
function startDashboard(options = {}) {
  if (!bootstrapStarted) {
    setImmediate(() => {
      runBackgroundBootstrap(options);
    });
  }
  return server;
}

module.exports = { app, server, startDashboard, runBackgroundBootstrap };
