/**
 * Persistent UI Component Registry & Router (discord.js v14)
 * Handles Buttons, Select Menus, and Modals
 */

const {
  ChannelType,
  PermissionsBitField,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');
const { generateHtmlTranscript } = require('../utils/transcriptGenerator');
const {
  handleTicketCategoryClick,
  handleTicketModalSubmit,
  handleTicketButtonAction,
  handleTicketCloseModal
} = require('./ticketHandler');
const {
  startApplication,
  handleApplicationModalSubmit,
  handleModalContinuationButton,
  handleDmInterviewInteraction,
  handleStaffReviewAction,
  handleStaffDecisionModal
} = require('./applicationHandler');
const { reviewLeaveRequest } = require('../utils/staffManager');
const { releaseQuarantine } = require('../utils/probationGate');

async function handleInteraction(interaction) {
  // 1. Handle Buttons & Select Menus
  if (interaction.isButton() || interaction.isStringSelectMenu()) {
    const customId = interaction.customId;

    // --- A. REACTION & BUTTON ROLES (rr:roleId:mode:group) ---
    if (customId.startsWith('rr:')) {
      const parts = customId.split(':');
      const roleId = parts[1];
      const mode = parts[2] || 'normal';
      const group = parts[3] || 'default';

      const role = interaction.guild.roles.cache.get(roleId);
      if (!role) {
        return interaction.reply({ content: '❌ This role no longer exists.', ephemeral: true });
      }

      const member = interaction.member;
      const hasRole = member.roles.cache.has(roleId);

      try {
        if (mode === 'verify') {
          if (!hasRole) {
            await member.roles.add(role);
            return interaction.reply({ content: `✅ Verified! Granted role **${role.name}**.`, ephemeral: true });
          } else {
            return interaction.reply({ content: `ℹ️ You already have the **${role.name}** role.`, ephemeral: true });
          }
        }

        if (mode === 'unique') {
          // Remove other roles in the same panel if specified
          const guildSettings = await db.guilds.get(interaction.guild.id);
          const panel = (guildSettings.reactionRoles || []).find(p => p.roles?.some(r => r.roleId === roleId));
          if (panel && Array.isArray(panel.roles)) {
            for (const r of panel.roles) {
              if (r.roleId !== roleId && member.roles.cache.has(r.roleId)) {
                await member.roles.remove(r.roleId).catch(() => {});
              }
            }
          }
          await member.roles.add(role);
          return interaction.reply({ content: `✅ Set your exclusive role to **${role.name}**.`, ephemeral: true });
        }

        if (mode === 'temp') {
          await member.roles.add(role);
          setTimeout(async () => {
            const m = await interaction.guild.members.fetch(member.id).catch(() => null);
            if (m && m.roles.cache.has(roleId)) {
              await m.roles.remove(role).catch(() => {});
            }
          }, 60 * 60 * 1000); // 1 hour temporary role
          return interaction.reply({ content: `⏳ Granted temporary role **${role.name}** for 1 hour.`, ephemeral: true });
        }

        // Default 'normal' toggle
        if (hasRole) {
          await member.roles.remove(role);
          return interaction.reply({ content: `➖ Removed role **${role.name}**.`, ephemeral: true });
        } else {
          await member.roles.add(role);
          return interaction.reply({ content: `➕ Added role **${role.name}**.`, ephemeral: true });
        }
      } catch (err) {
        logger.error('Failed to update reaction role for user', err, 'REACTION_ROLE');
        return interaction.reply({ content: '❌ Failed to update role. Please ensure the bot role is positioned higher than the assigned role.', ephemeral: true });
      }
    }

    // --- B. TICKET INTERACTIONS ---
    if (customId.startsWith('ticket_create:')) {
      const categoryId = customId.split(':')[1] || 'general';
      return handleTicketCategoryClick(interaction, categoryId);
    }

    if (customId === 'ticket_select_category' && interaction.isStringSelectMenu()) {
      const categoryId = interaction.values[0];
      return handleTicketCategoryClick(interaction, categoryId);
    }

    if (
      customId.startsWith('ticket_claim:') ||
      customId.startsWith('ticket_lock:') ||
      customId.startsWith('ticket_close_prompt:') ||
      customId.startsWith('ticket_close_confirm:') ||
      customId.startsWith('ticket_close_cancel:') ||
      customId.startsWith('ticket_close_reason_btn:') ||
      customId.startsWith('ticket_delete:')
    ) {
      return handleTicketButtonAction(interaction);
    }

    // --- C. STAFF & COMMUNITY APPLICATIONS ---
    if (customId.startsWith('app_apply:')) {
      const formId = customId.split(':')[1];
      return startApplication(interaction, formId);
    }

    if (customId.startsWith('app_modal_next:')) {
      return handleModalContinuationButton(interaction);
    }

    if (customId === 'app_select_position' && interaction.isStringSelectMenu()) {
      const formId = interaction.values[0];
      return startApplication(interaction, formId);
    }

    if (
      customId.startsWith('app_vote:') ||
      customId.startsWith('app_accept_prompt:') ||
      customId.startsWith('app_deny_prompt:') ||
      customId.startsWith('app_interview:')
    ) {
      return handleStaffReviewAction(interaction);
    }

    if (customId === 'app_dm_cancel' || customId.startsWith('app_dm_choice:')) {
      return handleDmInterviewInteraction(interaction);
    }

    // --- D. STAFF LOA & SILENT PROBATION BUTTONS ---
    if (customId.startsWith('staff_loa_approve:') || customId.startsWith('staff_loa_deny:')) {
      const hasPerm =
        interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageRoles) ||
        interaction.member?.permissions?.has(PermissionsBitField.Flags.Administrator) ||
        interaction.user.id === interaction.guild?.ownerId;
      if (!hasPerm) {
        return interaction.reply({ content: 'Manage Roles or Administrator permissions are required to review LOAs.', ephemeral: true });
      }
      const [action, leaveId] = customId.split(':');
      const decision = action === 'staff_loa_approve' ? 'approved' : 'denied';
      const result = await reviewLeaveRequest({
        guild: interaction.guild,
        leaveId,
        decision,
        actorId: interaction.user.id,
        actorTag: interaction.user.tag
      });
      if (!result.ok) {
        return interaction.reply({ content: result.error || 'Could not process leave request.', ephemeral: true });
      }
      await interaction.update({ components: [] }).catch(() => {});
      return interaction.followUp({
        content: `LOA request \`${leaveId}\` marked as **${decision.toUpperCase()}** by ${interaction.user.tag}.`,
        ephemeral: true
      }).catch(() => {});
    }

    if (customId.startsWith('prob_approve:') || customId.startsWith('prob_dismiss:')) {
      const hasModPerm =
        interaction.member?.permissions?.has(PermissionsBitField.Flags.ModerateMembers) ||
        interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageMessages) ||
        interaction.member?.permissions?.has(PermissionsBitField.Flags.Administrator);
      if (!hasModPerm) {
        return interaction.reply({ content: 'Moderator permissions are required to manage the probation queue.', ephemeral: true });
      }
      const [action, queueId] = customId.split(':');
      const item = await db.probationQueue.get(queueId);
      if (!item) {
        return interaction.reply({ content: 'Queue entry no longer exists.', ephemeral: true });
      }
      if (action === 'prob_approve') {
        await releaseQuarantine(interaction.guild, item.userId, true);
        await db.probationQueue.update(queueId, {
          status: 'approved',
          reviewedBy: interaction.user.tag,
          reviewedAt: Date.now()
        });
        await interaction.update({ components: [] }).catch(() => {});
        return interaction.followUp({
          content: `Approved <@${item.userId}> and released them from Silent Probation.`,
          ephemeral: true
        }).catch(() => {});
      } else {
        await db.probationQueue.update(queueId, {
          status: 'dismissed',
          reviewedBy: interaction.user.tag,
          reviewedAt: Date.now()
        });
        await interaction.update({ components: [] }).catch(() => {});
        return interaction.followUp({
          content: `Dismissed held item \`${queueId}\`.`,
          ephemeral: true
        }).catch(() => {});
      }
    }

    // --- E. VERIFICATION GATE (verify_gate:verify — Button or Captcha Modal) ---
    if (customId === 'verify_gate:verify') {
      const guildSettings = await db.guilds.get(interaction.guild.id);
      const verifiedRoleId = guildSettings.verification?.verifiedRoleId;

      if (!verifiedRoleId) {
        return interaction.reply({ content: 'Verified role is not configured in server settings.', ephemeral: true });
      }

      const role = interaction.guild.roles.cache.get(verifiedRoleId);
      if (!role) {
        return interaction.reply({ content: 'The configured Verified role was not found.', ephemeral: true });
      }

      if (interaction.member.roles.cache.has(verifiedRoleId)) {
        return interaction.reply({ content: 'You are already verified.', ephemeral: true });
      }

      if (guildSettings.verification?.mode === 'captcha') {
        const isPrem = await db.premiumStatus.isActive(interaction.guild.id);
        if (isPrem) {
          const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          let code = '';
          for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
          global.__verifyCaptchaMap = global.__verifyCaptchaMap || new Map();
          global.__verifyCaptchaMap.set(`${interaction.guild.id}:${interaction.user.id}`, {
            code,
            expiresAt: Date.now() + 3 * 60 * 1000
          });
          const modal = new ModalBuilder()
            .setCustomId('verify_gate:captcha_submit')
            .setTitle(`Verification Code: ${code}`);
          modal.addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('captcha_code')
                .setLabel(`Type the code "${code}" to verify`)
                .setStyle(TextInputStyle.Short)
                .setMinLength(6)
                .setMaxLength(6)
                .setRequired(true)
            )
          );
          return interaction.showModal(modal);
        }
      }

      await interaction.member.roles.add(role);
      return interaction.reply({ content: `Verification complete. You now have access as **${role.name}**.`, ephemeral: true });
    }

    // --- F. GIVEAWAY JOIN (giveaway_join:messageId) ---
    if (customId.startsWith('giveaway_join:')) {
      const messageId = customId.split(':')[1];
      const giveaway = await db.giveaways.get(messageId);
      if (!giveaway || giveaway.ended) {
        return interaction.reply({ content: '❌ This giveaway has already ended.', ephemeral: true });
      }

      // Check role requirement
      if (giveaway.roleRequired && !interaction.member.roles.cache.has(giveaway.roleRequired)) {
        return interaction.reply({ content: `❌ You need the <@&${giveaway.roleRequired}> role to join this giveaway!`, ephemeral: true });
      }

      const userId = interaction.user.id;
      const entries = giveaway.entries || [];
      const hasJoined = entries.includes(userId);

      if (hasJoined) {
        giveaway.entries = entries.filter(id => id !== userId);
        await db.giveaways.update(messageId, { entries: giveaway.entries });
        return interaction.reply({ content: '🚪 You left the giveaway.', ephemeral: true });
      } else {
        giveaway.entries.push(userId);
        await db.giveaways.update(messageId, { entries: giveaway.entries });
        return interaction.reply({ content: `🎉 You successfully joined the giveaway! (${giveaway.entries.length} total entries)`, ephemeral: true });
      }
    }

    // --- G. SUGGESTION VOTING (sug_vote:id:up/down) ---
    if (customId.startsWith('sug_vote:')) {
      const parts = customId.split(':');
      const sugId = parts[1];
      const voteType = parts[2]; // 'up' or 'down'

      const sug = await db.suggestions.get(sugId);
      if (!sug || sug.status !== 'pending') {
        return interaction.reply({ content: '❌ This suggestion is no longer open for voting.', ephemeral: true });
      }

      const userId = interaction.user.id;
      let upvotes = sug.upvotes || [];
      let downvotes = sug.downvotes || [];

      if (voteType === 'up') {
        downvotes = downvotes.filter(id => id !== userId);
        if (upvotes.includes(userId)) upvotes = upvotes.filter(id => id !== userId);
        else upvotes.push(userId);
      } else {
        upvotes = upvotes.filter(id => id !== userId);
        if (downvotes.includes(userId)) downvotes = downvotes.filter(id => id !== userId);
        else downvotes.push(userId);
      }

      await db.suggestions.update(sugId, { upvotes, downvotes });

      // Update message embed
      const msg = await interaction.channel.messages.fetch(sug.messageId).catch(() => null);
      if (msg && msg.embeds.length > 0) {
        const oldEmbed = msg.embeds[0];
        const updatedEmbed = EmbedBuilder.from(oldEmbed)
          .setFields(
            { name: '👍 Upvotes', value: `${upvotes.length}`, inline: true },
            { name: '👎 Downvotes', value: `${downvotes.length}`, inline: true }
          );

        const newRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`sug_vote:${sugId}:up`).setLabel(`${upvotes.length}`).setEmoji('👍').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`sug_vote:${sugId}:down`).setLabel(`${downvotes.length}`).setEmoji('👎').setStyle(ButtonStyle.Danger)
        );

        await msg.edit({ embeds: [updatedEmbed], components: [newRow] });
      }

      return interaction.reply({ content: '✅ Vote recorded!', ephemeral: true });
    }

    // --- H. TEMP VOICE CONTROLS (vc_ctrl:action:channelId) ---
    if (customId.startsWith('vc_ctrl:')) {
      const [, action, channelId] = customId.split(':');
      const voiceChannel = interaction.guild.channels.cache.get(channelId);
      if (!voiceChannel) {
        return interaction.reply({ content: 'Voice channel not found.', ephemeral: true });
      }

      const { activeTempChannels } = require('../utils/tempVoiceManager');
      const tracked = activeTempChannels.get(channelId);
      const ownerId = typeof tracked === 'object' ? tracked?.ownerId : tracked;

      if (ownerId && interaction.user.id !== ownerId && !interaction.member.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
        return interaction.reply({ content: 'Only the room owner can manage this temporary voice channel.', ephemeral: true });
      }

      if (action === 'lock') {
        await voiceChannel.permissionOverwrites.edit(interaction.guild.id, { Connect: false });
        return interaction.reply({ content: 'Voice channel is now **Locked**.', ephemeral: true });
      }

      if (action === 'unlock') {
        await voiceChannel.permissionOverwrites.edit(interaction.guild.id, { Connect: null });
        return interaction.reply({ content: 'Voice channel is now **Unlocked**.', ephemeral: true });
      }

      if (action === 'hide') {
        const currentPerm = voiceChannel.permissionOverwrites.cache.get(interaction.guild.id);
        const isHidden = currentPerm?.deny?.has(PermissionsBitField.Flags.ViewChannel);
        await voiceChannel.permissionOverwrites.edit(interaction.guild.id, { ViewChannel: isHidden ? null : false });
        return interaction.reply({
          content: isHidden ? 'Voice channel is now **Visible** to everyone.' : 'Voice channel is now **Hidden** from everyone.',
          ephemeral: true
        });
      }

      if (action === 'kick') {
        const modal = new ModalBuilder()
          .setCustomId(`modal_vc_kick:${channelId}`)
          .setTitle('Disconnect User from Voice Room')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('user_id')
                .setLabel('Discord User ID to disconnect')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('123456789012345678')
                .setRequired(true)
            )
          );
        return interaction.showModal(modal);
      }

      if (action === 'limit') {
        const modal = new ModalBuilder()
          .setCustomId(`modal_vc_limit:${channelId}`)
          .setTitle('Set Voice Room User Limit')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('limit_val')
                .setLabel('User Limit (0 = Unlimited, max 99)')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('5')
                .setRequired(true)
            )
          );
        return interaction.showModal(modal);
      }

      if (action === 'rename') {
        const modal = new ModalBuilder()
          .setCustomId(`modal_vc_rename:${channelId}`)
          .setTitle('Rename Voice Room')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('name_val')
                .setLabel('New Channel Title')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('Chill Lounge')
                .setRequired(true)
            )
          );
        return interaction.showModal(modal);
      }
    }
  }

  // 2. Handle Modals
  if (interaction.isModalSubmit()) {
    const customId = interaction.customId;

    // Tickets Modals
    if (customId.startsWith('ticket_modal:')) {
      return handleTicketModalSubmit(interaction);
    }
    if (customId.startsWith('ticket_close_modal:')) {
      return handleTicketCloseModal(interaction);
    }

    // Applications Modals
    if (customId.startsWith('app_modal:') || customId.startsWith('app_modal_step:')) {
      return handleApplicationModalSubmit(interaction);
    }
    if (customId.startsWith('app_accept_modal:') || customId.startsWith('app_deny_modal:')) {
      return handleStaffDecisionModal(interaction);
    }

    if (customId.startsWith('modal_vc_limit:')) {
      const channelId = customId.split(':')[1];
      const chan = interaction.guild.channels.cache.get(channelId);
      const limit = parseInt(interaction.fields.getTextInputValue('limit_val'), 10);
      if (chan && !isNaN(limit) && limit >= 0 && limit <= 99) {
        await chan.setUserLimit(limit);
        return interaction.reply({ content: `👥 User limit updated to **${limit === 0 ? 'Unlimited' : limit}**.`, ephemeral: true });
      }
      return interaction.reply({ content: '❌ Invalid limit number (must be 0-99).', ephemeral: true });
    }

    if (customId.startsWith('modal_vc_rename:')) {
      const channelId = customId.split(':')[1];
      const chan = interaction.guild.channels.cache.get(channelId);
      const newName = interaction.fields.getTextInputValue('name_val').trim();
      if (chan && newName) {
        await chan.setName(newName.slice(0, 100));
        return interaction.reply({ content: `Room renamed to **${newName.slice(0, 100)}**.`, ephemeral: true });
      }
      return interaction.reply({ content: 'Invalid channel title.', ephemeral: true });
    }

    if (customId === 'verify_gate:captcha_submit') {
      const answer = (interaction.fields.getTextInputValue('captcha_code') || '').trim().toUpperCase();
      const map = global.__verifyCaptchaMap || new Map();
      const key = `${interaction.guild.id}:${interaction.user.id}`;
      const record = map.get(key);
      if (!record || Date.now() > record.expiresAt) {
        return interaction.reply({ content: 'Verification code expired. Click Verify again to get a new code.', ephemeral: true });
      }
      if (answer !== record.code) {
        return interaction.reply({ content: 'Incorrect verification code. Please try again.', ephemeral: true });
      }
      map.delete(key);
      const guildSettings = await db.guilds.get(interaction.guild.id);
      const role = guildSettings.verification?.verifiedRoleId
        ? interaction.guild.roles.cache.get(guildSettings.verification.verifiedRoleId)
        : null;
      if (!role) {
        return interaction.reply({ content: 'The configured Verified role was not found.', ephemeral: true });
      }
      await interaction.member.roles.add(role);
      return interaction.reply({ content: `Verification complete. You now have access as **${role.name}**.`, ephemeral: true });
    }

    if (customId.startsWith('modal_vc_kick:')) {
      const channelId = customId.split(':')[1];
      const targetUserId = interaction.fields.getTextInputValue('user_id').trim();
      const member = await interaction.guild.members.fetch(targetUserId).catch(() => null);
      if (!member || member.voice?.channelId !== channelId) {
        return interaction.reply({ content: 'That user is not currently in this voice room.', ephemeral: true });
      }
      await member.voice.disconnect('Removed by temporary voice room owner');
      return interaction.reply({ content: `Disconnected <@${targetUserId}> from the voice room.`, ephemeral: true });
    }
  }
}

module.exports = { handleInteraction };
