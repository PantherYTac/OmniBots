/**
 * Moderation Commands: /warn, /warnings, /clearwarnings with Auto-Escalation
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { evaluateWarnEscalation } = require('../../utils/punishmentEngine');
const { db } = require('../../../shared');
const { dispatchLogEvent } = require('../../../modules/eventLogger');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Issue, view, or clear infractions and warnings')
    .addSubcommand(sub =>
      sub
        .setName('add')
        .setDescription('Issue a formal warning to a member')
        .addUserOption(opt => opt.setName('target').setDescription('The member to warn').setRequired(true))
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for warning').setRequired(true))
    )
    .addSubcommand(sub =>
      sub
        .setName('list')
        .setDescription('View infractions and warnings for a member')
        .addUserOption(opt => opt.setName('target').setDescription('The member to check').setRequired(true))
    )
    .addSubcommand(sub =>
      sub
        .setName('clear')
        .setDescription('Clear all warnings for a member')
        .addUserOption(opt => opt.setName('target').setDescription('The member to clear').setRequired(true))
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageMessages),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const targetUser = interaction.options.getUser('target');

    if (sub === 'add') {
      const reason = interaction.options.getString('reason');
      const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

      if (targetUser.id === interaction.user.id) {
        return interaction.reply({ content: '❌ You cannot warn yourself.', ephemeral: true });
      }

      await db.infractions.add({
        guildId: interaction.guild.id,
        userId: targetUser.id,
        moderatorId: interaction.user.id,
        type: 'warn',
        reason
      });

      const totalWarns = await db.infractions.count(interaction.guild.id, targetUser.id, 'warn');

      // Check Customizable Warn Escalation Ladder (supports quarantine & strip_roles in Premium)
      const guildSettings = await db.guilds.get(interaction.guild.id);
      const isPremium = await db.premiumStatus.isActive(interaction.guild.id);
      let escalationText = '';
      if (member) {
        const esc = await evaluateWarnEscalation({
          guild: interaction.guild,
          member,
          totalWarns,
          guildSettings,
          isPremium,
          moderatorId: interaction.user.id,
          reason
        });
        if (esc) {
          escalationText = `\n**Auto-Escalation:** ${esc.result.summary}`;
        }
      }

      const embed = createRichEmbed({ title: '⚠️ Warning Issued', color: '#FEE75C', description: escalationText || null, fields: [{ name: 'Target', value: `${targetUser.tag} (${targetUser.id})`, inline: true },
          { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
          { name: 'Total Warnings', value: `${totalWarns}`, inline: true },
          { name: 'Reason', value: reason, inline: false }], module: "Moderation" });

      await dispatchLogEvent({
        guild: interaction.guild,
        eventKey: 'mod_warn',
        title: 'Member Warned',
        author: { name: targetUser.tag, iconURL: targetUser.displayAvatarURL?.() },
        fields: [
          { name: 'Target', value: `${targetUser.tag} (\`${targetUser.id}\`)`, inline: true },
          { name: 'Moderator', value: `<@${interaction.user.id}>`, inline: true },
          { name: 'Total Warnings', value: `${totalWarns}`, inline: true },
          { name: 'Reason', value: reason, inline: false }
        ],
        footer: `User ID: ${targetUser.id}`,
        auditSummary: `${targetUser.tag} warned by ${interaction.user.tag} (${totalWarns} total)`,
        auditMeta: { userId: targetUser.id, moderatorId: interaction.user.id, reason, totalWarns }
      }).catch(() => {});

      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'list') {
      const infractions = await db.infractions.list(interaction.guild.id, targetUser.id);

      if (infractions.length === 0) {
        return interaction.reply({ content: `✅ **${targetUser.tag}** has a completely clean record with zero infractions.`, ephemeral: true });
      }

      const listDesc = infractions.slice(0, 10).map((inf, idx) => {
        const date = new Date(inf.timestamp).toLocaleDateString();
        return `**${idx + 1}. [${inf.type.toUpperCase()}]** — ${inf.reason}\n*By <@${inf.moderatorId}> on ${date}*`;
      }).join('\n\n');

      const embed = createRichEmbed({ title: `📋 Infraction History: ${targetUser.tag}`, color: '#5865F2', description: listDesc, footer: { text: `Showing ${Math.min(10, infractions.length)} of ${infractions.length} total infractions` }, module: "Moderation" });

      return interaction.reply({ embeds: [embed] });
    }

    if (sub === 'clear') {
      await db.infractions.clear(interaction.guild.id, targetUser.id);

      const embed = createRichEmbed({ title: '🧹 Warnings Cleared', color: '#57F287', description: `All warnings and infraction history for **${targetUser.tag}** have been cleared by ${interaction.user}.`, module: "Moderation" });

      return interaction.reply({ embeds: [embed] });
    }
  }
};
