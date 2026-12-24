/**
 * Event: guildMemberUpdate
 * Exact before -> after diff for nicknames, role adds/removes (with IDs), and timeouts
 */

const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor, clampField } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildMemberUpdate',
  async execute(oldMember, newMember) {
    if (!newMember?.guild) return;

    // 1. Nickname change
    if (oldMember.nickname !== newMember.nickname) {
      const audit = await fetchAuditExecutor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id, 8000);
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_nickname',
        title: 'Nickname Changed',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        thumbnail: newMember.user.displayAvatarURL?.({ size: 128 }) || '',
        fields: [
          { name: 'Before', value: clampField(oldMember.nickname || '*None (Username)*'), inline: true },
          { name: 'After', value: clampField(newMember.nickname || '*None (Username)*'), inline: true },
          ...(audit?.executor ? [{ name: 'Changed By', value: `<@${audit.executor.id}> (\`${audit.executor.id}\`)`, inline: true }] : [])
        ],
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} changed nickname`,
        auditMeta: { userId: newMember.id, before: oldMember.nickname || null, after: newMember.nickname || null }
      });
    }

    // 2. Timeout change (communicationDisabledUntilTimestamp)
    const oldTimeout = oldMember.communicationDisabledUntilTimestamp || 0;
    const newTimeout = newMember.communicationDisabledUntilTimestamp || 0;
    if (oldTimeout !== newTimeout) {
      const audit = await fetchAuditExecutor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id, 8000);
      const isActive = newTimeout > Date.now();
      const oldLabel = oldTimeout > Date.now() ? `<t:${Math.floor(oldTimeout / 1000)}:f>` : '*None*';
      const newLabel = isActive ? `<t:${Math.floor(newTimeout / 1000)}:f> (<t:${Math.floor(newTimeout / 1000)}:R>)` : '*None (Removed)*';
      await dispatchLogEvent({
        guild: newMember.guild,
        eventKey: 'member_timeout',
        title: isActive ? 'Member Timed Out' : 'Member Timeout Removed',
        author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
        thumbnail: newMember.user.displayAvatarURL?.({ size: 128 }) || '',
        description: `Timeout state changed for ${newMember}.`,
        fields: [
          { name: 'Before', value: oldLabel, inline: true },
          { name: 'After', value: newLabel, inline: true },
          ...(audit?.executor ? [{ name: 'Changed By', value: `<@${audit.executor.id}> (\`${audit.executor.id}\`)`, inline: true }] : []),
          ...(audit?.reason ? [{ name: 'Reason', value: clampField(audit.reason), inline: false }] : [])
        ],
        footer: `User ID: ${newMember.id}`,
        member: newMember,
        auditSummary: `${newMember.user.tag} timeout ${isActive ? 'applied' : 'removed'}`,
        auditMeta: { userId: newMember.id, before: oldTimeout, until: newTimeout }
      });
    }

    // 3. Roles added / removed independently (mentions + exact role IDs)
    const oldRoles = oldMember.roles.cache;
    const newRoles = newMember.roles.cache;
    const addedRoles = newRoles.filter(r => !oldRoles.has(r.id));
    const removedRoles = oldRoles.filter(r => !newRoles.has(r.id));

    if (addedRoles.size > 0 || removedRoles.size > 0) {
      const roleAudit = await fetchAuditExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id, 8000);

      if (addedRoles.size > 0) {
        const addedLines = addedRoles.map(r => `${r} (\`${r.id}\`)`).join('\n');
        await dispatchLogEvent({
          guild: newMember.guild,
          eventKey: 'member_role_add',
          title: 'Role Added to Member',
          author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
          thumbnail: newMember.user.displayAvatarURL?.({ size: 128 }) || '',
          description: `Roles updated for ${newMember}.`,
          fields: [
            { name: `Added (${addedRoles.size})`, value: clampField(addedLines), inline: false },
            ...(roleAudit?.executor ? [{ name: 'Changed By', value: `<@${roleAudit.executor.id}> (\`${roleAudit.executor.id}\`)`, inline: true }] : [])
          ],
          footer: `User ID: ${newMember.id}`,
          member: newMember,
          auditSummary: `${newMember.user.tag} gained ${addedRoles.size} role(s)`,
          auditMeta: { userId: newMember.id, roles: [...addedRoles.keys()] }
        });
      }

      if (removedRoles.size > 0) {
        const removedLines = removedRoles.map(r => `${r} (\`${r.id}\`)`).join('\n');
        await dispatchLogEvent({
          guild: newMember.guild,
          eventKey: 'member_role_remove',
          title: 'Role Removed from Member',
          author: { name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL?.() },
          thumbnail: newMember.user.displayAvatarURL?.({ size: 128 }) || '',
          description: `Roles updated for ${newMember}.`,
          fields: [
            { name: `Removed (${removedRoles.size})`, value: clampField(removedLines), inline: false },
            ...(roleAudit?.executor ? [{ name: 'Changed By', value: `<@${roleAudit.executor.id}> (\`${roleAudit.executor.id}\`)`, inline: true }] : [])
          ],
          footer: `User ID: ${newMember.id}`,
          member: newMember,
          auditSummary: `${newMember.user.tag} lost ${removedRoles.size} role(s)`,
          auditMeta: { userId: newMember.id, roles: [...removedRoles.keys()] }
        });
      }
    }
  }
};
