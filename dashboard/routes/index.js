/**
 * Core Navigation & Protected Public Routes
 */

const express = require('express');
const router = express.Router();
const { db } = require('../../shared');
const { getLevelProgress } = require('../../shared/utils/helpers');
const { getGuildDetails, getClientForGuild } = require('../middleware/botClient');
const { requireAdminAuth } = require('../middleware/auth');
const { asyncHandler, withTimeout } = require('../middleware/asyncHandler');
const { REST } = require('discord.js');

// Root Route: Redirects to /setup if not configured, /dashboard if logged in, otherwise /login gate
router.get('/', asyncHandler(async (req, res) => {
  const hasAdmin = await db.admin.hasAdmin();
  if (!hasAdmin) {
    return res.redirect('/setup');
  }
  if (req.session && req.session.isAdmin === true) {
    return res.redirect('/dashboard');
  }
  return res.redirect('/login');
}));

// /servers alias -> /dashboard
router.get('/servers', requireAdminAuth, (req, res) => {
  return res.redirect('/dashboard');
});

// /bots/new alias -> /dashboard/bots?add=1
router.get('/bots/new', requireAdminAuth, (req, res) => {
  return res.redirect('/dashboard/bots?add=1');
});

// Direct aliases for /modules/staff, /modules/probation, and /premium-preview/:feature
router.get('/modules/staff', requireAdminAuth, (req, res) => {
  const targetGuild = res.locals.fallbackGuildId;
  if (targetGuild) return res.redirect(`/dashboard/${targetGuild}/modules/staff`);
  return res.redirect('/dashboard?notice=' + encodeURIComponent('Select a server to open Staff Roster & LOA Management.'));
});

router.get('/modules/probation', requireAdminAuth, (req, res) => {
  const targetGuild = res.locals.fallbackGuildId;
  if (targetGuild) return res.redirect(`/dashboard/${targetGuild}/modules/probation`);
  return res.redirect('/dashboard?notice=' + encodeURIComponent('Select a server to configure Silent Probation Gate.'));
});

router.get('/premium', requireAdminAuth, asyncHandler(async (req, res) => {
  const { PREMIUM_PREVIEW_LIST } = require('../../shared/utils/premiumPreviews');
  const { getLicenseStatusView } = require('../../services/licenseManager');
  const guildId = req.query.guildId || res.locals.fallbackGuildId || '';
  const guild = guildId ? (await withTimeout(getGuildDetails(guildId).catch(() => null), 2000, null) || { id: guildId, name: `Server (${guildId})` }) : null;
  const instCfg = await db.instanceConfig.get().catch(() => null);
  const licenseStatus = await getLicenseStatusView();

  return res.render('premium', {
    user: req.session.user,
    guild,
    allPreviews: PREMIUM_PREVIEW_LIST,
    waitlisted: Boolean(instCfg?.premiumWaitlist?.joined),
    licenseStatus,
    tab: 'premium'
  });
}));

router.get('/premium-preview/:feature', requireAdminAuth, (req, res) => {
  return res.redirect(`/dashboard/premium-preview/${req.params.feature}`);
});

router.get('/voice-music', requireAdminAuth, (req, res) => {
  const targetGuild = res.locals.fallbackGuildId;
  if (targetGuild) return res.redirect(`/dashboard/${targetGuild}/voice-music`);
  return res.redirect('/dashboard/voice-music');
});

router.get('/social-alerts', requireAdminAuth, (req, res) => {
  const targetGuild = res.locals.fallbackGuildId;
  if (targetGuild) return res.redirect(`/dashboard/${targetGuild}/social-alerts`);
  return res.redirect('/dashboard?notice=' + encodeURIComponent('Select a server to configure Social & Live Stream Notifications.'));
});

// Unauthenticated Healthcheck Endpoint
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// Public Legal Endpoints (Discord Verification-Compliant, bypasses requireAdminAuth)
router.get('/privacy', async (req, res) => {
  const legalDocs = await db.legalDocuments.get();
  const contactEmail = legalDocs.contactEmail || 'support@yourdomain.com';
  const supportServer = legalDocs.supportServerInvite || 'https://discord.gg/yourserver';
  const content = (legalDocs.privacyPolicy?.content || '')
    .replace(/\{\{CONTACT_EMAIL\}\}/g, contactEmail)
    .replace(/\{\{SUPPORT_SERVER\}\}/g, supportServer);

  res.render('legal', {
    type: 'privacy',
    title: 'Privacy Policy',
    content,
    updatedAt: legalDocs.privacyPolicy?.updatedAt || legalDocs.updatedAt,
    contactEmail,
    supportServer,
    user: req.session?.user || null
  });
});

router.get('/terms', async (req, res) => {
  const legalDocs = await db.legalDocuments.get();
  const contactEmail = legalDocs.contactEmail || 'support@yourdomain.com';
  const supportServer = legalDocs.supportServerInvite || 'https://discord.gg/yourserver';
  const content = (legalDocs.termsOfService?.content || '')
    .replace(/\{\{CONTACT_EMAIL\}\}/g, contactEmail)
    .replace(/\{\{SUPPORT_SERVER\}\}/g, supportServer);

  res.render('legal', {
    type: 'terms',
    title: 'Terms of Service',
    content,
    updatedAt: legalDocs.termsOfService?.updatedAt || legalDocs.updatedAt,
    contactEmail,
    supportServer,
    user: req.session?.user || null
  });
});

// Server Leaderboard (Toggleable via PUBLIC_LEADERBOARD in .env, defaults to false)
router.get('/leaderboard/:guildId', async (req, res, next) => {
  const isPublic = process.env.PUBLIC_LEADERBOARD === 'true';

  // If public leaderboard is disabled (default), lock behind master admin authentication
  if (!isPublic && (!req.session || req.session.isAdmin !== true)) {
    return requireAdminAuth(req, res, next);
  }

  const guildId = req.params.guildId;
  const rawLeaderboard = await db.levels.getLeaderboard(guildId, 50);
  const guild = await getGuildDetails(guildId);

  const leaderboard = rawLeaderboard.map((u, idx) => ({
    userId: u.userId,
    username: u.userName || `Member #${idx + 1}`,
    avatar: u.avatarUrl || 'https://cdn.discordapp.com/embed/avatars/0.png',
    level: u.level || 0,
    xp: u.xp || 0,
    messages: u.messages || 0
  }));

  res.render('public-leaderboard', {
    user: req.session.user || { username: 'Guest' },
    guild: guild || { id: guildId, name: 'Discord Community' },
    leaderboard,
    getLevelProgress
  });
});

// Ticket HTML Transcript Viewer (Protected by requireAdminAuth)
router.get('/transcript/:ticketId', requireAdminAuth, async (req, res) => {
  const ticketId = req.params.ticketId;
  const ticket = await db.tickets.get(ticketId);

  if (!ticket || !ticket.transcriptHtml) {
    return res.status(404).render('transcript', { ticket: null });
  }

  return res.render('transcript', { ticket });
});

// Public Branded Website Application / Form Portal (OmniBots Premium Feature)
async function renderPublicApplicationForm(req, res) {
  const { guildId, formId } = req.params;
  let form = await db.applicationForms.get(formId);
  if (!form) {
    const list = await db.applicationForms.list(guildId);
    form = list.find(f => f.id === formId || f.formId === formId) || null;
  }

  if (!form || form.guildId !== guildId) {
    return res.status(404).render('error', {
      status: 404,
      message: 'Application form not found or no longer exists.',
      user: req.session?.user || null
    });
  }

  const guildDetails = (await withTimeout(getGuildDetails(guildId).catch(() => null), 2500, null)) || {
    id: guildId,
    name: 'Discord Community',
    icon: null,
    iconUrl: null
  };
  if (!guildDetails.iconUrl && guildDetails.icon) {
    guildDetails.iconUrl = `https://cdn.discordapp.com/icons/${guildDetails.id}/${guildDetails.icon}.png?size=256`;
  }

  const { getLicenseStatusView } = require('../../services/licenseManager');
  const isPremium = await db.premiumStatus.isActive(guildId);
  const licenseStatus = await getLicenseStatusView().catch(() => ({ showExpiredBanner: false }));
  const isAdminPreview = req.query.preview === '1' && req.session?.isAdmin === true;
  const oauth = await db.oauthConfig.get().catch(() => ({}));
  const applicantUser = req.session?.applicantDiscordUser || null;

  return res.render('public-apply', {
    form,
    guild: guildDetails,
    isPremium,
    licenseExpired: Boolean(licenseStatus?.showExpiredBanner),
    isAdminPreview,
    isAdminSession: req.session?.isAdmin === true,
    oauthReady: Boolean(oauth.isConfigured),
    applicantUser,
    oauthError: req.query.oauth_error ? String(req.query.oauth_error) : null,
    returnPath: req.path
  });
}

router.get('/apply/:guildId/:formId', asyncHandler(renderPublicApplicationForm));
router.get('/forms/:guildId/:formId', asyncHandler(renderPublicApplicationForm));

router.post('/api/public/apply/:guildId/:formId', asyncHandler(async (req, res) => {
  const { getLicenseStatusView } = require('../../services/licenseManager');
  const { guildId, formId } = req.params;
  let form = await db.applicationForms.get(formId);
  if (!form) {
    const list = await db.applicationForms.list(guildId);
    form = list.find(f => f.id === formId || f.formId === formId) || null;
  }

  if (!form || form.guildId !== guildId) {
    return res.status(404).json({ success: false, error: 'Application form not found.' });
  }

  if (form.isOpen === false) {
    return res.status(403).json({ success: false, error: 'Applications for this position are currently closed.' });
  }

  const isPremium = await db.premiumStatus.isActive(guildId);
  const isAdminPreview = req.body?.testPreview === true && req.session?.isAdmin === true;

  if (!isPremium && !isAdminPreview) {
    const licenseStatus = await getLicenseStatusView().catch(() => ({ showExpiredBanner: false }));
    return res.status(403).json({
      success: false,
      requiresPremium: true,
      pausedByExpiration: Boolean(licenseStatus?.showExpiredBanner),
      error: licenseStatus?.showExpiredBanner
        ? 'This form is temporarily paused because OmniBots Premium has expired.'
        : 'Custom Website Forms require OmniBots Premium.'
    });
  }

  if (form.submission_mode !== 'web' && !isAdminPreview) {
    return res.status(400).json({
      success: false,
      error: 'This form is configured for in-Discord submission rather than a public website form.'
    });
  }

  const applicant = req.session?.applicantDiscordUser || (isAdminPreview ? {
    id: req.session?.user?.id || 'admin_preview',
    username: req.session?.user?.username || 'AdminPreview',
    global_name: req.session?.user?.global_name || 'Admin Preview',
    avatar: req.session?.user?.avatar || null
  } : null);

  if (!applicant) {
    return res.status(401).json({
      success: false,
      error: 'Please sign in with Discord first to verify your identity before submitting.'
    });
  }

  const rawAnswers = Array.isArray(req.body?.answers) ? req.body.answers : [];
  const questions = form.questions || [];
  const validatedAnswers = [];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const submitted = rawAnswers[i] !== undefined ? String(rawAnswers[i]).trim() : '';
    const isReq = q.required !== false;
    if (isReq && !submitted) {
      return res.status(400).json({
        success: false,
        error: `Please provide an answer for Question ${i + 1}: "${q.prompt}"`
      });
    }
    validatedAnswers.push({
      prompt: q.prompt || `Question ${i + 1}`,
      answer: submitted
    });
  }

  const client = getClientForGuild(guildId);
  let restClient = null;
  if (!client) {
    const bots = await db.managedBots.list().catch(() => []);
    const activeBot = bots.find(b => b.tokenEncrypted) || bots[0];
    const { decrypt } = require('../../shared/config');
    const tok = activeBot?.tokenEncrypted ? decrypt(activeBot.tokenEncrypted) : (process.env.DISCORD_TOKEN || '');
    if (tok) restClient = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(tok);
  }

  const { submitWebApplication } = require('../../bot/handlers/applicationHandler');
  const submission = await submitWebApplication({
    guildId,
    form,
    discordUser: applicant,
    answers: validatedAnswers,
    client,
    restClient
  });

  return res.json({
    success: true,
    submissionId: submission.submissionId,
    confirmationMessage: form.web_theme_config?.confirmationMessage || 'Your application has been submitted and sent to staff for review.'
  });
}));

module.exports = router;
