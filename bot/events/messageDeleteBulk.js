/**
 * Event: messageDeleteBulk
 * Granular audit logging for bulk purged messages
 */

const { dispatchLogEvent } = require('../../modules/eventLogger');

module.exports = {
  name: 'messageDeleteBulk',
  async execute(messages, channel) {
    if (!channel?.guild) return;

    await dispatchLogEvent({
      guild: channel.guild,
      eventKey: 'message_bulk_delete',
      title: 'Bulk Messages Deleted',
      description: `**${messages.size} messages** were bulk-deleted in ${channel}.`,
      footer: `Channel ID: ${channel.id}`,
      sourceChannelId: channel.id,
      auditSummary: `${messages.size} messages purged in #${channel.name || channel.id}`,
      auditMeta: { channelId: channel.id, count: messages.size }
    });
  }
};
