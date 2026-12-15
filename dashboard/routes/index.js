/**
 * Core Navigation & Protected Public Routes
 */

const express = require('express');
const router = express.Router();
const { db } = require('../../shared');
const { getLevelProgress } = require('../../shared/utils/helpers');
const { getGuildDetails } = require('../middleware/botClient');
const { requireAdminAuth } = require('../middleware/auth');
const { asyncHandler, withTimeout } = require('../middleware/asyncHandler');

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
  const guildId = req.query.guildId || res.locals.fallbackGuildId || '';
  const guild = guildId ? (await withTimeout(getGuildDetails(guildId).catch(() => null), 2000, null) || { id: guildId, name: `Server (${guildId})` }) : null;
  const instCfg = await db.instanceConfig.get().catch(() => null);

  return res.render('premium', {
    user: req.session.user,
    guild,
    allPreviews: PREMIUM_PREVIEW_LIST,
    waitlisted: Boolean(instCfg?.premiumWaitlist?.joined),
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

module.exports = router;
