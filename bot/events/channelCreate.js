const { AuditLogEvent, ChannelType } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'channelCreate',
  async execute(channel) {
    if (!channel?.guild) return;
    const audit = await fetchAuditExecutor(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
    if (audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild: channel.guild,
        eventType: 'channelCreate',
        actorId: audit.executor.id,
        targetId: channel.id,
        reason: `Created #${channel.name || channel.id}`
      }).catch(() => {});
    }
    const typeLabel = ChannelType[channel.type] || String(channel.type);
    await dispatchLogEvent({
      guild: channel.guild,
      eventKey: 'channel_create',
      title: 'Channel Created',
      description: `Channel ${channel} (\`#${channel.name}\`) was created.`,
      fields: [
        { name: 'Type', value: typeLabel, inline: true },
        { name: 'Created By', value: audit?.executor ? `<@${audit.executor.id}>` : 'Unknown', inline: true }
      ],
      footer: `Channel ID: ${channel.id}`,
      sourceChannelId: channel.id,
      auditSummary: `Channel #${channel.name} created (${typeLabel})`,
      auditMeta: { channelId: channel.id }
    });
  }
};
