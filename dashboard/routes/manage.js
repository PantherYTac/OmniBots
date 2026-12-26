/**
 * Server Management Routes
 */

const express = require('express');
const router = express.Router();
const { requireAdminAuth, canManageGuild } = require('../middleware/auth');
const { asyncHandler, withTimeout } = require('../middleware/asyncHandler');
const { db } = require('../../shared');
const {
  getGuildChannels,
  getGuildCategories,
  getGuildRoles,
  getGuildDetails,
  getInProcessClient,
  getClientForGuild
} = require('../middleware/botClient');
const { botManager } = require('../../bot/BotManager');
const { getGuildStaffRoster, formatElapsedDuration } = require('../../bot/utils/staffManager');
const { PREMIUM_PREVIEWS, PREMIUM_PREVIEW_LIST } = require('../../shared/utils/premiumPreviews');
const { setupState, instanceSettings } = require('../../shared');
const { decrypt } = require('../../shared/config');

// 0.0 Multi-Bot Fleet Hub
router.get('/bots', requireAdminAuth, async (req, res) => {
  const bots = await botManager.listBots();
  const telemetry = await botManager.getFleetTelemetry();
  res.render('bots', {
    user: req.session.user,
    bots,
    telemetry,
    activeDriver: telemetry.activeDriver,
    notice: req.query.notice ? String(req.query.notice) : null,
    error: req.query.error ? String(req.query.error) : null,
    tab: 'bots'
  });
});

// 0.01 Commands & Permissions Customization Manager
router.get('/:guildId/commands', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const commandsConfig = await db.commandsConfig.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);

  const commandsList = [];
  for (const cmd of botManager.commands.values()) {
    if (cmd.data && cmd.data.name) {
      commandsList.push({
        name: cmd.data.name,
        description: cmd.data.description || 'Universal application command',
        module: cmd.module || 'general',
        aliases: cmd.aliases || [],
        cooldown: cmd.cooldown || 3
      });
    }
  }

  commandsList.sort((a, b) => (a.module || '').localeCompare(b.module || '') || a.name.localeCompare(b.name));

  res.render('commands-manager', {
    user: req.session.user,
    guild: req.guild,
    commandsConfig,
    commandsList,
    channels,
    roles,
    tab: 'commands'
  });
});

// 0. Global Bot Presence & Custom Status Manager
router.get('/presence', requireAdminAuth, async (req, res) => {
  const botSettings = await db.botSettings.get();
  const botClient = getInProcessClient();
  const botUser = botClient?.user ? {
    username: botClient.user.username,
    tag: botClient.user.tag,
    avatar: botClient.user.displayAvatarURL({ size: 128 }),
    guildsCount: botClient.guilds.cache.size,
    usersCount: botClient.guilds.cache.reduce((acc, g) => acc + (g.memberCount || 0), 0)
  } : {
    username: 'Discord Bot',
    tag: 'Bot#0000',
    avatar: 'https://cdn.discordapp.com/embed/avatars/0.png',
    guildsCount: 0,
    usersCount: 0
  };

  res.render('presence', {
    user: req.session.user,
    botSettings,
    botUser,
    tab: 'presence'
  });
});

// 0.1 Discord Verification Legal Documents Editor
router.get('/legal', requireAdminAuth, async (req, res) => {
  const legalDocs = await db.legalDocuments.get();
  const baseUrl = process.env.DASHBOARD_URL || (req.protocol + '://' + req.get('host'));

  res.render('legal-editor', {
    user: req.session.user,
    legalDocs,
    baseUrl,
    tab: 'legal'
  });
});

// 0.2 Full Instance Configuration & System Settings (/dashboard/settings)
router.get('/settings', requireAdminAuth, async (req, res) => {
  const setupMeta = setupState.getPublicSetupMeta();
  const oauth = await db.oauthConfig.get().catch(() => ({}));
  const currentUsername = req.session?.username || req.session?.user?.username || setupMeta.createdBy || 'admin';
  const adminDoc = await db.admin.getAdmin(currentUsername).catch(() => null);
  const botsList = await db.managedBots.list().catch(() => []);
  const primaryBot = botsList.find(b => b.id === 'primary') || botsList[0] || null;
  const decryptedToken = primaryBot?.tokenEncrypted ? (decrypt(primaryBot.tokenEncrypted) || '') : (process.env.DISCORD_TOKEN || '');
  const instanceInfo = instanceSettings.getPublicInstanceSettings({ botToken: decryptedToken, oauth });
  const defaultCallback = `${req.protocol}://${req.get('host')}/auth/discord/callback`;

  res.render('settings', {
    user: req.session.user,
    setupMeta,
    instanceInfo,
    activeDriver: db.getDriver(),
    dbHealth: typeof db.getHealthInfo === 'function' ? db.getHealthInfo() : { driver: db.getDriver(), ready: !db.isUnavailable(), unavailable: db.isUnavailable(), error: null },
    oauthConfig: oauth,
    defaultCallback,
    adminAccount: {
      username: currentUsername,
      createdAt: adminDoc?.createdAt || null,
      lastLogin: adminDoc?.lastLogin || null
    },
    tab: 'settings'
  });
});

// 0.3 Standalone OmniBots Premium Page & Feature Preview Routes
router.get('/premium', requireAdminAuth, asyncHandler(async (req, res) => {
  const { getPremiumConfig } = require('../../shared/config');
  const basePremium = getPremiumConfig();

  // Hide one-time purchase / checkout page completely when running as the Premium edition
  if (basePremium.isActive) {
    return res.redirect('/dashboard');
  }

  const guildId = req.query.guildId || res.locals.fallbackGuildId || '';
  const guild = guildId ? (await withTimeout(getGuildDetails(guildId).catch(() => null), 2000, null) || { id: guildId, name: `Server (${guildId})` }) : null;
  const guildActive = guildId ? await db.premiumStatus.isActive(guildId).catch(() => false) : false;

  res.render('premium', {
    user: req.session.user,
    guild,
    allPreviews: PREMIUM_PREVIEW_LIST,
    premiumConfig: {
      ...basePremium,
      isActive: Boolean(basePremium.isActive || guildActive)
    },
    tab: 'premium'
  });
}));

router.get('/premium-preview/:feature', requireAdminAuth, async (req, res) => {
  const featureSlug = req.params.feature;
  const preview = PREMIUM_PREVIEWS[featureSlug];
  if (!preview) {
    return res.status(404).render('error', {
      status: 404,
      message: 'Requested Premium Preview module does not exist.',
      user: req.session?.user || { username: 'Administrator' }
    });
  }

  const guildId = req.query.guildId || res.locals.fallbackGuildId || '';
  const guild = guildId ? ((await getGuildDetails(guildId)) || { id: guildId, name: `Server (${guildId})` }) : null;

  res.render('premium-preview', {
    user: req.session.user,
    guild,
    preview,
    allPreviews: PREMIUM_PREVIEW_LIST,
    tab: `preview:${featureSlug}`
  });
});

// 0.4 Standard Core Feature Preview: Voice Channel Music (Soon)
router.get('/voice-music', requireAdminAuth, asyncHandler(async (req, res) => {
  const guildId = req.query.guildId || res.locals.fallbackGuildId || '';
  const guild = guildId ? (await withTimeout(getGuildDetails(guildId).catch(() => null), 2000, null) || { id: guildId, name: `Server (${guildId})` }) : null;
  res.render('voice-music', {
    user: req.session.user,
    guild,
    tab: 'voice-music'
  });
}));

// 1. Server Overview & Analytics
router.get('/:guildId', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const guild = (await getGuildDetails(guildId)) || req.guild;

  const openTickets = (await db.tickets.list(guildId)).filter(t => t.status === 'open');
  const automodTriggersToday = await db.auditLogs.countToday(guildId, 'AUTOMOD_TRIGGER');
  const recentLogs = await db.auditLogs.getRecent(guildId, 10);

  const leaderboard = await db.levels.getLeaderboard(guildId, 1);
  const topUser = leaderboard[0] ? { name: leaderboard[0].userName || `Member #${leaderboard[0].userId}`, level: leaderboard[0].level, xp: leaderboard[0].xp } : null;

  // 7-day labels & data
  const chartLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const chartMsgData = [45, 78, 112, 134, 180, 225, 195];
  const chartXpData = [280, 420, 590, 780, 1050, 1320, 1200];

  res.render('overview', {
    user: req.session.user,
    guild,
    settings,
    openTicketsCount: openTickets.length,
    automodTriggersToday,
    topUser,
    recentLogs,
    chartLabels,
    chartMsgData,
    chartXpData
  });
});

// 2. General & Module Settings
router.get('/:guildId/general', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  res.render('general', {
    user: req.session.user,
    guild: req.guild,
    settings,
    isPremium
  });
});

// 3. Auto-Moderation & Rule Engine
router.get('/:guildId/automod', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const { getNormalizedSecurity } = require('../../bot/utils/punishmentEngine');

  res.render('automod', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    isPremium,
    security: getNormalizedSecurity(settings),
    tab: 'automod'
  });
});

// 3b. Tiered Security, Anti-Nuke, Anti-Raid, Quarantine, Panic & Snapshots
router.get('/:guildId/security', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const { getNormalizedSecurity } = require('../../bot/utils/punishmentEngine');
  const security = getNormalizedSecurity(settings);
  const quarantined = isPremium ? await db.quarantine.list(guildId).catch(() => []) : [];
  const snapshots = isPremium ? await db.snapshots.list(guildId).catch(() => []) : [];
  const securityEvents = await db.securityEvents.list(guildId, 30).catch(() => []);

  res.render('security', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    isPremium,
    security,
    quarantined,
    snapshots,
    securityEvents,
    tab: 'security'
  });
});

// 3c. Server Rules Module (Available in Both Normal & Premium)
router.get('/:guildId/rules', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const rulesConfig = await db.rules.getConfig(guildId);
  const rulesItems = await db.rules.listItems(guildId, true);

  res.render('rules', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    rulesConfig,
    rulesItems,
    tab: 'rules'
  });
});

// 4. Reaction & Button Role Builder
router.get('/:guildId/reaction-roles', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);

  res.render('reaction-roles', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles
  });
});

// 5. Embed & Announcement Designer
router.get('/:guildId/embeds', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const savedEmbeds = isPremium ? await db.savedEmbeds.list(guildId).catch(() => []) : [];

  res.render('embeds', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    savedEmbeds,
    isPremium,
    tab: 'embeds'
  });
});

// 6. Welcomer & Farewell Designer
router.get('/:guildId/welcomer', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);

  res.render('welcomer', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels
  });
});

// 7. Custom Commands Manager
router.get('/:guildId/custom-commands', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const commands = await db.customCommands.list(guildId);

  res.render('custom-commands', {
    user: req.session.user,
    guild: req.guild,
    commands
  });
});

// 8. Leveling & Shop Manager
router.get('/:guildId/leveling', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const shopItems = await db.shop.list(guildId);
  const rawLeaderboard = await db.levels.getLeaderboard(guildId, 50);

  const client = getClientForGuild(guildId) || getInProcessClient();
  const discordGuild = client?.guilds?.cache?.get(String(guildId));
  const leaderboard = rawLeaderboard.map((row, idx) => {
    const member = discordGuild?.members?.cache?.get(String(row.userId));
    return {
      rank: idx + 1,
      userId: row.userId,
      username: member?.user?.username || row.username || `User ${String(row.userId).slice(-4)}`,
      xp: Number(row.xp || 0),
      level: Number(row.level || 0),
      messages: Number(row.messages || 0),
      voiceMinutes: Number(row.voiceMinutes || 0)
    };
  });

  res.render('leveling', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    shopItems,
    leaderboard,
    tab: 'leveling'
  });
});

// 9. Support Tickets Studio & Saved Transcripts
router.get('/:guildId/tickets', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const categories = await getGuildCategories(guildId);
  const roles = await getGuildRoles(guildId);
  const ticketList = await db.tickets.list(guildId);
  const ticketCategories = await db.ticketCategories.list(guildId);
  const ticketPanels = await db.ticketPanels.list(guildId);

  res.render('tickets', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    categories,
    roles,
    ticketList,
    ticketCategories,
    ticketPanels,
    tab: 'tickets'
  });
});

// 9b. HTML Transcript Direct Browser Viewer
router.get('/:guildId/tickets/:ticketId/transcript', requireAdminAuth, canManageGuild, async (req, res) => {
  const ticketId = req.params.ticketId;
  const ticket = await db.tickets.get(ticketId);

  if (!ticket || (!ticket.htmlTranscript && !ticket.transcriptHtml)) {
    return res.status(404).render('transcript', { ticket: null });
  }

  return res.render('transcript', { ticket });
});

// 10. Staff & Community Applications Manager
router.get('/:guildId/applications', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const forms = await db.applicationForms.list(guildId);
  const submissions = await db.applicationSubmissions.list(guildId);
  const guildDetails = (await withTimeout(getGuildDetails(guildId).catch(() => null), 2000, null)) || req.guild;
  if (guildDetails && !guildDetails.iconUrl && guildDetails.icon) {
    guildDetails.iconUrl = `https://cdn.discordapp.com/icons/${guildDetails.id}/${guildDetails.icon}.png?size=256`;
  }
  const isPremium = await db.premiumStatus.isActive(guildId);
  const dashboardBaseUrl = (process.env.DASHBOARD_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

  res.render('applications', {
    user: req.session.user,
    guild: guildDetails,
    settings,
    channels,
    roles,
    forms,
    submissions,
    isPremium,
    dashboardBaseUrl,
    tab: 'applications'
  });
});

// 11. Invite Tracker & Analytics
router.get('/:guildId/invites', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const inviters = await db.invites.getLeaderboard(guildId, 100);

  res.render('invites', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    inviters,
    tab: 'invites'
  });
});

// 12. Essential Staff Management (Roster, Hierarchy, LOA Queue, Shifts & Audit)
async function renderStaffPage(req, res, next) {
  try {
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const channels = await getGuildChannels(guildId);
    const roles = await getGuildRoles(guildId);
    const staffCfg = await db.staffConfig.get(guildId);
    const hierarchyTiers = await db.staffHierarchy.list(guildId);
    const leaves = await db.staffLeaves.list(guildId);
    const shifts = await db.staffShifts.list(guildId, 50);
    const actions = await db.staffActions.list(guildId, 50);

    const client = getClientForGuild ? getClientForGuild(guildId) : null;
    const liveGuild = client?.guilds?.cache?.get(guildId) || null;
    let rosterTiers = [];
    let baseStaffMembers = [];
    if (liveGuild) {
      const rosterData = await getGuildStaffRoster(liveGuild);
      rosterTiers = rosterData.rosterTiers;
      baseStaffMembers = rosterData.baseStaffMembers || [];
    } else {
      rosterTiers = hierarchyTiers.map(t => ({
        ...t,
        name: t.rankTitle,
        members: []
      }));
    }

    res.render('staff', {
      user: req.session.user,
      guild: req.guild,
      settings,
      channels,
      roles,
      staffCfg,
      hierarchyTiers,
      rosterTiers,
      baseStaffMembers,
      leaves,
      shifts,
      actions,
      formatElapsedDuration,
      tab: 'staff'
    });
  } catch (err) {
    next(err);
  }
}

router.get('/:guildId/modules/staff', requireAdminAuth, canManageGuild, renderStaffPage);
router.get('/:guildId/staff', requireAdminAuth, canManageGuild, renderStaffPage);

// 13. Silent Probation Gate
async function renderProbationPage(req, res, next) {
  try {
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const channels = await getGuildChannels(guildId);
    const roles = await getGuildRoles(guildId);
    const probationCfg = await db.probationConfig.get(guildId);
    const queueItems = await db.probationQueue.list(guildId);
    const activeProbation = await db.probationState.listActive(guildId);

    res.render('probation', {
      user: req.session.user,
      guild: req.guild,
      settings,
      channels,
      roles,
      probationCfg,
      queueItems,
      activeProbation,
      tab: 'probation'
    });
  } catch (err) {
    next(err);
  }
}

router.get('/:guildId/modules/probation', requireAdminAuth, canManageGuild, renderProbationPage);
router.get('/:guildId/probation', requireAdminAuth, canManageGuild, renderProbationPage);

router.get('/:guildId/voice-music', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  res.render('voice-music', {
    user: req.session.user,
    guild: req.guild,
    tab: 'voice-music'
  });
}));

// 14. Multi-Platform Social Post & Live Stream Notifications
router.get('/:guildId/social-alerts', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const { FREE_ALERT_LIMIT, PLATFORM_META } = require('../../modules/socialAlerts');
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const alerts = await db.socialAlerts.list(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const activeCount = alerts.filter(a => a.enabled).length;

  res.render('social-alerts', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    alerts,
    isPremium,
    freeLimit: FREE_ALERT_LIMIT,
    activeCount,
    platformMeta: PLATFORM_META,
    tab: 'social-alerts'
  });
}));

// 15. Granular Audit & Event Logs (Carl-bot / Dyno Style)
router.get('/:guildId/logs', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const { LOG_EVENTS, LOG_CATEGORIES } = require('../../modules/eventLogger');
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const logConfigMap = await db.logConfigs.getMap(guildId);

  res.render('logs', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    logEvents: LOG_EVENTS,
    logCategories: LOG_CATEGORIES,
    logConfigMap,
    tab: 'logs'
  });
}));

// 16. Custom Applications Alias Route (Full Parity with Staff Applications)
router.get('/:guildId/custom-applications', requireAdminAuth, canManageGuild, (req, res) => {
  return res.redirect(`/dashboard/${req.params.guildId}/applications?category=custom`);
});

// 17. AutoRole Module (guild_autoroles)
router.get('/:guildId/autorole', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const { getBotRoleInfo } = require('../middleware/botClient');
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const roles = await getGuildRoles(guildId);
  const rules = await db.autoroles.list(guildId);
  const botRoleInfo = getBotRoleInfo(guildId);

  res.render('autorole', {
    user: req.session.user,
    guild: req.guild,
    settings,
    roles,
    rules,
    botRoleInfo,
    tab: 'autorole'
  });
}));

// 18. Giveaways Studio (Create, Edit, End Early, Reroll)
router.get('/:guildId/giveaways', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const roles = await getGuildRoles(guildId);
  const giveaways = await db.giveaways.list(guildId);

  res.render('giveaways', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    roles,
    giveaways,
    tab: 'giveaways'
  });
}));

// 19. Moderation Suite (Warnings History, Quick Actions, Mod-Log & Auto-Escalation)
router.get('/:guildId/moderation', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const infractions = await db.infractions.list(guildId);
  const modCases = await db.modCases.list(guildId, 100);
  const logConfigMap = await db.logConfigs.getMap(guildId);

  res.render('moderation', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    infractions,
    modCases,
    logConfigMap,
    tab: 'moderation'
  });
}));

// 20. Live Server Stats (Voice Channel Counters w/ 10-min Dirty-Checked Sync)
router.get('/:guildId/server-stats', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const { STAT_TYPES, normalizeCounters, computeGuildMetrics } = require('../../modules/serverStats');
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const counters = normalizeCounters(settings);

  const client = getClientForGuild(guildId) || getInProcessClient();
  const discordGuild = client?.guilds?.cache?.get(String(guildId));
  const voiceChannels = discordGuild
    ? Array.from(discordGuild.channels.cache.values())
        .filter(c => c.type === 2)
        .map(c => ({ id: c.id, name: c.name }))
    : [];
  const metrics = discordGuild
    ? await computeGuildMetrics(discordGuild)
    : {
        total_members: Number(req.guild?.memberCount || 0),
        humans: Number(req.guild?.memberCount || 0),
        bots: 0,
        boosts: 0,
        channels: 0,
        roles: 0
      };

  res.render('server-stats', {
    user: req.session.user,
    guild: req.guild,
    settings,
    counters,
    voiceChannels,
    statTypes: STAT_TYPES,
    metrics,
    botConnected: Boolean(discordGuild),
    tab: 'server-stats'
  });
}));

// 21. Join-to-Create / Temp Voice Studio
router.get('/:guildId/temp-voice', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const categories = await getGuildCategories(guildId);
  const hubs = normalizeTempVoiceHubs(settings);

  const client = getClientForGuild(guildId) || getInProcessClient();
  const discordGuild = client?.guilds?.cache?.get(String(guildId));
  const voiceChannels = discordGuild
    ? Array.from(discordGuild.channels.cache.values())
        .filter(c => c.type === 2)
        .map(c => ({ id: c.id, name: c.name }))
    : [];

  res.render('temp-voice', {
    user: req.session.user,
    guild: req.guild,
    settings,
    hubs,
    voiceChannels,
    categories,
    tab: 'temp-voice'
  });
}));

// 22. Starboard Highlights Config
router.get('/:guildId/starboard', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);

  res.render('starboard', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    tab: 'starboard'
  });
}));

// 23. Community Suggestions Config & Queue
router.get('/:guildId/suggestions', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);
  const suggestions = await db.suggestions.list(guildId);

  res.render('suggestions', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    suggestions,
    tab: 'suggestions'
  });
}));

// 24. Counting Channel Config
router.get('/:guildId/counting', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const channels = await getGuildChannels(guildId);

  res.render('counting', {
    user: req.session.user,
    guild: req.guild,
    settings,
    channels,
    tab: 'counting'
  });
}));

// 25. Economy & Server Shop Manager
router.get('/:guildId/economy', requireAdminAuth, canManageGuild, asyncHandler(async (req, res) => {
  const guildId = req.params.guildId;
  const settings = await db.guilds.get(guildId);
  const roles = await getGuildRoles(guildId);
  const shopItems = await db.shop.list(guildId);
  const rawLeaderboard = await db.economy.getLeaderboard(guildId, 50);

  const client = getClientForGuild(guildId) || getInProcessClient();
  const discordGuild = client?.guilds?.cache?.get(String(guildId));
  const leaderboard = rawLeaderboard.map((row, idx) => {
    const member = discordGuild?.members?.cache?.get(String(row.userId));
    const wallet = Number(row.wallet || 0);
    const bank = Number(row.bank || 0);
    return {
      rank: idx + 1,
      userId: row.userId,
      username: member?.user?.username || `User ${String(row.userId).slice(-4)}`,
      wallet,
      bank,
      total: wallet + bank
    };
  });

  res.render('economy', {
    user: req.session.user,
    guild: req.guild,
    settings,
    roles,
    shopItems,
    leaderboard,
    tab: 'economy'
  });
}));

module.exports = router;
