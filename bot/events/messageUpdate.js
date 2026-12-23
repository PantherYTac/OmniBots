/**
 * Event: messageUpdate
 * Granular audit logging for edited messages (before vs. after)
 */

const { computeDiff } = require('../../shared/utils/helpers');
const { dispatchLogEvent } = require('../../modules/eventLogger');

module.exports = {
  name: 'messageUpdate',
  async execute(oldMessage, newMessage) {
    if (!newMessage.guild || newMessage.author?.bot) return;
    if (oldMessage.content === newMessage.content) return;

    await dispatchLogEvent({
      guild: newMessage.guild,
      eventKey: 'message_edit',
      title: 'Message Edited',
      author: { name: newMessage.author.tag, iconURL: newMessage.author.displayAvatarURL?.() },
      description:
        `A message by ${newMessage.author} was edited in ${newMessage.channel} [Jump to Message](${newMessage.url})\n\n` +
        computeDiff(oldMessage.content || '*[Cached content unavailable]*', newMessage.content || '*[Empty content]*'),
      footer: `User ID: ${newMessage.author.id} • Message ID: ${newMessage.id}`,
      sourceChannelId: newMessage.channel?.id || null,
      member: newMessage.member || null,
      auditSummary: `${newMessage.author.tag} edited message in #${newMessage.channel?.name || 'channel'}`,
      auditMeta: { userId: newMessage.author.id, channelId: newMessage.channel?.id, messageId: newMessage.id }
    });
  }
};
