/**
 * Silent Probation Gate Engine
 * Silently monitors newly joined members for their first N messages or X hours:
 * - Holds external links and @everyone/@here attempts in a moderation review queue.
 * - Auto-quarantines rapid multi-channel spam without noisy CAPTCHAs.
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionsBitField } = require('discord.js');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

/**
 * Initialize silent probation state when a member joins
 */
async function registerMemberProbation(member) {
  try {
    if (!member || !member.guild || member.user?.bot) return null;
    const cfg = await db.probationConfig.get(member.guild.id);
    if (!cfg || !cfg.enabled) return null;

    const now = Date.now();
    const expiresAt = now + (cfg.durationHours || 24) * 3600000;
    return await db.probationState.set(member.guild.id, member.id, {
      userTag: member.user.tag,
      joinedAt: member.joinedTimestamp || now,
      expiresAt,
      messagesSent: 0,
      graduated: false,
      quarantined: false,
      recentChannels: []
    });
  } catch (err) {
    logger.warn(`Failed registering probation state: ${err?.message}`, 'PROBATION');
    return null;
  }
}

/**
 * Quarantine a member cleanly (Role and/or Timeout)
 */
async function applyQuarantine(member, cfg, reason) {
  try {
    if (!member) return false;
    if (cfg.quarantineRoleId && member.guild.roles.cache.has(cfg.quarantineRoleId)) {
      await member.roles.add(cfg.quarantineRoleId, `[Silent Probation] ${reason}`).catch(() => {});
    }
    if (member.moderatable && cfg.quarantineTimeoutMinutes > 0) {
      const ms = Math.min(28 * 86400000, cfg.quarantineTimeoutMinutes * 60000);
      await member.timeout(ms, `[Silent Probation] ${reason}`).catch(() => {});
    }
    await db.probationState.set(member.guild.id, member.id, {
      userTag: member.user.tag,
      quarantined: true,
      quarantineReason: reason
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Release a member from quarantine and optionally graduate them
 */
async function releaseQuarantine(guild, userId, graduate = true) {
  const cfg = await db.probationConfig.get(guild.id);
  const member = await guild.members.fetch(userId).catch(() => null);

  if (member) {
    if (cfg.quarantineRoleId && member.roles.cache.has(cfg.quarantineRoleId)) {
      await member.roles.remove(cfg.quarantineRoleId, 'Approved via Silent Probation Queue').catch(() => {});
    }
    if (member.isCommunicationDisabled && member.isCommunicationDisabled()) {
      await member.timeout(null, 'Released via Silent Probation Queue').catch(() => {});
    }
  }

  await db.probationState.set(guild.id, userId, {
    quarantined: false,
    quarantineReason: '',
    graduated: Boolean(graduate)
  });

  return true;
}

/**
 * Post alert to Mod Review Log Channel with 1-click actions
 */
async function notifyProbationQueue(guild, cfg, queueEntry, extraNote = '') {
  try {
    if (!cfg.logChannelId) return;
    const logChan = guild.channels.cache.get(cfg.logChannelId);
    if (!logChan || !logChan.isTextBased()) return;

    const triggerLabelMap = {
      external_link: 'External Link Held',
      everyone_mention: 'Everyone/Here Mention Held',
      multi_channel_spam: 'Rapid Multi-Channel Spam Quarantined'
    };

    const embed = new EmbedBuilder()
      .setTitle(`Silent Probation: ${triggerLabelMap[queueEntry.triggerType] || 'Held Attempt'}`)
      .setColor(queueEntry.triggerType === 'multi_channel_spam' ? '#EF4444' : '#F59E0B')
      .addFields(
        { name: 'Member', value: `<@${queueEntry.userId}> (\`${queueEntry.userTag}\`)`, inline: true },
        { name: 'Channel', value: `<#${queueEntry.channelId}>`, inline: true },
        { name: 'Trigger', value: triggerLabelMap[queueEntry.triggerType] || queueEntry.triggerType, inline: true },
        { name: 'Held Message', value: (queueEntry.content || '[No text]').slice(0, 900), inline: false }
      )
      .setFooter({ text: `Queue ID: ${queueEntry.id}` })
      .setTimestamp();

    if (extraNote) {
      embed.addFields({ name: 'Action Taken', value: extraNote, inline: false });
    }

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`prob_approve:${queueEntry.id}`)
        .setLabel('Approve & Release')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`prob_dismiss:${queueEntry.id}`)
        .setLabel('Keep Quarantined / Dismiss')
        .setStyle(ButtonStyle.Secondary)
    );

    await logChan.send({ embeds: [embed], components: [row] }).catch(() => {});
  } catch (err) {
    logger.warn(`Failed sending probation alert: ${err?.message}`, 'PROBATION');
  }
}

/**
 * Evaluate incoming message against Silent Probation rules.
 * Returns true if the message was held or member quarantined (stops normal execution).
 */
async function checkProbationMessage(message) {
  try {
    if (!message || !message.guild || message.author?.bot || !message.member) return false;

    const guildSettings = await db.guilds.get(message.guild.id);
    if (guildSettings.modules?.probation === false) return false;

    const cfg = await db.probationConfig.get(message.guild.id);
    if (!cfg || !cfg.enabled) return false;

    // Bypass moderators / administrators
    if (
      message.member.permissions.has(PermissionsBitField.Flags.Administrator) ||
      message.member.permissions.has(PermissionsBitField.Flags.ModerateMembers) ||
      message.member.permissions.has(PermissionsBitField.Flags.ManageMessages)
    ) {
      return false;
    }

    const now = Date.now();
    let state = await db.probationState.get(message.guild.id, message.author.id);

    // Determine join timestamp accurately even if member joined before bot restart
    const joinedAt = state?.joinedAt || message.member.joinedTimestamp || 0;
    const windowMs = (cfg.durationHours || 24) * 3600000;

    if (!state) {
      // Only place member in probation if they joined within durationHours window
      if (!joinedAt || (now - joinedAt) >= windowMs) {
        return false;
      }
      state = await db.probationState.set(message.guild.id, message.author.id, {
        userTag: message.author.tag,
        joinedAt,
        expiresAt: joinedAt + windowMs,
        messagesSent: 0,
        graduated: false,
        quarantined: false,
        recentChannels: []
      });
    }

    if (state.graduated) return false;

    // Graduate silently if expired by time OR message count threshold reached
    if (now >= state.expiresAt || state.messagesSent >= cfg.messageThreshold) {
      if (!state.quarantined) {
        await db.probationState.set(message.guild.id, message.author.id, { graduated: true });
      }
      return false;
    }

    const content = message.content || '';

    // 1. Rapid Multi-Channel Spam Check (burst across >= 3 distinct channels in 15s)
    if (cfg.antiRaidBurst !== false) {
      const windowStart = now - 15000;
      const recent = (state.recentChannels || []).filter(entry => entry.ts > windowStart);
      recent.push({ channelId: message.channel.id, ts: now });

      const distinctChannels = new Set(recent.map(r => r.channelId));
      if (distinctChannels.size >= 3 || (recent.length >= 6 && distinctChannels.size >= 2)) {
        if (message.deletable) await message.delete().catch(() => {});
        const reason = `Rapid multi-channel spam (${distinctChannels.size} channels in 15s during probation)`;
        await applyQuarantine(message.member, cfg, reason);

        const qEntry = await db.probationQueue.add({
          guildId: message.guild.id,
          userId: message.author.id,
          userTag: message.author.tag,
          channelId: message.channel.id,
          channelName: message.channel.name || 'channel',
          content,
          triggerType: 'multi_channel_spam'
        });
        await notifyProbationQueue(message.guild, cfg, qEntry, reason);
        return true;
      }

      // Save updated channel burst tracker
      state.recentChannels = recent;
    }

    // 2. Hold External Links / Invites
    if (cfg.holdLinks !== false) {
      const linkRegex = /(https?:\/\/[^\s]+|discord\.gg\/[a-zA-Z0-9-]+)/i;
      if (linkRegex.test(content)) {
        if (message.deletable) await message.delete().catch(() => {});
        const qEntry = await db.probationQueue.add({
          guildId: message.guild.id,
          userId: message.author.id,
          userTag: message.author.tag,
          channelId: message.channel.id,
          channelName: message.channel.name || 'channel',
          content,
          triggerType: 'external_link'
        });
        await notifyProbationQueue(message.guild, cfg, qEntry, 'Message silently held from public channel pending moderator review.');
        return true;
      }
    }

    // 3. Hold @everyone / @here attempts
    if (cfg.holdEveryone !== false) {
      if (message.mentions?.everyone || /@(everyone|here)\b/i.test(content)) {
        if (message.deletable) await message.delete().catch(() => {});
        const qEntry = await db.probationQueue.add({
          guildId: message.guild.id,
          userId: message.author.id,
          userTag: message.author.tag,
          channelId: message.channel.id,
          channelName: message.channel.name || 'channel',
          content,
          triggerType: 'everyone_mention'
        });
        await notifyProbationQueue(message.guild, cfg, qEntry, 'Mass-mention attempt silently held pending moderator review.');
        return true;
      }
    }

    // Clean message -> advance probation progress silently
    const nextCount = (state.messagesSent || 0) + 1;
    await db.probationState.set(message.guild.id, message.author.id, {
      userTag: message.author.tag,
      messagesSent: nextCount,
      graduated: nextCount >= cfg.messageThreshold,
      recentChannels: state.recentChannels || []
    });

    return false;
  } catch (err) {
    logger.warn(`Silent probation check error: ${err?.message}`, 'PROBATION');
    return false;
  }
}

module.exports = {
  registerMemberProbation,
  applyQuarantine,
  releaseQuarantine,
  checkProbationMessage
};
