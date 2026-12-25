/**
 * Temporary Join-to-Create Voice Channel Manager
 * Supports multiple Join-to-Create hub channels per guild, customizable templates,
 * bitrate, user limit, auto-delete when empty, and customizable control panel embeds
 * routed through createRichEmbed() with zero OmniBots branding.
 */

const { ChannelType, PermissionsBitField, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

// Map of temporary channel ID -> { ownerId, autoDeleteEmpty }
const activeTempChannels = new Map();

function normalizeTempVoiceHubs(guildSettings) {
  const tv = guildSettings?.tempVoice || {};
  if (Array.isArray(tv.hubs) && tv.hubs.length > 0) {
    return tv.hubs;
  }
  if (tv.creatorChannelId) {
    return [
      {
        id: 'hub_legacy_default',
        hubChannelId: String(tv.creatorChannelId),
        categoryChannelId: String(tv.categoryChannelId || ''),
        nameTemplate: tv.nameTemplate || "{user}'s Channel",
        userLimit: Number(tv.userLimit) || 0,
        bitrate: Number(tv.bitrate) || 64,
        autoDeleteEmpty: tv.autoDeleteEmpty !== false,
        controlPanelEnabled: tv.controlPanelEnabled !== false,
        panelEmbed: tv.panelEmbed || {},
        enabled: Boolean(tv.enabled)
      }
    ];
  }
  return [];
}

function buildTempVoicePanelEmbed(hub, member, guild, client) {
  const pe = hub?.panelEmbed || {};
  return createRichEmbed({
    guild,
    client,
    color: pe.color || '#6366F1',
    author: pe.authorName
      ? { name: pe.authorName, iconURL: pe.authorIconUrl || undefined, url: pe.authorUrl || undefined }
      : undefined,
    title: pe.title || 'Voice Channel Controls',
    url: pe.titleUrl || pe.url || undefined,
    description: pe.description || `Welcome to your temporary voice channel, ${member}. Use the buttons below to manage access, capacity, visibility, or members.`,
    thumbnail: pe.thumbnailUrl || member?.user?.displayAvatarURL?.({ size: 256 }) || undefined,
    image: pe.imageUrl || pe.bannerUrl || undefined,
    fields: Array.isArray(pe.fields) && pe.fields.length > 0
      ? pe.fields
      : [
          { name: 'Lock / Unlock', value: 'Control who can join this channel', inline: true },
          { name: 'Hide / Show', value: 'Toggle visibility to @everyone', inline: true },
          { name: 'Rename / Limit', value: 'Edit title or max capacity', inline: true },
          { name: 'Kick', value: 'Disconnect a member by User ID', inline: true }
        ],
    footer: pe.footerText
      ? { text: pe.footerText, iconURL: pe.footerIconUrl || undefined }
      : { text: hub.autoDeleteEmpty !== false ? 'Auto-deletes when empty' : (guild?.name || 'Voice Controls') },
    timestamp: pe.timestamp === false ? false : Date.now()
  });
}

function buildTempVoiceControlRows(channelId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vc_ctrl:lock:${channelId}`).setLabel('Lock').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`vc_ctrl:unlock:${channelId}`).setLabel('Unlock').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`vc_ctrl:hide:${channelId}`).setLabel('Hide / Show').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`vc_ctrl:limit:${channelId}`).setLabel('Limit').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`vc_ctrl:rename:${channelId}`).setLabel('Rename').setStyle(ButtonStyle.Primary)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`vc_ctrl:kick:${channelId}`).setLabel('Kick User').setStyle(ButtonStyle.Danger)
    )
  ];
}

function formatTempChannelName(template, member) {
  const safeTpl = String(template || "{user}'s Channel").trim() || "{user}'s Channel";
  const displayName = member?.displayName || member?.user?.username || 'Member';
  const username = member?.user?.username || displayName;
  return safeTpl
    .replace(/\{user\}/gi, displayName)
    .replace(/\{username\}/gi, username)
    .slice(0, 100);
}

async function handleVoiceState(oldState, newState) {
  const guild = newState.guild || oldState.guild;
  if (!guild) return;

  const guildSettings = await db.guilds.get(guild.id);
  const hubs = normalizeTempVoiceHubs(guildSettings);

  // 1. Check if user joined any enabled Join-to-Create hub channel
  if (guildSettings.modules?.tempVoice !== false && newState.channelId && newState.member) {
    const matchedHub = hubs.find(h => h && h.enabled !== false && String(h.hubChannelId) === String(newState.channelId));
    if (matchedHub) {
      try {
        const member = newState.member;
        const channelName = formatTempChannelName(matchedHub.nameTemplate, member);
        const userLimit = Math.max(0, Math.min(99, parseInt(matchedHub.userLimit, 10) || 0));
        const maxBitrate = Number(guild.maximumBitrate || 96000);
        const requestedBitrate = (parseInt(matchedHub.bitrate, 10) || 64) * 1000;
        const bitrate = Math.max(8000, Math.min(maxBitrate, requestedBitrate));

        const newVoice = await guild.channels.create({
          name: channelName,
          type: ChannelType.GuildVoice,
          parent: matchedHub.categoryChannelId || newState.channel?.parentId || undefined,
          userLimit,
          bitrate,
          permissionOverwrites: [
            {
              id: guild.id,
              allow: [PermissionsBitField.Flags.Connect, PermissionsBitField.Flags.Speak]
            },
            {
              id: member.id,
              allow: [
                PermissionsBitField.Flags.Connect,
                PermissionsBitField.Flags.Speak,
                PermissionsBitField.Flags.MuteMembers,
                PermissionsBitField.Flags.DeafenMembers,
                PermissionsBitField.Flags.MoveMembers,
                PermissionsBitField.Flags.ManageChannels
              ]
            }
          ],
          reason: `Join-to-Create spawned for ${member.user?.tag || member.id}`
        });

        await member.voice.setChannel(newVoice).catch(() => {});
        activeTempChannels.set(newVoice.id, {
          ownerId: member.id,
          autoDeleteEmpty: matchedHub.autoDeleteEmpty !== false
        });

        if (matchedHub.controlPanelEnabled !== false) {
          const panelEmbed = buildTempVoicePanelEmbed(matchedHub, member, guild, newState.client);
          await newVoice.send({
            embeds: [panelEmbed],
            components: buildTempVoiceControlRows(newVoice.id)
          }).catch(() => {});
        }
      } catch (err) {
        logger.error('Failed to create Join-to-Create voice channel', err, 'TEMP_VOICE');
      }
    }
  }

  // 2. Check if a tracked temporary voice channel became empty and auto-delete if configured
  if (oldState.channelId && activeTempChannels.has(oldState.channelId)) {
    const meta = activeTempChannels.get(oldState.channelId);
    const shouldDelete = typeof meta === 'object' ? meta.autoDeleteEmpty !== false : true;
    const oldChannel = oldState.channel;
    if (shouldDelete && oldChannel && oldChannel.members.size === 0) {
      activeTempChannels.delete(oldState.channelId);
      await oldChannel.delete('Temporary voice channel empty').catch(() => {});
    }
  }
}

module.exports = {
  handleVoiceState,
  activeTempChannels,
  normalizeTempVoiceHubs,
  buildTempVoicePanelEmbed,
  buildTempVoiceControlRows,
  formatTempChannelName
};
