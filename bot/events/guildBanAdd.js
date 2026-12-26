const { AuditLogEvent } = require('discord.js');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');
const { checkAntiNukeEvent } = require('../utils/securityEngine');

module.exports = {
  name: 'guildBanAdd',
  async execute(ban) {
    const guild = ban?.guild;
    const user = ban?.user;
    if (!guild || !user) return;
    const audit = await fetchAuditExecutor(guild, AuditLogEvent.MemberBanAdd, user.id);
    if (audit?.executor?.id) {
      await checkAntiNukeEvent({
        guild,
        eventType: 'memberBan',
        actorId: audit.executor.id,
        targetId: user.id,
        reason: `Banned ${user.tag || user.id}`
      }).catch(() => {});
    }
    await dispatchLogEvent({
      guild,
      eventKey: 'member_ban',
      title: 'Member Banned',
      author: { name: user.tag || user.username, iconURL: user.displayAvatarURL?.() },
      description: `**${user.tag || user.username}** (\`${user.id}\`) was banned from the server.`,
      fields: [
        { name: 'Moderator', value: audit?.executor ? `<@${audit.executor.id}> (\`${audit.executor.tag}\`)` : 'Unknown', inline: true },
        { name: 'Reason', value: ban.reason || audit?.reason || 'No reason provided', inline: true }
      ],
      footer: `User ID: ${user.id}`,
      auditSummary: `${user.tag || user.id} banned`,
      auditMeta: { userId: user.id, moderatorId: audit?.executor?.id || null }
    });
  }
};
