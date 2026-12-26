/**
 * Security Command: /panic start|end (Premium)
 * One-click emergency server lockdown + pause invites
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { db } = require('../../../shared');
const { startServerLockdown, endServerLockdown } = require('../../utils/securityEngine');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('panic')
    .setDescription('Emergency server panic lockdown (locks all channels and pauses invites)')
    .addSubcommand(sub =>
      sub.setName('start')
        .setDescription('Activate emergency Panic Mode')
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for Panic Mode'))
    )
    .addSubcommand(sub =>
      sub.setName('end')
        .setDescription('End Panic Mode and restore channel permissions')
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for lifting Panic Mode'))
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),

  async execute(interaction) {
    const isPremium = await db.premiumStatus.isActive(interaction.guild.id);
    if (!isPremium) {
      return interaction.reply({
        content: 'Panic Mode is available exclusively in the Premium Security Suite.',
        ephemeral: true
      });
    }

    const sub = interaction.options.getSubcommand();
    const reason = interaction.options.getString('reason') || `Panic Mode ${sub} by ${interaction.user.tag}`;

    await interaction.deferReply({ ephemeral: true });
    if (sub === 'start') {
      const res = await startServerLockdown(interaction.guild, {
        reason,
        moderatorId: interaction.user.id,
        pauseInvites: true,
        isPanic: true
      });
      return interaction.editReply({
        content: `Panic Mode activated. Locked **${res.lockedChannelIds.length}** channel(s) and paused invites.`
      });
    }

    const res = await endServerLockdown(interaction.guild, {
      reason,
      moderatorId: interaction.user.id,
      isPanic: true
    });
    return interaction.editReply({
      content: `Panic Mode ended. Unlocked **${res.unlockedCount}** channel(s) and resumed invites.`
    });
  }
};
