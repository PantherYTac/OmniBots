/**
 * Server Selector Route (Protected by requireAdminAuth)
 * Loads all servers where the Discord bot is a member directly via bot token / client cache
 */

const express = require('express');
const router = express.Router();
const { requireAdminAuth } = require('../middleware/auth');
const { asyncHandler, withTimeout } = require('../middleware/asyncHandler');
const { hasManageGuild } = require('../../shared/utils/helpers');
const { getBotGuilds, isBotInGuild, getBotConnectionState } = require('../middleware/botClient');
const { db } = require('../../shared');
const { botManager } = require('../../bot/BotManager');
const logger = require('../../shared/utils/logger');

router.get('/', requireAdminAuth, asyncHandler(async (req, res) => {
  // 1. Fetch all servers across all active managed bots (non-blocking 2.5s ceiling)
  const [botGuilds, oauth, bots, telemetry] = await Promise.all([
    withTimeout(getBotGuilds().catch(() => []), 2500, []),
    db.oauthConfig.get().catch(() => ({})),
    botManager.listBots().catch(() => []),
    botManager.getFleetTelemetry().catch(() => ({ activeDriver: db.getDriver() }))
  ]);

  const connState = getBotConnectionState(bots);
  const botConnecting = !connState.anyReady && connState.anyConnecting;

  // 2. Check if admin linked personal Discord OAuth to show uninvited/connecting manageable servers
  const userGuilds = req.session.guilds || [];
  const combinedGuilds = botGuilds.map(bg => ({ ...bg, id: String(bg.id) }));

  if (userGuilds.length > 0) {
    for (const g of userGuilds) {
      if (!hasManageGuild(g.permissions)) continue;
      const gid = String(g.id);
      if (combinedGuilds.some(bg => String(bg.id) === gid)) continue;

      // Double-check all active clients + 5s fetch fallback before declaring not-in-server
      const present = connState.anyReady
        ? await withTimeout(isBotInGuild(gid).catch(() => false), 5000, false)
        : false;

      combinedGuilds.push({
        id: gid,
        name: g.name,
        icon: g.icon,
        botInGuild: Boolean(present)
      });
    }
  }

  // Sort: Active bot guilds first
  combinedGuilds.sort((a, b) => (b.botInGuild ? 1 : 0) - (a.botInGuild ? 1 : 0));

  // Prefer the actual logged-in ready bot's user.id so invite links always match the running bot
  const readyBotId = connState.readyClients[0]?.user?.id ? String(connState.readyClients[0].user.id) : '';
  const fallbackBotId = bots.find(b => b.status === 'online' && b.clientId)?.clientId || bots[0]?.clientId || '';
  const effectiveClientId = readyBotId || oauth.clientId || fallbackBotId || process.env.CLIENT_ID || '';
  if (readyBotId && oauth.clientId && String(oauth.clientId) !== readyBotId) {
    logger.warn(
      `Dashboard CLIENT_ID (${oauth.clientId}) differs from active bot (${readyBotId}); using active bot ID for invite links.`,
      'SERVERS_ROUTE'
    );
  }
  const isLinked = !!(req.session.discordUser && req.session.discordUser.id);

  res.render('servers', {
    user: req.session.user,
    discordUser: req.session.discordUser || null,
    guilds: combinedGuilds,
    bots,
    telemetry,
    activeDriver: telemetry.activeDriver,
    clientId: effectiveClientId,
    oauthConfig: oauth,
    isLinked,
    botConnecting,
    notice: req.query.notice ? String(req.query.notice) : null,
    tab: 'servers'
  });
}));

module.exports = router;
