/**
 * Event: messageCreate
 * Automod, counting validator, custom commands, text XP, sticky messages
 */

const { checkMessage } = require('../utils/autoModChecker');
const { checkProbationMessage } = require('../utils/probationGate');
const { handlePrefixCommand } = require('../handlers/commandRouter');
const { afkStore } = require('../commands/community/afk');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

// Text XP Cooldown Map: Map<userId_guildId, timestamp>
const xpCooldowns = new Map();

// Sticky messages tracker: Map<channelId, lastStickyMessageId>
const stickyTracker = new Map();

module.exports = {
  name: 'messageCreate',
  async execute(message, client) {
    // 0. Handle DM Messages (Step-by-Step Application Interviews)
    if (!message.guild) {
      if (message.author.bot) return;
      const { handleDmInterviewMessage } = require('../handlers/applicationHandler');
      await handleDmInterviewMessage(message);
      return;
    }

    if (message.author.bot) return;

    // AFK Check 1: If author was AFK, remove status upon sending message
    const authorAfkKey = `${message.guild.id}_${message.author.id}`;
    if (afkStore && afkStore.has(authorAfkKey)) {
      afkStore.delete(authorAfkKey);
      message.reply({ content: `👋 Welcome back ${message.author}, I have removed your AFK status!` })
        .then(m => setTimeout(() => m.delete().catch(() => {}), 5000))
        .catch(() => {});
    }

    // AFK Check 2: If message mentions an AFK user, notify author
    if (afkStore && message.mentions.users.size > 0) {
      for (const [userId, user] of message.mentions.users) {
        const targetAfkKey = `${message.guild.id}_${userId}`;
        if (afkStore.has(targetAfkKey)) {
          const afkData = afkStore.get(targetAfkKey);
          const minutesAgo = Math.floor((Date.now() - afkData.timestamp) / 60000);
          const timeStr = minutesAgo > 0 ? `${minutesAgo}m ago` : 'just now';
          message.reply({ content: `💤 **${user.tag}** is currently AFK: *${afkData.reason}* (${timeStr})` })
            .then(m => setTimeout(() => m.delete().catch(() => {}), 7000))
            .catch(() => {});
          break; // Avoid spamming multiple AFK notices per message
        }
      }
    }

    // 0b. Run Silent Probation Gate Filter
    const heldByProbation = await checkProbationMessage(message);
    if (heldByProbation) return;

    // 1. Run Auto-Moderation Filter
    const wasViolated = await checkMessage(message);
    if (wasViolated) return;

    // 2. Handle Prefix Commands with Unified Dual-Runner
    const wasCommand = await handlePrefixCommand(message, client);
    if (wasCommand) return;

    const guildSettings = await db.guilds.get(message.guild.id);

    // 2. Counting Channel Validator
    if (guildSettings.modules?.counting && guildSettings.counting?.enabled) {
      if (message.channel.id === guildSettings.counting.channelId) {
        const expected = (guildSettings.counting.currentNumber || 0) + 1;
        const parsed = parseInt(message.content.trim(), 10);
        const allowSame = Boolean(guildSettings.counting.allowSameUser);
        const sameUserViolation = !allowSame && message.author.id === guildSettings.counting.lastUserId;

        if (parsed === expected && !sameUserViolation) {
          guildSettings.counting.currentNumber = expected;
          guildSettings.counting.lastUserId = message.author.id;
          await db.guilds.set(message.guild.id, guildSettings);
          await message.react('✅').catch(() => {});
        } else {
          await message.delete().catch(() => {});
          let extra = '';
          if (guildSettings.counting.resetOnMistake) {
            guildSettings.counting.currentNumber = 0;
            guildSettings.counting.lastUserId = '';
            await db.guilds.set(message.guild.id, guildSettings);
            extra = ' Counter has been reset to **0**.';
          }
          const warn = await message.channel.send({
            content: `${message.author}, wrong count. The next number was **${expected}**${allowSame ? '' : ' (and you cannot count twice in a row)'}.${extra}`
          }).catch(() => null);
          if (warn) setTimeout(() => warn.delete().catch(() => {}), 5000);
          return;
        }
      }
    }

    // 3. Custom Commands
    const firstWord = message.content.trim().split(/\s+/)[0];
    const custom = await db.customCommands.get(message.guild.id, firstWord);
    if (custom) {
      await message.channel.send({ content: custom.response }).catch(() => {});
    }

    // 4. Text XP Leveling System
    if (guildSettings.modules?.leveling && guildSettings.leveling?.enabled !== false) {
      const lv = guildSettings.leveling || {};
      const ignoredChannels = Array.isArray(lv.ignoredChannels) ? lv.ignoredChannels : [];
      const ignoredRoles = Array.isArray(lv.ignoredRoles) ? lv.ignoredRoles : [];
      const isChannelIgnored = ignoredChannels.includes(message.channel.id);
      const isRoleIgnored = ignoredRoles.some(rid => message.member?.roles?.cache?.has(rid));

      if (!isChannelIgnored && !isRoleIgnored) {
        const cooldownMs = Math.max(5, parseInt(lv.cooldownSeconds, 10) || 60) * 1000;
        const cooldownKey = `${message.author.id}_${message.guild.id}`;
        const lastXp = xpCooldowns.get(cooldownKey) || 0;
        const now = Date.now();

        if (now - lastXp >= cooldownMs) {
          xpCooldowns.set(cooldownKey, now);

          const rate = Number(lv.xpRate) > 0 ? Number(lv.xpRate) : 1.0;
          const minXp = Math.max(1, parseInt(lv.minXp, 10) || 15);
          const maxXp = Math.max(minXp, parseInt(lv.maxXp, 10) || 25);
          const xpGain = Math.floor((Math.random() * (maxXp - minXp + 1) + minXp) * rate);

          const res = await db.levels.addXp(message.guild.id, message.author.id, xpGain);

          if (res.leveledUp) {
            // Automatic Level Role Rewards
            const levelRoles = lv.levelRoles || [];
            for (const lr of levelRoles) {
              if (res.newLevel >= lr.level && !message.member.roles.cache.has(lr.roleId)) {
                const role = message.guild.roles.cache.get(lr.roleId);
                if (role) await message.member.roles.add(role).catch(() => {});
              }
            }

            // Level up announcement via unified createRichEmbed()
            const announceChanId = lv.announcementChannelId;
            const targetChan = announceChanId ? message.guild.channels.cache.get(announceChanId) : message.channel;

            if (targetChan && targetChan.isTextBased()) {
              const { createRichEmbed } = require('../utils/embedBuilder');
              const rawMsg = lv.message || 'Congratulations {user}, you leveled up to **Level {level}**.';
              const text = rawMsg
                .replace(/\{user\}/g, `${message.author}`)
                .replace(/\{username\}/g, message.author.username)
                .replace(/\{level\}/g, `${res.newLevel}`)
                .replace(/\{xp\}/g, `${res.data.xp.toLocaleString()}`)
                .replace(/\{server\}/g, message.guild.name);

              const embed = createRichEmbed({
                guild: message.guild,
                client,
                color: guildSettings.embedColor || '#6366F1',
                title: 'Level Up',
                description: text,
                thumbnail: message.author.displayAvatarURL?.({ size: 256 }),
                fields: [
                  { name: 'Member', value: `${message.author}`, inline: true },
                  { name: 'New Level', value: `${res.newLevel}`, inline: true },
                  { name: 'Total XP', value: `${res.data.xp.toLocaleString()}`, inline: true }
                ],
                module: 'Leveling'
              });
              targetChan.send({ embeds: [embed] }).catch(() => {});
            }
          }
        }
      }
    }

    // 5. Sticky Messages
    if (guildSettings.stickyMessages && guildSettings.stickyMessages[message.channel.id]) {
      const stickyContent = guildSettings.stickyMessages[message.channel.id];
      const lastMsgId = stickyTracker.get(message.channel.id);

      if (lastMsgId) {
        const oldSticky = await message.channel.messages.fetch(lastMsgId).catch(() => null);
        if (oldSticky) await oldSticky.delete().catch(() => {});
      }

      const newSticky = await message.channel.send({ content: stickyContent }).catch(() => null);
      if (newSticky) stickyTracker.set(message.channel.id, newSticky.id);
    }
  }
};
