/**
 * Event: messageReactionRemove
 * Removes roles assigned via classic Reaction Role panels (custom & Unicode emojis)
 */

const { matchReactionEmoji } = require('../utils/emojiHelper');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

module.exports = {
  name: 'messageReactionRemove',
  async execute(reaction, user) {
    if (!user || user.bot) return;

    if (reaction.partial) {
      try {
        await reaction.fetch();
      } catch {
        return;
      }
    }

    const message = reaction.message;
    if (!message?.guild) return;

    const guildSettings = await db.guilds.get(message.guild.id);
    const panels = Array.isArray(guildSettings?.reactionRoles) ? guildSettings.reactionRoles : [];
    const panel = panels.find(p =>
      p && String(p.messageId) === String(message.id) && (p.mode === 'reaction' || p.useReactions)
    );
    if (!panel || !Array.isArray(panel.roles)) return;

    const option = panel.roles.find(opt => opt && opt.emoji && matchReactionEmoji(reaction, opt.emoji));
    if (!option || !option.roleId) return;

    const role = message.guild.roles.cache.get(String(option.roleId)) ||
      await message.guild.roles.fetch(String(option.roleId)).catch(() => null);
    if (!role) return;

    const member = message.guild.members.cache.get(String(user.id)) ||
      await message.guild.members.fetch(String(user.id)).catch(() => null);
    if (!member) return;

    try {
      if (member.roles.cache.has(role.id)) {
        await member.roles.remove(role);
      }
    } catch (err) {
      logger.warn(`Could not remove reaction role ${role.id} from ${user.id}: ${err.message}`, 'REACTION_ROLE');
    }
  }
};
