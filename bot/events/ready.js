/**
 * Event: ready
 * Bot startup initialization, voice XP interval, stat channels updater
 */

const { ActivityType } = require('discord.js');
const logger = require('../../shared/utils/logger');
const { db } = require('../../shared');
const { initPresenceManager } = require('../utils/presenceManager');
const { initInvitesCache } = require('../utils/inviteTracker');
const { processExpiredLeaves } = require('../utils/staffManager');
const { startGiveawayScheduler } = require('../../modules/giveaways');
const { startServerStatsScheduler } = require('../../modules/serverStats');
const { createRichEmbed } = require('../utils/embedBuilder');

module.exports = {
  name: 'ready',
  once: true,
  async execute(client) {
    logger.success(`Logged in as ${client.user.tag} (ID: ${client.user.id})`, 'BOT');
    logger.info(`Serving ${client.guilds.cache.size} guilds and ${client.users.cache.size} cached users.`, 'BOT');
    console.log(`[OmniBots] Bot ready as ${client.user.tag} (${client.user.id}) — serving ${client.guilds.cache.size} guilds`);

    // Verify configured OAuth / CLIENT_ID parity with the logged-in bot account
    try {
      const oauth = await db.oauthConfig.get().catch(() => ({}));
      const configuredId = String(oauth?.clientId || process.env.CLIENT_ID || '').trim();
      if (configuredId && configuredId !== String(client.user.id)) {
        logger.warn(
          `[OmniBots] CLIENT_ID mismatch: configured=${configuredId} vs logged-in bot=${client.user.id} (${client.user.tag}). Invite links will prefer the active bot ID.`,
          'BOT'
        );
      }
    } catch {}

    // 1. Initialize Bot Presence Manager & Live Sync
    await initPresenceManager(client);

    // 2. Initialize Invite Tracking Cache
    await initInvitesCache(client);

    // 2b. Staff Leave of Absence Expiry Checker (every 60 seconds)
    processExpiredLeaves(client).catch(() => {});
    setInterval(() => {
      processExpiredLeaves(client).catch(() => {});
    }, 60 * 1000);

    // 3. Voice XP Interval (every 60 seconds)
    setInterval(async () => {
      try {
        for (const guild of client.guilds.cache.values()) {
          const settings = await db.guilds.get(guild.id);
          if (!settings.modules?.leveling || settings.leveling?.enabled === false) continue;
          if (settings.leveling?.voiceXpEnabled === false) continue;
          const voiceXpGain = Math.max(1, parseInt(settings.leveling?.voiceXpPerMinute, 10) || 10);

          for (const voiceState of guild.voiceStates.cache.values()) {
            if (!voiceState.member || voiceState.member.user.bot) continue;
            // Only reward if not self/server deafened and not in AFK channel
            if (voiceState.deaf || voiceState.selfDeaf || voiceState.channelId === guild.afkChannelId) continue;

            const res = await db.levels.addVoiceMinutes(guild.id, voiceState.member.id, 1, voiceXpGain);
            if (res.leveledUp) {
              handleLevelUp(guild, voiceState.member, res.newLevel, res.data?.xp || 0, settings, client);
            }
          }
        }
      } catch (err) {
        logger.error('Error in Voice XP routine', err, 'VOICE_XP');
      }
    }, 60 * 1000);

    // 4. Restart-safe Giveaways Expiry Scheduler (every 30s)
    startGiveawayScheduler(client);

    // 5. Live Server Stats Voice Channels Updater (safe 10-minute interval w/ dirty-checking)
    startServerStatsScheduler(client);
  }
};

async function handleLevelUp(guild, member, newLevel, totalXp, settings, client) {
  // Check and grant level roles
  const levelRoles = settings.leveling?.levelRoles || [];
  for (const lr of levelRoles) {
    if (newLevel >= lr.level && !member.roles.cache.has(lr.roleId)) {
      const role = guild.roles.cache.get(lr.roleId);
      if (role) await member.roles.add(role).catch(() => {});
    }
  }

  // Announcement message via unified createRichEmbed()
  const announceChanId = settings.leveling?.announcementChannelId;
  const targetChannel = announceChanId ? guild.channels.cache.get(announceChanId) : null;

  if (targetChannel && targetChannel.isTextBased()) {
    const rawMsg = settings.leveling.message || 'Congratulations {user}, you reached **Level {level}**.';
    const msg = rawMsg
      .replace(/\{user\}/g, `${member}`)
      .replace(/\{username\}/g, member.user?.username || member.displayName)
      .replace(/\{level\}/g, `${newLevel}`)
      .replace(/\{xp\}/g, `${Number(totalXp || 0).toLocaleString()}`)
      .replace(/\{server\}/g, guild.name);
    const embed = createRichEmbed({
      guild,
      client,
      color: settings.embedColor || '#6366F1',
      title: 'Level Up',
      description: msg,
      thumbnail: member.user?.displayAvatarURL?.({ size: 256 }),
      fields: [
        { name: 'Member', value: `${member}`, inline: true },
        { name: 'New Level', value: `${newLevel}`, inline: true },
        { name: 'Total XP', value: `${Number(totalXp || 0).toLocaleString()}`, inline: true }
      ],
      module: 'Leveling'
    });
    targetChannel.send({ embeds: [embed] }).catch(() => {});
  }
}
