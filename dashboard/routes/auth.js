/**
 * Authentication Routes
 * 1. Dedicated Admin Login Gate (/login) backed by admin_users table + rate limiter (10 attempts / 15 min)
 * 2. Session fixation protected authentication (req.session.regenerate)
 * 3. Secure session destruction (/logout)
 * 4. Optional Discord OAuth2 Linking & Linked Admin Login (/auth/discord, /auth/discord/login)
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { db, setupState } = require('../../shared');
const { authenticateAdmin, requireAdminAuth, isSetupComplete } = require('../middleware/auth');
const logger = require('../../shared/utils/logger');

const DISCORD_API_ENDPOINT = 'https://discord.com/api/v10';

// Brute-force protection: Max 10 failed login attempts per 15 minutes per IP
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: async (req, res) => {
    logger.warn(`Brute-force limit reached on /login from IP ${req.ip}`, 'SECURITY');
    const oauth = await db.oauthConfig.get().catch(() => ({}));
    return res.status(429).render('login', {
      error: 'Too many failed login attempts from this IP. Please wait 15 minutes and try again.',
      notice: null,
      oauthConfigured: Boolean(oauth.isConfigured),
      discordLoginEnabled: Boolean(oauth.isConfigured && oauth.linkedDiscordId)
    });
  }
});

// 1. GET /login
router.get('/login', async (req, res) => {
  if (!(await isSetupComplete())) {
    return res.redirect('/setup');
  }

  if (req.session && req.session.isAdmin === true) {
    return res.redirect('/dashboard');
  }

  const oauth = await db.oauthConfig.get().catch(() => ({}));
  const notice = req.query.notice ? String(req.query.notice) : null;
  const error = req.query.error ? String(req.query.error) : null;

  return res.render('login', {
    error,
    notice,
    oauthConfigured: Boolean(oauth.isConfigured),
    discordLoginEnabled: Boolean(oauth.isConfigured && oauth.linkedDiscordId)
  });
});

// 2. POST /login & POST /api/auth/login — Authenticate against admin_users table
async function handleCredentialLogin(req, res, isJson = false) {
  const oauth = isJson ? {} : await db.oauthConfig.get().catch(() => ({}));
  const respondErr = (status, error, reason = null) => {
    if (isJson) {
      return res.status(status).json({ success: false, error, ...(reason ? { reason } : {}) });
    }
    return res.status(status).render('login', {
      error,
      notice: null,
      oauthConfigured: Boolean(oauth.isConfigured),
      discordLoginEnabled: Boolean(oauth.isConfigured && oauth.linkedDiscordId)
    });
  };

  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    return respondErr(400, 'Both username and password are required.', 'EMPTY_CREDENTIALS');
  }

  if (Buffer.byteLength(password, 'utf8') > 72) {
    return respondErr(400, 'Password exceeds maximum allowable security limit of 72 bytes.', 'PASSWORD_TOO_LONG');
  }

  const authResult = await authenticateAdmin(username, password);
  if (!authResult.ok) {
    logger.warn(
      `Failed login attempt for username "${username}" (reason=${authResult.reason}${authResult.error ? `: ${authResult.error}` : ''}) from IP ${req.ip}`,
      'SECURITY'
    );
    if (authResult.reason === 'DB_ERROR') {
      return respondErr(503, 'Database temporarily unavailable, please retry.', 'DB_ERROR');
    }
    return respondErr(401, 'Invalid username or password.', authResult.reason);
  }

  const canonicalUsername = authResult.username || username.toLowerCase();
  db.admin.updateLastLogin(canonicalUsername).catch(() => {});
  logger.success(`Admin authenticated: "${canonicalUsername}" (source=${authResult.source}) from IP ${req.ip}`, 'SECURITY');

  const returnTo = req.session?.returnTo || '/dashboard';

  req.session.regenerate((err) => {
    if (err) {
      logger.error('Failed to regenerate session ID', err, 'SECURITY');
      return respondErr(500, 'Session initialization error. Please try again.', 'SESSION_ERROR');
    }

    req.session.isAdmin = true;
    req.session.username = canonicalUsername;
    req.session.user = {
      id: 'master_admin',
      username: canonicalUsername,
      global_name: username
    };

    req.session.save((saveErr) => {
      if (saveErr) {
        logger.error('Failed to persist session after login', saveErr, 'SECURITY');
        return respondErr(500, 'Could not persist session. Please retry.', 'SESSION_SAVE_ERROR');
      }
      if (isJson) {
        return res.json({ success: true, username: canonicalUsername, redirectUrl: returnTo });
      }
      return res.redirect(returnTo);
    });
  });
}

router.post('/login', loginRateLimiter, (req, res) => handleCredentialLogin(req, res, false));
router.post('/api/auth/login', loginRateLimiter, (req, res) => handleCredentialLogin(req, res, true));

// 3. POST & GET /logout
const handleLogout = (req, res) => {
  if (req.session) {
    req.session.destroy(() => {
      res.clearCookie('omnibots_admin_sid');
      res.clearCookie('connect.sid');
      return res.redirect('/login?notice=Signed+out+successfully');
    });
  } else {
    res.clearCookie('omnibots_admin_sid');
    res.clearCookie('connect.sid');
    return res.redirect('/login');
  }
};

router.post('/logout', handleLogout);
router.get('/logout', handleLogout);

// 4. Optional Discord OAuth2 Login (Only works if admin already linked their Discord account)
router.get('/auth/discord/login', async (req, res) => {
  try {
    const oauth = await db.oauthConfig.get();
    if (!oauth.isConfigured || !oauth.linkedDiscordId) {
      return res.redirect('/login?error=' + encodeURIComponent('Discord OAuth login is not enabled until an administrator links their Discord account inside the dashboard.'));
    }
    const redirectUri = oauth.redirectUri || process.env.CALLBACK_URL || `${req.protocol}://${req.get('host')}/auth/discord/callback`;
    const params = new URLSearchParams({
      client_id: oauth.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify guilds',
      state: 'login'
    });
    return res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
  } catch (err) {
    logger.error('Error initiating Discord OAuth login', err, 'AUTH');
    return res.redirect('/login?error=' + encodeURIComponent('Failed to initiate Discord OAuth login.'));
  }
});

// 5. Post-Login Discord OAuth2 Linking
router.get('/auth/discord', requireAdminAuth, async (req, res) => {
  try {
    const oauth = await db.oauthConfig.get();
    const clientId = oauth.clientId;
    const redirectUri = oauth.redirectUri || process.env.CALLBACK_URL || `${req.protocol}://${req.get('host')}/auth/discord/callback`;

    if (!clientId || !oauth.hasSecret) {
      return res.redirect('/dashboard?setup_oauth=1&notice=' + encodeURIComponent('Please configure your Bot Client ID & Client Secret in Discord OAuth Settings to link your account.'));
    }

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify guilds',
      state: 'link',
      prompt: 'consent'
    });

    return res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
  } catch (err) {
    logger.error('Error starting Discord OAuth flow', err, 'AUTH');
    return res.redirect('/dashboard?error=' + encodeURIComponent('Failed to initiate Discord OAuth flow.'));
  }
});

// Public Applicant Discord OAuth2 Initiation for /apply/:guildId/:formId
router.get('/auth/discord/applicant', async (req, res) => {
  try {
    const rawReturn = String(req.query.returnTo || '/');
    const safeReturn = /^\/(apply|forms)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(rawReturn) ? rawReturn : '/';
    const oauth = await db.oauthConfig.get();
    const clientId = oauth.clientId;
    const redirectUri = oauth.redirectUri || process.env.CALLBACK_URL || `${req.protocol}://${req.get('host')}/auth/discord/callback`;

    if (!clientId || !oauth.hasSecret) {
      return res.redirect(`${safeReturn}${safeReturn.includes('?') ? '&' : '?'}oauth_error=` + encodeURIComponent('Discord OAuth2 credentials (Client ID & Secret) must be configured in Dashboard Settings before public web forms can authenticate applicants.'));
    }

    req.session.applicantReturnTo = safeReturn;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify',
      state: `apply:${Buffer.from(safeReturn).toString('base64url')}`,
      prompt: 'none'
    });

    return req.session.save(() => {
      res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
    });
  } catch (err) {
    logger.error('Error starting applicant Discord OAuth flow', err, 'AUTH');
    return res.redirect('/?error=oauth_failed');
  }
});

router.post('/auth/discord/applicant/logout', (req, res) => {
  const rawReturn = String(req.body?.returnTo || '/');
  const safeReturn = /^\/(apply|forms)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(rawReturn) ? rawReturn : '/';
  if (req.session) delete req.session.applicantDiscordUser;
  return res.redirect(safeReturn);
});

router.get('/auth/discord/callback', async (req, res) => {
  const code = req.query.code;
  const flowState = String(req.query.state || 'link');
  const isLoginFlow = flowState === 'login';
  const isApplicantFlow = flowState.startsWith('apply:');

  if (!isLoginFlow && !isApplicantFlow && (!req.session || req.session.isAdmin !== true)) {
    return requireAdminAuth(req, res, () => {});
  }

  let applicantReturn = req.session?.applicantReturnTo || '/';
  if (isApplicantFlow) {
    try {
      const decoded = Buffer.from(flowState.slice('apply:'.length), 'base64url').toString('utf8');
      if (/^\/(apply|forms)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(decoded)) {
        applicantReturn = decoded;
      }
    } catch {}
  }

  if (!code) {
    if (isApplicantFlow) return res.redirect(`${applicantReturn}?oauth_error=no_code`);
    return res.redirect(isLoginFlow ? '/login?error=no_code' : '/dashboard?error=no_code');
  }

  try {
    const oauth = await db.oauthConfig.get();
    const clientId = oauth.clientId;
    const clientSecret = oauth.clientSecret;
    const redirectUri = oauth.redirectUri || process.env.CALLBACK_URL || `${req.protocol}://${req.get('host')}/auth/discord/callback`;

    if (!clientId || !clientSecret) {
      return res.redirect(isLoginFlow
        ? '/login?error=' + encodeURIComponent('Discord OAuth is not configured.')
        : '/dashboard?setup_oauth=1&error=' + encodeURIComponent('Discord OAuth credentials not found.'));
    }

    const tokenResponse = await fetch(`${DISCORD_API_ENDPOINT}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri
      })
    });

    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || !tokenData.access_token) {
      const errMsg = tokenData.error_description || tokenData.error || 'Failed to exchange authorization code';
      logger.error('OAuth token exchange failed', tokenData, 'AUTH');
      return res.redirect(isLoginFlow
        ? '/login?error=' + encodeURIComponent(`OAuth Token Error: ${errMsg}`)
        : '/dashboard?setup_oauth=1&error=' + encodeURIComponent(`OAuth Token Error: ${errMsg}`));
    }

    const userRes = await fetch(`${DISCORD_API_ENDPOINT}/users/@me`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(8000)
    });
    const discordUser = await userRes.json();

    if (isApplicantFlow) {
      req.session.applicantDiscordUser = {
        id: discordUser.id,
        username: discordUser.username,
        global_name: discordUser.global_name || discordUser.username,
        avatar: discordUser.avatar || null
      };
      return req.session.save(() => {
        res.redirect(applicantReturn);
      });
    }

    const guildsRes = await fetch(`${DISCORD_API_ENDPOINT}/users/@me/guilds`, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(8000)
    });
    const guildsData = await guildsRes.json();

    if (isLoginFlow) {
      if (!oauth.linkedDiscordId || discordUser.id !== oauth.linkedDiscordId) {
        logger.warn(`Blocked Discord OAuth login from unlinked user ${discordUser.username} (${discordUser.id})`, 'SECURITY');
        return res.redirect('/login?error=' + encodeURIComponent('This Discord account is not linked as a panel administrator.'));
      }

      const setupMeta = setupState.getPublicSetupMeta();
      const adminUsername = setupMeta.createdBy || 'admin';
      return req.session.regenerate((err) => {
        if (err) return res.redirect('/login?error=session_error');
        req.session.isAdmin = true;
        req.session.username = adminUsername;
        req.session.discordUser = discordUser;
        req.session.guilds = Array.isArray(guildsData) ? guildsData : [];
        req.session.user = {
          id: discordUser.id,
          username: adminUsername,
          global_name: discordUser.global_name || discordUser.username,
          avatar: discordUser.avatar
        };
        return req.session.save(() => res.redirect('/dashboard'));
      });
    }

    // Account Linking Flow
    req.session.discordUser = discordUser;
    req.session.guilds = Array.isArray(guildsData) ? guildsData : [];
    req.session.user = {
      ...req.session.user,
      id: discordUser.id,
      global_name: discordUser.global_name || discordUser.username,
      avatar: discordUser.avatar
    };

    await db.oauthConfig.set({
      linkedDiscordId: discordUser.id,
      linkedDiscordTag: discordUser.username
    }).catch(() => {});

    logger.success(`Linked Discord user @${discordUser.username} (${discordUser.id}) to admin session`, 'AUTH');
    return res.redirect('/dashboard?notice=' + encodeURIComponent(`Discord account @${discordUser.username} linked successfully!`));
  } catch (err) {
    logger.error('Error during Discord OAuth callback', err, 'AUTH');
    return res.redirect(isLoginFlow ? '/login?error=discord_login_failed' : '/dashboard?error=discord_link_failed');
  }
});

router.post('/auth/discord/unlink', requireAdminAuth, async (req, res) => {
  const oldUsername = req.session.discordUser?.username || 'Discord user';
  delete req.session.discordUser;
  delete req.session.guilds;
  if (req.session.user) {
    delete req.session.user.avatar;
    delete req.session.user.global_name;
    req.session.user.id = 'master_admin';
  }
  await db.oauthConfig.set({ linkedDiscordId: '', linkedDiscordTag: '' }).catch(() => {});
  logger.info(`Unlinked Discord user ${oldUsername} from admin session`, 'AUTH');
  return res.redirect('/dashboard?notice=' + encodeURIComponent('Discord account unlinked from dashboard.'));
});

module.exports = router;
