/**
 * Event: voiceStateUpdate
 * Join-to-Create temp channels, voice-linked roles, and exact voice move/mute/deafen diff logs
 */

const { AuditLogEvent } = require('discord.js');
const { db } = require('../../shared');
const { handleVoiceState } = require('../utils/tempVoiceManager');
const logger = require('../../shared/utils/logger');
const { dispatchLogEvent, fetchAuditExecutor, buildVoiceUpdateDiff } = require('../../modules/eventLogger');

module.exports = {
  name: 'voiceStateUpdate',
  async execute(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;
    if (!guild || !member) return;

    await handleVoiceState(oldState, newState);

    const guildSettings = await db.guilds.get(guild.id);

    if (Array.isArray(guildSettings.voiceRoles) && guildSettings.voiceRoles.length > 0) {
      try {
        for (const vr of guildSettings.voiceRoles) {
          const role = guild.roles.cache.get(vr.roleId);
          if (!role) continue;
          if (newState.channelId === vr.voiceChannelId && oldState.channelId !== vr.voiceChannelId) {
            await member.roles.add(role).catch(() => {});
          } else if (oldState.channelId === vr.voiceChannelId && newState.channelId !== vr.voiceChannelId) {
            await member.roles.remove(role).catch(() => {});
          }
        }
      } catch (err) {
        logger.error('Failed to update voice-linked roles', err, 'VOICE_ROLES');
      }
    }

    const diff = buildVoiceUpdateDiff(oldState, newState);

    if (!oldState.channelId && newState.channelId) {
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_join',
        title: 'Voice Channel Joined',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} joined voice channel ${newState.channel}.`,
        fields: [{ name: 'Channel', value: `${newState.channel} (\`${newState.channelId}\`)`, inline: true }],
        footer: `User ID: ${member.id}`,
        sourceChannelId: newState.channelId,
        member,
        auditSummary: `${member.user?.tag || member.id} joined voice #${newState.channel?.name || newState.channelId}`
      });
    } else if (oldState.channelId && !newState.channelId) {
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_leave',
        title: 'Voice Channel Left',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} left voice channel ${oldState.channel}.`,
        fields: [{ name: 'Channel', value: `${oldState.channel} (\`${oldState.channelId}\`)`, inline: true }],
        footer: `User ID: ${member.id}`,
        sourceChannelId: oldState.channelId,
        member,
        auditSummary: `${member.user?.tag || member.id} left voice #${oldState.channel?.name || oldState.channelId}`
      });
    } else if (diff.move) {
      const moveAudit = await fetchAuditExecutor(guild, AuditLogEvent.MemberMove, member.id, 8000);
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_move',
        title: 'Voice Channel Moved',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} switched voice channels.`,
        fields: [
          { name: 'From Channel', value: `${diff.move.from} (\`${oldState.channelId}\`)`, inline: true },
          { name: 'To Channel', value: `${diff.move.to} (\`${newState.channelId}\`)`, inline: true },
          ...(moveAudit?.executor ? [{ name: 'Changed By', value: `<@${moveAudit.executor.id}> (\`${moveAudit.executor.id}\`)`, inline: true }] : [])
        ],
        footer: `User ID: ${member.id}`,
        sourceChannelId: newState.channelId,
        member,
        auditSummary: `${member.user?.tag || member.id} moved voice channels`
      });
    }

    if (diff.audioChanges.length > 0) {
      const audioFields = [...diff.audioChanges];
      if (diff.hasServerMod) {
        const modAudit = await fetchAuditExecutor(guild, AuditLogEvent.MemberUpdate, member.id, 8000);
        if (modAudit?.executor) {
          audioFields.push({ name: 'Changed By', value: `<@${modAudit.executor.id}> (\`${modAudit.executor.id}\`)`, inline: true });
        }
      }
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_mute_deafen',
        title: 'Voice Mute / Deafen Updated',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `Audio state updated for ${member}.`,
        fields: audioFields,
        footer: `User ID: ${member.id}`,
        sourceChannelId: newState.channelId || oldState.channelId || null,
        member,
        auditSummary: `${member.user?.tag || member.id} voice audio updated`
      });
    }
  }
};
