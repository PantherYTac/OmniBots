const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'roleDelete',
  async execute(role) {
    if (!role?.guild) return;
    const audit = await fetchAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
    if (audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild: role.guild,
        eventType: 'roleDelete',
        actorId: audit.executor.id,
        targetId: role.id,
        reason: `Deleted role @${role.name || role.id}`
      }).catch(() => {});
    }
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
