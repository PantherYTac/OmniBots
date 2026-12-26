/**
 * Event: roleUpdate
 * Exact diff for Name, Color, Hoisted, Mentionable, Position & Added/Removed Permissions
 */

const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor, buildRoleUpdateDiff } = require('../../modules/eventLogger');
const { checkAntiNukeEvent, hasAddedDangerousPerms } = require('../utils/securityEngine');

module.exports = {
  name: 'roleUpdate',
  async execute(oldRole, newRole) {
    if (!newRole?.guild) return;

    const changes = buildRoleUpdateDiff(oldRole, newRole);
    if (changes.length === 0) return;

    const audit = await fetchAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, 8000);
    const addedDanger = hasAddedDangerousPerms(oldRole, newRole);
    if (addedDanger.length > 0 && audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild: newRole.guild,
        eventType: 'dangerousPerms',
        actorId: audit.executor.id,
        targetId: newRole.id,
        reason: `Granted ${addedDanger.join(', ')} on @${newRole.name}`
      }).catch(() => {});
    }
    if (audit?.executor) {
      changes.push({ name: 'Changed By', value: `<@${audit.executor.id}> (\`${audit.executor.id}\`)`, inline: true });
    }

    await dispatchLogEvent({
      guild: newRole.guild,
      eventKey: 'role_update',
      title: 'Role Updated',
      color: newRole.hexColor && newRole.hexColor !== '#000000' ? newRole.hexColor : undefined,
      description: `Role ${newRole} (\`${newRole.id}\`) was updated.`,
      fields: changes,
      footer: `Role ID: ${newRole.id}`,
      auditSummary: `Role @${newRole.name} updated`,
      auditMeta: { roleId: newRole.id, executorId: audit?.executor?.id || null }
    });
  }
};
