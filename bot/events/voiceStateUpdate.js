/**
 * Event: voiceStateUpdate
 * Join-to-Create temp channels, voice-linked roles, and granular voice audit logging
 */

const { db } = require('../../shared');
const { handleVoiceState } = require('../utils/tempVoiceManager');
const logger = require('../../shared/utils/logger');
const { dispatchLogEvent } = require('../../modules/eventLogger');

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

    if (!oldState.channelId && newState.channelId) {
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_join',
        title: 'Voice Channel Joined',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} joined voice channel ${newState.channel}.`,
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
        footer: `User ID: ${member.id}`,
        sourceChannelId: oldState.channelId,
        member,
        auditSummary: `${member.user?.tag || member.id} left voice #${oldState.channel?.name || oldState.channelId}`
      });
    } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_move',
        title: 'Voice Channel Moved',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} moved from ${oldState.channel} to ${newState.channel}.`,
        footer: `User ID: ${member.id}`,
        sourceChannelId: newState.channelId,
        member,
        auditSummary: `${member.user?.tag || member.id} moved voice channels`
      });
    }

    // Voice mute / deafen state changes
    const muteChanges = [];
    if (oldState.serverMute !== newState.serverMute) muteChanges.push(`Server Mute: ${newState.serverMute ? 'On' : 'Off'}`);
    if (oldState.serverDeaf !== newState.serverDeaf) muteChanges.push(`Server Deafen: ${newState.serverDeaf ? 'On' : 'Off'}`);
    if (oldState.selfMute !== newState.selfMute) muteChanges.push(`Self Mute: ${newState.selfMute ? 'On' : 'Off'}`);
    if (oldState.selfDeaf !== newState.selfDeaf) muteChanges.push(`Self Deafen: ${newState.selfDeaf ? 'On' : 'Off'}`);
    if (muteChanges.length > 0) {
      await dispatchLogEvent({
        guild,
        eventKey: 'voice_mute_deafen',
        title: 'Voice Mute / Deafen Updated',
        author: { name: member.user?.tag || 'Member', iconURL: member.user?.displayAvatarURL?.() },
        description: `${member} updated audio state: ${muteChanges.join(' • ')}`,
        footer: `User ID: ${member.id}`,
        sourceChannelId: newState.channelId || oldState.channelId || null,
        member,
        auditSummary: `${member.user?.tag || member.id} voice state (${muteChanges.join(', ')})`
      });
    }
  }
};
