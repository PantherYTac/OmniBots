/**
 * Event: guildUpdate
 * Exact diff for Server Name, Description, Verification Level, AFK Channel/Timeout, System Channel, Vanity, Icon & Banner
 */

const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor, buildServerUpdateDiff } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildUpdate',
  async execute(oldGuild, newGuild) {
    if (!newGuild) return;

    const changes = buildServerUpdateDiff(oldGuild, newGuild);
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id, 8000);
    if (audit?.executor) {
      changes.push({ name: 'Changed By', value: `<@${audit.executor.id}> (\`${audit.executor.id}\`)`, inline: true });
    }

    await dispatchLogEvent({
      guild: newGuild,
      eventKey: 'server_update',
      title: 'Server Updated',
      description: `Server settings for **${newGuild.name}** were modified.`,
      fields: changes,
      thumbnail: typeof newGuild.iconURL === 'function' ? (newGuild.iconURL({ size: 256 }) || '') : '',
      footer: `Guild ID: ${newGuild.id}`,
      auditSummary: `Server ${newGuild.name} settings updated`,
      auditMeta: { guildId: newGuild.id, executorId: audit?.executor?.id || null }
    });
  }
};
