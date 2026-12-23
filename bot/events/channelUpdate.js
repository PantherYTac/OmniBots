const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'channelUpdate',
  async execute(oldChannel, newChannel) {
    if (!newChannel?.guild) return;
    const changes = [];
    if (oldChannel.name !== newChannel.name) {
      changes.push({ name: 'Name', value: `\`#${oldChannel.name}\` -> \`#${newChannel.name}\``, inline: false });
    }
    if ((oldChannel.topic || '') !== (newChannel.topic || '')) {
      changes.push({ name: 'Topic', value: `${oldChannel.topic || '*None*'} -> ${newChannel.topic || '*None*'}`, inline: false });
    }
    if (oldChannel.rateLimitPerUser !== newChannel.rateLimitPerUser) {
      changes.push({ name: 'Slowmode', value: `${oldChannel.rateLimitPerUser || 0}s -> ${newChannel.rateLimitPerUser || 0}s`, inline: true });
    }
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id);
    if (audit?.executor) {
      changes.push({ name: 'Updated By', value: `<@${audit.executor.id}>`, inline: true });
    }

    await dispatchLogEvent({
      guild: newChannel.guild,
      eventKey: 'channel_update',
      title: 'Channel Updated',
      description: `Channel ${newChannel} was updated.`,
      fields: changes,
      footer: `Channel ID: ${newChannel.id}`,
      sourceChannelId: newChannel.id,
      auditSummary: `Channel #${newChannel.name} updated`,
      auditMeta: { channelId: newChannel.id }
    });
  }
};
