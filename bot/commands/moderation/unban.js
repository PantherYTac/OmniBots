/**
 * Moderation Command: /unban
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { db } = require('../../../shared');
const { dispatchLogEvent } = require('../../../modules/eventLogger');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Unban a user by their Discord user ID')
    .addStringOption(opt => opt.setName('user_id').setDescription('The Discord user ID to unban').setRequired(true))
    .addStringOption(opt => opt.setName('reason').setDescription('Reason for the unban').setRequired(false))
    .setDefaultMemberPermissions(PermissionsBitField.Flags.BanMembers),

  async execute(interaction) {
    const userId = interaction.options.getString('user_id').trim();
    const reason = interaction.options.getString('reason') || 'No reason provided';

    try {
      await interaction.guild.bans.remove(userId, `${reason} (Unbanned by ${interaction.user.tag})`);

      await db.infractions.add({
        guildId: interaction.guild.id,
        userId,
        moderatorId: interaction.user.id,
        type: 'unban',
        reason
      });

      await db.auditLogs.log(interaction.guild.id, 'MEMBER_UNBAN', `User ${userId} was unbanned by ${interaction.user.tag}`, {
        userId,
        moderatorId: interaction.user.id,
        reason
      });

      await dispatchLogEvent({
        guild: interaction.guild,
        eventKey: 'member_unban',
        title: 'User Unbanned',
        fields: [
          { name: 'User ID', value: `\`${userId}\``, inline: true },
          { name: 'Moderator', value: `<@${interaction.user.id}>`, inline: true },
          { name: 'Reason', value: reason, inline: false }
        ],
        footer: `User ID: ${userId}`,
        auditSummary: `User ${userId} unbanned by ${interaction.user.tag}`,
        auditMeta: { userId, moderatorId: interaction.user.id, reason }
      }).catch(() => {});

      const embed = createRichEmbed({
        guild: interaction.guild,
        client: interaction.client,
        title: 'User Unbanned',
        color: '#10B981',
        fields: [
          { name: 'User ID', value: `\`${userId}\``, inline: true },
          { name: 'Moderator', value: interaction.user.tag, inline: true },
          { name: 'Reason', value: reason, inline: false }
        ],
        module: 'Moderation'
      });

      return interaction.reply({ embeds: [embed] });
    } catch (err) {
      return interaction.reply({
        content: `Could not unban user \`${userId}\`: ${err.message || 'User may not be banned.'}`,
        ephemeral: true
      });
    }
  }
};
