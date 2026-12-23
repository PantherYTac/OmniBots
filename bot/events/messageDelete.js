/**
 * Event: messageDelete
 * Caches snipe entry and routes deletion log through granular eventLogger
 */

const { truncate } = require('../../shared/utils/helpers');
const { snipeStore } = require('../commands/community/snipe');
const { dispatchLogEvent } = require('../../modules/eventLogger');

module.exports = {
  name: 'messageDelete',
  async execute(message) {
    if (!message.guild || message.author?.bot) return;

    if (snipeStore && message.channel) {
      snipeStore.set(message.channel.id, {
        content: message.content,
        authorTag: message.author?.tag || 'Unknown Member',
        authorAvatar: message.author?.displayAvatarURL?.() || null,
        imageUrl: message.attachments?.first?.()?.url || null,
        timestamp: Date.now()
      });
    }

    await dispatchLogEvent({
      guild: message.guild,
      eventKey: 'message_delete',
      title: 'Message Deleted',
      author: { name: message.author.tag, iconURL: message.author.displayAvatarURL?.() },
      description: `A message by ${message.author} was deleted in ${message.channel}\n\n**Deleted Content:**\n${truncate(message.content || '*[Embed or attachment only]*', 1000)}`,
      footer: `User ID: ${message.author.id} • Message ID: ${message.id}`,
      sourceChannelId: message.channel?.id || null,
      member: message.member || null,
      auditSummary: `Message by ${message.author.tag} deleted in #${message.channel?.name || 'channel'}`,
      auditMeta: { userId: message.author.id, channelId: message.channel?.id, messageId: message.id }
    });
  }
};
