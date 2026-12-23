const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'roleDelete',
  async execute(role) {
    if (!role?.guild) return;
    const audit = await fetchAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
    await dispatchLogEvent({
      guild: role.guild,
      eventKey: 'role_delete',
      title: 'Role Deleted',
      description: `Role \`@${role.name}\` was deleted.`,
      fields: [
        { name: 'Color', value: role.hexColor || '#000000', inline: true },
        { name: 'Deleted By', value: audit?.executor ? `<@${audit.executor.id}>` : 'Unknown', inline: true }
      ],
      footer: `Role ID: ${role.id}`,
      auditSummary: `Role @${role.name} deleted`,
      auditMeta: { roleId: role.id }
    });
  }
};
