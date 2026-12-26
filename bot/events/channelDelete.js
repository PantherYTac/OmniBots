const { AuditLogEvent, ChannelType } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'channelDelete',
  async execute(channel) {
    if (!channel?.guild) return;
    const audit = await fetchAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
    if (audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild: channel.guild,
        eventType: 'channelDelete',
        actorId: audit.executor.id,
        targetId: channel.id,
        reason: `Deleted #${channel.name || channel.id}`
      }).catch(() => {});
    }
    const typeLabel = ChannelType[channel.type] || String(channel.type);
    await dispatchLogEvent({
      guild: channel.guild,
      eventKey: 'channel_delete',
      title: 'Channel Deleted',
      description: `Channel \`#${channel.name || channel.id}\` was deleted.`,
      fields: [
        { name: 'Type', value: typeLabel, inline: true },
        { name: 'Deleted By', value: audit?.executor ? `<@${audit.executor.id}>` : 'Unknown', inline: true }
      ],
      footer: `Channel ID: ${channel.id}`,
      auditSummary: `Channel #${channel.name || channel.id} deleted`,
      auditMeta: { channelId: channel.id }
    });
  }
};
