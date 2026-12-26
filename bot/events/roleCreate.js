const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'roleCreate',
  async execute(role) {
    if (!role?.guild) return;
    const audit = await fetchAuditExecutor(role.guild, AuditLogEvent.RoleCreate, role.id);
    if (audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild: role.guild,
        eventType: 'roleCreate',
        actorId: audit.executor.id,
        targetId: role.id,
        reason: `Created role @${role.name || role.id}`
      }).catch(() => {});
    }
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
