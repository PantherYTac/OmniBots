/**
 * Security Command: /unquarantine (Premium)
 * Removes Quarantine role and restores saved roles from the database
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { db } = require('../../../shared');
const { unquarantineMember } = require('../../utils/punishmentEngine');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('unquarantine')
    .setDescription('Restore saved roles and lift Quarantine from a member')
    .addUserOption(opt => opt.setName('target').setDescription('Quarantined member to restore').setRequired(true))
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageRoles),

  async execute(interaction) {
    const isPremium = await db.premiumStatus.isActive(interaction.guild.id);
    if (!isPremium) {
      return interaction.reply({
        content: 'Quarantine & 1-click role restore is available exclusively in the Premium Security Suite.',
        ephemeral: true
      });
    }

    const target = interaction.options.getUser('target');
    await interaction.deferReply({ ephemeral: true });
    const res = await unquarantineMember(interaction.guild, target.id, { moderatorId: interaction.user.id });
    if (!res.ok) {
      return interaction.editReply({ content: res.error || 'Could not restore member.' });
    }
    return interaction.editReply({
      content: `Restored **${res.restoredCount}** saved role(s) and lifted Quarantine for **${target.tag}**.`
    });
  }
};
