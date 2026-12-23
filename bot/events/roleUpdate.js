const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'roleUpdate',
  async execute(oldRole, newRole) {
    if (!newRole?.guild) return;
    const changes = [];
    if (oldRole.name !== newRole.name) {
      changes.push({ name: 'Name', value: `\`${oldRole.name}\` -> \`${newRole.name}\``, inline: false });
    }
    if (oldRole.hexColor !== newRole.hexColor) {
      changes.push({ name: 'Color', value: `\`${oldRole.hexColor}\` -> \`${newRole.hexColor}\``, inline: true });
    }
    if (oldRole.hoist !== newRole.hoist) {
      changes.push({ name: 'Hoisted', value: `${oldRole.hoist} -> ${newRole.hoist}`, inline: true });
    }
    if (oldRole.mentionable !== newRole.mentionable) {
      changes.push({ name: 'Mentionable', value: `${oldRole.mentionable} -> ${newRole.mentionable}`, inline: true });
    }
    if (oldRole.permissions?.bitfield !== newRole.permissions?.bitfield) {
      changes.push({ name: 'Permissions', value: 'Role permission bitfield was modified.', inline: false });
    }
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
    if (audit?.executor) {
      changes.push({ name: 'Updated By', value: `<@${audit.executor.id}>`, inline: true });
    }

    await dispatchLogEvent({
      guild: newRole.guild,
      eventKey: 'role_update',
      title: 'Role Updated',
      description: `Role ${newRole} was updated.`,
      fields: changes,
      footer: `Role ID: ${newRole.id}`,
      auditSummary: `Role @${newRole.name} updated`,
      auditMeta: { roleId: newRole.id }
    });
  }
};
