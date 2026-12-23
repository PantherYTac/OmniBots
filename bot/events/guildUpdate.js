const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildUpdate',
  async execute(oldGuild, newGuild) {
    if (!newGuild) return;
    const changes = [];
    if (oldGuild.name !== newGuild.name) {
      changes.push({ name: 'Server Name', value: `\`${oldGuild.name}\` -> \`${newGuild.name}\``, inline: false });
    }
    if (oldGuild.icon !== newGuild.icon) {
      changes.push({ name: 'Server Icon', value: 'Icon image was updated.', inline: true });
    }
    if (oldGuild.vanityURLCode !== newGuild.vanityURLCode) {
      changes.push({ name: 'Vanity URL', value: `${oldGuild.vanityURLCode || '*None*'} -> ${newGuild.vanityURLCode || '*None*'}`, inline: true });
    }
    if (oldGuild.verificationLevel !== newGuild.verificationLevel) {
      changes.push({ name: 'Verification Level', value: `${oldGuild.verificationLevel} -> ${newGuild.verificationLevel}`, inline: true });
    }
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id);
    if (audit?.executor) {
      changes.push({ name: 'Updated By', value: `<@${audit.executor.id}>`, inline: true });
    }

    await dispatchLogEvent({
      guild: newGuild,
      eventKey: 'server_update',
      title: 'Server Updated',
      description: `Server configuration for **${newGuild.name}** was modified.`,
      fields: changes,
      thumbnail: typeof newGuild.iconURL === 'function' ? (newGuild.iconURL({ size: 256 }) || '') : '',
      footer: `Guild ID: ${newGuild.id}`,
      auditSummary: `Server ${newGuild.name} settings updated`,
      auditMeta: { guildId: newGuild.id }
    });
  }
};
