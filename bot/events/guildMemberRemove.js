/**
 * Event: guildMemberRemove
 * Sticky Roles saving, farewell messages, audit logging
 */

const { AuditLogEvent } = require('discord.js');
const { createRichEmbed } = require('../utils/embedBuilder');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');
const { trackMemberLeave } = require('../utils/inviteTracker');
const { sendMemberGreetingDM } = require('../utils/dmHelper');
const { checkAntiNukeEvent } = require('../utils/securityEngine');
const { sendFarewellMessage } = require('../../modules/welcome');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildMemberRemove',
  async execute(member, client) {
    const guildSettings = await db.guilds.get(member.guild.id);

    // 00. Anti-Nuke Mass Kick Check (Premium)
    try {
      const audit = await fetchAuditExecutor(member.guild, AuditLogEvent.MemberKick, member.id, 4000).catch(() => null);
      if (audit?.executor?.id) {
        await checkAntiNukeEvent({
          guild: member.guild,
          eventType: 'memberKick',
          actorId: audit.executor.id,
          targetId: member.id,
          reason: `Kicked ${member.user?.tag || member.id}`,
          guildSettings
        }).catch(() => {});
      }
    } catch {}

    // 0. Attribute member leave to original inviter
    const leaveData = await trackMemberLeave(member);
    await db.inviteMembers.remove(member.guild.id, member.id);

    // 1. Save Sticky Roles
    if (guildSettings.modules?.moderation && guildSettings.stickyRoles?.enabled) {
      try {
        const rolesToSave = member.roles.cache
          .filter(r => r.id !== member.guild.id && !r.managed)
          .map(r => r.id);

        if (rolesToSave.length > 0) {
          await db.stickyRoles.set(member.guild.id, member.id, rolesToSave);
        }
      } catch (err) {
        logger.error('Failed to save sticky roles', err, 'STICKY_ROLES');
      }
    }

    // 2. Farewell & Invite Announcer Messages
    const inviterTag = leaveData?.inviterUser ? leaveData.inviterUser.tag : (leaveData?.inviterId ? `User (${leaveData.inviterId})` : 'Direct / Unknown');
    const inviterCount = leaveData?.updatedRecord?.total != null ? leaveData.updatedRecord.total.toString() : '0';

    // 2a. Upgraded Invite Tracker Leave Announcer
    const inviteConf = guildSettings.inviteTracking || {};
    const leaveChanId = inviteConf.leaveChannelId;
    if (inviteConf.enabled !== false && leaveChanId) {
      try {
        const leaveChan = member.guild.channels.cache.get(leaveChanId);
        if (leaveChan && leaveChan.isTextBased()) {
          const defaultDesc = '**{user.tag}** has left the server.\nInvited by **{inviter.tag}** — they now have **{inviter.invites}** invites.';
          const rawDesc = inviteConf.leaveEmbed?.description || defaultDesc;
          const desc = rawDesc
            .replace(/\{user\}/g, `**${member.user.tag}**`)
            .replace(/\{user\.tag\}/g, member.user.tag)
            .replace(/\{server\}/g, member.guild.name)
            .replace(/\{member_count\}/g, member.guild.memberCount.toString())
            .replace(/\{inviter\}/g, inviterTag)
            .replace(/\{inviter\.tag\}/g, inviterTag)
            .replace(/\{inviter\.invites\}/g, inviterCount);

          const embed = createRichEmbed({ description: desc, color: inviteConf.leaveEmbed?.color || '#EF4444', module: "Farewell" });

          await leaveChan.send({ embeds: [embed] }).catch(() => {});
        }
      } catch (err) {
        logger.error('Failed to send invite leave announcement', err, 'INVITES');
      }
    }

    // 2b. Fixed Farewell Message via /modules/welcome.js (fetch fallback, permission check, 3 output modes)
    await sendFarewellMessage({
      member,
      guildSettings,
      leaveData,
      skipIfMatchesChannelId: leaveChanId
    });

    // 2c. Farewell Direct Message (Plain Text or Custom Embed with silent 50007 trap)
    if (guildSettings.modules?.farewell !== false) {
      await sendMemberGreetingDM(member, guildSettings, 'farewell');
    }

    // 3. Granular Event Logging (member_leave)
    const joinedAt = member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : 'Unknown';
    const inviterNote = leaveData?.inviterId ? `\n• **Originally Invited By:** <@${leaveData.inviterId}>` : '';
    await dispatchLogEvent({
      guild: member.guild,
      eventKey: 'member_leave',
      title: 'Member Left',
      author: { name: member.user.tag, iconURL: member.user.displayAvatarURL?.() },
      thumbnail: member.user.displayAvatarURL?.({ size: 256 }) || '',
      description: `${member.user.tag} left the server.\n\n• **Joined:** ${joinedAt}\n• **Remaining Members:** ${member.guild.memberCount}${inviterNote}`,
      footer: `User ID: ${member.id}`,
      member,
      auditSummary: `${member.user.tag} left the server`,
      auditMeta: { userId: member.id, inviterId: leaveData?.inviterId || null }
    });
  }
};
