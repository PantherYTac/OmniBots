/**
 * Event: messageReactionAdd
 * Handles classic Reaction Role assignments (custom & Unicode emojis) and Starboard
 */

const { createRichEmbed } = require('../utils/embedBuilder');
const { matchReactionEmoji } = require('../utils/emojiHelper');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

async function handleClassicReactionRoleAdd(reaction, user, guildSettings) {
  const message = reaction.message;
  const panels = Array.isArray(guildSettings?.reactionRoles) ? guildSettings.reactionRoles : [];
  const panel = panels.find(p =>
    p && String(p.messageId) === String(message.id) && (p.mode === 'reaction' || p.useReactions)
  );
  if (!panel || !Array.isArray(panel.roles)) return false;

  const option = panel.roles.find(opt => opt && opt.emoji && matchReactionEmoji(reaction, opt.emoji));
  if (!option || !option.roleId) return false;

  const role = message.guild.roles.cache.get(String(option.roleId)) ||
    await message.guild.roles.fetch(String(option.roleId)).catch(() => null);
  if (!role) return true;

  const member = message.guild.members.cache.get(String(user.id)) ||
    await message.guild.members.fetch(String(user.id)).catch(() => null);
  if (!member) return true;

  try {
    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role);
    }
  } catch (err) {
    logger.warn(`Could not add reaction role ${role.id} to ${user.id}: ${err.message}`, 'REACTION_ROLE');
  }
  return true;
}

module.exports = {
  name: 'messageReactionAdd',
  async execute(reaction, user, client) {
    if (user.bot) return;

    // Fetch partials if needed
    if (reaction.partial) {
      try {
        await reaction.fetch();
      } catch {
        return;
      }
    }

    const message = reaction.message;
    if (!message.guild) return;

    const guildSettings = await db.guilds.get(message.guild.id);

    // 1. Classic Reaction Role Panels (match by reaction.emoji.id || reaction.emoji.name)
    await handleClassicReactionRoleAdd(reaction, user, guildSettings).catch(() => false);

    // 2. Starboard handling
    if (!guildSettings.modules?.starboard || !guildSettings.starboard?.enabled) return;

    const starEmoji = guildSettings.starboard.emoji || '⭐';
    if (reaction.emoji.name !== starEmoji) return;

    const threshold = guildSettings.starboard.threshold || 3;
    const count = reaction.count;

    if (count < threshold) return;

    const starboardChanId = guildSettings.starboard.channelId;
    if (!starboardChanId) return;

    const starboardChannel = message.guild.channels.cache.get(starboardChanId);
    if (!starboardChannel || !starboardChannel.isTextBased()) return;

    // Check if already posted to starboard
    const existing = await db.starboard.get(message.id);

    const embed = createRichEmbed({ author: { name: message.author.tag, iconURL: message.author.displayAvatarURL() }, description: `${message.content || ''}\n\n[**Jump to Message**](${message.url})`, color: '#FEE75C', footer: { text: `Message ID: ${message.id}` }, timestamp: message.createdAt, module: "Starboard" });

    // If message had an image attachment, embed it
    const imageAttachment = message.attachments.find(att => att.contentType && att.contentType.startsWith('image/'));
    if (imageAttachment) {
      embed.setImage(imageAttachment.url);
    }

    const starText = `${starEmoji} **${count}** | ${message.channel}`;

    if (existing && existing.starboardMessageId) {
      const existingMsg = await starboardChannel.messages.fetch(existing.starboardMessageId).catch(() => null);
      if (existingMsg) {
        await existingMsg.edit({ content: starText, embeds: [embed] });
        await db.starboard.set(message.id, { ...existing, stars: count });
        return;
      }
    }

    const starMsg = await starboardChannel.send({ content: starText, embeds: [embed] });
    await db.starboard.set(message.id, {
      originalMessageId: message.id,
      starboardMessageId: starMsg.id,
      channelId: message.channel.id,
      stars: count
    });
  }
};
