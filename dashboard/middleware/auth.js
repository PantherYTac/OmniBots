/**
 * Master Admin Authentication & Access Control Middleware
 * Locks down all dashboard routes and API endpoints behind pre-planted .env credentials
 */

const logger = require('../../shared/utils/logger');
const { db, setupState } = require('../../shared');
const { hashPasswordSync, verifyPassword, validatePasswordInput } = require('../../shared/utils/password');
const { isBotInGuild } = require('./botClient');

let cachedAdminHash = null;
let configuredAdminUser = 'admin';
// Sticky positive cache: once setup is confirmed complete, transient DB blips never flip it back to false
let setupCompleteCache = null;

function markSetupCompleteInMemory(completed = true) {
  setupCompleteCache = Boolean(completed);
}

function resetSetupCompleteCache() {
  setupCompleteCache = null;
}

/**
 * Initialize and pre-hash admin credentials from .env at startup,
 * and auto-complete setup in /data/setup.json if explicit ENV admin credentials exist.
 */
async function initAdminCredentials() {
  configuredAdminUser = (process.env.ADMIN_USERNAME || 'admin').trim();

  const envHash = (process.env.ADMIN_PASSWORD_HASH || '').trim();
  const envPlaintext = process.env.ADMIN_PASSWORD;
  const hasExplicitPlain = Boolean(envPlaintext && envPlaintext !== 'change_this_master_password_immediately');

  if (envHash) {
    cachedAdminHash = envHash;
    logger.success(`Master Admin authentication initialized for user "${configuredAdminUser}" using pre-planted bcrypt hash.`, 'SECURITY');
  } else if (hasExplicitPlain) {
    logger.warn('ADMIN_PASSWORD_HASH not found. Auto-hashing fallback ADMIN_PASSWORD with bcrypt (SALT_ROUNDS = 12)...', 'SECURITY');
    cachedAdminHash = hashPasswordSync(envPlaintext);
  }

  // ENV Override auto-bootstrap into admin_users & /data/setup.json
  if (setupState.hasEnvAdminOverride()) {
    try {
      const dbHasAdmin = await db.admin.hasAdmin({ includeEnv: false });
      if (!dbHasAdmin && cachedAdminHash) {
        await db.admin.createAdmin(configuredAdminUser, cachedAdminHash, setupState.getPanelName());
      }
      if (!setupState.readSetupFile()?.setupCompleted) {
        setupState.markSetupCompleted({
          username: configuredAdminUser,
          panelName: setupState.getPanelName(),
          databaseUrl: (process.env.DATABASE_URL || '').trim(),
          driver: db.getDriver() === 'local' ? 'sqlite' : db.getDriver()
        });
        logger.success(`Auto-completed setup via ENV override for "${configuredAdminUser}".`, 'SETUP');
      }
      markSetupCompleteInMemory(true);
    } catch (err) {
      logger.warn(`Non-fatal ENV setup auto-bootstrap warning: ${err.message}`, 'SETUP');
    }
  } else {
    try {
      if (setupState.isSetupCompletedSync() || await db.admin.hasAdmin({ includeEnv: true })) {
        markSetupCompleteInMemory(true);
      }
    } catch (err) {
      logger.warn(`Non-fatal setup-state check warning during startup: ${err.message}`, 'SETUP');
    }
  }
}

/**
 * Single unified source of truth for setup completion across middleware and /setup routes.
 * Caches true in memory after first confirmed success so transient DB blips never cause lockouts or loops.
 */
async function isSetupComplete() {
  if (setupCompleteCache === true) return true;
  if (setupState.isSetupCompletedSync()) {
    setupCompleteCache = true;
    return true;
  }
  try {
    const hasAdmin = await db.admin.hasAdmin({ includeEnv: true });
    if (hasAdmin) {
      setupCompleteCache = true;
      return true;
    }
    return false;
  } catch (err) {
    logger.warn(`Setup completion DB check failed (leaving bots online): ${err.message}`, 'SETUP');
    return setupCompleteCache === true;
  }
}

/**
 * Global Bootstrap & Route Guard Middleware
 * - While isSetupComplete() === false: redirects browser requests to /setup (never plain text).
 * - Once isSetupComplete() === true: never redirects to /setup; GET /setup redirects cleanly to /login or /dashboard.
 */
async function setupGuardMiddleware(req, res, next) {
  const p = req.path || '/';

  // Always allow lightweight healthchecks and static assets
  if (
    p === '/health' ||
    p === '/ping' ||
    p === '/favicon.svg' ||
    p === '/favicon.ico' ||
    p.startsWith('/css/') ||
    p.startsWith('/js/') ||
    p.startsWith('/images/')
  ) {
    return next();
  }

  const completed = await isSetupComplete();
  const isSetupRoute = p === '/setup' || p.startsWith('/api/setup/');

  if (!completed) {
    if (isSetupRoute) return next();
    return res.redirect('/setup');
  }

  // Once setup is complete, redirect GET /setup cleanly to /dashboard or /login
  if (isSetupRoute) {
    if (p.startsWith('/api/setup/status')) {
      return next();
    }
    if (p.startsWith('/api/')) {
      return res.status(403).json({
        success: false,
        error: 'Setup has already been completed.',
        redirectUrl: req.session && req.session.isAdmin === true ? '/dashboard' : '/login'
      });
    }
    return res.redirect(req.session && req.session.isAdmin === true ? '/dashboard' : '/login');
  }

  return next();
}

/**
 * Authenticate Master Admin Credentials with structured diagnostic reason
 * Never logs plaintext passwords or hashes. Never confuses DB errors with invalid credentials.
 * Returns: { ok: true, username, source } | { ok: false, reason, error? }
 */
async function authenticateAdmin(username, password) {
  const cleanUsername = typeof username === 'string' ? username.trim() : '';
  if (!cleanUsername || typeof password !== 'string' || password.length === 0) {
    return { ok: false, reason: 'EMPTY_CREDENTIALS' };
  }

  const pwCheck = validatePasswordInput(password);
  if (!pwCheck.ok) {
    logger.warn(`Rejected login attempt: Password exceeds 72 bytes (${pwCheck.byteLength} bytes).`, 'SECURITY');
    return { ok: false, reason: 'PASSWORD_TOO_LONG' };
  }

  // 1. Check Database Admin Account (exact same DB & admin_users table as /setup and isSetupComplete())
  let dbRecord = null;
  let dbErr = null;
  try {
    dbRecord = await db.admin.getAdmin(cleanUsername);
  } catch (err) {
    dbErr = err;
    logger.error('Admin lookup failed due to database error', err, 'SECURITY');
  }

  if (dbRecord && dbRecord.passwordHash) {
    const matched = await verifyPassword(password, dbRecord.passwordHash);
    if (matched) {
      return { ok: true, username: String(dbRecord.username || cleanUsername).toLowerCase(), source: 'db' };
    }
    return { ok: false, reason: 'PASSWORD_MISMATCH' };
  }

  // If the configured DB errored/was unavailable and no record was found, report DB_ERROR (never falsely say wrong password!)
  if (dbErr) {
    return { ok: false, reason: 'DB_ERROR', error: dbErr.message || 'Database unavailable' };
  }

  // 2. Fallback to explicit ENV credentials (if configured)
  const envUser = (configuredAdminUser || process.env.ADMIN_USERNAME || 'admin').trim();
  if (cleanUsername.toLowerCase() === envUser.toLowerCase()) {
    if (!cachedAdminHash) {
      await initAdminCredentials();
    }
    if (cachedAdminHash) {
      const matched = await verifyPassword(password, cachedAdminHash);
      if (matched) {
        return { ok: true, username: envUser.toLowerCase(), source: 'env' };
      }
      return { ok: false, reason: 'PASSWORD_MISMATCH' };
    }
  }

  return { ok: false, reason: 'USER_NOT_FOUND' };
}

/**
 * Boolean wrapper kept for backward compatibility
 */
async function verifyAdminCredentials(username, password) {
  const result = await authenticateAdmin(username, password);
  return Boolean(result.ok);
}

/**
 * Global Route Protection Middleware: requireAdminAuth
 * Protects every dashboard page and API endpoint.
 * Redirects to /setup if no admin exists yet (Zero-Env First-Run Wizard).
 * Unauthenticated users are redirected to /login (or return 401 JSON for /api/*).
 */
async function requireAdminAuth(req, res, next) {
  const completed = await isSetupComplete();

  // If setup is genuinely incomplete, redirect browser requests to /setup (never raw text)
  if (!completed) {
    if (req.path === '/setup' || req.originalUrl.startsWith('/setup')) {
      return next();
    }
    if (req.originalUrl.startsWith('/api/') || req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(401).json({
        success: false,
        setupRequired: true,
        redirectUrl: '/setup'
      });
    }
    return res.redirect('/setup');
  }

  // Once complete, redirect direct /setup visits cleanly to /dashboard or /login
  if (req.path === '/setup' || req.originalUrl === '/setup') {
    return res.redirect(req.session && req.session.isAdmin === true ? '/dashboard' : '/login');
  }

  if (req.session && req.session.isAdmin === true) {
    return next();
  }

  // API calls return 401 Unauthorized JSON
  if (req.originalUrl.startsWith('/api/') || req.xhr || req.headers.accept?.includes('application/json')) {
    return res.status(401).json({
      success: false,
      error: '401 Unauthorized: Master Admin Authentication Required'
    });
  }

  // Web pages: Save target URL and redirect to login gate
  req.session.returnTo = req.originalUrl !== '/logout' ? req.originalUrl : '/dashboard';
  return res.redirect('/login');
}

/**
 * Guild Permission Middleware
 * Once authenticated with master admin credentials, allows managing server modules smoothly.
 */
async function canManageGuild(req, res, next) {
  const guildId = req.params.guildId;
  if (!guildId) return res.redirect('/dashboard');

  const { getGuildDetails, isBotInGuild } = require('./botClient');
  const details = await getGuildDetails(guildId).catch(() => null);

  req.guild = details || { id: guildId, name: `Server (${guildId})` };
  next();
}

module.exports = {
  initAdminCredentials,
  isSetupComplete,
  markSetupCompleteInMemory,
  resetSetupCompleteCache,
  setupGuardMiddleware,
  authenticateAdmin,
  verifyAdminCredentials,
  requireAdminAuth,
  canManageGuild
};
