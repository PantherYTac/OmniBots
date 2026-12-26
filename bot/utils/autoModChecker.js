/**
 * Auto-Moderation Engine & Customizable Punishment Dispatcher
 * Supports per-rule punishments (delete, warn, timeout, kick, ban, alert_only,
 * plus Premium quarantine & strip_roles), Warn Escalation Ladders,
 * Heat-Based AutoMod (Premium), and Anti-Nuke @everyone flood protection (Premium).
 */

const { PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
const {
  getNormalizedSecurity,
  executePunishment,
  evaluateWarnEscalation
} = require('./punishmentEngine');
const {
  isWhitelisted,
  recordHeatAndCheck,
  checkAntiNukeEvent
} = require('./securityEngine');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

// In-memory sliding window for anti-spam flood tracking
const messageTracker = new Map();

async function checkMessage(message) {
  if (!message.guild || message.author.bot) return false;

  const guildSettings = await db.guilds.get(message.guild.id);
  const isPremium = await db.premiumStatus.isActive(message.guild.id);
  const sec = getNormalizedSecurity(guildSettings);

  // Check Anti-Nuke @everyone / @here flood (Premium)
  if (isPremium && sec.antiNuke.enabled && message.mentions?.everyone) {
    await checkAntiNukeEvent({
      guild: message.guild,
      eventType: 'everyoneFlood',
      actorId: message.author.id,
      targetId: message.channel.id,
      reason: 'Mass @everyone/@here ping',
      guildSettings
    }).catch(() => {});
  }

  if (!guildSettings.modules?.automod) return false;

  const automod = guildSettings.automod || {};

  // Bypass Admins, Manage Messages, Owner, Extra Owners & Whitelist
  if (
    message.member?.permissions.has(PermissionsBitField.Flags.Administrator) ||
    message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages) ||
    isWhitelisted(message.guild, message.member || message.author.id, 'automod', sec, isPremium)
  ) {
    return false;
  }

  // Check Ignored Channels
  if (Array.isArray(automod.ignoredChannels) && automod.ignoredChannels.includes(message.channel.id)) {
    return false;
  }

  // Check Ignored Roles
  if (Array.isArray(automod.ignoredRoles) && message.member?.roles.cache.some(r => automod.ignoredRoles.includes(r.id))) {
    return false;
  }

  const content = message.content || '';
  let violation = null;

  // 1. Check Anti-Invites
  if (automod.antiInvites) {
    const inviteRegex = /(discord\.(gg|io|me|li)|discord(app)?\.com\/invite)\/[a-zA-Z0-9]+/i;
    if (inviteRegex.test(content)) {
      violation = { type: 'invite', reason: 'Posting Discord Server Invite', heatPoints: 4 };
    }
  }

  // 2. Check Anti-Links
  if (!violation && automod.antiLinks) {
    const linkRegex = /(https?:\/\/[^\s]+)/gi;
    if (linkRegex.test(content)) {
      violation = { type: 'link', reason: 'Posting Unauthorized External Link', heatPoints: 3 };
    }
  }

  // 3. Check Banned Words
  if (!violation && Array.isArray(automod.bannedWords) && automod.bannedWords.length > 0) {
    const lower = content.toLowerCase();
    for (const word of automod.bannedWords) {
      if (word.trim() && lower.includes(word.trim().toLowerCase())) {
        violation = { type: 'banned_word', reason: `Used Prohibited Keyword: "${word.trim()}"`, heatPoints: 4 };
        break;
      }
    }
  }

  // 4. Check Mass Mentions
  if (!violation && automod.antiMassMentions) {
    const threshold = automod.mentionThreshold || 5;
    const mentionsCount = (message.mentions.users?.size || 0) + (message.mentions.roles?.size || 0);
    if (mentionsCount >= threshold) {
      violation = { type: 'mass_mention', reason: `Mass Mentions (${mentionsCount} mentions >= limit ${threshold})`, heatPoints: 5 };
    }
  }

  // 5. Check Emoji Spam
  if (!violation && automod.antiEmojiSpam) {
    const threshold = automod.emojiThreshold || 8;
    const customEmojis = (content.match(/<a?:[a-zA-Z0-9_]+:[0-9]+>/g) || []).length;
    const unicodeEmojis = (content.match(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}]/gu) || []).length;
    const totalEmojis = customEmojis + unicodeEmojis;
    if (totalEmojis >= threshold) {
      violation = { type: 'emoji_spam', reason: `Emoji Spam (${totalEmojis} emojis >= limit ${threshold})`, heatPoints: 2 };
    }
  }

  // 6. Check Anti-Spam Flood
  if (!violation && automod.antiSpam) {
    const key = `${message.author.id}_${message.guild.id}`;
    const now = Date.now();
    const timestamps = messageTracker.get(key) || [];
    const windowStart = now - 4000;

    const recent = timestamps.filter(t => t > windowStart);
    recent.push(now);
    messageTracker.set(key, recent);

    if (recent.length >= 5) {
      violation = { type: 'spam_flood', reason: 'Rapid Message Flooding / Spam', heatPoints: 5 };
      messageTracker.delete(key);
    }
  }

  if (!violation) return false;

  try {
    // Resolve per-rule customizable punishment
    const ruleCfg = sec.rulePunishments[violation.type] || { action: 'warn', duration: '10m' };
    const result = await executePunishment({
      guild: message.guild,
      member: message.member,
      user: message.author,
      message,
      action: ruleCfg.action,
      duration: ruleCfg.duration,
      reason: violation.reason,
      source: 'automod',
      guildSettings,
      isPremium
    });

    // Evaluate Warn Escalation Ladder when action is warn
    let escalationText = '';
    if (result.totalWarns > 0 && message.member) {
      const esc = await evaluateWarnEscalation({
        guild: message.guild,
        member: message.member,
        totalWarns: result.totalWarns,
        guildSettings,
        isPremium,
        reason: violation.reason
      });
      if (esc) {
        escalationText = `\n**Auto-Escalation:** ${esc.result.summary}`;
      }
    }

    // Record Dynamic Heat Score (Premium)
    if (isPremium && sec.heat.enabled) {
      await recordHeatAndCheck({
        message,
        points: violation.heatPoints || 2,
        reason: violation.reason,
        guildSettings,
        isPremium: true
      }).catch(() => {});
    }

    // Notify channel briefly unless alert_only silenced
    if (ruleCfg.action !== 'alert_only') {
      const alertMsg = await message.channel.send({
        embeds: [
          createRichEmbed({
            guild: message.guild,
            color: '#ED4245',
            description: `${message.author}, your message was actioned by **Auto-Mod**.\n**Reason:** ${violation.reason}\n**Action:** ${result.summary}${escalationText}`,
            module: 'AutoMod'
          })
        ]
      }).catch(() => null);

      if (alertMsg) {
        setTimeout(() => alertMsg.delete().catch(() => {}), 7000);
      }
    }

    // Log to configured Security/Mod Log Channel
    const logChannelId = sec.alertChannelId || guildSettings.logging?.splitChannels?.modLogs || guildSettings.logging?.logChannelId;
    if (logChannelId) {
      const logChan = message.guild.channels.cache.get(logChannelId);
      if (logChan && logChan.isTextBased()) {
        const logEmbed = createRichEmbed({
          guild: message.guild,
          title: 'AutoMod Rule Triggered',
          color: '#ED4245',
          fields: [
            { name: 'User', value: `${message.author.tag} (${message.author.id})`, inline: true },
            { name: 'Channel', value: `${message.channel}`, inline: true },
            { name: 'Action', value: result.summary, inline: true },
            { name: 'Reason', value: violation.reason, inline: false },
            { name: 'Message Snippet', value: content.substring(0, 500) || '[No content]', inline: false }
          ],
          module: 'AutoMod'
        });

        logChan.send({ embeds: [logEmbed] }).catch(() => {});
      }
    }

    await db.auditLogs.log(message.guild.id, 'AUTOMOD_TRIGGER', `${message.author.tag} triggered AutoMod: ${violation.reason}`, {
      userId: message.author.id,
      channelId: message.channel.id,
      violation,
      punishment: result.executed
    });
  } catch (err) {
    logger.error('Error executing AutoMod punishment', err, 'AUTOMOD');
  }

  return true;
}

module.exports = { checkMessage };
