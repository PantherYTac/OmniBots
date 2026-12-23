/**
 * Event: guildMemberUpdate
 * Granular event logging for nicknames, role adds/removes, and timeouts
 */

const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildMemberUpdate',
  async execute(oldMember, newMember) {
    if (!newMember?.guild) return;

    // 1. Nickname change
    if (oldMember.nickname !== newMember.nickname) {
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_nickname',
        title: 'Nickname Changed',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        fields: [
          { name: 'Before', value: oldMember.nickname || '*None (Username)*', inline: true },
          { name: 'After', value: newMember.nickname || '*None (Username)*', inline: true }
        ],
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} changed nickname`,
        auditMeta: { userId: newMember.id }
      });
    }

    // 2. Timeout change (communicationDisabledUntilTimestamp)
    const oldTimeout = oldMember.communicationDisabledUntilTimestamp || 0;
    const newTimeout = newMember.communicationDisabledUntilTimestamp || 0;
    if (oldTimeout !== newTimeout) {
      const audit = await fetchAuditExecutor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
      const isActive = newTimeout > Date.now();
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_timeout',
        title: isActive ? 'Member Timed Out' : 'Member Timeout Removed',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        description: isActive
          ? `${newMember} was timed out until <t:${Math.floor(newTimeout / 1000)}:f>.`
          : `Timeout was lifted for ${newMember}.`,
        fields: [
          ...(audit?.executor ? [{ name: 'Moderator', value: `<@${audit.executor.id}>`, inline: true }] : []),
          ...(audit?.reason ? [{ name: 'Reason', value: audit.reason, inline: true }] : [])
        ],
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} timeout ${isActive ? 'applied' : 'removed'}`,
        auditMeta: { userId: newMember.id, until: newTimeout }
      });
    }

    // 3. Roles added / removed independently
    const oldRoles = oldMember.roles.cache;
    const newRoles = newMember.roles.cache;
    const addedRoles = newRoles.filter(r => !oldRoles.has(r.id));
    const removedRoles = oldRoles.filter(r => !newRoles.has(r.id));

    if (addedRoles.size > 0) {
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_role_add',
        title: 'Role Added to Member',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        description: `${newMember} received role(s): ${addedRoles.map(r => `${r}`).join(', ')}`,
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} gained ${addedRoles.size} role(s)`,
        auditMeta: { userId: newMember.id, roles: [...addedRoles.keys()] }
      });
    }

    if (removedRoles.size > 0) {
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_role_remove',
        title: 'Role Removed from Member',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        description: `${newMember} lost role(s): ${removedRoles.map(r => `${r}`).join(', ')}`,
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} lost ${removedRoles.size} role(s)`,
        auditMeta: { userId: newMember.id, roles: [...removedRoles.keys()] }
      });
    }
  }
};
