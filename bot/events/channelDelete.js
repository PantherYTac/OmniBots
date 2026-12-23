const { AuditLogEvent, ChannelType } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'channelDelete',
  async execute(channel) {
    if (!channel?.guild) return;
    const audit = await fetchAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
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
