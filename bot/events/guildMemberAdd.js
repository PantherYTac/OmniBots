/**
 * Event: guildMemberAdd
 * Autoroles, Sticky Roles restoration, Welcome messages, Audit logging
 */

const { AttachmentBuilder, AuditLogEvent } = require('discord.js');
const { createRichEmbed } = require('../utils/embedBuilder');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');
const { trackMemberJoin } = require('../utils/inviteTracker');
const { generateInviteCard } = require('../utils/inviteCard');
const { sendMemberGreetingDM } = require('../utils/dmHelper');
const { registerMemberProbation } = require('../utils/probationGate');
const { handleMemberJoinSecurity, checkAntiNukeEvent } = require('../utils/securityEngine');
const { sendWelcomeMessage } = require('../../modules/welcome');
const { applyAutoRolesForMember } = require('../../modules/autorole');
const { dispatchLogEvent, fetchAuditExecutor } = require('../../modules/eventLogger');

module.exports = {
  name: 'guildMemberAdd',
  async execute(member, client) {
    const guildSettings = await db.guilds.get(member.guild.id);

    // 00. Anti-Raid, Account Age Filter & Anti-Nuke Unauthorized Bot Add Check
    try {
      if (member.user?.bot) {
        const audit = await fetchAuditExecutor(member.guild, AuditLogEvent.BotAdd, member.id, 5000).catch(() => null);
        if (audit?.executor?.id) {
          await checkAntiNukeEvent({
            guild: member.guild,
            eventType: 'botAdd',
            actorId: audit.executor.id,
            targetId: member.id,
            reason: `Unauthorized bot added: ${member.user.tag || member.id}`,
            guildSettings
          }).catch(() => {});
        }
      }
      await handleMemberJoinSecurity(member);
    } catch (secErr) {
      logger.warn(`Join security check error: ${secErr.message}`, 'SECURITY');
    }

    // 0. Invite Tracking & Attribution Engine + Silent Probation Registration
    const inviteData = await trackMemberJoin(member);
    await registerMemberProbation(member);

    // 1. AutoRole Rules (guild_autoroles with delay, hierarchy check & optional logging) + legacy fallback
    try {
      const handledIds = await applyAutoRolesForMember(member);
      const isBot = member.user.bot;
      const legacyRoleList = isBot
        ? (guildSettings.autoroles?.botRoles || [])
        : (guildSettings.autoroles?.memberRoles || []);

      for (const roleId of legacyRoleList) {
        if (handledIds.has(String(roleId))) continue;
        const role = member.guild.roles.cache.get(roleId);
        if (role && !role.managed && role.id !== member.guild.id) {
          const highestPos = member.guild.members?.me?.roles?.highest?.position;
          if (typeof highestPos !== 'number' || role.position < highestPos) {
            await member.roles.add(role, 'AutoRole on join').catch(() => {});
          }
        }
      }
    } catch (err) {
      logger.error('Failed to assign autoroles', err, 'AUTOROLE');
    }

    // 2. Sticky Roles Restoration
    if (guildSettings.modules?.moderation && guildSettings.stickyRoles?.enabled) {
      try {
        const savedRoles = await db.stickyRoles.get(member.guild.id, member.id);
        if (Array.isArray(savedRoles) && savedRoles.length > 0) {
          for (const roleId of savedRoles) {
            const role = member.guild.roles.cache.get(roleId);
            if (role && !role.managed) {
              await member.roles.add(role).catch(() => {});
            }
          }
        }
      } catch (err) {
        logger.error('Failed to restore sticky roles', err, 'STICKY_ROLES');
      }
    }

    // 3. Welcome & Invite Announcer Messages
    const inviterMention = inviteData?.inviterUser ? `<@${inviteData.inviterUser.id}>` : (inviteData?.isVanity ? 'Vanity URL' : 'Direct / Unknown');
    const inviterTag = inviteData?.inviterUser ? inviteData.inviterUser.tag : (inviteData?.isVanity ? 'Vanity URL' : 'Direct / Unknown');
    const inviterCount = inviteData?.netInvites != null ? inviteData.netInvites.toString() : '0';
    const inviteCodeStr = inviteData?.code || 'N/A';

    // 3a. Upgraded Invite Tracker Join Announcer
    const inviteConf = guildSettings.inviteTracking || {};
    const joinChanId = inviteConf.joinChannelId;
    if (inviteConf.enabled !== false && joinChanId) {
      try {
        const joinChan = member.guild.channels.cache.get(joinChanId);
        if (joinChan && joinChan.isTextBased()) {
          const defaultDesc = 'Welcome {user} (**{user.tag}**) to **{server}**!\n\n📨 **Invited by:** {inviter} (**{inviter.tag}**)\n🏆 **Inviter Total:** **{inviter.invites}** invites (`{invite.code}`)\n👥 **Member Count:** #{member_count}';
          const rawDesc = inviteConf.joinEmbed?.description || defaultDesc;
          const desc = rawDesc
            .replace(/\{user\}/g, `${member}`)
            .replace(/\{user\.tag\}/g, member.user.tag)
            .replace(/\{server\}/g, member.guild.name)
            .replace(/\{member_count\}/g, member.guild.memberCount.toString())
            .replace(/\{inviter\}/g, inviterMention)
            .replace(/\{inviter\.tag\}/g, inviterTag)
            .replace(/\{inviter\.invites\}/g, inviterCount)
            .replace(/\{invite\.code\}/g, inviteCodeStr);

          const authorText = inviteConf.joinEmbed?.author || 'New Member Arrived!';
          const accentColor = inviteConf.joinAccentColor || inviteConf.joinEmbed?.color || '#5865F2';

          const embed = createRichEmbed({ author: {
              name: authorText,
              iconURL: member.guild.iconURL() || undefined
            }, thumbnail: member.user.displayAvatarURL({ size: 256 }), description: desc, color: accentColor, module: "Welcome" });

          const files = [];
          if (inviteConf.joinCardEnabled !== false) {
            try {
              const cardBuffer = await generateInviteCard({
                member,
                inviterUser: inviteData?.inviterUser,
                inviterRecord: inviteData?.inviterRecord,
                code: inviteCodeStr,
                memberCount: member.guild.memberCount,
                accentColor,
                gradientStart: inviteConf.joinGradientStart || '#0B0E14',
                gradientEnd: inviteConf.joinGradientEnd || '#131823'
              });
              if (cardBuffer) {
                files.push(new AttachmentBuilder(cardBuffer, { name: 'invite-card.png' }));
                embed.setImage('attachment://invite-card.png');
              }
            } catch (cardErr) {
              logger.error('Failed generating invite card', cardErr, 'INVITES');
            }
          }

          await joinChan.send({ embeds: [embed], files }).catch(() => {});
        }
      } catch (err) {
        logger.error('Failed to send invite join announcement', err, 'INVITES');
      }
    }

    // 3b. Fixed Welcome Message via /modules/welcome.js (fetch fallback, permission check, 3 output modes)
    await sendWelcomeMessage({
      member,
      guildSettings,
      inviteData,
      skipIfMatchesChannelId: joinChanId
    });

    // 3c. Welcome Direct Message (Plain Text or Custom Embed with silent 50007 trap)
    await sendMemberGreetingDM(member, guildSettings, 'welcome');

    // 4. Granular Event Logging (member_join)
    const accountCreated = Math.floor(member.user.createdTimestamp / 1000);
    const inviterDesc = inviteData?.inviterUser
      ? `<@${inviteData.inviterUser.id}> (\`${inviteData.inviterUser.tag}\`)`
      : (inviteData?.isVanity ? 'Vanity URL' : 'Direct / Unknown');
    const fakeBadge = inviteData?.isFake ? ' *(New Account < 7d)*' : '';

    await dispatchLogEvent({
      guild: member.guild,
      eventKey: 'member_join',
      title: 'Member Joined',
      author: { name: member.user.tag, iconURL: member.user.displayAvatarURL?.() },
      thumbnail: member.user.displayAvatarURL?.({ size: 256 }) || '',
      description:
        `${member} joined the server.\n\n` +
        `• **Account Created:** <t:${accountCreated}:R> (<t:${accountCreated}:f>)\n` +
        `• **Invited By:** ${inviterDesc}\n` +
        `• **Invite Code:** \`${inviteData?.code || 'N/A'}\`\n` +
        `• **Inviter Total Net:** ${inviteData?.netInvites ?? 0}${fakeBadge}\n` +
        `• **Member Count:** ${member.guild.memberCount}`,
      footer: `User ID: ${member.id}`,
      member,
      auditSummary: `${member.user.tag} joined the server`,
      auditMeta: {
        userId: member.id,
        createdTimestamp: member.user.createdTimestamp,
        inviterId: inviteData?.inviterUser?.id || (inviteData?.isVanity ? 'VANITY' : null),
        code: inviteData?.code,
        isFake: inviteData?.isFake
      }
    });
  }
};
