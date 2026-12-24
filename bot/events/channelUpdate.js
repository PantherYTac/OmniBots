/**
 * Event: channelUpdate
 * Exact diff for Name, Topic, Slowmode, NSFW, Category, Bitrate/User Limit & Permission Overwrites
 */

const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor, buildChannelUpdateDiff } = require('../../modules/eventLogger');

module.exports = {
  name: 'channelUpdate',
  async execute(oldChannel, newChannel) {
    if (!newChannel?.guild) return;

    const changes = buildChannelUpdateDiff(oldChannel, newChannel);
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id, 8000);
    if (audit?.executor) {
      changes.push({ name: 'Changed By', value: `<@${audit.executor.id}> (\`${audit.executor.id}\`)`, inline: true });
    }

    await dispatchLogEvent({
      guild: newChannel.guild,
      eventKey: 'channel_update',
      title: 'Channel Updated',
      description: `Channel ${newChannel} (\`${newChannel.id}\`) was updated.`,
      fields: changes,
      footer: `Channel ID: ${newChannel.id}`,
      sourceChannelId: newChannel.id,
      auditSummary: `Channel #${newChannel.name} updated`,
      auditMeta: { channelId: newChannel.id, executorId: audit?.executor?.id || null }
    });
  }
};
