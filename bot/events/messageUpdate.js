/**
 * Event: messageUpdate
 * Exact Before -> After message content & attachment diff logging
 */

const { dispatchLogEvent, buildMessageEditDiff } = require('../../modules/eventLogger');

module.exports = {
  name: 'messageUpdate',
  async execute(oldMessage, newMessage) {
    if (!newMessage?.guild || newMessage.author?.bot) return;

    const fields = buildMessageEditDiff(oldMessage, newMessage);
    if (!fields || fields.length === 0) return;

    await dispatchLogEvent({
      guild: newMessage.guild,
      eventKey: 'message_edit',
      title: 'Message Edited',
      author: { name: newMessage.author.tag, iconURL: newMessage.author.displayAvatarURL?.() },
      thumbnail: newMessage.author.displayAvatarURL?.({ size: 128 }) || '',
      description: `A message by ${newMessage.author} was edited in ${newMessage.channel}${newMessage.url ? ` — [Jump to Message](${newMessage.url})` : ''}`,
      fields,
      footer: `User ID: ${newMessage.author.id} • Message ID: ${newMessage.id}`,
      sourceChannelId: newMessage.channel?.id || null,
      member: newMessage.member || null,
      auditSummary: `${newMessage.author.tag} edited message in #${newMessage.channel?.name || 'channel'}`,
      auditMeta: { userId: newMessage.author.id, channelId: newMessage.channel?.id, messageId: newMessage.id }
    });
  }
};
