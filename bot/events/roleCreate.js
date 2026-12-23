const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'roleCreate',
  async execute(role) {
    if (!role?.guild) return;
    const audit = await fetchAuditExecutor(role.guild, AuditLogEvent.RoleCreate, role.id);
    await dispatchLogEvent({
      guild: role.guild,
      eventKey: 'role_create',
      title: 'Role Created',
      description: `Role ${role} (\`@${role.name}\`) was created.`,
      fields: [
        { name: 'Color', value: role.hexColor || '#000000', inline: true },
        { name: 'Created By', value: audit?.executor ? `<@${audit.executor.id}>` : 'Unknown', inline: true }
      ],
      footer: `Role ID: ${role.id}`,
      auditSummary: `Role @${role.name} created`,
      auditMeta: { roleId: role.id }
    });
  }
};
