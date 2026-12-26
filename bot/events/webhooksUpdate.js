/**
 * Event: webhooksUpdate
 * Monitors webhook creation bursts for Anti-Nuke protection (Premium)
 */

const { AuditLogEvent } = require('discord.js');
const { fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'webhooksUpdate',
  async execute(channel) {
    if (!channel?.guild) return;
    const audit = await fetchAuditExecutor(channel.guild, AuditLogEvent.WebhookCreate, null, 5000).catch(() => null);
    if (!audit?.executor?.id) return;
    await checkAntiNukeEvent({
      guild: channel.guild,
      eventType: 'webhookSpam',
      actorId: audit.executor.id,
      targetId: channel.id,
      reason: `Webhook updated/created in #${channel.name || channel.id}`
    }).catch(() => {});
  }
};
