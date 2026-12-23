const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildBanRemove',
  async execute(ban) {
    const guild = ban?.guild;
    const user = ban?.user;
    if (!guild || !user) return;
    const audit = await fetchAuditExecutor(guild, AuditLogEvent.MemberBanRemove, user.id);
    await dispatchLogEvent({
      guild,
      eventKey: 'member_unban',
      title: 'Member Unbanned',
      author: { name: user.tag || user.username, iconURL: user.displayAvatarURL?.() },
      description: `**${user.tag || user.username}** (\`${user.id}\`) was unbanned.`,
      fields: [
        { name: 'Moderator', value: audit?.executor ? `<@${audit.executor.id}> (\`${audit.executor.tag}\`)` : 'Unknown', inline: true },
        { name: 'Reason', value: audit?.reason || 'No reason provided', inline: true }
      ],
      footer: `User ID: ${user.id}`,
      auditSummary: `${user.tag || user.id} unbanned`,
      auditMeta: { userId: user.id, moderatorId: audit?.executor?.id || null }
    });
  }
};
